// informa-reminders: the server side of Informa.
//  • every morning: customer reminders, team summaries, billing warnings and the platform admin digest
//  • for signed-in users: test notifications, sending email, running reminders, billing (Stripe), admin tools
//  • public: Stripe webhook, subscribed phone calendars, QuickBooks sign-in return and change notifications
import { connect as tcpConnect } from "cloudflare:sockets";
import { runAll, runOrg, pushOrg, channels, sendInviteEmail, sendTestEmail, sendManualEmail } from "../../shared/notify.js";
import { supabaseStore } from "./store.js";
import { buildIcs } from "../../shared/ics.js";
import { todayIn } from "../../shared/logic.js";
import { stripeReady, createCheckout, createPortal, switchInterval, syncSeats, billingFromSubscription, ensurePrices } from "../../shared/stripe.js";
import { handleStripeWebhook, runBilling, platformMailer } from "../../shared/billing.js";
import { runCampaigns, sendCampaignTest } from "../../shared/campaign-send.js";
import { qbReady, signState, verifyState, authorizeUrl, exchangeCode, qbClient, revokeToken, verifyQbWebhook, webhookRealms, runQbSync, runQbAll } from "../../shared/qbo.js";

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

const USER_ROUTES = ["/campaign/start", "/campaign/test", "/qb/connect", "/qb/sync", "/qb/disconnect", "/push/test", "/run", "/invite", "/email/test", "/email/send", "/billing/checkout", "/billing/portal", "/billing/switch", "/billing/seats", "/admin/user", "/admin/pricing", "/admin/test-email"];

export default {
  async scheduled(event, env, ctx) {
    const store = supabaseStore(env);
    // Every 5 minutes: send the next batch of any email campaigns. Once a day: everything else too.
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(runCampaigns(env, store, { connect }).then((r) => r.length && console.log("campaigns", JSON.stringify(r))).catch((e) => console.error("campaigns failed", e)));
      return;
    }
    ctx.waitUntil((async () => {
      try { console.log("campaigns", JSON.stringify(await runCampaigns(env, store, { connect }))); } catch (e) { console.error("campaigns failed", e); }
      try { console.log("billing", JSON.stringify(await runBilling(env, store, { connect }))); } catch (e) { console.error("billing failed", e); }
      try { console.log("quickbooks", JSON.stringify(await runQbAll(env, store, { connect }))); } catch (e) { console.error("quickbooks failed", e); }
      try { console.log("reminders", JSON.stringify(await runAll(env, store, { connect }))); } catch (e) { console.error("reminders failed", e); }
    })());
  },

  async fetch(request, env, ctx) {
    const headers = cors(env, request);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/status") return json({ vapidPublicKey: env.VAPID_PUBLIC_KEY || "", channels: channels(env), billing: stripeReady(env), quickbooks: qbReady(env) });

      // QuickBooks → us after someone signs in. The signed "state" says which company and who started it.
      if (url.pathname === "/qb/callback" && request.method === "GET") {
        const app = String(env.APP_URL || "").replace(/\/$/, "");
        const back = (q) => Response.redirect(`${app}/?qb=${q}#settings/quickbooks`, 302);
        if (url.searchParams.get("error")) return back(url.searchParams.get("error") === "access_denied" ? "cancelled" : "error");
        try {
          const st = await verifyState(env, url.searchParams.get("state"));
          const realm = url.searchParams.get("realmId"), code = url.searchParams.get("code");
          if (!realm || !code) throw new Error("QuickBooks didn't send the company details.");
          const store = supabaseStore(env);
          const tokens = await exchangeCode(env, code, `${url.origin}/qb/callback`);
          const client = qbClient(env, { realm_id: realm, ...tokens }, async () => {});
          const company = await client.companyName().catch(() => "");
          const old = await store.qbConnection(st.org);
          await store.qbSave({ org_id: st.org, realm_id: realm, company_name: company, environment: String(env.QB_ENV || "sandbox"), ...tokens, status: "connected", last_error: null,
            connected_by: st.uid, connected_at: new Date().toISOString(), sync_started_at: null,
            ...(old && old.realm_id === realm ? {} : { last_sync_at: null, last_full_sync_at: null, last_result: null, changes: [] }) });
          ctx.waitUntil(store.qbConnection(st.org).then((conn) => runQbSync(env, store, conn, { full: true, connect })).catch((e) => console.error("first sync failed", e)));
          return back("connected");
        } catch (e) { console.error("qb callback", e); return back("error&msg=" + encodeURIComponent(String(e.message || e).slice(0, 120))); }
      }

      // QuickBooks change notifications. Verified by signature; answered at once, synced in the background.
      if (url.pathname === "/qb/webhook" && request.method === "POST") {
        const raw = await request.text();
        if (!(await verifyQbWebhook(raw, request.headers.get("intuit-signature"), env.QB_WEBHOOK_VERIFIER))) return new Response("Bad signature", { status: 401 });
        let payload; try { payload = JSON.parse(raw); } catch { return new Response("ok"); }
        const store = supabaseStore(env);
        ctx.waitUntil((async () => {
          const active = new Set(await store.activeOrgIds().catch(() => []));
          for (const realm of webhookRealms(payload)) for (const conn of await store.qbByRealm(realm)) {
            if (conn.status !== "expired" && active.has(conn.org_id)) await runQbSync(env, store, conn, { connect }).catch((e) => console.error("qb sync", e));
          }
        })());
        return new Response("ok");
      }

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

      if (url.pathname === "/campaign/test") {
        if (!user.email) return json({ error: "Your account has no email address." }, 400);
        return json(await sendCampaignTest(env, store, { orgId: body.orgId, to: user.email, subject: String(body.subject || ""), body: String(body.body || ""), customerId: body.customerId, connect }));
      }
      if (url.pathname === "/campaign/start") {
        const camp = await store.campaign(String(body.campaignId || ""));
        if (!camp || camp.org_id !== body.orgId) return json({ error: "Campaign not found." }, 404);
        // Start the first few right away; the rest go out every 5 minutes.
        ctx.waitUntil(runCampaigns(env, store, { only: camp.id, maxPerRun: 15, delayMs: 700, connect }).catch((e) => console.error("campaign start", e)));
        return json({ ok: true });
      }

      if (url.pathname.startsWith("/qb/")) {
        if (!qbReady(env)) return json({ error: "QuickBooks isn't set up yet. Contact the platform admin." }, 503);
        if (url.pathname === "/qb/connect") {
          const state = await signState(env, { org: body.orgId, uid: user.id });
          return json({ url: authorizeUrl(env, `${url.origin}/qb/callback`, state) });
        }
        const conn = await store.qbConnection(body.orgId);
        if (!conn) return json({ error: "QuickBooks isn't connected." }, 404);
        if (url.pathname === "/qb/sync") return json(await runQbSync(env, store, conn, { full: !!body.full, connect }));
        if (url.pathname === "/qb/disconnect") {
          await revokeToken(env, conn.refresh_token);
          await store.qbDelete(body.orgId);
          return json({ ok: true });
        }
      }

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
