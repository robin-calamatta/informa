// QuickBooks Online sync, against a fake QuickBooks API.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signState, verifyState, verifyQbWebhook, webhookRealms, syncCompany, runQbSync, qbClient, customerRows } from "../shared/qbo.js";

const env = { QB_CLIENT_ID: "cid", QB_CLIENT_SECRET: "secret", QB_ENV: "sandbox", QB_WEBHOOK_VERIFIER: "verifier-token", APP_URL: "https://app.example" };

// ---- sign-in state: round trip, tampering, expiry
{
  const s = await signState(env, { org: "o1", uid: "u1" }, 1000);
  assert.deepEqual((({ org, uid }) => ({ org, uid }))(await verifyState(env, s, 2000)), { org: "o1", uid: "u1" });
  await assert.rejects(verifyState(env, s.slice(0, -2) + "xx", 2000), /isn't valid/);
  await assert.rejects(verifyState(env, s, 1000 + 16 * 60000), /too long/);
}
// ---- webhook signature and both payload formats
{
  const body = JSON.stringify([{ specversion: "1.0", type: "qbo.customer.updated.v1", intuitentityid: "5", intuitaccountid: "9130" }, { type: "qbo.invoice.created.v1", intuitaccountid: "777" }]);
  const sig = createHmac("sha256", "verifier-token").update(body).digest("base64");
  assert.equal(await verifyQbWebhook(body, sig, "verifier-token"), true);
  assert.equal(await verifyQbWebhook(body + " ", sig, "verifier-token"), false);
  assert.equal(await verifyQbWebhook(body, null, "verifier-token"), false);
  assert.deepEqual(webhookRealms(JSON.parse(body)), ["9130", "777"]);
  assert.deepEqual(webhookRealms({ eventNotifications: [{ realmId: "42", dataChangeEvent: { entities: [] } }] }), ["42"]);
}

// ---- a fake QuickBooks company
const QB = {
  Customer: [
    { Id: "1", DisplayName: "Marchetti, Linda", GivenName: "Linda", FamilyName: "Marchetti", PrimaryPhone: { FreeFormNumber: "(705) 555-0142" }, Mobile: { FreeFormNumber: "(705) 555-8899" }, PrimaryEmailAddr: { Address: "linda@example.com" }, BillAddr: { Line1: "48 Ross St", City: "Barrie", CountrySubDivisionCode: "ON", PostalCode: "L4N 1E2" }, Active: true },
    { Id: "2", DisplayName: "Hassan Family", PrimaryPhone: { FreeFormNumber: "705-555-0199" }, BillAddr: { Line1: "12 Cedar Cres", City: "Barrie", CountrySubDivisionCode: "ON" }, Active: true },
    { Id: "3", DisplayName: "Sam Ortiz", PrimaryEmailAddr: { Address: "sam@example.com" }, PrimaryPhone: { FreeFormNumber: "705-555-0111" }, Notes: "Dog in yard", Active: true },
    { Id: "4", DisplayName: "Sam Ortiz", PrimaryPhone: { FreeFormNumber: "705-555-0777" }, Active: true },            // a different Sam Ortiz
    { Id: "5", DisplayName: "Hassan Family:Cottage", Job: true, ParentRef: { value: "2" }, Active: true },              // a sub-customer
  ],
  Invoice: [
    { Id: "101", DocNumber: "1043", TxnDate: "2026-03-14", CustomerRef: { value: "1", name: "Marchetti, Linda" }, TotalAmt: 194.49, Line: [
      { DetailType: "SalesItemLineDetail", Amount: 149, Description: "Annual furnace tune-up" },
      { DetailType: "SalesItemLineDetail", Amount: 24, Description: "16x25x1 filter" },
      { DetailType: "SubTotalLineDetail", Amount: 173 }] },
    { Id: "102", DocNumber: "1102", TxnDate: "2026-10-28", CustomerRef: { value: "5", name: "Hassan Family:Cottage" }, TotalAmt: 1100, Line: [
      { DetailType: "SalesItemLineDetail", Amount: 1240.5, Description: "No heat - replaced igniter" }, { DetailType: "DiscountLineDetail", Amount: 40 }] },
    { Id: "103", DocNumber: "1110", TxnDate: "2026-11-01", CustomerRef: { value: "1" }, TotalAmt: 0, PrivateNote: "Voided", Line: [] },
  ],
  SalesReceipt: [{ Id: "201", DocNumber: "SR-9", TxnDate: "2026-06-02", CustomerRef: { value: "3" }, TotalAmt: 139, Line: [{ DetailType: "SalesItemLineDetail", Amount: 139, Description: "AC tune-up" }] }],
};
let cdc = { Customer: [], Invoice: [], SalesReceipt: [] };
const fakeClient = { queryAll: async (e) => JSON.parse(JSON.stringify(QB[e] || [])), changesSince: async () => JSON.parse(JSON.stringify(cdc)) };

// existing Informa customers: one from an earlier spreadsheet import (same email as QuickBooks #3), one added by hand
const existing = [
  { id: "c_sheet", name: "Sam Ortiz", email: "sam@example.com", phone: "", address: "22 Penetang St", importKey: "sheet:sam ortiz", visits: [] },
  { id: "c_hand", name: "Walk-in Wendy", phone: "705-555-0999", visits: [] },
];

// ---- first (full) sync
const now = new Date("2026-11-21T20:00:00Z");
const r1 = await syncCompany({ client: fakeClient, conn: {}, customers: existing, full: true, now });
const all1 = [...existing.map((c) => r1.changed.find((x) => x.id === c.id) || c), ...r1.created];
const find = (name) => all1.filter((c) => c.name === name);
assert.deepEqual(r1.created.map((c) => c.name).sort(), ["Hassan Family", "Marchetti, Linda", "Sam Ortiz"], "sub-customer isn't a separate customer");
const sam = all1.find((c) => c.id === "c_sheet");
assert.equal(sam.importKey, "qb:3", "spreadsheet customer linked to QuickBooks by email");
assert.equal(sam.phone, "705-555-0111", "missing phone filled"); assert.equal(sam.address, "22 Penetang St", "address not erased");
assert.match(sam.notes, /Dog in yard/);
assert.equal(find("Sam Ortiz").length, 2, "the other Sam Ortiz is a separate customer");
const linda = find("Marchetti, Linda")[0];
assert.equal(linda.address, "48 Ross St, Barrie, ON L4N 1E2"); assert.match(linda.notes, /Other phone: \(705\) 555-8899/);
assert.equal(linda.visits.length, 1, "voided invoice not added");
assert.deepEqual((({ amount, type, ref }) => ({ amount, type, ref }))(linda.visits[0]), { amount: 173, type: "Maintenance", ref: "qb:1043" });
const hassan = find("Hassan Family")[0];
assert.equal(hassan.visits[0].amount, 1200.5, "sub-customer's invoice goes to the parent, discount taken off");
assert.equal(sam.visits[0].ref, "qb:SR-9", "sales receipts count as jobs");
assert.ok(!all1.find((c) => c.id === "c_hand").qbDeleted, "customers added by hand are never flagged");
assert.equal(r1.log.added.length, 3); assert.equal(r1.log.jobsAdded, 3);

// ---- the same full sync again changes nothing
const r2 = await syncCompany({ client: fakeClient, conn: {}, customers: all1, full: true, now });
assert.equal(r2.created.length + r2.changed.length, 0, "idempotent");

// ---- incremental: a phone change, a customer deleted, an invoice amount changed, an invoice deleted
cdc = {
  Customer: [{ ...QB.Customer[1], PrimaryPhone: { FreeFormNumber: "705-555-0200" } }, { Id: "4", status: "Deleted" }],
  Invoice: [{ ...QB.Invoice[0], Line: [{ DetailType: "SalesItemLineDetail", Amount: 199, Description: "Annual furnace tune-up" }] }, { Id: "102", DocNumber: "1102", status: "Deleted" }],
  SalesReceipt: [],
};
const r3 = await syncCompany({ client: fakeClient, conn: { last_sync_at: now.toISOString() }, customers: all1, full: false, now });
const all3 = all1.map((c) => r3.changed.find((x) => x.id === c.id) || c);
assert.equal(all3.find((c) => c.name === "Hassan Family").phone, "705-555-0200");
assert.equal(all3.find((c) => c.importKey === "qb:4").qbDeleted, "2026-11-21", "deleted in QuickBooks: flagged, not deleted");
assert.equal(all3.find((c) => c.name === "Marchetti, Linda").visits[0].amount, 199);
assert.equal(all3.find((c) => c.name === "Hassan Family").visits[0].qbDeleted, "2026-11-21", "deleted invoice flagged");
assert.deepEqual(r3.log.updated.map((u) => [u.name, u.fields]), [["Hassan Family", ["phone"]]]);
assert.equal(r3.log.jobsUpdated, 1); assert.equal(r3.log.jobsFlagged, 1);

// ---- made inactive in QuickBooks = flagged too; a full sync also flags linked customers that vanished
QB.Customer[2].Active = false;
const r4 = await syncCompany({ client: fakeClient, conn: {}, customers: all3, full: true, now });
assert.ok(r4.changed.find((c) => c.id === "c_sheet").qbDeleted);
QB.Customer[2].Active = true;

// ---- the runner: lock, token refresh, saving, change log; and an expired connection
{
  const saved = { upserts: [], updates: [], logs: [] };
  let locked = false;
  const store = {
    qbLock: async () => (locked ? false : (locked = true)),
    qbUpdate: async (org, p) => { saved.updates.push(p); if ("sync_started_at" in p && p.sync_started_at === null) locked = false; },
    customers: async () => existing.map(({ id, ...data }) => ({ id, data })),
    upsertCustomers: async (org, list) => saved.upserts.push(...list),
    sent: async () => false, log: async (r) => saved.logs.push(r), org: async () => ({ name: "Greenleaf" }), orgAdminEmails: async () => ["jayden@example.com"], platformGmail: async () => null,
  };
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push(String(url).split("?")[0]);
    if (String(url).includes("tokens/bearer")) return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, x_refresh_token_expires_in: 8640000 }), { status: 200 });
    const q = decodeURIComponent(String(url)); const ent = (q.match(/from (\w+)/) || [])[1];
    assert.equal(init.headers.Authorization, "Bearer new-access", "uses the refreshed token");
    return new Response(JSON.stringify({ QueryResponse: { [ent]: ent === "Customer" ? QB.Customer : [] } }), { status: 200 });
  };
  const conn = { org_id: "o1", realm_id: "9130", access_token: "old", refresh_token: "old-refresh", access_expires_at: "2026-11-21T19:00:00Z", changes: [] };
  const res = await runQbSync(env, store, conn, { fetch: fakeFetch, now });
  assert.equal(res.added, 3, JSON.stringify(res));
  assert.ok(saved.updates.some((u) => u.access_token === "new-access" && u.refresh_token === "new-refresh"), "rotated tokens saved");
  assert.ok(calls.some((u) => u.includes("sandbox-quickbooks.api.intuit.com/v3/company/9130/query")));
  const last = saved.updates[saved.updates.length - 1];
  assert.equal(last.status, "connected"); assert.ok(last.last_full_sync_at); assert.equal(last.changes.filter((c) => c.kind === "added").length, 3);
  assert.equal(saved.upserts.length, 4, "3 new + 1 linked");
  // a second run while one is going is skipped
  locked = true; assert.deepEqual(await runQbSync(env, store, conn, { fetch: fakeFetch, now }), { skipped: "busy" }); locked = false;
  // refresh token rejected → marked expired and admins emailed once
  const deadFetch = async (url) => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  await runQbSync(env, store, conn, { fetch: deadFetch, now });
  const end = saved.updates[saved.updates.length - 1];
  assert.equal(end.status, "expired"); assert.match(end.last_error, /Reconnect/);
  assert.equal(saved.logs[0].kind, "qb-expired");
  // errors are logged with Intuit's intuit_tid
  const errFetch = async (url) => String(url).includes("tokens/bearer")
    ? new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 }), { status: 200 })
    : new Response(JSON.stringify({ Fault: { Error: [{ Message: "Invalid query", Detail: "QueryParserError", code: "4000" }] } }), { status: 400, headers: { intuit_tid: "1-abc-123" } });
  await runQbSync(env, store, { ...conn, error_log: [] }, { fetch: errFetch, now });
  const logged = saved.updates.find((u) => u.error_log && u.error_log[0].intuit_tid === "1-abc-123");
  assert.ok(logged, "intuit_tid captured"); assert.equal(logged.error_log[0].status, 400); assert.equal(logged.error_log[0].code, "4000");
}
// two customers with the same name each get their own invoices
{
  QB.Invoice.push({ Id: "104", DocNumber: "2001", TxnDate: "2026-07-01", CustomerRef: { value: "4", name: "Sam Ortiz" }, TotalAmt: 90, Line: [{ DetailType: "SalesItemLineDetail", Amount: 90, Description: "Thermostat" }] });
  const r = await syncCompany({ client: fakeClient, conn: {}, customers: existing, full: true, now });
  const sams = [...r.created, ...r.changed].filter((c) => c.name === "Sam Ortiz");
  assert.deepEqual(sams.map((c) => [c.importKey, c.visits.map((v) => v.ref)]).sort(), [["qb:3", ["qb:SR-9"]], ["qb:4", ["qb:2001"]]]);
}
// rows: QuickBooks fields to spreadsheet-style rows
assert.deepEqual(customerRows([{ Id: "9", DisplayName: "X", CompanyName: "X Inc" }])[1].slice(0, 2), ["9", "X"]);
console.log("quickbooks tests passed");
