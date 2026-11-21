// Builds the subscribable calendar (iCalendar / .ics) for one company: booked visits, tune-ups due,
// follow-ups and warranty end dates. Phones re-download it on their own schedule.
import { maintDue, validDate, addDays, bookedTuneUp } from "./logic.js";

const FU = { review: "Ask for a review", checkin: "Check in after the job", quote: "Follow up on the quote", maint: "Book a tune-up", custom: "Follow up" };
const TYPE = { Maintenance: "Tune-up", Repair: "Repair", Install: "Install", Estimate: "Estimate", Other: "Visit" };

/** Text values: escape \ ; , and newlines (RFC 5545 §3.3.11). */
const esc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const ymd = (d) => d.replace(/-/g, "");
const hm = (t) => (/^\d{2}:\d{2}$/.test(t || "") ? t.replace(":", "") + "00" : null);
/** Lines longer than 75 bytes are folded onto continuation lines that start with a space. */
function fold(line) {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out = []; let cur = "", n = 0;
  for (const ch of line) {
    const len = new TextEncoder().encode(ch).length;
    if (n + len > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; }
    cur += ch; n += len;
  }
  out.push(cur);
  return out.join("\r\n ");
}
function addMinutes(date, time, mins) {
  const [y, m, d] = date.split("-").map(Number), [h, mi] = time.split(":").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d, h, mi + mins));
  const p = (v) => String(v).padStart(2, "0");
  return `${x.getUTCFullYear()}${p(x.getUTCMonth() + 1)}${p(x.getUTCDate())}T${p(x.getUTCHours())}${p(x.getUTCMinutes())}00`;
}

/** Every dated thing for the calendar, as plain objects (the app's Calendar tab uses the same list). */
export function calendarItems(customers, today, opts = {}) {
  const back = opts.daysBack ?? 60, ahead = opts.daysAhead ?? 400;
  const from = addDays(today, -back), to = addDays(today, ahead);
  const inRange = (d) => validDate(d) && d >= from && d <= to;
  const items = [];
  for (const c of customers) {
    const who = c.name || "Customer";
    for (const a of c.appointments || []) {
      if (!inRange(a.date)) continue;
      items.push({ kind: "visit", id: `visit-${c.id}-${a.id}`, cid: c.id, date: a.date, time: a.time || "", minutes: Number(a.minutes) || 60,
        title: `${TYPE[a.type] || "Visit"}: ${who}`, note: a.note || "", c });
    }
    const md = maintDue(c);
    if (md && inRange(md.date) && !bookedTuneUp(c, addDays(md.date, -45)) && !(c.maintSnooze && c.maintSnooze > today)) {
      items.push({ kind: "tuneup", id: `tuneup-${c.id}-${md.date}`, cid: c.id, date: md.date, title: `Tune-up due: ${who}`, note: md.src === "plan" ? "Maintenance plan member" : "", c });
    }
    for (const f of c.followups || []) {
      if (f.done || !inRange(f.due)) continue;
      items.push({ kind: "followup", id: `fu-${c.id}-${f.id}`, cid: c.id, date: f.due, title: `${f.note || FU[f.kind] || "Follow up"}: ${who}`, c });
    }
    for (const e of c.equipment || []) {
      if (!inRange(e.warrantyEnd) || e.warrantyEnd < today) continue;
      items.push({ kind: "warranty", id: `warranty-${c.id}-${e.id}`, cid: c.id, date: e.warrantyEnd, title: `Warranty ends: ${who} (${e.type})`, c });
    }
  }
  return items.sort((a, b) => (a.date + (a.time || "99") < b.date + (b.time || "99") ? -1 : 1));
}

/** The .ics text for a company. `appUrl` links each event back to the customer in the app. */
export function buildIcs(org, customers, today, appUrl = "") {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Informa//Service calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${esc(org.name)}`, "X-WR-CALDESC:Booked visits\\, tune-ups\\, follow-ups and warranty dates",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H",
  ];
  for (const it of calendarItems(customers, today)) {
    const c = it.c;
    const desc = [it.note, c.phone ? `Phone: ${c.phone}` : "", c.email ? `Email: ${c.email}` : "", c.access ? `Getting in: ${c.access}` : "",
      appUrl ? `Open in app: ${appUrl.replace(/\/$/, "")}/#c/${c.id}` : ""].filter(Boolean).join("\n");
    lines.push("BEGIN:VEVENT", `UID:${it.id}@informa`, `DTSTAMP:${stamp}`);
    const t = hm(it.time);
    if (it.kind === "visit" && t) {
      // Floating local time: shows at the same clock time on the phone, which is what a local service visit means.
      lines.push(`DTSTART:${ymd(it.date)}T${t}`, `DTEND:${addMinutes(it.date, it.time, it.minutes)}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${ymd(it.date)}`, `DTEND;VALUE=DATE:${ymd(addDays(it.date, 1))}`, "TRANSP:TRANSPARENT");
    }
    lines.push(`SUMMARY:${esc(it.title)}`);
    if (c.address) lines.push(`LOCATION:${esc(c.address)}`);
    if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
    if (appUrl) lines.push(`URL:${appUrl.replace(/\/$/, "")}/#c/${c.id}`);
    lines.push(`CATEGORIES:${{ visit: "Visit", tuneup: "Tune-up due", followup: "Follow-up", warranty: "Warranty" }[it.kind]}`, "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

