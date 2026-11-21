// Stripe billing: checkout, customer portal, switching monthly/yearly, extra-user seats, webhooks.
// Uses Stripe's REST API directly (no SDK) so it runs on Cloudflare Workers.

export const STRIPE_API_VERSION = "2025-03-31.basil";  // basil or newer is required for Stripe Managed Payments
const te = new TextEncoder();

/** Stripe wants form encoding with bracketed keys: items[0][price]=… */
export function formEncode(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? formEncode(x, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(x)}`)));
    else if (typeof v === "object") formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out.join("&");
}

export async function stripe(env, method, path, params, fetchImpl = fetch) {
  const url = `https://api.stripe.com/v1${path}${method === "GET" && params ? "?" + formEncode(params) : ""}`;
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Stripe-Version": STRIPE_API_VERSION, ...(method !== "GET" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: method !== "GET" && params ? formEncode(params) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe: ${(data.error && data.error.message) || res.status}`);
  return data;
}
export const stripeReady = (env) => !!env.STRIPE_SECRET_KEY;

/** Checks the Stripe-Signature header (HMAC-SHA256 of "timestamp.body"). Returns the event or throws. */
export async function verifyWebhook(rawBody, header, secret, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = Object.fromEntries(String(header || "").split(",").map((p) => p.trim().split("=")).filter((x) => x.length === 2).map(([k, v]) => [k, v]));
  const sigs = String(header || "").split(",").map((p) => p.trim()).filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length) throw new Error("Missing Stripe signature");
  if (Math.abs(nowSec - t) > toleranceSec) throw new Error("Stripe signature is too old");
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(`${t}.${rawBody}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const same = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
  if (!sigs.some((s) => same(s, hex))) throw new Error("Stripe signature doesn't match");
  return JSON.parse(rawBody);
}

/** Extra users beyond what the base price includes. */
export const extraSeats = (members, pricing) => Math.max(0, Number(members || 0) - Number(pricing.included_users ?? 3));
const iso = (unix) => (unix ? new Date(unix * 1000).toISOString() : null);

/** Which subscription item is the base price and which is extra users (marked in each price's metadata). */
export function splitItems(sub, pricing = {}) {
  const items = (sub.items && sub.items.data) || [];
  const p = pricing.prices || {};
  const kindOf = (it) => (it.price && it.price.metadata && it.price.metadata.kind) || (it.price && [p.seat_month, p.seat_year].includes(it.price.id) ? "seat" : "base");
  return { base: items.find((it) => kindOf(it) === "base") || items[0] || null, seat: items.find((it) => kindOf(it) === "seat") || null };
}

/** The billing row fields that follow from a Stripe subscription. */
export function billingFromSubscription(sub, existing = {}, pricing = {}, now = new Date()) {
  const { base, seat } = splitItems(sub, pricing);
  const ended = ["canceled", "incomplete_expired"].includes(sub.status);
  const late = ["past_due", "unpaid"].includes(sub.status);
  return {
    stripe_customer_id: typeof sub.customer === "string" ? sub.customer : sub.customer && sub.customer.id,
    stripe_subscription_id: ended ? null : sub.id,
    status: ended ? "canceled" : sub.status,
    plan_interval: base && base.price && base.price.recurring ? base.price.recurring.interval : existing.plan_interval || null,
    current_period_end: iso(sub.current_period_end || (base && base.current_period_end)) || existing.current_period_end || null,
    cancel_at_period_end: !!sub.cancel_at_period_end,
    trial_ends_at: sub.trial_end ? iso(sub.trial_end) : existing.trial_ends_at || null,
    seats: seat ? Number(seat.quantity) || 0 : 0,
    past_due_since: late ? existing.past_due_since || now.toISOString() : null,
    updated_at: now.toISOString(),
  };
}

const priceFor = (pricing, kind, interval) => (pricing.prices || {})[`${kind}_${interval}`];

/** Stripe Checkout for a company starting (or restarting) its subscription. Returns the checkout URL. */
export async function createCheckout(env, { org, billing, interval, members, pricing, adminEmail, returnUrl }, fetchImpl = fetch) {
  if (!["month", "year"].includes(interval)) throw new Error("Choose monthly or yearly");
  const base = priceFor(pricing, "base", interval), seatPrice = priceFor(pricing, "seat", interval);
  if (!base) throw new Error("Billing isn't set up yet. Ask the platform admin.");
  let customer = billing.stripe_customer_id;
  if (!customer) {
    const c = await stripe(env, "POST", "/customers", { name: org.name, email: adminEmail || undefined, metadata: { org_id: org.id } }, fetchImpl);
    customer = c.id;
  }
  const extra = extraSeats(members, pricing);
  const line_items = [{ price: base, quantity: 1 }];
  if (extra > 0 && seatPrice) line_items.push({ price: seatPrice, quantity: extra });
  const trialEnd = billing.trial_ends_at ? Math.floor(new Date(billing.trial_ends_at).getTime() / 1000) : 0;
  const keepTrial = trialEnd > Math.floor(Date.now() / 1000) + 48 * 3600; // Stripe needs at least 48 hours
  const session = await stripe(env, "POST", "/checkout/sessions", {
    mode: "subscription", customer, client_reference_id: org.id, line_items, allow_promotion_codes: "true",
    billing_address_collection: "auto", customer_update: { address: "auto", name: "auto" },
    metadata: { org_id: org.id },
    subscription_data: { metadata: { org_id: org.id }, ...(keepTrial ? { trial_end: trialEnd } : {}) },
    success_url: `${returnUrl}/?billing=done#settings/billing`, cancel_url: `${returnUrl}/#settings/billing`,
  }, fetchImpl);
  return { url: session.url, customer };
}

export async function createPortal(env, { billing, pricing, returnUrl }, fetchImpl = fetch) {
  if (!billing.stripe_customer_id) throw new Error("There's no billing account yet. Choose a plan first.");
  const s = await stripe(env, "POST", "/billing_portal/sessions", {
    customer: billing.stripe_customer_id, return_url: `${returnUrl}/#settings/billing`, configuration: pricing.portal_config || undefined,
  }, fetchImpl);
  return { url: s.url };
}

export async function getSubscription(env, id, fetchImpl = fetch) {
  return stripe(env, "GET", `/subscriptions/${id}`, { expand: ["items.data.price"] }, fetchImpl);
}

/** Monthly ↔ yearly: swaps both items to the other interval's prices. */
export async function switchInterval(env, { billing, interval, pricing }, fetchImpl = fetch) {
  if (!billing.stripe_subscription_id) throw new Error("No active subscription to change.");
  const sub = await getSubscription(env, billing.stripe_subscription_id, fetchImpl);
  const { base, seat } = splitItems(sub, pricing);
  const items = [{ id: base.id, price: priceFor(pricing, "base", interval) }];
  if (seat) items.push({ id: seat.id, price: priceFor(pricing, "seat", interval), quantity: seat.quantity });
  return stripe(env, "POST", `/subscriptions/${sub.id}`, { items, proration_behavior: "create_prorations", expand: ["items.data.price"] }, fetchImpl);
}

/** Keeps the extra-user quantity in line with the team size. Returns the updated subscription, or null if nothing changed. */
export async function syncSeats(env, { billing, members, pricing }, fetchImpl = fetch) {
  if (!billing.stripe_subscription_id) return null;
  const sub = await getSubscription(env, billing.stripe_subscription_id, fetchImpl);
  if (["canceled", "incomplete_expired"].includes(sub.status)) return null;
  const { base, seat } = splitItems(sub, pricing);
  const want = extraSeats(members, pricing), have = seat ? Number(seat.quantity) || 0 : 0;
  if (want === have) return null;
  const interval = base && base.price && base.price.recurring ? base.price.recurring.interval : "month";
  let items;
  if (want === 0) items = [{ id: seat.id, deleted: "true" }];
  else if (seat) items = [{ id: seat.id, quantity: want }];
  else items = [{ price: priceFor(pricing, "seat", interval), quantity: want }];
  return stripe(env, "POST", `/subscriptions/${sub.id}`, { items, proration_behavior: "create_prorations", expand: ["items.data.price"] }, fetchImpl);
}

/** Creates the product and the four prices (or new prices when amounts change). Price amounts are in cents. */
export async function ensurePrices(env, pricing, fetchImpl = fetch) {
  const cur = String(pricing.currency || "cad").toLowerCase();
  const prices = { ...(pricing.prices || {}) };
  let product = pricing.product_id;
  // Software as a service, business use. Required by Stripe Managed Payments; also used by Stripe Tax.
  const taxCode = pricing.tax_code || "txcd_10103001";
  if (!product) product = (await stripe(env, "POST", "/products", { name: env.PLATFORM_NAME || "Informa", tax_code: taxCode, metadata: { app: "informa" } }, fetchImpl)).id;
  else if (pricing.tax_code_applied !== taxCode) await stripe(env, "POST", `/products/${product}`, { tax_code: taxCode }, fetchImpl);
  const want = { base_month: pricing.base_month, base_year: pricing.base_year, seat_month: pricing.seat_month, seat_year: pricing.seat_year };
  for (const [key, amount] of Object.entries(want)) {
    const [kind, interval] = key.split("_");
    const lookup = `informa_${key}_${cur}_${amount}`;
    if (prices[key + "_amount"] === amount && prices[key]) continue;
    const found = await stripe(env, "GET", "/prices", { lookup_keys: [lookup], active: "true", limit: 1 }, fetchImpl);
    const price = (found.data && found.data[0]) || await stripe(env, "POST", "/prices", {
      product, currency: cur, unit_amount: amount, recurring: { interval }, lookup_key: lookup,
      nickname: `${kind === "base" ? "Base" : "Extra user"} (${interval === "month" ? "monthly" : "yearly"})`, metadata: { kind, interval },
    }, fetchImpl);
    prices[key] = price.id; prices[key + "_amount"] = amount;
  }
  return { ...pricing, product_id: product, prices, tax_code_applied: taxCode };
}
