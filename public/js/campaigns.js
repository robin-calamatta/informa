/* Email campaigns: who may be emailed, ready-made groups, templates, personal details and the footer.
   Shared by the app (to build and preview a campaign) and the reminder service (to send it).

   Canada's anti-spam law (CASL) allows commercial email to people who:
   - agreed to it (here: turned on Automatic reminders, which records the date they agreed), or
   - bought from the company in the last 2 years (implied consent), or
   - asked the company something in the last 6 months (we use "added as a customer in the last 6 months").
   Every message must say who it's from, include a way to reach the sender (mailing address plus phone,
   email or website), and include a working unsubscribe link. Unsubscribing must be honoured. */

const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (date, n) => iso(new Date(new Date(date + "T12:00:00Z").getTime() + n * DAY));
const lastJob = (c) => (c.visits || []).map((v) => v.date).filter(Boolean).sort().pop() || null;

/** Why a customer can or can't be emailed. ok=false always wins for unsubscribed or no address. */
export function emailStatus(c, today, mode = "implied") {
  const email = String(c.email || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, why: "no-email" };
  if (c.emailOptOut || (c.autoNotify && c.autoNotify.optedOutAt && !c.autoNotify.on)) return { ok: false, why: "unsubscribed" };
  if (c.autoNotify && c.autoNotify.on && c.autoNotify.email !== false) return { ok: true, why: "agreed" };
  if (c.emailConsent) return { ok: true, why: "agreed" };
  if (mode === "express") return { ok: false, why: "no-permission" };
  const job = lastJob(c);
  if (job && job >= addDays(today, -730)) return { ok: true, why: "customer" };          // bought in the last 2 years
  if (c.createdAt && c.createdAt >= addDays(today, -182)) return { ok: true, why: "new" };  // recent enquiry
  return { ok: false, why: "no-permission" };
}
export const WHY_LABEL = { "no-email": "No email address", unsubscribed: "Unsubscribed", "no-permission": "No permission (no job in 2 years and hasn't agreed)", agreed: "Agreed to emails", customer: "Customer in the last 2 years", new: "New in the last 6 months" };

/** Ready-made groups. Each returns true for customers in the group (before the permission check). */
export function groups(today, maintDue, settings = {}) {
  const replaceAge = Number(settings.replaceAge) || 15, year = Number(today.slice(0, 4));
  const age = (e) => (e && e.installYear ? year - Number(e.installYear) : null);
  return [
    { id: "all", label: "Everyone", test: () => true },
    { id: "due", label: "Due for a tune-up (next 60 days or overdue)", test: (c) => { const d = maintDue(c); return !!(d && d.date <= addDays(today, 60)); } },
    { id: "plan", label: "Maintenance plan members", test: (c) => !!(c.plan && c.plan.active) },
    { id: "noplan", label: "Not on a maintenance plan", test: (c) => !(c.plan && c.plan.active) },
    { id: "lapsed", label: "No job in over a year", test: (c) => { const j = lastJob(c); return !!j && j < addDays(today, -365); } },
    { id: "old", label: `Systems ${replaceAge}+ years old`, test: (c) => (c.equipment || []).some((e) => (age(e) ?? 0) >= replaceAge) },
    { id: "ac", label: "Has air conditioning", test: (c) => (c.equipment || []).some((e) => /a\/?c|air cond|heat pump|mini/i.test(e.type || "")) },
    { id: "custom", label: "Choose people myself", test: () => true },
  ];
}

/** Starting points. {first name} etc. are filled in for each customer. */
export const TEMPLATES = [
  { id: "blank", label: "Start from scratch", subject: "", body: "Hi {first name},\n\n\n\nThanks,\n{company}" },
  { id: "fall", label: "Fall furnace tune-up", subject: "Time to get your furnace ready for winter", body: "Hi {first name},\n\nCold weather is on the way. A quick tune-up now keeps your furnace running safely and efficiently, and helps avoid a no-heat call on the coldest night of the year.\n\nReply to this email or call us at {company phone} to book a time that works for you.\n\nThanks,\n{company}" },
  { id: "spring", label: "Spring AC check", subject: "Get your air conditioning ready for summer", body: "Hi {first name},\n\nBefore the first heat wave, we can check your air conditioner, clean the coils and make sure it's ready to keep you cool.\n\nReply to this email or call {company phone} to book.\n\nThanks,\n{company}" },
  { id: "due", label: "Your tune-up is due", subject: "Your tune-up is due {next tune-up}", body: "Hi {first name},\n\nYour next tune-up is due {next tune-up}. Reply to this email or call {company phone} and we'll find a time that suits you.\n\nThanks,\n{company}" },
  { id: "plan", label: "Join our maintenance plan", subject: "Never think about your tune-ups again", body: "Hi {first name},\n\nOur maintenance plan covers your regular tune-ups, with priority booking and reminders so you never have to remember.\n\nReply to this email or call {company phone} to sign up or ask questions.\n\nThanks,\n{company}" },
  { id: "holiday", label: "Holiday hours", subject: "Our holiday hours", body: "Hi {first name},\n\nHere are our hours over the holidays:\n\n- \n- \n\nFor a no-heat emergency, call {company phone}.\n\nHappy holidays,\n{company}" },
  { id: "review", label: "Ask for a review", subject: "Could you spare a minute?", body: "Hi {first name},\n\nThanks for choosing {company}. If you were happy with our work, a quick review helps other homeowners find us:\n\n{review link}\n\nThank you!\n{company}" },
];
export const TAGS = ["first name", "full name", "next tune-up", "company", "company phone", "review link"];

const BUSINESSY = /\b(inc|ltd|llc|corp|co|company|dental|clinic|caf[eé]|restaurant|services?|family|properties|church|school|group|holdings|hvac|plumbing|the)\b/i;
/** "Marchetti, Linda" → Linda; "Linda Marchetti" → Linda; "Precision Dental" → there. */
export function firstName(name) {
  const n = String(name || "").trim();
  if (!n) return "there";
  if (n.includes(",")) { const f = n.split(",")[1].trim().split(/\s+/)[0]; if (f) return f; }
  if (BUSINESSY.test(n) || /&| and /i.test(n)) return "there";
  return n.split(/\s+/)[0];
}
const fmtLong = (d) => (d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "soon");

/** The message for one customer: personal details filled in, plus the footer the law requires. */
export function renderEmail({ subject, body }, c, org, { maintDue, unsubUrl } = {}) {
  const s = org.settings || {};
  const due = maintDue ? maintDue(c) : null;
  const vals = {
    "first name": firstName(c.name), "full name": c.name || "", "next tune-up": fmtLong(due && due.date),
    company: org.name || "", "company phone": org.phone || "", "review link": org.review_link || "",
  };
  const fill = (t) => String(t || "").replace(/\{([a-z -]+)\}/gi, (m, k) => (k.toLowerCase() in vals ? vals[k.toLowerCase()] : m));
  const contact = [org.phone, org.email, org.website].filter(Boolean).join(" · ");
  const footer = ["--", org.name, s.mailingAddress, contact, `You're getting this because you're a customer of ${org.name}.`,
    unsubUrl ? `Unsubscribe: ${unsubUrl}` : "Unsubscribe: [link added when sent]"].filter(Boolean).join("\n");
  return { subject: fill(subject).replace(/\s+/g, " ").trim().slice(0, 200), text: `${fill(body).trim()}\n\n${footer}` };
}
