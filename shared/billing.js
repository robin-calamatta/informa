// Billing side of the daily job and Stripe's webhook: keeps each company's billing row current,
// warns companies before a trial ends or an account locks, and emails the platform admin a daily summary.
import { verifyWebhook, billingFromSubscription, getSubscription, syncSeats, stripeReady } from "./stripe.js";
import { gmailSender, sendEmail, channels } from "./notify.js";

const DAY = 86400000;
const fmtDay = (d) => new Date(d).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Toronto" });
const money = (cents, cur = "cad") => (Number(cents || 0) / 100).toLocaleString("en-CA", { style: "currency", currency: cur.toUpperCase() });

/** Sends platform emails (billing warnings, admin digest) from the platform's Gmail, or Resend if set up. */
export async function platformMailer(env, store, opts = {}) {
  const platform = env.PLATFORM_NAME || "Informa";
  const g = await store.platformGmail().catch(() => null);
  const gmail = g && g.address && g.password && opts.connect ? gmailSender({ gmail_address: g.address, gmail_app_password: g.password }, opts.connect) : null;
  const canResend = channels(env).email;
  return {
    ready: !!(gmail || canResend),
    async send(to, subject, text) {
      if (!to) return { ok: false, detail: "No address" };
      if (gmail) return gmail.send({ to, fromName: platform, subject, text: text + `\n\n${platform}` });
      if (canResend) return sendEmail(env, to, { subject, text: text + `\n\n${platform}`, lines: text.split("\n"), sign: platform }, { businessName: platform, brandColor: "#1d6b3f" }, "", opts.fetch || fetch);
      return { ok: false, detail: "Platform email isn't set up" };
    },
    async close() { if (gmail) await gmail.close(); },
  };
}

/** Emails each company admin once per dedupe key. */
async function tellAdmins(store, mailer, org, key, subject, text) {
  const dedupe = `${org.id}:${key}`;
  if (await store.sent(dedupe)) return 0;
  const emails = await store.orgAdminEmails(org.id);
  let n = 0;
  for (const e of emails) { const r = await mailer.send(e, subject, text); if (r.ok) n++; }
  await store.log({ org_id: org.id, dedupe, kind: "billing", channel: "email", status: n ? "sent" : "failed", detail: subject });
  return n;
}

/** Stripe webhook: verifies, records, updates the company's billing row, and sends the right notices. */
/** The subscription an invoice belongs to. Since API 2025-03-31 it's under invoice.parent; older events had it at the top. */
export function invoiceSub(inv) {
  const d = (inv.parent && inv.parent.subscription_details) || inv.subscription_details || {};
  const id = d.subscription || inv.subscription;
  return { id: typeof id === "object" && id ? id.id : id || null, metadata: d.metadata || {} };
}

export async function handleStripeWebhook(env, store, rawBody, sigHeader, opts = {}) {
  const event = await verifyWebhook(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET);
  if (await store.eventSeen(event.id, event.type)) return { ok: true, duplicate: true };
  const pricing = await store.pricing();
  const obj = event.data && event.data.object || {};
  const platform = env.PLATFORM_NAME || "Informa";
  const orgIdFor = async (customerId, meta) => (meta && meta.org_id) || ((await store.billingByCustomer(customerId)) || {}).org_id || null;
  let orgId = null, before = null, after = null;

  const apply = async (sub) => {
    orgId = await orgIdFor(sub.customer, sub.metadata);
    if (!orgId) return;
    before = (await store.billing(orgId)) || {};
    after = billingFromSubscription(sub, before, pricing);
    await store.updateBilling(orgId, after);
  };

  if (event.type === "checkout.session.completed" && obj.subscription) {
    await apply(await getSubscription(env, obj.subscription, opts.fetch));
  } else if (["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
    await apply(obj);
  } else if (event.type === "invoice.payment_failed") {
    orgId = await orgIdFor(obj.customer, invoiceSub(obj).metadata);
    if (orgId) {
      before = (await store.billing(orgId)) || {};
      if (!before.past_due_since) await store.updateBilling(orgId, { past_due_since: new Date().toISOString(), status: "past_due", updated_at: new Date().toISOString() });
      after = { ...before, status: "past_due", past_due_since: before.past_due_since || new Date().toISOString() };
    }
  } else if (event.type === "invoice.paid" && invoiceSub(obj).id) {
    await apply(await getSubscription(env, invoiceSub(obj).id, opts.fetch));
  } else {
    return { ok: true, ignored: event.type };
  }
  if (!orgId || !after) return { ok: true, org: null };

  // Notices
  const org = (await store.org(orgId)) || { id: orgId, name: "A company" };
  const mailer = await platformMailer(env, store, opts);
  const grace = Number(pricing.grace_days || 14);
  try {
    const admins = await store.platformAdminEmails();
    const toPlatform = async (key, subject, text) => {
      if (await store.sent(`platform:${key}`)) return;
      for (const e of admins) await mailer.send(e, subject, text);
      await store.log({ org_id: null, dedupe: `platform:${key}`, kind: "billing", channel: "email", status: "sent", detail: subject });
    };
    if (after.status === "past_due" && !(before && before.past_due_since)) {
      const locks = new Date(new Date(after.past_due_since).getTime() + grace * DAY);
      await tellAdmins(store, mailer, org, `billing:failed:${after.past_due_since.slice(0, 10)}`, `Payment failed for ${org.name}`,
        `We couldn't take the payment for ${org.name}'s ${platform} subscription.\n\nPlease update your card in ${platform} (Settings → Billing) by ${fmtDay(locks)}. After that date the account becomes read-only and automatic reminders stop.`);
      await toPlatform(`failed:${orgId}:${after.past_due_since.slice(0, 10)}`, `Payment failed: ${org.name}`, `${org.name}'s payment failed. It locks on ${fmtDay(locks)} unless they update their card.`);
    }
    if (before && ["past_due", "unpaid"].includes(before.status) && after.status === "active") {
      await tellAdmins(store, mailer, org, `billing:recovered:${new Date().toISOString().slice(0, 10)}`, `Thanks, ${org.name} is all set`, `Your payment went through and your ${platform} account is in good standing.`);
    }
    if (event.type === "checkout.session.completed") await toPlatform(`new:${orgId}:${event.id}`, `New subscriber: ${org.name}`, `${org.name} subscribed (${after.plan_interval === "year" ? "yearly" : "monthly"}).`);
    if (event.type === "customer.subscription.deleted") await toPlatform(`cancel:${orgId}:${event.id}`, `Subscription ended: ${org.name}`, `${org.name}'s subscription has ended. Their account is now read-only.`);
    if (after.cancel_at_period_end && !(before && before.cancel_at_period_end)) await toPlatform(`cancelsoon:${orgId}:${after.current_period_end}`, `Cancelling: ${org.name}`, `${org.name} cancelled. Their access ends ${fmtDay(after.current_period_end)}.`);
  } finally { await mailer.close(); }
  return { ok: true, org: orgId, status: after.status };
}

/** Company billing state, computed the same way as the database's billing_state(). */
export function stateOf(org, b, pricing, now = Date.now()) {
  if (org.disabled) return "disabled";
  if (!b || b.comp) return "free";
  if (b.status === "active" || (b.status === "trialing" && b.stripe_subscription_id)) return "active";
  if (b.status === "trialing" && (!b.trial_ends_at || new Date(b.trial_ends_at).getTime() > now)) return "trial";
  if (["past_due", "unpaid", "incomplete"].includes(b.status) && new Date(b.past_due_since || b.updated_at).getTime() + Number(pricing.grace_days || 14) * DAY > now) return "grace";
  return "locked";
}

/** Daily: trial and grace warnings for companies, seat reconciling, and the platform admin digest. */
export async function runBilling(env, store, opts = {}) {
  const now = opts.now ? new Date(opts.now).getTime() : Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const pricing = await store.pricing();
  const platform = env.PLATFORM_NAME || "Informa";
  const grace = Number(pricing.grace_days || 14);
  const orgs = await store.orgsWithBilling();
  const mailer = await platformMailer(env, store, opts);
  const report = { warnings: [], seats: [], digest: null };
  const days = (a, b) => Math.ceil((a - b) / DAY);
  try {
    for (const org of orgs) {
      const b = org.billing, st = stateOf(org, b, pricing, now);
      if (!b || st === "disabled" || st === "free") continue;
      if (st === "trial" && !b.stripe_subscription_id) {
        const left = days(new Date(b.trial_ends_at).getTime(), now);
        const end = b.trial_ends_at.slice(0, 10);
        for (const mark of [7, 3, 1]) {
          if (left <= mark && left > (mark === 7 ? 3 : mark === 3 ? 1 : 0)) {
            if (await tellAdmins(store, mailer, org, `billing:trial:${end}:${mark}`, left <= 1 ? `Your ${platform} trial ends tomorrow` : `Your ${platform} trial ends in ${left} days`,
              `Your free trial for ${org.name} ends on ${fmtDay(b.trial_ends_at)}.\n\nTo keep using ${platform} without interruption, choose monthly or yearly in Settings → Billing. Your customers, reminders and settings stay exactly as they are.`)) report.warnings.push(`${org.name}: trial ${left}d`);
          }
        }
      }
      if (st === "locked" && b.status === "trialing" && !b.stripe_subscription_id && now - new Date(b.trial_ends_at).getTime() < 5 * DAY) {
        if (await tellAdmins(store, mailer, org, `billing:trialended:${b.trial_ends_at.slice(0, 10)}`, `Your ${platform} trial has ended`,
          `The free trial for ${org.name} has ended, so the account is read-only for now and automatic reminders are paused. Nothing has been deleted.\n\nChoose a plan in Settings → Billing to pick up right where you left off.`)) report.warnings.push(`${org.name}: trial ended`);
      }
      if (["past_due", "unpaid", "incomplete"].includes(b.status)) {
        const since = new Date(b.past_due_since || b.updated_at).getTime(), locks = since + grace * DAY, key = new Date(since).toISOString().slice(0, 10);
        const daysIn = Math.floor((now - since) / DAY), left = days(locks, now);
        if (st === "grace" && daysIn >= 7 && left > 2) {
          if (await tellAdmins(store, mailer, org, `billing:grace7:${key}`, `Reminder: payment needed for ${org.name}`,
            `We still haven't been able to take payment for ${org.name}. Please update your card in Settings → Billing by ${fmtDay(locks)} to avoid interruption.`)) report.warnings.push(`${org.name}: grace day ${daysIn}`);
        }
        if (st === "grace" && left <= 2) {
          if (await tellAdmins(store, mailer, org, `billing:grace2:${key}`, `${org.name} will be locked in ${left} day${left === 1 ? "" : "s"}`,
            `Your ${platform} account becomes read-only on ${fmtDay(locks)} unless the payment goes through. Update your card in Settings → Billing.`)) report.warnings.push(`${org.name}: locks in ${left}d`);
        }
        if (st === "locked") {
          if (await tellAdmins(store, mailer, org, `billing:locked:${key}`, `${org.name} is now read-only`,
            `We couldn't take payment for ${org.name}, so the account is read-only and automatic reminders are paused. Nothing has been deleted. Update your card in Settings → Billing to unlock it right away.`)) report.warnings.push(`${org.name}: locked`);
        }
      }
      // Keep extra-user charges in line with the team (catches anything the app missed).
      if (stripeReady(env) && b.stripe_subscription_id && ["active", "grace"].includes(st)) {
        try {
          const sub = await syncSeats(env, { billing: b, members: org.members, pricing }, opts.fetch);
          if (sub) { await store.updateBilling(org.id, billingFromSubscription(sub, b, pricing)); report.seats.push(org.name); }
        } catch (e) { report.seats.push(`${org.name}: ${e.message}`); }
      }
    }

    // Platform admin digest.
    const soon = (d, n) => d && new Date(d).getTime() >= now && new Date(d).getTime() <= now + n * DAY;
    const renewals = orgs.filter((o) => o.billing && o.billing.stripe_subscription_id && !o.billing.cancel_at_period_end && soon(o.billing.current_period_end, 7));
    const cancelling = orgs.filter((o) => o.billing && o.billing.cancel_at_period_end && soon(o.billing.current_period_end, 14));
    const trials = orgs.filter((o) => stateOf(o, o.billing, pricing, now) === "trial" && !o.billing.stripe_subscription_id && soon(o.billing.trial_ends_at, 7));
    const late = orgs.filter((o) => stateOf(o, o.billing, pricing, now) === "grace");
    const locked = orgs.filter((o) => stateOf(o, o.billing, pricing, now) === "locked");
    const mrr = orgs.reduce((sum, o) => {
      const b = o.billing; if (!b || !b.stripe_subscription_id || !["active", "grace"].includes(stateOf(o, b, pricing, now))) return sum;
      const yearly = b.plan_interval === "year";
      const monthly = yearly ? (Number(pricing.base_year) + Number(pricing.seat_year) * (b.seats || 0)) / 12 : Number(pricing.base_month) + Number(pricing.seat_month) * (b.seats || 0);
      return sum + monthly;
    }, 0);
    const line = (o, what) => `  • ${o.name}: ${what}`;
    const sections = [];
    if (renewals.length) sections.push(`Renewing in the next 7 days:\n${renewals.map((o) => line(o, `${o.billing.plan_interval === "year" ? "yearly" : "monthly"}, ${fmtDay(o.billing.current_period_end)}`)).join("\n")}`);
    if (trials.length) sections.push(`Trials ending in the next 7 days:\n${trials.map((o) => line(o, fmtDay(o.billing.trial_ends_at))).join("\n")}`);
    if (late.length) sections.push(`Payment failed (in grace period):\n${late.map((o) => line(o, `locks ${fmtDay(new Date(o.billing.past_due_since || o.billing.updated_at).getTime() + grace * DAY)}`)).join("\n")}`);
    if (cancelling.length) sections.push(`Cancelling:\n${cancelling.map((o) => line(o, `ends ${fmtDay(o.billing.current_period_end)}`)).join("\n")}`);
    if (locked.length) sections.push(`Locked (read-only):\n${locked.map((o) => line(o, o.billing && o.billing.stripe_subscription_id ? "unpaid" : "trial ended")).join("\n")}`);
    report.digest = { renewals: renewals.length, trials: trials.length, late: late.length, locked: locked.length, mrr };
    if (sections.length && !(await store.sent(`platform:digest:${today}`))) {
      const text = `${platform} daily summary for ${fmtDay(now)}\n\nMonthly recurring revenue: about ${money(mrr, pricing.currency)}\n\n${sections.join("\n\n")}\n\nDetails: Settings → Platform admin → Billing.`;
      const admins = await store.platformAdminEmails();
      let n = 0;
      for (const e of admins) { const r = await mailer.send(e, `${platform}: ${[renewals.length && `${renewals.length} renewing`, trials.length && `${trials.length} trial${trials.length > 1 ? "s" : ""} ending`, late.length && `${late.length} payment${late.length > 1 ? "s" : ""} failed`].filter(Boolean).join(", ") || "daily summary"}`, text); if (r.ok) n++; }
      await store.log({ org_id: null, dedupe: `platform:digest:${today}`, kind: "digest", channel: "email", status: n ? "sent" : "failed", detail: text.slice(0, 500) });
      report.digest.sent = n;
    }
  } finally { await mailer.close(); }
  return report;
}
