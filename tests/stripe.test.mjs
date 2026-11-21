import assert from "node:assert/strict";
import { formEncode, verifyWebhook, billingFromSubscription, extraSeats, syncSeats, createCheckout, switchInterval, ensurePrices } from "../shared/stripe.js";

// Form encoding
assert.equal(decodeURIComponent(formEncode({ items: [{ id: "si_1", quantity: 2 }], metadata: { org_id: "o1" }, a: true })), "items[0][id]=si_1&items[0][quantity]=2&metadata[org_id]=o1&a=true");
assert.equal(decodeURIComponent(formEncode({ expand: ["items.data.price"] })), "expand[0]=items.data.price");

// Webhook signatures (same algorithm as Stripe's libraries)
const secret = "whsec_test123", body = JSON.stringify({ id: "evt_1", type: "invoice.paid" }), t = 1790000000;
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
assert.equal((await verifyWebhook(body, `t=${t},v1=bad,v1=${sig}`, secret, 300, t + 10)).id, "evt_1");
await assert.rejects(verifyWebhook(body, `t=${t},v1=${sig}`, "whsec_other", 300, t), /doesn't match/);
await assert.rejects(verifyWebhook(body, `t=${t},v1=${sig}`, secret, 300, t + 1000), /too old/);
await assert.rejects(verifyWebhook(body.replace("paid", "PAID"), `t=${t},v1=${sig}`, secret, 300, t), /doesn't match/);

// Seats: 3 included
const pricing = { included_users: 3, prices: { base_month: "pm", base_year: "py", seat_month: "sm", seat_year: "sy" } };
assert.equal(extraSeats(2, pricing), 0); assert.equal(extraSeats(5, pricing), 2);

// Subscription → billing row
const now = new Date("2026-11-20T12:00:00Z");
const sub = (status, extra = {}) => ({ id: "sub_1", customer: "cus_1", status, current_period_end: 1795000000, cancel_at_period_end: false,
  items: { data: [{ id: "si_b", quantity: 1, price: { id: "pm", recurring: { interval: "month" }, metadata: { kind: "base" } } },
                  { id: "si_s", quantity: 2, price: { id: "sm", recurring: { interval: "month" }, metadata: { kind: "seat" } } }] }, ...extra });
let b = billingFromSubscription(sub("active"), {}, pricing, now);
assert.deepEqual([b.status, b.plan_interval, b.seats, b.stripe_subscription_id, b.past_due_since], ["active", "month", 2, "sub_1", null]);
b = billingFromSubscription(sub("past_due"), {}, pricing, now);
assert.equal(b.past_due_since, now.toISOString(), "grace starts when payment fails");
b = billingFromSubscription(sub("past_due"), { past_due_since: "2026-11-10T00:00:00Z" }, pricing, now);
assert.equal(b.past_due_since, "2026-11-10T00:00:00Z", "grace doesn't restart on later updates");
b = billingFromSubscription(sub("canceled"), {}, pricing, now);
assert.deepEqual([b.status, b.stripe_subscription_id], ["canceled", null]);

// Fake Stripe API
function fakeStripe(state) {
  const calls = [];
  const f = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.replace("/v1", ""), body = Object.fromEntries(new URLSearchParams(init.body || ""));
    calls.push({ method: init.method, path, body, query: Object.fromEntries(u.searchParams) });
    let out = {};
    if (path === "/customers") out = { id: "cus_new" };
    else if (path === "/checkout/sessions") out = { url: "https://checkout.stripe.com/c/pay/cs_1" };
    else if (path.startsWith("/subscriptions/") && init.method === "GET") out = state.sub;
    else if (path.startsWith("/subscriptions/")) out = { ...state.sub, updated: true };
    else if (path === "/products") out = { id: "prod_1" };
    else if (path === "/prices" && init.method === "GET") out = { data: [] };
    else if (path === "/prices") out = { id: "price_" + body.lookup_key };
    return new Response(JSON.stringify(out), { status: 200 });
  };
  return { f, calls };
}
const env = { STRIPE_SECRET_KEY: "sk_test_x" };

// Checkout: keeps remaining trial, includes extra users
let fs = fakeStripe({});
const future = new Date(Date.now() + 20 * 86400000).toISOString();
const co = await createCheckout(env, { org: { id: "o1", name: "Greenleaf" }, billing: { trial_ends_at: future }, interval: "year", members: 5, pricing, adminEmail: "j@g.com", returnUrl: "https://app.x" }, fs.f);
assert.equal(co.url, "https://checkout.stripe.com/c/pay/cs_1");
const cs = fs.calls.find((c) => c.path === "/checkout/sessions").body;
assert.equal(cs["line_items[0][price]"], "py"); assert.equal(cs["line_items[1][price]"], "sy"); assert.equal(cs["line_items[1][quantity]"], "2");
assert.ok(Number(cs["subscription_data[trial_end]"]) > Date.now() / 1000, "unused trial days carry over");
assert.equal(cs["subscription_data[metadata][org_id]"], "o1"); assert.equal(cs.allow_promotion_codes, "true");
assert.equal(fs.calls[0].body["metadata[org_id]"], "o1");

// Seats: adding a 4th user adds the extra-user line; dropping to 3 removes it
fs = fakeStripe({ sub: { ...sub("active"), items: { data: [sub("active").items.data[0]] } } });
await syncSeats(env, { billing: { stripe_subscription_id: "sub_1" }, members: 4, pricing }, fs.f);
let upd = fs.calls.find((c) => c.method === "POST").body;
assert.equal(upd["items[0][price]"], "sm"); assert.equal(upd["items[0][quantity]"], "1");
fs = fakeStripe({ sub: sub("active") });
await syncSeats(env, { billing: { stripe_subscription_id: "sub_1" }, members: 3, pricing }, fs.f);
upd = fs.calls.find((c) => c.method === "POST").body;
assert.equal(upd["items[0][id]"], "si_s"); assert.equal(upd["items[0][deleted]"], "true");
fs = fakeStripe({ sub: sub("active") });
assert.equal(await syncSeats(env, { billing: { stripe_subscription_id: "sub_1" }, members: 5, pricing }, fs.f), null, "no change, no call");

// Monthly → yearly swaps both prices
fs = fakeStripe({ sub: sub("active") });
await switchInterval(env, { billing: { stripe_subscription_id: "sub_1" }, interval: "year", pricing }, fs.f);
upd = fs.calls.find((c) => c.method === "POST").body;
assert.deepEqual([upd["items[0][id]"], upd["items[0][price]"], upd["items[1][id]"], upd["items[1][price]"]], ["si_b", "py", "si_s", "sy"]);

// Prices: created once with metadata, reused next time
fs = fakeStripe({});
const pr = await ensurePrices(env, { currency: "cad", base_month: 1900, base_year: 19000, seat_month: 500, seat_year: 5000, prices: {} }, fs.f);
assert.equal(pr.prices.base_month, "price_informa_base_month_cad_1900");
assert.equal(fs.calls.filter((c) => c.path === "/prices" && c.method === "POST").length, 4);
assert.equal(fs.calls.find((c) => c.path === "/prices" && c.method === "POST").body["metadata[kind]"], "base");
fs = fakeStripe({});
await ensurePrices(env, pr, fs.f);
assert.equal(fs.calls.length, 0, "unchanged prices aren't recreated");
console.log("stripe tests passed");

// API 2025-03-31.basil: period end lives on the subscription items, invoices point to the subscription via parent.
{
  const { invoiceSub } = await import("../shared/billing.js");
  const basil = sub("active", { current_period_end: undefined });
  basil.items.data.forEach((i) => (i.current_period_end = 1795000000));
  assert.equal(billingFromSubscription(basil, {}, pricing, now).current_period_end, new Date(1795000000 * 1000).toISOString(), "period end read from items");
  assert.deepEqual(invoiceSub({ parent: { type: "subscription_details", subscription_details: { subscription: "sub_9", metadata: { org_id: "o1" } } } }), { id: "sub_9", metadata: { org_id: "o1" } });
  assert.deepEqual(invoiceSub({ subscription: "sub_old", subscription_details: { metadata: {} } }), { id: "sub_old", metadata: {} });
  assert.equal(invoiceSub({}).id, null);
  console.log("basil api shape ok");
}
