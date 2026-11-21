// Importing customers and past invoices from QuickBooks exports and spreadsheets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv, parseXlsx, detect, planCustomers, planHistory, CUSTOMER_FIELDS, HISTORY_FIELDS, parseDate, parseAmount, guessDateOrder, firstPhone, guessVisitType, readFile } from "../public/js/importer.js";

const fx = (n) => new URL(`./fixtures/${n}`, import.meta.url);
const file = (n) => { const b = readFileSync(fx(n)); return { name: n, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; };
const plan = (rows, existing = []) => { const d = detect(rows, CUSTOMER_FIELDS); return { d, p: planCustomers(rows, d.headerRow, d.map, existing) }; };

// helpers
assert.deepEqual(parseCsv('a,"b, c","he said ""hi"""\r\n1,"line\nbreak",3\n'), [["a", "b, c", 'he said "hi"'], ["1", "line\nbreak", "3"]]);
assert.deepEqual(parseCsv("x;y\n1;2"), [["x", "y"], ["1", "2"]]);
assert.equal(firstPhone("Phone: (705) 555-0142 Mobile: (705) 555-8899"), "(705) 555-0142");
assert.equal(parseAmount("(1,240.50)"), -1240.5); assert.equal(parseAmount("$1,240.50"), 1240.5); assert.equal(parseAmount("1.240,50"), 1240.5);
assert.equal(parseDate("03/14/2026"), "2026-03-14"); assert.equal(parseDate("14/03/2026", "dmy"), "2026-03-14"); assert.equal(parseDate("2026-03-14"), "2026-03-14");
assert.equal(parseDate("Mar 14, 2026"), "2026-03-14"); assert.equal(parseDate(46095), "2026-03-14"); assert.equal(parseDate("13/13/2026"), null);
assert.equal(guessDateOrder(["03/14/2026", "01/02/2026"]), "mdy"); assert.equal(guessDateOrder(["23/09/2026", "01/02/2026"]), "dmy");
assert.equal(guessVisitType("Annual furnace tune-up"), "Maintenance"); assert.equal(guessVisitType("No heat - replaced igniter"), "Repair"); assert.equal(guessVisitType("New furnace install"), "Install");

// QuickBooks Online: Customer Contact List report (title lines above the header, multi-line address, blank row)
{
  const rows = await readFile(file("qbo-contact-list.csv"));
  const { d, p } = plan(rows);
  assert.equal(d.headerRow, 4, "skips the report title lines");
  assert.equal(d.headers[d.map.name], "Customer", "display name, not the contact's full name");
  assert.equal(p.add.length, 4); assert.equal(p.skipped, 0);
  const linda = p.add.find((c) => c.name === "Marchetti, Linda");
  assert.equal(linda.phone, "(705) 555-0142"); assert.equal(linda.email, "linda.m@example.com"); assert.equal(linda.address, "48 Ross St, Barrie, ON L4N 1E2");
  assert.match(linda.notes, /Other phone: \(705\) 555-8899/);
  assert.equal(p.add.find((c) => c.name === "Hassan Family").address, "12 Cedar Cres, Barrie ON L4M 2B7", "line breaks become commas");
  assert.equal(p.add.find((c) => c.name === "Brian Kowalski").address, "9 Lakeshore Dr, Innisfil, ON", "falls back to the shipping address");
}
// QuickBooks Online: Customers page export (separate street/city/province/postal), matched against existing customers
{
  const rows = parseCsv(readFileSync(fx("qbo-customers-page.csv"), "utf8"));
  const existing = [{ id: "c1", name: "Linda Marchetti", phone: "705-555-0142", email: "", address: "" }, { id: "c2", name: "hassan family", phone: "", email: "", address: "12 Cedar Cres" }];
  const { p } = plan(rows, existing);
  assert.deepEqual(p.add.map((c) => c.name), ["Sam Ortiz"]);
  assert.equal(p.add[0].address, "22 Penetang St, Barrie, ON L4M 1V3"); assert.equal(p.add[0].notes, "Dog in back yard"); assert.equal(p.add[0].phone, "705.555.0111");
  assert.equal(p.changes.length + p.same.length, 2, "matched by phone and by name");
  assert.deepEqual(p.changes.find((u) => u.id === "c1").fields, { address: { from: "", to: "48 Ross St, Barrie, ON L4N 1E2" } }, "fills what's missing");
  assert.deepEqual(p.changes.find((u) => u.id === "c2").fields.address, { from: "12 Cedar Cres", to: "12 Cedar Cres, Barrie, ON" }, "a fuller address shows as a change");
  assert.deepEqual(p.missing, [], "customers added by hand are never offered for deletion");
}
// QuickBooks Desktop: customer list export (Windows encoding, Bill to 1-4, Customer:Job)
{
  const rows = await readFile(file("qbd-customers.csv"));
  const { p } = plan(rows);
  assert.deepEqual(p.add.map((c) => c.name), ["Marie Dubois", "Café Lumière"], "accents survive; Customer:Job uses the person's name");
  assert.equal(p.add[0].address, "5 Shanty Bay Rd, Oro-Medonte, ON L0L 2E0", "Bill to lines joined, name line skipped");
  assert.equal(p.add[1].address, "123 Dunlop St W, Barrie, ON");
  assert.match(p.add[1].notes, /Company: Café Lumière Inc\./); assert.match(p.add[1].notes, /Other phone: 705-555-0189/);
}
// Excel (.xlsx), using the first sheet, with shared strings and accents
{
  const rows = await readFile(file("qbo-contact-list.xlsx"));
  const { p } = plan(rows);
  assert.deepEqual(p.add.map((c) => c.name), ["Marchetti, Linda", "Zoë & Ari Levine"]);
  assert.equal(p.add[1].address, "7 Bell Farm Rd, Barrie ON");
  // the same person in the file twice only counts once
  const twice = [["Name", "Email"], ["Sam", "s@x.ca"], ["Sam", "s@x.ca"]];
  assert.equal(plan(twice).p.add.length, 1);
}
// Past invoices: Sales by Customer Detail (customer on its own line, totals, payments and credits skipped, lines grouped per invoice)
{
  const rows = parseCsv(readFileSync(fx("qbo-sales-detail.csv"), "utf8"));
  const d = detect(rows, HISTORY_FIELDS);
  assert.equal(d.headerRow, 4);
  const order = guessDateOrder(rows.map((r) => r[d.map.date]));
  const customers = [{ id: "c1", name: "Marchetti, Linda", visits: [] }, { id: "c2", name: "Hassan Family", visits: [{ id: "v9", ref: "qb:1102", date: "2026-10-28", amount: 1240.5, summary: "No heat - replaced igniter" }] }];
  // this file mixes 03/14 and 23/09; most are month-first
  const h = planHistory(rows, d.headerRow, d.map, customers, { dateOrder: "mdy" });
  const inv = h.jobs.find((j) => j.num === "1043");
  assert.equal(inv.amount, 173); assert.equal(inv.date, "2026-03-14"); assert.equal(inv.type, "Maintenance"); assert.equal(inv.customer, "Marchetti, Linda");
  assert.match(inv.notes, /Annual furnace tune-up\n16x25x1 filter/);
  assert.equal(h.matched.length, 1, "1102 was imported before, so it's not added again");
  assert.deepEqual(h.changed, [], "and it hasn't changed");
  assert.equal(h.already, 1);
  assert.equal(h.skippedTypes, 2, "payment and credit memo skipped");
  assert.equal(h.badDates, 1, "23/09 isn't a valid month-first date");
  const dmy = planHistory(rows, d.headerRow, d.map, customers, { dateOrder: "dmy" });
  assert.equal(dmy.unmatched[0].name, "New Person Inc"); assert.equal(dmy.unmatched[0].jobs[0].date, "2026-09-23"); assert.equal(dmy.unmatched[0].jobs[0].type, "Install");
  assert.ok(order);
}
// Past invoices from .xlsx with real Excel dates
{
  const rows = await readFile(file("qbo-sales.xlsx"));
  const d = detect(rows, HISTORY_FIELDS);
  const h = planHistory(rows, d.headerRow, d.map, [{ id: "c1", name: "Marchetti, Linda" }]);
  assert.equal(h.matched[0].date, "2026-03-14"); assert.equal(h.matched[0].amount, 149);
}
// Re-importing an edited sheet: new rows added, edits shown field by field, removed rows offered for deletion.
{
  const first = [["Name", "Phone", "Email", "Address", "Notes"], ["Sam Ortiz", "705-555-0111", "sam@example.com", "22 Penetang St", "Dog"], ["Ana Lee", "705-555-0222", "", "1 Main St", ""], ["Joe Park", "705-555-0333", "", "", ""]];
  const p1 = plan(first).p;
  const app = p1.add.map((c, i) => ({ ...c, id: "c" + i, notes: c.notes, visits: [] }));
  app.push({ id: "manual", name: "Walk-in Wendy", phone: "705-555-0999" });   // added by hand, no importKey
  app[0].notes = "Dog\nGate code 1234";                                         // a note written in the app
  const second = [first[0], ["Sam Ortiz", "705-555-0199", "sam@example.com", "22 Penetang St", "Dog"], ["Ana Lee", "705-555-0222", "ana@example.com", "", "Prefers texts"], ["New Neighbour", "705-555-0444", "", "", ""]];
  const p2 = plan(second, app).p;
  assert.deepEqual(p2.add.map((c) => c.name), ["New Neighbour"]);
  const sam = p2.changes.find((c) => c.id === "c0"), ana = p2.changes.find((c) => c.id === "c1");
  assert.deepEqual(sam.fields, { phone: { from: "705-555-0111", to: "705-555-0199" } }, "matched by name even though the phone changed; app notes kept");
  assert.deepEqual(Object.keys(ana.fields), ["email", "notes"]);
  assert.equal(ana.fields.notes.to, "Prefers texts"); assert.ok(!ana.fields.address, "a blank cell never erases the address");
  assert.deepEqual(p2.missing.map((m) => m.name), ["Joe Park"], "only previously imported customers can be offered for deletion");
  // the same file again changes nothing
  const app2 = [...app.map((c) => (c.id === "c0" ? { ...c, phone: "705-555-0199" } : c.id === "c1" ? { ...c, email: "ana@example.com", notes: "Prefers texts" } : c)), { ...p2.add[0], id: "c9" }].filter((c) => c.id !== "c2");
  const p3 = plan(second, app2).p;
  assert.equal(p3.add.length + p3.changes.length + p3.missing.length, 0); assert.equal(p3.same.length, 3);
}
// Re-importing invoices: changed amounts shown, invoices removed from the file offered for deletion (only within its dates)
{
  const head = ["Date", "Type", "Num", "Customer", "Memo", "Amount"];
  const cust = [{ id: "c1", name: "Sam", visits: [
    { id: "v1", ref: "qb:1", date: "2026-03-01", amount: 100, summary: "Tune-up" },
    { id: "v2", ref: "qb:2", date: "2026-04-01", amount: 200, summary: "Repair" },
    { id: "v3", ref: "qb:9", date: "2025-01-01", amount: 50, summary: "Old" },
    { id: "v4", date: "2026-03-15", amount: 80, summary: "Logged in the app" }] }];
  const rows = [head, ["03/01/2026", "Invoice", "1", "Sam", "Tune-up", "120"], ["05/01/2026", "Invoice", "3", "Sam", "Filter", "25"]];
  const h = planHistory(rows, 0, detect(rows, HISTORY_FIELDS).map, cust);
  assert.deepEqual(h.changed[0].fields, { amount: { from: 100, to: 120 } });
  assert.deepEqual(h.matched.map((j) => j.num), ["3"]);
  assert.deepEqual(h.missing.map((m) => m.visitId), ["v2"], "invoice 2 is gone; 9 is outside the dates; v4 was logged in the app");
}
// "Last, First" in QuickBooks matches "First Last" in the app (and the other way round)
{
  const rows = [["Customer", "Date", "Num", "Amount"], ["Marchetti, Linda", "03/01/2026", "7", "99"]];
  const h = planHistory(rows, 0, detect(rows, HISTORY_FIELDS).map, [{ id: "c1", name: "Linda Marchetti", visits: [] }]);
  assert.equal(h.matched[0].customerId, "c1"); assert.equal(h.unmatched.length, 0);
  const p = plan([["Name", "Phone"], ["Marchetti, Linda", ""]], [{ id: "c1", name: "Linda Marchetti" }]).p;
  assert.equal(p.add.length, 0); assert.equal(p.same.length, 1, "not a duplicate, and not a name change");
}
await assert.rejects(readFile({ name: "old.xls", arrayBuffer: async () => new ArrayBuffer(8) }), /older Excel file/);
console.log("import tests passed");
