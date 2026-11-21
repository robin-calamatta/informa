import assert from "node:assert/strict";
import { buildIcs, calendarItems } from "../shared/ics.js";
import { maintDue, bookedTuneUp } from "../shared/logic.js";

const T = "2026-11-20";
const customers = [
  { id: "c1", name: "Linda Marchetti", phone: "705-555-0142", address: "48 Ross St, Barrie, ON", access: "Side door; dog",
    visits: [{ date: "2025-12-01", type: "Maintenance" }],
    appointments: [{ id: "a1", date: "2026-11-24", time: "09:30", minutes: 90, type: "Repair", note: "Inducer motor" }],
    followups: [{ id: "f1", kind: "quote", due: "2026-11-22", done: false }, { id: "f2", kind: "review", due: "2026-11-01", done: true }],
    equipment: [{ id: "e1", type: "Furnace", warrantyEnd: "2027-01-15" }] },
  { id: "c2", name: "Raj Patel", plan: { active: true, nextDue: "2026-12-04" }, appointments: [{ id: "a2", date: "2026-12-02", time: "13:00", type: "Maintenance" }] },
  { id: "c3", name: "Set By Hand", nextTuneUp: "2027-05-20", visits: [{ date: "2026-10-01", type: "Maintenance" }] },
];

// Hand-set dates win over the yearly rule; booked tune-ups are recognized.
assert.equal(maintDue(customers[2]).date, "2027-05-20");
assert.equal(maintDue(customers[0]).date, "2026-12-01");
assert.equal(bookedTuneUp(customers[1], T).id, "a2");

const items = calendarItems(customers, T);
const kinds = items.map((i) => `${i.kind}:${i.cid}:${i.date}`);
assert.deepEqual(kinds, [
  "followup:c1:2026-11-22", "visit:c1:2026-11-24", "tuneup:c1:2026-12-01", "visit:c2:2026-12-02", "warranty:c1:2027-01-15", "tuneup:c3:2027-05-20",
], "done follow-ups and already-booked tune-ups are left out");

const ics = buildIcs({ name: "Greenleaf Mechanical, Inc." }, customers, T, "https://app.example");
assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n"));
assert.match(ics, /X-WR-CALNAME:Greenleaf Mechanical\\, Inc\./);
assert.match(ics, /DTSTART:20261124T093000\r\nDTEND:20261124T110000/);
assert.match(ics, /DTSTART;VALUE=DATE:20261201\r\nDTEND;VALUE=DATE:20261202/);
assert.match(ics, /SUMMARY:Repair: Linda Marchetti/);
assert.match(ics, /LOCATION:48 Ross St\\, Barrie\\, ON/);
assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 6);
for (const line of ics.split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, "lines folded at 75 bytes: " + line);
const unfolded = ics.replace(/\r\n /g, "");
assert.ok(unfolded.includes(String.raw`DESCRIPTION:Inducer motor\nPhone: 705-555-0142\nGetting in: Side door\; dog\nOpen in app: https://app.example/#c/c1`));
console.log("calendar tests passed");
