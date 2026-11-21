// Daily billing job and Stripe webhook, against a fake database and fake email.
import assert from "node:assert/strict";
import { runBilling, handleStripeWebhook, stateOf } from "../shared/billing.js";

const DAY = 86400000, NOW = Date.parse("2026-11-20T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const pricing = { currency: "cad", base_month: 1900, base_year: 19000, seat_month: 500, seat_year: 5000, included_users: 3, grace_days: 14, prices: { base_month: "pm", seat_month: "sm" } };

function makeStore(orgs) {
  const logs = [], mail = [], updates = [];
  return {
    logs, mail, updates,
    pricing: async () => pricing,
    orgsWithBilling: async () => orgs,
    org: async (id) => orgs.find((o) => o.id === id),
    billing: async (id) => (orgs.find((o) => o.id === id) || {}).billing,
    billingByCustomer: async (c) => (orgs.find((o) => o.billing && o.billing.stripe_customer_id === c) || {}).billing,
    updateBilling: async (id, patch) => { updates.push({ id, patch }); const o = orgs.find((x) => x.id === id); o.billing = { ...o.billing, ...patch }; },
    sent: async (d) => logs.some((l) => l.dedupe === d),
    log: async (r) => logs.push(r),
    orgAdminEmails: async (id) => [`admin@${id}.com`],
    platformAdminEmails: async () => ["robin@example.com"],
    platformGmail: async () => ({ address: "informa.app@gmail.com", password: "pw" }),
    eventSeen: (() => { const seen = new Set(); return async (id) => { if (seen.has(id)) return true; seen.add(id); return false; }; })(),
  };
}
// Fake Gmail: record what would be sent.
const fakeConnect = (store) => async () => {
  const enc = new TextEncoder(); let toLine = "", subject = "", buf = "";
  const replies = []; let push;
  const readable = new ReadableStream({ start(c) { push = (s) => c.enqueue(enc.encode(s)); push("220 ok\r\n"); } });
  const writable = new WritableStream({ write(chunk) {
    buf += new TextDecoder().decode(chunk);
    let i; while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (store._data) { if (line === ".") { store._data = false; store.mail.push({ to: toLine, subject }); push("250 ok\r\n"); } else if (line.startsWith("Subject: ")) subject = line.slice(9); continue; }
      if (line.startsWith("EHLO")) push("250 ok\r\n"); else if (line.startsWith("AUTH")) push("235 ok\r\n");
      else if (line.startsWith("MAIL")) push("250 ok\r\n"); else if (line.startsWith("RCPT")) { toLine = line.slice(9, -1); push("250 ok\r\n"); }
      else if (line === "DATA") { store._data = true; push("354 go\r\n"); } else if (line === "QUIT") push("221 bye\r\n"); else if (line === "RSET") push("250 ok\r\n");
    }
  } });
  return { readable, writable, close() {} };
};

const orgs = [
  { id: "trial5", name: "Five Days Left", members: 2, billing: { status: "trialing", trial_ends_at: iso(NOW + 5 * DAY) } },
  { id: "trial30", name: "Brand New", members: 1, billing: { status: "trialing", trial_ends_at: iso(NOW + 29 * DAY) } },
  { id: "trialover", name: "Trial Over", members: 1, billing: { status: "trialing", trial_ends_at: iso(NOW - 1 * DAY) } },
  { id: "late8", name: "Late Payer", members: 3, billing: { status: "past_due", past_due_since: iso(NOW - 8 * DAY), stripe_subscription_id: "sub_l", plan_interval: "month" } },
  { id: "late13", name: "Almost Locked", members: 3, billing: { status: "past_due", past_due_since: iso(NOW - 13 * DAY), stripe_subscription_id: "sub_a", plan_interval: "month" } },
  { id: "paid", name: "Happy Customer", members: 5, billing: { status: "active", stripe_subscription_id: "sub_p", plan_interval: "year", seats: 2, current_period_end: iso(NOW + 4 * DAY) } },
  { id: "free", name: "Free Friend", members: 9, billing: { status: "trialing", comp: true, trial_ends_at: iso(NOW - 99 * DAY) } },
  { id: "off", name: "Switched Off", disabled: true, members: 1, billing: { status: "trialing", trial_ends_at: iso(NOW + 2 * DAY) } },
];
assert.deepEqual(orgs.map((o) => stateOf(o, o.billing, pricing, NOW)), ["trial", "trial", "locked", "grace", "grace", "active", "free", "disabled"]);

const store = makeStore(orgs);
const r1 = await runBilling({ PLATFORM_NAME: "Informa" }, store, { now: NOW, connect: fakeConnect(store) });
const subjects = store.mail.map((m) => `${m.to} | ${m.subject}`);
assert.ok(subjects.includes("admin@trial5.com | Your Informa trial ends in 5 days"));
assert.ok(subjects.includes("admin@trialover.com | Your Informa trial has ended"));
assert.ok(subjects.includes("admin@late8.com | Reminder: payment needed for Late Payer"));
assert.ok(subjects.includes("admin@late13.com | Almost Locked will be locked in 1 day"));
assert.ok(!subjects.some((s) => /trial30|free|off|paid/.test(s.split(" | ")[0])), "nobody else is bothered");
const digest = store.mail.find((m) => m.to === "robin@example.com");
assert.ok(digest, "platform admin gets a daily summary"); assert.match(digest.subject, /1 renewing.*1 trial ending.*2 payments failed/);
const digestLog = store.logs.find((l) => l.dedupe.startsWith("platform:digest:")).detail;
assert.match(digestLog, /Happy Customer: yearly/); assert.match(digestLog, /Five Days Left/); assert.match(digestLog, /Trial Over: trial ended/);
assert.match(digestLog, /Monthly recurring revenue: about \$62\.17/, "($190 + 2 × $50)/12 + 2 × $19");

// Run again the same day: nothing repeats.
const before = store.mail.length;
await runBilling({ PLATFORM_NAME: "Informa" }, store, { now: NOW + 3600000, connect: fakeConnect(store) });
assert.equal(store.mail.length, before, "warnings and digest are sent once");

// Webhook: payment failure on a healthy account starts grace and tells both sides.
const secret = "whsec_x";
async function signed(evt) {
  const body = JSON.stringify(evt), t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [body, `t=${t},v1=${sig}`];
}
orgs.find((o) => o.id === "paid").billing.stripe_customer_id = "cus_paid";
const sub = (status) => ({ id: "sub_p", customer: "cus_paid", status, metadata: { org_id: "paid" }, current_period_end: Math.floor((NOW + 4 * DAY) / 1000), cancel_at_period_end: false,
  items: { data: [{ id: "si_b", quantity: 1, price: { id: "py", recurring: { interval: "year" }, metadata: { kind: "base" } } }, { id: "si_s", quantity: 2, price: { id: "sy", recurring: { interval: "year" }, metadata: { kind: "seat" } } }] } });
store.mail.length = 0;
const env = { PLATFORM_NAME: "Informa", STRIPE_WEBHOOK_SECRET: secret };
let [body, sig] = await signed({ id: "evt_1", type: "customer.subscription.updated", data: { object: sub("past_due") } });
const w1 = await handleStripeWebhook(env, store, body, sig, { connect: fakeConnect(store) });
assert.equal(w1.status, "past_due");
assert.ok(orgs.find((o) => o.id === "paid").billing.past_due_since, "grace period started");
assert.ok(store.mail.some((m) => m.to === "admin@paid.com" && m.subject === "Payment failed for Happy Customer"));
assert.ok(store.mail.some((m) => m.to === "robin@example.com" && m.subject === "Payment failed: Happy Customer"));
assert.deepEqual(await handleStripeWebhook(env, store, body, sig, { connect: fakeConnect(store) }), { ok: true, duplicate: true }, "Stripe retries are ignored");
[body, sig] = await signed({ id: "evt_2", type: "customer.subscription.updated", data: { object: sub("active") } });
await handleStripeWebhook(env, store, body, sig, { connect: fakeConnect(store) });
assert.equal(orgs.find((o) => o.id === "paid").billing.past_due_since, null, "paid again: grace cleared");
assert.ok(store.mail.some((m) => m.subject === "Thanks, Happy Customer is all set"));
await assert.rejects(handleStripeWebhook(env, store, body, sig.replace(/v1=./, "v1=0"), {}), /signature/);
console.log("billing tests passed");
