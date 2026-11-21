// informa-reminders: the server side of Informa.
//  • every morning: customer reminders, team summaries, billing warnings and the platform admin digest
//  • for signed-in users: test notifications, sending email, running reminders, billing (Stripe), admin tools
//  • public: Stripe webhook, subscribed phone calendars
import { connect as tcpConnect } from "cloudflare:sockets";
import { runAll, runOrg, pushOrg, channels, sendInviteEmail, sendTestEmail, sendManualEmail } from "../../shared/notify.js";
import { supabaseStore } from "./store.js";
import { buildIcs } from "../../shared/ics.js";
import { todayIn } from "../../shared/logic.js";
import { stripeReady, createCheckout, createPortal, switchInterval, syncSeats, billingFromSubscription, ensurePrices } from "../../shared/stripe.js";
import { handleStripeWebhook, runBilling, platformMailer } from "../../shared/billing.js";

// Opens a TLS connection for Gmail (port 465).
const connect = async (hostname, port) => { const s = tcpConnect({ hostname, port }, { secureTransport: "on", allowHalfOpen: false }); await s.opened; return s; };

// Only the app's own addresses may call this from a browser (set by `npm run setup`).
const allowedOrigins = (env) => String(env.ALLOWED_ORIGINS || env.APP_URL || "").split(",").map((x) => x.trim().replace(/\/$/, "")).filter(Boolean);
const cors = (env, request) => {
  const allowed = allowedOrigins(env), origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
};
/** Where to send people back to after Stripe: the address they came from if it's one of ours. */
const returnUrlFor = (env, request) => { const o = (request.headers.get("Origin") || "").replace(/\/$/, ""); return allowedOrigins(env).includes(o) ? o : String(env.APP_URL || "").replace(/\/$/, ""); };

const USER_ROUTES = ["/push/test", "/run", "/invite", "/email/test", "/email/send", "/billing/checkout", "/billing/portal", "/billing/switch", "/billing/seats", "/admin/user", "/admin/pricing", "/admin/test-email"];

export default {
  async scheduled(event, env, ctx) {
    const store = supabaseStore(env);
    ctx.waitUntil((async () => {
      try { console.log("billing", JSON.stringify(await runBilling(env, store, { connect }))); } catch (e) { console.error("billing failed", e); }
      try { console.log("reminders", JSON.stringify(await runAll(env, store, { connect }))); } catch (e) { console.error("reminders failed", e); }
    })());
  },

  async fetch(request, env) {
    const headers = cors(env, request);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/status") return json({ vapidPublicKey: env.VAPID_PUBLIC_KEY || "", channels: channels(env), billing: stripeReady(env) });

      // Stripe → us. Verified by signature, so no sign-in.
      if (url.pathname === "/stripe/webhook" && request.method === "POST") {
        if (!env.STRIPE_WEBHOOK_SECRET) return new Response("Billing isn't set up", { status: 503 });
        try { return json(await handleStripeWebhook(env, supabaseStore(env), await request.text(), request.headers.get("Stripe-Signature"), { connect })); }
        catch (e) { return json({ error: String(e.message || e) }, /signature/i.test(String(e.message)) ? 400 : 500); }
      }

      // Subscribed phone calendars: /cal/<token>.ics (no sign-in; the long random token is the key).
      const cal = url.pathname.match(/^\/cal\/([a-f0-9]{20,64})(?:\.ics)?$/);
      if (cal && request.method === "GET") {
        const store = supabaseStore(env);
        const org = await store.orgByCalendarToken(cal[1]);
        if (!org) return new Response("Calendar not found. The link may have been replaced; get the new one in Settings.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
        const rows = await store.customers(org.id);
        const customers = rows.map((r) => ({ ...(r.data || {}), id: r.id }));
        const tz = (org.settings && org.settings.timezone) || "America/Toronto";
        return new Response(buildIcs(org, customers, todayIn(tz), env.APP_URL || ""), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `inline; filename="calendar.ics"`, "Cache-Control": "max-age=300" } });
      }

      if (request.method !== "POST" || !USER_ROUTES.includes(url.pathname)) return json({ error: "Not found" }, 404);
      const store = supabaseStore(env);
      const jwt = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const user = jwt ? await store.userFromToken(jwt) : null;
      if (!user) return json({ error: "Please sign in again." }, 401);
      const body = await request.json().catch(() => ({}));

      // ---- platform admin tools
      if (url.pathname.startsWith("/admin/")) {
        if (!(await store.isPlatformAdmin(user.id))) return json({ error: "Platform admins only." }, 403);
        if (url.pathname === "/admin/user") {
          const target = String(body.userId || "");
          if (!target || target === user.id) return json({ error: "You can't do that to your own account." }, 400);
          if (await store.isPlatformAdmin(target)) return json({ error: "That person is a platform admin." }, 400);
          if (body.action === "suspend") await store.setUserBanned(target, true);
          else if (body.action === "unsuspend") await store.setUserBanned(target, false);
          else if (body.action === "delete") await store.deleteUser(target);
          else return json({ error: "Unknown action" }, 400);
          return json({ ok: true });
        }
        if (url.pathname === "/admin/pricing") {
          const cur = await store.pricing();
          const cents = (v, d) => { const n = Math.round(Number(v) * 100); return Number.isFinite(n) && n >= 0 ? n : d; };
          let next = { ...cur,
            base_month: cents(body.base_month, cur.base_month), base_year: cents(body.base_year, cur.base_year),
            seat_month: cents(body.seat_month, cur.seat_month), seat_year: cents(body.seat_year, cur.seat_year),
            included_users: Math.max(1, Math.round(Number(body.included_users ?? cur.included_users) || 3)),
            trial_days: Math.max(0, Math.round(Number(body.trial_days ?? cur.trial_days) || 30)),
            grace_days: Math.max(1, Math.round(Number(body.grace_days ?? cur.grace_days) || 14)) };
          if (stripeReady(env)) next = await ensurePrices(env, next);
          await store.setPricing(next);
          return json({ ok: true, pricing: { ...next, prices: undefined } });
        }
        if (url.pathname === "/admin/test-email") {
          const mailer = await platformMailer(env, store, { connect });
          try { return json(await mailer.send(user.email, `Test email from ${env.PLATFORM_NAME || "Informa"}`, "Platform emails (billing warnings and your daily summary) are working.")); }
          finally { await mailer.close(); }
        }
      }

      const role = body.orgId ? await store.roleOf(user.id, body.orgId) : null;
      if (!role) return json({ error: "You're not part of that company." }, 403);

      if (url.pathname === "/push/test") {
        const org = await store.org(body.orgId);
        return json(await pushOrg(env, store, body.orgId, { title: org ? org.name : "Notifications are on", body: "Notifications are on. You'll get a summary here every morning.", url: "/#today", tag: "test" }, { userId: user.id }));
      }
      if (url.pathname === "/billing/seats") {
        // Anyone on the team can trigger this after people are added or removed; it only ever matches Stripe to the team size.
        const b = await store.billing(body.orgId);
        if (!stripeReady(env) || !b || !b.stripe_subscription_id) return json({ ok: true, changed: false });
        const pricing = await store.pricing();
        const sub = await syncSeats(env, { billing: b, members: await store.memberCount(body.orgId), pricing });
        if (sub) await store.updateBilling(body.orgId, billingFromSubscription(sub, b, pricing));
        return json({ ok: true, changed: !!sub });
      }
      if (url.pathname === "/email/send") {
        if (!["admin", "tech", "platform"].includes(role)) return json({ error: "You have view-only access." }, 403);
        const to = String(body.to || "").trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ ok: false, detail: "That email address doesn't look right." }, 400);
        if (!String(body.body || "").trim()) return json({ ok: false, detail: "The message is empty." }, 400);
        const org = await store.org(body.orgId);
        const r = await sendManualEmail(env, org, (await store.integration(body.orgId)) || {}, to, body.subject, body.body, { connect });
        await store.log({ org_id: body.orgId, customer_id: body.customerId || null, kind: "manual", channel: "email", status: r.ok ? "sent" : "failed", detail: r.ok ? String(body.subject || "").slice(0, 200) : r.detail }).catch(() => {});
        return json(r, r.ok ? 200 : 400);
      }
      if (!["admin", "platform"].includes(role)) return json({ error: "Only admins can do that." }, 403);

      if (url.pathname.startsWith("/billing/")) {
        if (!stripeReady(env)) return json({ error: "Online billing isn't set up yet. Contact the platform admin." }, 503);
        const [org, b, pricing] = await Promise.all([store.org(body.orgId), store.billing(body.orgId), store.pricing()]);
        const returnUrl = returnUrlFor(env, request);
        if (url.pathname === "/billing/checkout") {
          const r = await createCheckout(env, { org, billing: b || {}, interval: body.interval, members: await store.memberCount(body.orgId), pricing, adminEmail: user.email, returnUrl });
          if (!b || !b.stripe_customer_id) await store.updateBilling(body.orgId, { stripe_customer_id: r.customer });
          return json({ url: r.url });
        }
        if (url.pathname === "/billing/portal") return json(await createPortal(env, { billing: b || {}, pricing, returnUrl }));
        if (url.pathname === "/billing/switch") {
          const sub = await switchInterval(env, { billing: b || {}, interval: body.interval, pricing });
          await store.updateBilling(body.orgId, billingFromSubscription(sub, b, pricing));
          return json({ ok: true, interval: body.interval });
        }
      }
      if (url.pathname === "/invite") {
        const inv = await store.invite(body.orgId, String(body.token || ""));
        if (!inv) return json({ error: "That invite wasn't found." }, 404);
        const org = await store.org(body.orgId);
        return json(await sendInviteEmail(env, inv, org, user, (await store.integration(body.orgId)) || {}, { connect }));
      }
      if (url.pathname === "/email/test") {
        const org = await store.org(body.orgId);
        const r = await sendTestEmail(env, org, (await store.integration(body.orgId)) || {}, user.email, { connect });
        return json(r, r.ok ? 200 : 400);
      }
      if (url.pathname === "/run") {
        if (!(await store.activeOrgIds()).includes(body.orgId)) return json({ error: "Automatic reminders are paused until billing is sorted out (Settings → Billing)." }, 403);
        const org = await store.org(body.orgId);
        return json(await runOrg(env, store, org, { dry: !!body.dry, force: true, connect }));
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },
};
