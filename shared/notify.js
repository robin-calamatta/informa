// The daily job, per company: emails/texts customers who opted in, then pushes a morning summary to the team.
// Storage is passed in (see reminder-worker/src/store.js) so this logic can be tested without a database.
import { DEFAULT_SETTINGS, todayIn, maintDue, diff, firstName, lastVisit, bookedTuneUp } from "./logic.js";
import { sendPush, pushConfigured } from "./push.js";
import { smtpSend, openSmtp } from "./smtp.js";

export const channels = (env) => ({ email: !!(env.RESEND_API_KEY && env.EMAIL_FROM_ADDRESS), push: pushConfigured(env) });

/** A company's row plus its settings, flattened into what messages need. */
export function orgSettings(org) {
  return {
    ...DEFAULT_SETTINGS, ...(org.settings || {}),
    businessName: org.name, phone: org.phone || "", replyEmail: org.email || "",
    reviewLink: org.review_link || "", brandColor: org.brand_color || "#1d6b3f",
  };
}

/** Ten-digit North American numbers become +1XXXXXXXXXX. */
export function toE164(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d[0] === "1") return "+" + d;
  return d.length >= 8 ? "+" + d : null;
}

const fmtLong = (s) => new Date(s + "T12:00:00Z").toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Wording for each automatic message. */
export function buildMessage(kind, c, s, ctx = {}) {
  const n = firstName(c.name);
  const biz = s.businessName;
  const sign = `${s.ownerName ? s.ownerName + ", " : ""}${biz}${s.phone ? " · " + s.phone : ""}`;
  const lv = lastVisit(c);
  let subject, lines;
  if (kind === "maint") {
    const plan = c.plan && c.plan.active ? c.plan.name || s.planName : "";
    subject = `Time for your ${plan ? plan + " " : ""}tune-up`;
    lines = [
      `Hi ${n},`,
      `Your ${plan ? plan + " " : ""}tune-up is coming up${ctx.due ? " (due around " + fmtLong(ctx.due) + ")" : ""}. Regular tune-ups keep your system running safely and help prevent breakdowns when you need it most.`,
      `Just reply to this message${s.phone ? " or call " + s.phone : ""} with a day that works and we'll get you booked.`,
    ];
  } else if (kind === "review") {
    subject = `Thanks for choosing ${biz}`;
    lines = [
      `Hi ${n},`,
      `Thanks for having us out${lv ? " on " + fmtLong(lv.date) : ""}. If you were happy with the work, a quick Google review would mean a lot to a local business like ours.`,
      s.reviewLink ? `Leave a review: ${s.reviewLink}` : `Just search "${biz}" on Google to leave a review.`,
    ];
  } else {
    subject = `Checking in after your ${lv ? lv.type.toLowerCase() : "service"}`;
    lines = [
      `Hi ${n},`,
      `Just checking in after our visit${lv ? " on " + fmtLong(lv.date) : ""}. Is everything running the way it should?`,
      `If anything seems off, reply here${s.phone ? " or call " + s.phone : ""} and we'll take care of it.`,
    ];
  }
  const text = [...lines, "", sign].join("\n");
  const short = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone: "UTC" });
  const smsBody = kind === "maint"
    ? `your tune-up is due${ctx.due ? " around " + short(ctx.due) : " soon"}. Reply with a day that works and we'll book you in.`
    : kind === "review"
      ? `thanks for choosing us! If you were happy, a quick review helps a lot${s.reviewLink ? ": " + s.reviewLink : "."}`
      : `just checking everything is running well since our visit. Reply if anything seems off.`;
  const sms = `Hi ${n}, it's ${biz}: ${smsBody} Reply STOP to opt out.`;
  return { subject, text, sms, lines, sign };
}

function emailHtml(msg, s, unsubUrl) {
  const biz = escHtml(s.businessName);
  const color = /^#[0-9a-f]{6}$/i.test(s.brandColor) ? s.brandColor : "#1d6b3f";
  const para = msg.lines.map((l) => `<p style="margin:0 0 14px">${escHtml(l).replace(/(https?:\/\/[^\s<]+)/g, `<a href="$1" style="color:${color}">$1</a>`)}</p>`).join("");
  return `<!doctype html><html><body style="margin:0;background:#f3f5f4;font-family:Arial,Helvetica,sans-serif;color:#17241c">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f4;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:${color};color:#ffffff;padding:18px 24px;font-size:18px;font-weight:bold">${biz}</td></tr>
<tr><td style="padding:24px;font-size:16px;line-height:1.5">${para}<p style="margin:18px 0 0;color:#4d5d53">${escHtml(msg.sign)}</p></td></tr>
${unsubUrl ? `<tr><td style="padding:14px 24px;background:#f7f9f8;color:#6b7a70;font-size:12px;line-height:1.5">You're getting this because you asked ${biz} to send service reminders. <a href="${unsubUrl}" style="color:#6b7a70">Stop these reminders</a>.</td></tr>` : ""}
</table></td></tr></table></body></html>`;
}

export async function sendEmail(env, to, msg, s, unsubUrl, fetchImpl = fetch) {
  const fromName = String(s.businessName).replace(/[<>"]/g, "");
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `${fromName} <${env.EMAIL_FROM_ADDRESS}>`,
      to: [to],
      reply_to: s.replyEmail || undefined,
      subject: msg.subject,
      text: msg.text + (unsubUrl ? `\n\nStop these reminders: ${unsubUrl}` : ""),
      html: emailHtml(msg, s, unsubUrl),
      headers: unsubUrl ? { "List-Unsubscribe": `<${unsubUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {},
    }),
  });
  return { ok: res.ok, detail: res.ok ? "" : (await res.text()).slice(0, 300) };
}

/** The company's own Gmail when connected, otherwise the platform's Resend account. */
export const gmailReady = (integ) => !!(integ && integ.gmail_address && integ.gmail_app_password);
/** One Gmail sign-in shared by every email in a run (opened on first use). */
export function gmailSender(integ, connect) {
  let session = null, failed = "";
  return {
    async send(m) {
      if (failed) return { ok: false, detail: failed };
      if (!session) {
        try { session = await openSmtp({ user: integ.gmail_address, pass: integ.gmail_app_password }, connect); }
        catch (e) { failed = String(e.message || e); return { ok: false, detail: failed }; }
      }
      return session.send(m);
    },
    async close() { if (session) await session.close(); session = null; },
  };
}

export async function deliverEmail(env, integ, to, msg, s, unsubUrl, opts = {}) {
  if (gmailReady(integ)) {
    if (!opts.connect && !opts.gmail) return { ok: false, detail: "Gmail sending isn't available here" };
    // Through Gmail, send what a person would: plain text, from the Gmail address, no list headers.
    const m = { to, fromName: s.businessName, subject: msg.subject, text: msg.text + (unsubUrl ? `\n\nTo stop these reminders: ${unsubUrl}` : "") };
    if (opts.gmail) return opts.gmail.send(m);
    return smtpSend({ ...m, user: integ.gmail_address, pass: integ.gmail_app_password }, opts.connect);
  }
  if (channels(env).email) return sendEmail(env, to, msg, s, unsubUrl, opts.fetch || fetch);
  return { ok: false, detail: "Email isn't set up" };
}

export async function sendSms(integ, phone, text, fetchImpl = fetch) {
  const to = toE164(phone);
  if (!to) return { ok: false, detail: "Phone number isn't valid" };
  const body = { recipients: [to], message: text };
  if (integ.textbee_device_id) body.deviceId = integ.textbee_device_id;
  const res = await fetchImpl("https://api.textbee.dev/api/v1/gateway/send-sms", {
    method: "POST",
    headers: { "x-api-key": integ.textbee_api_key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, detail: res.ok ? "" : (await res.text()).slice(0, 300) };
}

/** Push to every device on this company (optionally just one person's). */
export async function pushOrg(env, store, orgId, message, opts = {}) {
  if (!pushConfigured(env)) return { sent: 0, failed: 0, devices: 0 };
  const subs = await store.pushSubs(orgId, opts.userId);
  let sent = 0, failed = 0;
  for (const sub of subs) {
    try {
      const r = await sendPush(sub, message, env, opts.fetch);
      if (r.ok) sent++;
      else { failed++; if (r.gone) await store.deleteSub(sub.endpoint, orgId); }
    } catch { failed++; }
  }
  return { sent, failed, devices: subs.length };
}

/** One company's reminders. opts.dry = preview only; opts.force = resend today's summary. */
export async function runOrg(env, store, org, opts = {}) {
  const fetchImpl = opts.fetch || fetch;
  const s = orgSettings(org);
  const t = opts.today || todayIn(s.timezone);
  const appUrl = String(env.APP_URL || "").replace(/\/$/, "");
  const integ = (await store.integration(org.id)) || {};
  const canEmail = gmailReady(integ) || channels(env).email;
  const gmail = gmailReady(integ) && opts.connect && !opts.dry ? gmailSender(integ, opts.connect) : null;
  const canSms = !!integ.textbee_api_key;
  const rows = await store.customers(org.id);
  const report = { org: org.name, date: t, sent: [], failed: [], skipped: [], digest: null };

  try {
  for (const row of rows) {
    const c = row.data || {};
    const an = c.autoNotify;
    if (!an || !an.on) continue;
    const unsubUrl = appUrl ? `${appUrl}/u/${row.unsub_token}` : "";
    let changed = false;

    const attempt = async (kind, key, ctx) => {
      const msg = buildMessage(kind, c, s, ctx);
      const routes = [];
      if (an.email && c.email && canEmail) routes.push("email");
      if (an.sms && c.phone && canSms) routes.push("sms");
      if (!routes.length) { report.skipped.push({ customer: c.name, kind, reason: "No way to reach them automatically" }); return false; }
      let anyOk = false;
      for (const route of routes) {
        const dedupe = `${org.id}:${key}:${route}`;
        if (await store.sent(dedupe)) { anyOk = true; continue; }
        if (opts.dry) { report.sent.push({ customer: c.name, kind, channel: route, preview: true }); anyOk = true; continue; }
        let r;
        try { r = route === "email" ? await deliverEmail(env, integ, c.email, msg, s, unsubUrl, { fetch: fetchImpl, connect: opts.connect, gmail }) : await sendSms(integ, c.phone, msg.sms, fetchImpl); }
        catch (e) { r = { ok: false, detail: String((e && e.message) || e) }; }
        if (r.ok) {
          anyOk = true;
          await store.log({ org_id: org.id, dedupe, customer_id: row.id, kind, channel: route, status: "sent", detail: msg.subject });
          (c.contacts = c.contacts || []).push({ date: t, tpl: kind, auto: true, channel: route });
          if (c.contacts.length > 50) c.contacts = c.contacts.slice(-50);
          c.lastContact = t; changed = true;
          report.sent.push({ customer: c.name, kind, channel: route });
        } else {
          await store.log({ org_id: org.id, customer_id: row.id, kind, channel: route, status: "failed", detail: r.detail });
          report.failed.push({ customer: c.name, kind, channel: route, detail: r.detail });
        }
      }
      return anyOk;
    };

    if (s.autoKinds.includes("maint")) {
      const md = maintDue(c);
      if (md && !(c.maintSnooze && c.maintSnooze > t) && !bookedTuneUp(c, t)) {
        const n = diff(t, md.date);
        if (n <= Number(s.remindDaysBefore || 14) && n >= -30) await attempt("maint", `maint:${row.id}:${md.date}`, { due: md.date });
      }
    }
    for (const f of c.followups || []) {
      if (f.done || !["review", "checkin"].includes(f.kind) || !s.autoKinds.includes(f.kind)) continue;
      if (f.due > t || diff(f.due, t) > 14) continue;
      if ((await attempt(f.kind, `fu:${row.id}:${f.id}`, {})) && !opts.dry) { f.done = true; f.doneAt = t; f.autoSent = true; changed = true; }
    }
    if (changed && !opts.dry) await store.saveCustomer(org.id, row.id, c);
  }
  } finally { if (gmail) await gmail.close(); }

  // Morning summary for the team.
  let followups = 0, tuneups = 0;
  for (const row of rows) {
    const c = row.data || {};
    for (const f of c.followups || []) if (!f.done && f.due <= t) followups++;
    const md = maintDue(c);
    if (md && diff(t, md.date) <= 14 && !(c.maintSnooze && c.maintSnooze > t) && !bookedTuneUp(c, t)) tuneups++;
  }
  const autoCount = report.sent.filter((x) => !x.preview).length;
  const visitsToday = rows.reduce((n, r) => n + ((r.data || {}).appointments || []).filter((x) => x.date === t).length, 0);
  report.digest_visits = visitsToday;
  const parts = [];
  if (visitsToday) parts.push(`${visitsToday} visit${visitsToday > 1 ? "s" : ""} booked today`);
  if (followups) parts.push(`${followups} follow-up${followups > 1 ? "s" : ""} to do`);
  if (tuneups) parts.push(`${tuneups} tune-up${tuneups > 1 ? "s" : ""} to book`);
  if (autoCount) parts.push(`${autoCount} reminder${autoCount > 1 ? "s" : ""} sent for you`);
  if (report.failed.length) parts.push(`${report.failed.length} couldn't be sent`);
  report.digest = { followups, tuneups, autoCount, text: parts.join(" · ") };

  if (parts.length && !opts.dry) {
    const key = `${org.id}:digest:${t}`;
    if (opts.force || !(await store.sent(key))) {
      const r = await pushOrg(env, store, org.id, { title: s.businessName, body: parts.join(" · "), url: "/#today", tag: "digest" }, { fetch: fetchImpl });
      report.digest.push = r;
      if (r.sent && !opts.force) await store.log({ org_id: org.id, dedupe: key, kind: "digest", channel: "push", status: "sent", detail: parts.join(" · ") });
    }
  }
  return report;
}

/** Every company, one after another. One company's failure never stops the others. */
export async function runAll(env, store, opts = {}) {
  const out = [];
  // Locked or disabled companies get no reminders until they're back in good standing.
  const active = store.activeOrgIds ? new Set(await store.activeOrgIds()) : null;
  for (const org of await store.orgs()) {
    if (active && !active.has(org.id)) { out.push({ org: org.name, skipped: "not active" }); continue; }
    try { out.push(await runOrg(env, store, org, opts)); }
    catch (e) { out.push({ org: org.name, error: String((e && e.message) || e) }); }
  }
  return out;
}

/** "You've been invited" email, sent when an admin adds someone who doesn't have an account yet. */
export async function sendInviteEmail(env, inv, org, inviter, integ = {}, opts = {}) {
  if (!gmailReady(integ) && !channels(env).email) return { ok: false, detail: "Email isn't set up" };
  const app = String(env.APP_URL || "").replace(/\/$/, "");
  const platform = env.PLATFORM_NAME || "Informa";
  const link = `${app}/?invite=${inv.token}`;
  const roleText = { admin: "an admin", tech: "a technician", viewer: "a team member (view only)" }[inv.role] || "a team member";
  const s = orgSettings(org);
  const msg = {
    subject: `You're invited to join ${org.name}`,
    lines: [`Hi,`, `${inviter.email} added you to ${org.name} on ${platform} as ${roleText}.`, `Create your account with this email address (${inv.email}) to get started: ${link}`],
    sign: platform,
  };
  msg.text = [...msg.lines, "", platform].join("\n");
  const r = await deliverEmail(env, integ, inv.email, msg, { ...s, replyEmail: inviter.email }, "", opts);
  return { ok: r.ok, detail: r.detail };
}

/** Test message so an admin can confirm their email connection works. */
export async function sendTestEmail(env, org, integ, to, opts = {}) {
  const s = orgSettings(org);
  const msg = { subject: `Test email from ${s.businessName}`, lines: ["Hi,", `This is a test from ${env.PLATFORM_NAME || "Informa"}. If you're reading it, automatic reminder emails for ${s.businessName} are working.`], sign: s.businessName };
  msg.text = [...msg.lines, "", msg.sign].join("\n");
  return deliverEmail(env, integ, to, msg, s, "", opts);
}

/** An email someone wrote in the app, sent right away through the company's email. */
export async function sendManualEmail(env, org, integ, to, subject, body, opts = {}) {
  const s = orgSettings(org);
  const text = String(body || "").trim();
  const msg = { subject: String(subject || `A message from ${s.businessName}`).slice(0, 200), text, lines: text.split(/\n/), sign: "" };
  return deliverEmail(env, integ, to, msg, s, "", opts);
}
