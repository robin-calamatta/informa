// Small helpers: dates, escaping, icons, colours, message wording.

/* ---------- dates (local calendar days as "YYYY-MM-DD") ---------- */
const pad = (n) => String(n).padStart(2, "0");
export const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parse = (s) => { const [y, m, d] = String(s).split("-").map(Number); return new Date(y, (m || 1) - 1, d || 1); };
export const today = () => iso(new Date());
export const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
export const addMonths = (s, n) => {
  const d = parse(s), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); d.setDate(Math.min(day, last)); return iso(d);
};
export const diff = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);
export const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
export const fmt = (s) => {
  if (!validDate(s)) return "";
  const d = parse(s); const o = { month: "short", day: "numeric" };
  if (d.getFullYear() !== new Date().getFullYear()) o.year = "numeric";
  return d.toLocaleDateString(undefined, o);
};
export const fmtLong = (s) => parse(s).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
export const thisYear = () => new Date().getFullYear();
export function when(s) {
  const n = diff(today(), s);
  if (n < -1) return { text: `${-n} days late`, tone: "bad" };
  if (n === -1) return { text: "Yesterday", tone: "bad" };
  if (n === 0) return { text: "Today", tone: "warn" };
  if (n === 1) return { text: "Tomorrow", tone: "warn" };
  if (n <= 6) return { text: parse(s).toLocaleDateString(undefined, { weekday: "short" }), tone: "" };
  return { text: fmt(s), tone: "" };
}

/* ---------- text ---------- */
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const rid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
export const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "there";
export const initials = (n) => String(n || "?").trim().split(/\s+/).filter((w) => /^[\p{L}\d]/u.test(w)).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
export const clone = (o) => JSON.parse(JSON.stringify(o));
export const telHref = (p) => "tel:" + String(p || "").replace(/[^\d+]/g, "");
export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
export const smsHref = (p, body) => `sms:${String(p || "").replace(/[^\d+]/g, "")}${isIOS() ? "&" : "?"}body=${encodeURIComponent(body)}`;
export const mailHref = (e, subject, body) => `mailto:${encodeURIComponent(e)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

/* ---------- colour ---------- */
export function readableOn(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || ""); if (!m) return "#ffffff";
  const n = parseInt(m[1], 16), ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const L = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  return L > 0.42 ? "#111811" : "#ffffff";
}
export const BRAND_SWATCHES = ["#1d6b3f", "#0f5e8c", "#b23a2c", "#c26a12", "#5b3fa0", "#0d7a74", "#22303c", "#8a6a12"];

/** Shrinks an uploaded logo to a small PNG data URL so it can live in the database. */
export function fileToLogo(file, max = 320) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type)) return reject(new Error("Choose an image file (PNG, JPG or SVG)."));
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url); resolve(c.toDataURL("image/png"));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That image couldn't be read.")); };
    img.src = url;
  });
}

/** A square home-screen icon from the company logo (or initials) on its brand colour. */
export function makeAppIcon(org, size = 180) {
  return new Promise((resolve) => {
    const c = document.createElement("canvas"); c.width = c.height = size; const g = c.getContext("2d");
    g.fillStyle = org.logo ? "#ffffff" : org.brand_color || "#1d6b3f"; g.fillRect(0, 0, size, size);
    const done = () => resolve(c.toDataURL("image/png"));
    if (org.logo) {
      const img = new Image();
      img.onload = () => { const pad = size * 0.14, box = size - pad * 2, s = Math.min(box / img.width, box / img.height); const w = img.width * s, h = img.height * s; g.drawImage(img, (size - w) / 2, (size - h) / 2, w, h); done(); };
      img.onerror = done; img.src = org.logo;
    } else {
      g.fillStyle = readableOn(org.brand_color); g.font = `700 ${size * 0.42}px system-ui, sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(initials(org.name), size / 2, size / 2 + size * 0.02); done();
    }
  });
}

/* ---------- money ---------- */
export const money = (v, cur = "CAD") => (Number(v) || 0).toLocaleString(undefined, { style: "currency", currency: cur, maximumFractionDigits: 0 });

/* ---------- icons (stroke icons, 24px grid) ---------- */
const P = {
  today: '<path d="M4 6h16M4 12h10M4 18h7"/><path d="M17 15l2 2 3-4"/>',
  calendar: '<path d="M8 2v4M16 2v4"/><rect x="3" y="4" width="18" height="18" rx="3"/><path d="M3 10h18M8 14h3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  doc: '<path d="M14 3H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5M16 4.6a3.5 3.5 0 010 6.8M18.3 14.9c1.7.8 2.8 2.5 3.2 5.1"/>',
  leads: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
  phone: '<path d="M22 16.9v3a2 2 0 01-2.2 2 19.8 19.8 0 01-8.6-3.1 19.5 19.5 0 01-6-6A19.8 19.8 0 012.1 4.2 2 2 0 014.1 2h3a2 2 0 012 1.7c.1 1 .4 1.9.7 2.8a2 2 0 01-.5 2.1L8 9.9a16 16 0 006 6l1.3-1.3a2 2 0 012.1-.4c.9.3 1.8.6 2.8.7a2 2 0 011.7 2z"/>',
  message: '<path d="M21 12a8.5 8.5 0 01-12.5 7.5L3 21l1.5-5.5A8.5 8.5 0 1121 12z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  map: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0114 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  bell: '<path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 01-3.4 0"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 00-5.4 5.2L3 17.8V21h3.2l6.3-6.3a4 4 0 005.2-5.4l-2.6 2.6-2.8-.7-.7-2.8z"/>',
  building: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1M10 21v-3h4v3"/>',
  team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M19 8v6M16 11h6"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4.2-6 8-6s7 2 8 6"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>',
  send: '<path d="M22 2L11 13M22 2l-7 20-4-9-9-4z"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>',
  trash: '<path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M6 6l1 14a2 2 0 002 2h6a2 2 0 002-2l1-14"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  swap: '<path d="M7 7h13l-4-4M17 17H4l4 4"/>',
  share: '<path d="M12 3v12M8 7l4-4 4 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>',
  flame: '<path d="M12 22c4 0 7-2.7 7-6.8 0-3.5-2.4-6.2-4.2-8.2-.5 2-1.6 3.2-2.8 3.2 0-3-1.5-5.8-4-8.2.2 3.7-3 6.3-3 10.5C5 19.5 8 22 12 22z"/>',
  snow: '<path d="M12 2v20M4.9 7l14.2 10M4.9 17L19.1 7M9 4l3 2 3-2M9 20l3-2 3 2"/>',
};
export const icon = (name, size = 22) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;

/* ---------- business rules ---------- */
export const VISIT_TYPES = ["Maintenance", "Repair", "Install", "Estimate", "Other"];
export const EQUIP_TYPES = ["Furnace", "Air conditioner", "Heat pump", "Boiler", "Ductless mini-split", "Water heater", "Fireplace", "Gas line (BBQ, range)", "Unit heater", "HRV/ERV", "Humidifier", "Thermostat", "Other"];
export const SOURCES = ["Google", "Referral", "Facebook", "Repeat customer", "Yard sign", "Home show", "Other"];
export const HEAT = ["Furnace", "Boiler", "Heat pump", "Ductless mini-split", "Fireplace", "Unit heater"];
export const COOL = ["Air conditioner", "Heat pump", "Ductless mini-split"];
export const DEFAULT_SETTINGS = {
  ownerName: "", planName: "Comfort Plan", planPrice: 199, planInterval: 6, replaceAge: 15, avgReplacement: 9000,
  currency: "CAD", timezone: "America/Toronto", remindDaysBefore: 14, autoKinds: ["maint", "review", "checkin"],
};
/** A company's maintenance plans (older companies have a single plan stored as planName/planPrice/planInterval). */
export function plansOf(org) {
  const s = { ...DEFAULT_SETTINGS, ...((org && org.settings) || {}) };
  if (Array.isArray(s.plans)) return s.plans;
  return [{ id: "default", name: s.planName, price: Number(s.planPrice) || 0, interval: Number(s.planInterval) || 6 }];
}
/** The name to show for a customer's plan. */
export function planName(c, org) {
  if (!c.plan || !c.plan.active) return "";
  const p = plansOf(org).find((x) => x.id === c.plan.planId);
  return c.plan.name || (p && p.name) || (plansOf(org)[0] || {}).name || "Maintenance plan";
}
export const FU_KIND = { review: "Ask for a review", checkin: "Check in after the job", quote: "Follow up on a quote", maint: "Book a tune-up", custom: "Follow up" };

export const visitsSorted = (c) => [...(c.visits || [])].sort((a, b) => (a.date < b.date ? 1 : -1));
export const lastVisit = (c, type) => visitsSorted(c).find((v) => !type || v.type === type) || null;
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
export const equipAge = (e) => { const y = Number(e.installYear); return y ? thisYear() - y : null; };
export const openFollowups = (c) => (c.followups || []).filter((f) => !f.done);
export const season = () => { const m = new Date().getMonth() + 1; return m >= 3 && m <= 7 ? "cool" : "heat"; };

/** Message wording the owner sends by hand (Text / Email buttons). */
export function draft(kind, c, org, ctx = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(org.settings || {}) };
  const n = firstName(c.name), biz = org.name, me = s.ownerName || "";
  const sig = `\n\n${me ? me + ", " : ""}${biz}${org.phone ? "\n" + org.phone : ""}`;
  const lv = lastVisit(c), md = maintDue(c), e = ctx.e;
  const T = {
    maint: [`Time for your tune-up`, `Hi ${n}, your ${c.plan && c.plan.active ? planName(c, org) + " " : ""}tune-up is due${md ? " around " + fmt(md.date) : ""}. Want me to book you in? Just reply with a day that works.`],
    review: [`Thanks from ${biz}`, `Hi ${n}, thanks for having us out${lv ? " on " + fmt(lv.date) : ""}. If you were happy with the work, a quick Google review would really help a local business like ours${org.review_link ? ": " + org.review_link : "."}`],
    checkin: [`Checking in`, `Hi ${n}, just checking in after our visit${lv ? " on " + fmt(lv.date) : ""}. Is everything running the way it should?`],
    quote: [`Your quote`, `Hi ${n}, following up on the quote we put together for you. Happy to answer any questions or go over the options again. No pressure either way.`],
    replace: [`Planning ahead for your ${e ? e.type.toLowerCase() : "system"}`, `Hi ${n}, your ${e ? e.type.toLowerCase() : "system"} is about ${e ? equipAge(e) : 15} years old${e && e.refrigerant === "R-22" ? " and uses R-22, which is no longer made, so repairs are getting expensive" : ""}. We'd be glad to give you a free replacement quote so you can plan ahead instead of replacing it in an emergency.`],
    plan: (() => { const ps = plansOf(org), p0 = ps[0] || { name: "maintenance plan", price: 0 }; return ps.length > 1
      ? [`Our maintenance plans`, `Hi ${n}, a lot of our customers are on one of our maintenance plans (${ps.map((p) => `${p.name}, ${money(p.price, s.currency)}/yr`).join("; ")}): regular tune-ups, priority booking and fewer surprise breakdowns. Want me to sign you up?`]
      : [`Our ${p0.name}`, `Hi ${n}, a lot of our customers are on our ${p0.name}: regular tune-ups, priority booking and fewer surprise breakdowns for ${money(p0.price, s.currency)} a year. Want me to sign you up?`]; })(),
    warranty: [`Your warranty ends soon`, `Hi ${n}, heads up: the warranty on your ${e ? e.type.toLowerCase() : "equipment"} ends ${e ? fmt(e.warrantyEnd) : "soon"}. It's a good idea to have it checked before then so anything covered gets fixed for free.`],
    winback: [`It's been a while`, `Hi ${n}, it's been a while since we looked at your system. Want to book a quick tune-up before the ${season() === "heat" ? "cold" : "heat"} really sets in?`],
    custom: [`A note from ${biz}`, `Hi ${n}, `],
  };
  const [subject, body] = T[kind] || T.custom;
  return { subject, body: body + sig };
}
export const DRAFT_LABEL = { maint: "Tune-up reminder", review: "Review request", checkin: "Check-in", quote: "Quote follow-up", replace: "Replacement quote", plan: "Plan offer", warranty: "Warranty ending", winback: "Haven't seen you in a while", custom: "Blank message" };

/* ---------- calendar (same rules as the phone-calendar feed in shared/ics.js) ---------- */
export const VISIT_LABEL = { Maintenance: "Tune-up", Repair: "Repair", Install: "Install", Estimate: "Estimate", Other: "Visit" };
export function calendarItems(customers, from, to) {
  const t = today(), inRange = (d) => validDate(d) && d >= from && d <= to, items = [];
  for (const c of customers) {
    const who = c.name || "Customer";
    for (const a of c.appointments || []) if (inRange(a.date)) items.push({ kind: "visit", cid: c.id, date: a.date, time: a.time || "", minutes: Number(a.minutes) || 60, title: `${VISIT_LABEL[a.type] || "Visit"}: ${who}`, sub: a.note || c.address || "", a, c });
    const md = maintDue(c);
    if (md && inRange(md.date) && !bookedTuneUp(c, addDays(md.date, -45)) && !(c.maintSnooze && c.maintSnooze > t)) items.push({ kind: "tuneup", cid: c.id, date: md.date, title: `Tune-up due: ${who}`, sub: md.src === "plan" ? "Plan member" : c.address || "", c });
    for (const f of c.followups || []) if (!f.done && inRange(f.due)) items.push({ kind: "followup", cid: c.id, date: f.due, title: `${f.note || FU_KIND[f.kind] || "Follow up"}: ${who}`, sub: "", f, c });
    for (const e of c.equipment || []) if (inRange(e.warrantyEnd) && e.warrantyEnd >= t) items.push({ kind: "warranty", cid: c.id, date: e.warrantyEnd, title: `Warranty ends: ${who}`, sub: e.type, c });
  }
  return items.sort((a, b) => (a.date + (a.time || "99") < b.date + (b.time || "99") ? -1 : 1));
}
export const fmtTime = (t) => { if (!/^\d{2}:\d{2}$/.test(t || "")) return ""; const [h, m] = t.split(":").map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); };
