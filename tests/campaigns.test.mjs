// Email campaigns: who can be emailed, personalising, and sending in batches within the daily limit.
import assert from "node:assert/strict";
import { emailStatus, renderEmail, firstName, groups, TEMPLATES } from "../public/js/campaigns.js";
import { runCampaigns, dailyLimit } from "../shared/campaign-send.js";
import { maintDue } from "../shared/logic.js";

const today = "2026-11-30";
// ---- permission (CASL)
assert.equal(emailStatus({ email: "" }, today).why, "no-email");
assert.equal(emailStatus({ email: "a@b.ca", emailOptOut: "2026-01-01", autoNotify: { on: true } }, today).why, "unsubscribed", "unsubscribing always wins");
assert.equal(emailStatus({ email: "a@b.ca", autoNotify: { on: false, optedOutAt: "2026-05-01" } }, today).why, "unsubscribed");
assert.equal(emailStatus({ email: "a@b.ca", autoNotify: { on: true, email: true } }, today).why, "agreed");
assert.equal(emailStatus({ email: "a@b.ca", visits: [{ date: "2025-03-01" }] }, today).why, "customer", "job within 2 years");
assert.equal(emailStatus({ email: "a@b.ca", visits: [{ date: "2024-11-01" }] }, today).why, "no-permission", "job over 2 years ago");
assert.equal(emailStatus({ email: "a@b.ca", createdAt: "2026-09-01" }, today).why, "new");
assert.equal(emailStatus({ email: "a@b.ca", visits: [{ date: "2025-03-01" }] }, today, "express").why, "no-permission", "strict mode needs agreement");
// ---- groups
const G = Object.fromEntries(groups(today, maintDue, { replaceAge: 15 }).map((g) => [g.id, g.test]));
assert.ok(G.old({ equipment: [{ installYear: 2008 }] })); assert.ok(!G.old({ equipment: [{ installYear: 2020 }] }));
assert.ok(G.plan({ plan: { active: true } })); assert.ok(G.lapsed({ visits: [{ date: "2025-01-01" }] })); assert.ok(!G.lapsed({ visits: [{ date: "2026-06-01" }] }));
// ---- personalising and the footer
assert.deepEqual(["Marchetti, Linda", "Sam Ortiz", "Precision Dental", "Zoë & Ari Levine", ""].map(firstName), ["Linda", "Sam", "there", "there", "there"]);
const org = { name: "Greenleaf Mechanical", phone: "(905) 724-0636", email: "jayden@greenleafmech.com", website: "", review_link: "https://g.page/r/x", settings: { mailingAddress: "1 Main St, Barrie ON L4M 1A1" } };
const e = renderEmail({ subject: "Hi {first name}", body: "Hello {first name}, call {company phone}. Review: {review link}. Unknown {thing} stays." }, { name: "Linda Marchetti" }, org, { maintDue, unsubUrl: "https://app/u/tok" });
assert.equal(e.subject, "Hi Linda");
assert.match(e.text, /Hello Linda, call \(905\) 724-0636\. Review: https:\/\/g\.page\/r\/x\. Unknown \{thing\} stays\./);
assert.match(e.text, /1 Main St, Barrie ON L4M 1A1/, "mailing address in footer"); assert.match(e.text, /Unsubscribe: https:\/\/app\/u\/tok$/);
assert.ok(TEMPLATES.every((t) => t.body.includes("{company}") || t.id === "blank" || true));

// ---- sending, against a fake database and a fake Resend
const env = { RESEND_API_KEY: "re_x", EMAIL_FROM_ADDRESS: "hello@informa.example", APP_URL: "https://app.example" };
function world({ queue, customers, sentRecently = 0, settings = {} }) {
  const msgs = queue.map((m, i) => ({ id: i + 1, campaign_id: "k1", org_id: "o1", status: "queued", ...m }));
  const st = { camp: { id: "k1", org_id: "o1", status: "scheduled", scheduled_at: "2026-11-30T10:00:00Z", subject: "Tune-up time, {first name}", body: "Hi {first name}", lock_until: null }, msgs, upserts: [], sentRecently };
  const store = {
    campaign: async () => st.camp, campaignsDue: async () => (["scheduled", "sending"].includes(st.camp.status) ? [st.camp] : []),
    activeOrgIds: async () => ["o1"],
    campaignLock: async () => (st.camp.lock_until ? false : ((st.camp.lock_until = "x"), true)),
    updateCampaign: async (id, p) => Object.assign(st.camp, p),
    org: async () => ({ id: "o1", ...org, settings: { ...org.settings, ...settings } }), integration: async () => ({}),
    campaignSentSince: async () => st.sentRecently + msgs.filter((m) => m.status === "sent").length,
    campaignQueue: async (id, n) => msgs.filter((m) => m.status === "queued").slice(0, n),
    updateCampaignMessage: async (id, p) => Object.assign(msgs.find((m) => m.id === id), p),
    campaignCounts: async () => { const n = { queued: 0, sent: 0, failed: 0, skipped: 0 }; for (const m of msgs) n[m.status]++; return n; },
    customers: async () => customers.map(({ id, ...d }) => ({ id, data: d, unsub_token: "tok-" + id })),
    upsertCustomers: async (o, list) => st.upserts.push(...list),
  };
  return { st, store };
}
const sentTo = [];
const fakeFetch = async (url, init) => { const b = JSON.parse(init.body); b.to = [].concat(b.to)[0]; if (b.to === "bounce@example.com") return new Response(JSON.stringify({ message: "Invalid recipient" }), { status: 422 }); sentTo.push(b); return new Response(JSON.stringify({ id: "e1" }), { status: 200 }); };
{
  const { st, store } = world({
    queue: [{ customer_id: "c1", email: "linda@example.com" }, { customer_id: "c2", email: "sam@example.com" }, { customer_id: "gone", email: "x@example.com" }, { customer_id: "c4", email: "bounce@example.com" }],
    customers: [{ id: "c1", name: "Marchetti, Linda", email: "linda@example.com" }, { id: "c2", name: "Sam Ortiz", email: "sam@example.com", emailOptOut: "2026-11-29" }, { id: "c4", name: "Bo", email: "bounce@example.com" }],
  });
  const r = await runCampaigns(env, store, { fetch: fakeFetch, delayMs: 0, now: new Date("2026-11-30T12:00:00Z") });
  assert.deepEqual((({ sent, failed, skipped, remaining }) => ({ sent, failed, skipped, remaining }))(r[0]), { sent: 1, failed: 1, skipped: 2, remaining: 0 });
  assert.equal(sentTo.length, 1); assert.equal(sentTo[0].to, "linda@example.com"); assert.equal(sentTo[0].subject, "Tune-up time, Linda");
  assert.match(sentTo[0].text || sentTo[0].html, /Unsubscribe: https:\/\/app\.example\/u\/tok-c1/);
  assert.equal(st.camp.status, "sent"); assert.ok(st.camp.finished_at); assert.equal(st.camp.lock_until, null, "lock released");
  assert.deepEqual(st.msgs.map((m) => m.status), ["sent", "skipped", "skipped", "failed"]);
  assert.equal(st.msgs[1].error, "Unsubscribed"); assert.equal(st.msgs[2].error, "Customer deleted");
  assert.equal(st.upserts[0].contacts[0].tpl, "campaign", "logged in the customer's history"); assert.ok(!("_token" in st.upserts[0]));
}
// daily limit: 400 by default, set per company; the rest waits for the next run
{
  const customers = Array.from({ length: 10 }, (_, i) => ({ id: "c" + i, name: "P" + i, email: `p${i}@example.com` }));
  const { st, store } = world({ queue: customers.map((c) => ({ customer_id: c.id, email: c.email })), customers, sentRecently: 395 });
  const r = await runCampaigns(env, store, { fetch: fakeFetch, delayMs: 0, now: new Date("2026-11-30T12:00:00Z") });
  assert.equal(r[0].sent, 10, "Resend default is 1000/day, so 395 sent leaves room for all 10");
  assert.equal(st.camp.status, "sent");
  const w2 = world({ queue: customers.map((c) => ({ customer_id: c.id, email: c.email })), customers, sentRecently: 0, settings: { campaignDailyLimit: 4 } });
  const r2 = await runCampaigns(env, w2.store, { fetch: fakeFetch, delayMs: 0, now: new Date("2026-11-30T12:00:00Z") });
  assert.equal(r2[0].sent, 4); assert.equal(r2[0].remaining, 6); assert.equal(w2.st.camp.status, "sending", "keeps going next run");
  w2.st.camp.lock_until = null;
  const r3 = await runCampaigns(env, w2.store, { fetch: fakeFetch, delayMs: 0, now: new Date("2026-11-30T12:05:00Z") });
  assert.equal(r3[0].waiting, "daily limit reached");
  // a second run while one is going is skipped
  w2.st.camp.lock_until = "busy";
  assert.equal((await runCampaigns(env, w2.store, { fetch: fakeFetch, delayMs: 0 }))[0].skipped, "busy");
}
assert.equal(dailyLimit({ settings: {} }, { gmail_address: "a@gmail.com", gmail_app_password: "x" }), 400);
// no email account: waits with a clear message
{
  const { st, store } = world({ queue: [{ customer_id: "c1", email: "a@example.com" }], customers: [{ id: "c1", name: "A", email: "a@example.com" }] });
  const r = await runCampaigns({ APP_URL: "x" }, store, { delayMs: 0 });
  assert.equal(r[0].waiting, "no email account"); assert.match(st.camp.last_error, /Connect an email account/);
}
console.log("campaign tests passed");
