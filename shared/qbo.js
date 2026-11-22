// QuickBooks Online sync: sign-in (OAuth 2.0), token refresh, change notifications (webhooks),
// change data capture, and turning QuickBooks customers and invoices into Informa customers and jobs.
// Reads are metered by Intuit (500,000 a month free), so we only read what changed.
import { planCustomers, planHistory, CUSTOMER_FIELDS, HISTORY_FIELDS } from "../public/js/importer.js";

export const QB_AUTH_URL = "https://appcenter.intuit.com/connect/oauth2";
export const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
export const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
export const QB_SCOPE = "com.intuit.quickbooks.accounting";
const MINOR = "75";
export const qbApiBase = (env) => (String(env.QB_ENV || "sandbox") === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com");
export const qbReady = (env) => !!(env.QB_CLIENT_ID && env.QB_CLIENT_SECRET);

/* ---------------------------------------------------------------- signing helpers */
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, typeof data === "string" ? enc.encode(data) : data);
}
const safeEqual = (a, b) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };

/** A tamper-proof "state" value carried through the QuickBooks sign-in, so the callback knows which company it's for. */
export async function signState(env, payload, nowMs = Date.now()) {
  const body = b64u(enc.encode(JSON.stringify({ ...payload, exp: nowMs + 15 * 60000 })));
  return `${body}.${b64u(await hmac(env.QB_CLIENT_SECRET, body))}`;
}
export async function verifyState(env, state, nowMs = Date.now()) {
  const [body, sig] = String(state || "").split(".");
  if (!body || !sig || !safeEqual(sig, b64u(await hmac(env.QB_CLIENT_SECRET, body)))) throw new Error("This QuickBooks link isn't valid. Start again from Settings.");
  const p = JSON.parse(new TextDecoder().decode(fromB64u(body)));
  if (p.exp < nowMs) throw new Error("That took too long. Start again from Settings.");
  return p;
}

/** Intuit signs each notification: base64(HMAC-SHA256(raw body, verifier token)) in the intuit-signature header. */
export async function verifyQbWebhook(rawBody, signature, verifier) {
  if (!signature || !verifier) return false;
  const expected = btoa(String.fromCharCode(...new Uint8Array(await hmac(verifier, rawBody))));
  return safeEqual(expected, String(signature).trim());
}
/** The QuickBooks companies (realm IDs) a notification is about. Handles the CloudEvents format and the older one. */
export function webhookRealms(payload) {
  const realms = new Set();
  if (Array.isArray(payload)) for (const ev of payload) { if (ev && ev.intuitaccountid) realms.add(String(ev.intuitaccountid)); }
  else if (payload && Array.isArray(payload.eventNotifications)) for (const n of payload.eventNotifications) if (n.realmId) realms.add(String(n.realmId));
  return [...realms];
}

/* ---------------------------------------------------------------- OAuth */
export function authorizeUrl(env, redirectUri, state) {
  const q = new URLSearchParams({ client_id: env.QB_CLIENT_ID, response_type: "code", scope: QB_SCOPE, redirect_uri: redirectUri, state });
  return `${QB_AUTH_URL}?${q}`;
}
async function tokenCall(env, params, fetchImpl) {
  const res = await fetchImpl(QB_TOKEN_URL, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${env.QB_CLIENT_ID}:${env.QB_CLIENT_SECRET}`), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error_description || data.error || `QuickBooks sign-in failed (${res.status})`); e.code = data.error; e.status = res.status; throw e; }
  return data;
}
const tokenFields = (t, now) => ({
  access_token: t.access_token, refresh_token: t.refresh_token,
  access_expires_at: new Date(now + (t.expires_in || 3600) * 1000).toISOString(),
  refresh_expires_at: t.x_refresh_token_expires_in ? new Date(now + t.x_refresh_token_expires_in * 1000).toISOString() : null,
});
export async function exchangeCode(env, code, redirectUri, fetchImpl = fetch, now = Date.now()) {
  return tokenFields(await tokenCall(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri }, fetchImpl), now);
}
export async function refreshTokens(env, refreshToken, fetchImpl = fetch, now = Date.now()) {
  return tokenFields(await tokenCall(env, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl), now);
}
export async function revokeToken(env, token, fetchImpl = fetch) {
  await fetchImpl(QB_REVOKE_URL, { method: "POST", headers: { Authorization: "Basic " + btoa(`${env.QB_CLIENT_ID}:${env.QB_CLIENT_SECRET}`), "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ token }) }).catch(() => {});
}

/** A small QuickBooks API client for one connected company. Refreshes the access token as needed and saves it. */
export function qbClient(env, conn, saveTokens, fetchImpl = fetch, nowFn = Date.now) {
  let c = { ...conn };
  async function fresh(force) {
    if (!force && c.access_token && new Date(c.access_expires_at).getTime() - nowFn() > 120000) return;
    try {
      const t = await refreshTokens(env, c.refresh_token, fetchImpl, nowFn());
      c = { ...c, ...t };
      await saveTokens(t);
    } catch (e) {
      if (e.code === "invalid_grant" || e.status === 400 || e.status === 401) { const x = new Error("QuickBooks connection expired"); x.expired = true; throw x; }
      throw e;
    }
  }
  async function get(path, retried) {
    await fresh(false);
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetchImpl(`${qbApiBase(env)}/v3/company/${c.realm_id}${path}${sep}minorversion=${MINOR}`, { headers: { Authorization: `Bearer ${c.access_token}`, Accept: "application/json" } });
    if (res.status === 401 && !retried) { await fresh(true); return get(path, true); }
    const tid = (res.headers && res.headers.get && res.headers.get("intuit_tid")) || "";
    // Too many requests: wait as Intuit asks (up to 30 s) and try once more.
    if (res.status === 429 && !retried) { const wait = Math.min(30, Number(res.headers.get("retry-after")) || 5); await new Promise((ok) => setTimeout(ok, wait * 1000)); return get(path, true); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const f = data.Fault && data.Fault.Error && data.Fault.Error[0];
      const e = new Error(`QuickBooks: ${(f && (f.Detail || f.Message)) || res.status}`);
      Object.assign(e, { status: res.status, intuitTid: tid, path: path.split("?")[0], code: f && f.code });
      throw e;
    }
    return data;
  }
  return {
    get,
    async companyName() { const d = await get(`/companyinfo/${c.realm_id}`); return (d.CompanyInfo && d.CompanyInfo.CompanyName) || ""; },
    /** Every row of an entity, 1000 at a time. */
    async queryAll(entity, where = "") {
      const out = [];
      for (let start = 1; ; start += 1000) {
        const d = await get(`/query?query=${encodeURIComponent(`select * from ${entity}${where ? " where " + where : ""} startposition ${start} maxresults 1000`)}`);
        const rows = (d.QueryResponse && d.QueryResponse[entity]) || [];
        out.push(...rows);
        if (rows.length < 1000) return out;
      }
    },
    /** What changed since a moment (at most 30 days back), including deletions. */
    async changesSince(entities, since) {
      const d = await get(`/cdc?entities=${entities.join(",")}&changedSince=${encodeURIComponent(since)}`);
      const out = Object.fromEntries(entities.map((e) => [e, []]));
      for (const block of (d.CDCResponse && d.CDCResponse[0] && d.CDCResponse[0].QueryResponse) || []) for (const e of entities) if (block[e]) out[e].push(...block[e]);
      return out;
    },
  };
}

/* ---------------------------------------------------------------- QuickBooks records → spreadsheet-style rows */
// We reuse the import matching (planCustomers / planHistory), so sync and file imports behave the same way.
const CUST_HEAD = ["Id", "Name", "Phone", "Mobile", "Email", "Address", "Other address", "Notes", "Company"];
const addr = (a) => (a ? [a.Line1, a.Line2, a.Line3, a.Line4, a.Line5, [a.City, [a.CountrySubDivisionCode, a.PostalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join(", ") : "");
export function customerRows(list) {
  return [CUST_HEAD, ...list.map((q) => [q.Id, q.DisplayName || q.FullyQualifiedName || [q.GivenName, q.FamilyName].filter(Boolean).join(" ") || q.CompanyName || "",
    (q.PrimaryPhone && q.PrimaryPhone.FreeFormNumber) || "", [q.Mobile, q.AlternatePhone].map((p) => p && p.FreeFormNumber).filter(Boolean).join(" "),
    (q.PrimaryEmailAddr && q.PrimaryEmailAddr.Address) || "", addr(q.BillAddr), addr(q.ShipAddr), q.Notes || "", q.CompanyName && q.CompanyName !== q.DisplayName ? q.CompanyName : ""])];
}
const CUST_MAP = { key: 0, name: 1, phone: 2, mobile: 3, email: 4, address: 5, address2: 6, notes: 7, company: 8 };
const HIST_HEAD = ["Date", "Transaction type", "Num", "Customer", "Description", "Amount"];
const HIST_MAP = { date: 0, type: 1, num: 2, customer: 3, memo: 4, amount: 5 };
/** One row per sales line, so each invoice becomes one job with its descriptions and pre-tax total. */
export function invoiceRows(list, nameForQbId) {
  const rows = [HIST_HEAD];
  for (const t of list) {
    const custId = t.CustomerRef && t.CustomerRef.value;
    const name = nameForQbId(custId) || (t.CustomerRef && t.CustomerRef.name) || "";
    const type = t._type || "Invoice";
    const num = t.DocNumber || `id${t.Id}`;
    const lines = (t.Line || []).filter((l) => ["SalesItemLineDetail", "DescriptionOnly", "DiscountLineDetail", "GroupLineDetail"].includes(l.DetailType));
    if (!lines.length) { rows.push([t.TxnDate, type, num, name, t.PrivateNote || "", Number(t.TotalAmt) || 0]); continue; }
    for (const l of lines) {
      const amt = l.DetailType === "DescriptionOnly" ? 0 : l.DetailType === "DiscountLineDetail" ? -Math.abs(Number(l.Amount) || 0) : Number(l.Amount) || 0;
      const desc = l.Description || (l.SalesItemLineDetail && l.SalesItemLineDetail.ItemRef && l.SalesItemLineDetail.ItemRef.name) || "";
      rows.push([t.TxnDate, type, num, name, desc, amt]);
    }
  }
  return rows;
}
const isVoid = (t) => /voided/i.test(t.PrivateNote || "") && !Number(t.TotalAmt);

/* ---------------------------------------------------------------- the sync */
const clone = (x) => JSON.parse(JSON.stringify(x));
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const todayIso = () => new Date().toISOString().slice(0, 10);

/**
 * Brings one company up to date with QuickBooks.
 * full: reads every active customer and every invoice/sales receipt (first connect, and weekly).
 * otherwise: reads only what changed since the last sync.
 * Contact changes and invoice changes are applied straight away (blank values never erase, notes are added to).
 * Customers and jobs deleted or made inactive in QuickBooks are only flagged, for an admin to approve in Settings.
 */
export async function syncCompany({ client, conn, customers: rawCustomers, full, now = new Date() }) {
  const customers = rawCustomers.map(clone);
  const byId = new Map(customers.map((c) => [c.id, c]));
  const changed = new Map(), created = [];
  const touch = (c) => { if (!created.includes(c)) changed.set(c.id, c); };
  const log = { at: now.toISOString(), full: !!full, added: [], updated: [], flagged: [], jobsAdded: 0, jobsUpdated: 0, jobsFlagged: 0 };
  const flagDate = now.toISOString().slice(0, 10);

  let qbCustomers, txns, deletedCustIds = [], deletedTxnRefs = [];
  if (full) {
    qbCustomers = await client.queryAll("Customer");
    const inv = (await client.queryAll("Invoice")).map((t) => ({ ...t, _type: "Invoice" }));
    const sr = (await client.queryAll("SalesReceipt")).map((t) => ({ ...t, _type: "Sales Receipt" }));
    txns = [...inv, ...sr];
  } else {
    const since = new Date(new Date(conn.last_sync_at || now.getTime() - 29 * 86400000).getTime() - 5 * 60000).toISOString();
    const ch = await client.changesSince(["Customer", "Invoice", "SalesReceipt"], since);
    qbCustomers = ch.Customer.filter((q) => q.status !== "Deleted");
    deletedCustIds = ch.Customer.filter((q) => q.status === "Deleted").map((q) => q.Id);
    txns = [...ch.Invoice.map((t) => ({ ...t, _type: "Invoice" })), ...ch.SalesReceipt.map((t) => ({ ...t, _type: "Sales Receipt" }))];
    deletedTxnRefs = txns.filter((t) => t.status === "Deleted").map((t) => t.DocNumber ? `qb:${t.DocNumber}` : null).filter(Boolean);
    txns = txns.filter((t) => t.status !== "Deleted");
  }
  // Sub-customers ("jobs") in QuickBooks belong to the parent homeowner.
  const parentOf = new Map(qbCustomers.filter((q) => q.Job && q.ParentRef).map((q) => [q.Id, q.ParentRef.value]));
  const inactive = qbCustomers.filter((q) => q.Active === false && !q.Job).map((q) => q.Id);
  const active = qbCustomers.filter((q) => q.Active !== false && !q.Job);

  // ---- customers
  const plan = planCustomers(customerRows(active), 0, CUST_MAP, customers, { keyPrefix: "qb:" });
  for (const c of plan.add) {
    const n = { id: "c_" + rid(), source: "", access: "", ...c, createdAt: todayIso(), equipment: [], visits: [], followups: [], plan: { active: false }, qbSynced: true };
    customers.push(n); byId.set(n.id, n); created.push(n); log.added.push(n.name);
  }
  for (const x of plan.changes) {
    const c = byId.get(x.id); if (!c) continue;
    for (const [k, f] of Object.entries(x.fields)) c[k] = f.to;
    c.importKey = x.importKey; delete c.qbDeleted; touch(c);
    log.updated.push({ name: c.name, fields: Object.keys(x.fields) });
  }
  for (const x of plan.same) { const c = byId.get(x.id); if (c && (x.relink || c.qbDeleted)) { c.importKey = x.importKey; delete c.qbDeleted; touch(c); } }
  const flagCustomer = (c) => { if (c && !c.qbDeleted) { c.qbDeleted = flagDate; touch(c); log.flagged.push(c.name); } };
  const byKey = (qbId) => customers.find((c) => c.importKey === "qb:" + qbId);
  for (const id of [...deletedCustIds, ...inactive]) flagCustomer(byKey(id));
  if (full) for (const m of plan.missing) flagCustomer(byId.get(m.id));

  // ---- invoices and sales receipts → jobs
  // Invoices are matched to customers by QuickBooks ID (a "qbid#…" token), not by name.
  const nameFor = (qbId) => { const c = byKey(parentOf.get(qbId) || qbId) || byKey(qbId); return c ? `qbid#${c.importKey.slice(3)}` : ""; };
  const resolve = (s) => (String(s).startsWith("qbid#") ? byKey(String(s).slice(5)) : null);
  const live = txns.filter((t) => !isVoid(t));
  const voided = txns.filter(isVoid).map((t) => (t.DocNumber ? `qb:${t.DocNumber}` : null)).filter(Boolean);
  if (live.length || full) {
    const hist = planHistory(invoiceRows(live, nameFor), 0, HIST_MAP, customers, { dateOrder: "mdy", resolve });
    const byCust = new Map();
    for (const j of hist.matched) { if (!byCust.has(j.customerId)) byCust.set(j.customerId, []); byCust.get(j.customerId).push(j); }
    // Invoices for QuickBooks customers we don't have yet (rare: a customer made inactive): skip rather than invent people.
    for (const [cid, jobs] of byCust) {
      const c = byId.get(cid);
      c.visits = [...(c.visits || []), ...jobs.map((j) => ({ id: rid(), date: j.date, type: j.type, summary: j.summary, notes: j.notes, amount: j.amount, ref: j.ref, qb: true }))];
      touch(c); log.jobsAdded += jobs.length;
    }
    for (const x of hist.changed) {
      const c = byId.get(x.customerId); const v = c && (c.visits || []).find((y) => y.id === x.visitId);
      if (v) { for (const [k, f] of Object.entries(x.fields)) v[k] = f.to; delete v.qbDeleted; touch(c); log.jobsUpdated++; }
    }
    if (full) for (const m of hist.missing) deletedTxnRefs.push((byId.get(m.customerId).visits.find((v) => v.id === m.visitId) || {}).ref);
  }
  for (const ref of [...deletedTxnRefs, ...voided].filter(Boolean)) {
    for (const c of customers) for (const v of c.visits || []) if (v.ref === ref && !v.qbDeleted) { v.qbDeleted = flagDate; touch(c); log.jobsFlagged++; }
  }
  return { created, changed: [...changed.values()].filter((c) => !created.includes(c)), log };
}

/* ---------------------------------------------------------------- running it for each connected company */
const KEEP_CHANGES = 40, KEEP_ERRORS = 25;
/** One log line per problem, with Intuit's intuit_tid so their support can trace it. */
const errorEntry = (e, at) => ({ at, message: String(e.message || e).slice(0, 300), status: e.status || null, intuit_tid: e.intuitTid || null, path: e.path || null, code: e.code || null });
/** Syncs one connected company: takes a lock (so a notification and the nightly run don't overlap), runs, saves, logs. */
export async function runQbSync(env, store, conn, opts = {}) {
  const now = opts.now || new Date();
  if (!(await store.qbLock(conn.org_id, now))) return { skipped: "busy" };
  try {
    const client = qbClient(env, conn, (t) => store.qbUpdate(conn.org_id, t), opts.fetch || fetch, () => now.getTime());
    const full = !!opts.full || !conn.last_sync_at || !conn.last_full_sync_at
      || now - new Date(conn.last_full_sync_at) > 7 * 86400000 || now - new Date(conn.last_sync_at) > 29 * 86400000;
    const rows = await store.customers(conn.org_id);
    const res = await syncCompany({ client, conn, customers: rows.map((r) => ({ ...r.data, id: r.id })), full, now });
    if (res.created.length || res.changed.length) await store.upsertCustomers(conn.org_id, [...res.created, ...res.changed]);
    const L = res.log;
    const entries = [
      ...L.added.map((n) => ({ at: L.at, kind: "added", name: n })),
      ...L.updated.map((u) => ({ at: L.at, kind: "updated", name: u.name, fields: u.fields })),
      ...L.flagged.map((n) => ({ at: L.at, kind: "flagged", name: n })),
    ];
    const summary = { at: L.at, full: L.full, added: L.added.length, updated: L.updated.length, flagged: L.flagged.length, jobsAdded: L.jobsAdded, jobsUpdated: L.jobsUpdated, jobsFlagged: L.jobsFlagged };
    await store.qbUpdate(conn.org_id, {
      status: "connected", last_error: null, last_sync_at: now.toISOString(), ...(full ? { last_full_sync_at: now.toISOString() } : {}),
      last_result: summary, changes: [...entries, ...(conn.changes || [])].slice(0, KEEP_CHANGES), sync_started_at: null,
    });
    return summary;
  } catch (e) {
    const entry = errorEntry(e, now.toISOString());
    console.error("quickbooks sync error", JSON.stringify({ org: conn.org_id, realm: conn.realm_id, ...entry }));
    await store.qbUpdate(conn.org_id, { error_log: [entry, ...(conn.error_log || [])].slice(0, KEEP_ERRORS) }).catch(() => {});
    if (e.expired) {
      await store.qbUpdate(conn.org_id, { status: "expired", last_error: "The QuickBooks connection expired. Reconnect it in Settings.", sync_started_at: null });
      await notifyExpired(env, store, conn, opts).catch(() => {});
    } else await store.qbUpdate(conn.org_id, { status: conn.status === "expired" ? "expired" : "error", last_error: String(e.message || e).slice(0, 300), sync_started_at: null });
    return { error: e.message };
  }
}
async function notifyExpired(env, store, conn, opts) {
  const dedupe = `qb:expired:${conn.org_id}:${(conn.connected_at || "").slice(0, 10)}`;
  if (await store.sent(dedupe)) return;
  const { platformMailer } = await import("./billing.js");
  const mailer = await platformMailer(env, store, opts);
  const org = await store.org(conn.org_id);
  const app = (env.APP_URL || "").replace(/\/$/, "");
  for (const to of await store.orgAdminEmails(conn.org_id)) {
    await mailer.send(to, `Reconnect QuickBooks to ${env.PLATFORM_NAME || "Informa"}`, `QuickBooks stopped sharing updates with ${org ? org.name : "your company"} in ${env.PLATFORM_NAME || "Informa"}. This happens now and then for security.\n\nReconnect it in a minute: ${app}/#settings/quickbooks\n\nNothing in ${env.PLATFORM_NAME || "Informa"} was lost.`);
  }
  await mailer.close();
  await store.log({ org_id: conn.org_id, dedupe, channel: "email", kind: "qb-expired", status: "sent" });
}
/** The nightly run: every connected company catches up on anything a notification missed. */
export async function runQbAll(env, store, opts = {}) {
  if (!qbReady(env)) return [];
  const out = [], active = new Set(await store.activeOrgIds());
  for (const conn of await store.qbConnections()) {
    if (conn.status === "expired" || !active.has(conn.org_id)) continue;   // paused while a company is locked or turned off
    out.push({ org: conn.org_id, ...(await runQbSync(env, store, conn, opts)) });
  }
  return out;
}
