// Date and scheduling rules shared by the app API and the reminder worker.
// All dates are plain "YYYY-MM-DD" strings, computed in UTC so the server's clock zone never matters.

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
export const isoUTC = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const parse = (s) => { const [y, m, d] = String(s).split("-").map(Number); return Date.UTC(y, (m || 1) - 1, d || 1); };
export const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
export const addDays = (s, n) => isoUTC(new Date(parse(s) + n * DAY));
export const addMonths = (s, n) => {
  const d = new Date(parse(s)); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return isoUTC(d);
};
/** Days from a to b (b minus a). */
export const diff = (a, b) => Math.round((parse(b) - parse(a)) / DAY);

/** Today's date in a time zone, e.g. "America/Toronto". */
export function todayIn(tz = "America/Toronto", now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export const lastVisit = (c, type) =>
  [...(c.visits || [])].sort((a, b) => (a.date < b.date ? 1 : -1)).find((v) => !type || v.type === type) || null;

/** When the customer's next tune-up is due: plan date first, otherwise a year after the last tune-up. */
/** When the next tune-up is due: plan date, else a date someone set by hand, else a year after the last tune-up. */
export function maintDue(c) {
  if (c.plan && c.plan.active && validDate(c.plan.nextDue)) return { date: c.plan.nextDue, src: "plan" };
  if (validDate(c.nextTuneUp)) return { date: c.nextTuneUp, src: "set" };
  const lm = lastVisit(c, "Maintenance");
  return lm ? { date: addMonths(lm.date, 12), src: "annual" } : null;
}
/** Upcoming booked visits, soonest first. */
export const upcomingVisits = (c, from) => (c.appointments || []).filter((a) => validDate(a.date) && a.date >= from).sort((a, b) => (a.date + (a.time || "") < b.date + (b.time || "") ? -1 : 1));
/** A tune-up is already booked from `from` onward, so nobody needs reminding to book one. */
export const bookedTuneUp = (c, from) => upcomingVisits(c, from).find((a) => a.type === "Maintenance") || null;

export const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "there";

export const DEFAULT_SETTINGS = {
  businessName: "Greenleaf Mechanical",
  ownerName: "",
  phone: "(905) 724-0636",
  replyEmail: "",
  reviewLink: "",
  planName: "Comfort Plan",
  planPrice: 199,
  planInterval: 6,
  replaceAge: 15,
  avgReplacement: 9000,
  currency: "CAD",
  timezone: "America/Toronto",
  remindDaysBefore: 14,
  autoKinds: ["maint", "review", "checkin"],
};
