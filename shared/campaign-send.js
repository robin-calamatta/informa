// Sends email campaigns, a batch at a time, from the reminder service.
// - One email per customer, personalised, with the company's details and an unsubscribe link.
// - Re-checks each customer just before sending: unsubscribed or deleted customers are skipped.
// - Stays under the company's daily limit (Gmail allows about 500 a day; we default to 400).
// - One Gmail sign-in per batch, a short pause between emails, and a lock so two runs never send the same email.
import { renderEmail, emailStatus } from "../public/js/campaigns.js";
import { maintDue, todayIn } from "./logic.js";
import { gmailReady, gmailSender, deliverEmail, channels, orgSettings } from "./notify.js";

export const DEFAULT_DAILY_LIMIT = { gmail: 400, resend: 1000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function dailyLimit(org, integ) {
  const set = Number(org.settings && org.settings.campaignDailyLimit);
  if (set > 0) return set;
  return gmailReady(integ) ? DEFAULT_DAILY_LIMIT.gmail : DEFAULT_DAILY_LIMIT.resend;
}

/** Sends the next batch of every campaign that's due (or just one campaign, for an immediate start). */
export async function runCampaigns(env, store, opts = {}) {
  const now = opts.now || new Date();
  const maxPerRun = opts.maxPerRun || 150, delayMs = opts.delayMs ?? 1000;
  const due = opts.only ? [await store.campaign(opts.only)].filter((c) => c && ["scheduled", "sending"].includes(c.status) && new Date(c.scheduled_at) <= now)
    : await store.campaignsDue(now.toISOString());
  const active = new Set(await store.activeOrgIds());
  const report = [];
  for (const camp of due) {
    if (!active.has(camp.org_id)) { report.push({ id: camp.id, paused: "company locked or turned off" }); continue; }
    if (!(await store.campaignLock(camp.id, now))) { report.push({ id: camp.id, skipped: "busy" }); continue; }
    try { report.push({ id: camp.id, ...(await sendBatch(env, store, camp, { ...opts, now, maxPerRun, delayMs })) }); }
    finally { await store.updateCampaign(camp.id, { lock_until: null }); }
  }
  return report;
}

async function sendBatch(env, store, camp, opts) {
  const [org, integ] = await Promise.all([store.org(camp.org_id), store.integration(camp.org_id)]);
  const it = integ || {};
  if (!gmailReady(it) && !channels(env).email) {
    await store.updateCampaign(camp.id, { last_error: "Connect an email account in Settings → Reminders to send this campaign." });
    return { waiting: "no email account" };
  }
  const limit = dailyLimit(org, it);
  const sentLast24h = await store.campaignSentSince(camp.org_id, new Date(opts.now.getTime() - 86400000).toISOString());
  const room = Math.max(0, Math.min(opts.maxPerRun, limit - sentLast24h));
  if (!room) { await store.updateCampaign(camp.id, { status: "sending", last_error: null }); return { waiting: "daily limit reached" }; }
  const queue = await store.campaignQueue(camp.id, room);
  if (camp.status === "scheduled") await store.updateCampaign(camp.id, { status: "sending", started_at: opts.now.toISOString() });

  const rows = await store.customers(camp.org_id);
  const byId = new Map(rows.map((r) => [r.id, { ...(r.data || {}), id: r.id, _token: r.unsub_token }]));
  const appUrl = String(env.APP_URL || "").replace(/\/$/, "");
  const s = orgSettings(org), today = todayIn((org.settings && org.settings.timezone) || "America/Toronto");
  const gmail = gmailReady(it) && opts.connect ? gmailSender(it, opts.connect) : null;
  const touched = new Map();
  let sent = 0, failed = 0, skipped = 0, stopped = "";
  try {
    for (const m of queue) {
      const c = byId.get(m.customer_id);
      const st = c ? emailStatus(c, today, "implied") : { ok: false, why: "deleted" };
      // Only skip for reasons that are about the customer saying no or disappearing; permission was checked when it was created.
      if (!c || st.why === "unsubscribed" || st.why === "no-email") {
        await store.updateCampaignMessage(m.id, { status: "skipped", error: !c ? "Customer deleted" : st.why === "unsubscribed" ? "Unsubscribed" : "No email address" });
        skipped++; continue;
      }
      const to = String(c.email).trim().toLowerCase() || m.email;
      const unsubUrl = appUrl && c._token ? `${appUrl}/u/${c._token}` : "";
      const msg = renderEmail({ subject: camp.subject, body: camp.body }, c, org, { maintDue, unsubUrl });
      const r = await deliverEmail(env, it, to, { subject: msg.subject, text: msg.text, lines: msg.text.split("\n"), sign: "" }, s, gmail ? "" : unsubUrl, { connect: opts.connect, gmail, fetch: opts.fetch });
      if (r && r.ok) {
        await store.updateCampaignMessage(m.id, { status: "sent", sent_at: new Date().toISOString(), email: to, error: null });
        sent++;
        const n = touched.get(c.id) || c;
        (n.contacts = n.contacts || []).push({ date: today, tpl: "campaign", channel: "email", campaign: camp.id, subject: msg.subject.slice(0, 80) });
        if (n.contacts.length > 50) n.contacts = n.contacts.slice(-50);
        n.lastContact = today; touched.set(c.id, n);
      } else {
        const detail = String((r && (r.detail || r.error)) || "Not sent").slice(0, 200);
        // Couldn't sign in or connect: stop this run and leave the rest queued for the next one.
        if (/auth|login|password|credentials|connect|timed out|socket|535|534/i.test(detail) && !sent && !failed) { stopped = detail; break; }
        await store.updateCampaignMessage(m.id, { status: "failed", error: detail });
        failed++;
      }
      if (opts.delayMs) await sleep(opts.delayMs);
    }
  } finally { if (gmail && gmail.close) await gmail.close().catch(() => {}); }
  if (touched.size) await store.upsertCustomers(camp.org_id, [...touched.values()].map(({ _token, ...c }) => c)).catch(() => {});

  const counts = await store.campaignCounts(camp.id);
  const done = counts.queued === 0;
  await store.updateCampaign(camp.id, {
    sent: counts.sent, failed: counts.failed, skipped: counts.skipped,
    last_error: stopped ? `Couldn't send: ${stopped}. We'll keep trying; check the email account in Settings → Reminders.` : null,
    ...(done ? { status: "sent", finished_at: new Date().toISOString() } : {}),
  });
  return { sent, failed, skipped, stopped: stopped || undefined, remaining: counts.queued, limit, sentLast24h };
}

/** A test copy to the person writing the campaign, filled in with one real customer's details. */
export async function sendCampaignTest(env, store, { orgId, to, subject, body, customerId, connect }) {
  const [org, integ] = await Promise.all([store.org(orgId), store.integration(orgId)]);
  const rows = await store.customers(orgId);
  const row = rows.find((r) => r.id === customerId) || rows[0];
  const c = row ? { ...(row.data || {}), id: row.id } : { name: "Sample Customer" };
  const appUrl = String(env.APP_URL || "").replace(/\/$/, "");
  const msg = renderEmail({ subject: `[Test] ${subject}`, body }, c, org, { maintDue, unsubUrl: `${appUrl}/u/test` });
  return deliverEmail(env, integ || {}, to, { subject: msg.subject, text: msg.text, lines: msg.text.split("\n"), sign: "" }, orgSettings(org), "", { connect });
}
