// Minimal SMTP client for sending through Gmail (smtp.gmail.com:465, implicit TLS, AUTH PLAIN with an app password).
// `connect(host, port)` must return { readable, writable, close } streams: on Cloudflare that's `cloudflare:sockets`.
// One session signs in once and can send many messages (Google alerts on every sign-in, so fewer is better).

const te = new TextEncoder();
const td = new TextDecoder();
const b64 = (s) => { const bytes = te.encode(s); let bin = ""; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); };
const wrap76 = (s) => s.replace(/(.{76})/g, "$1\r\n");
/** Header words with non-ASCII characters get RFC 2047 encoding. */
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const quoteName = (s) => { const v = String(s).replace(/[\r\n"\\]/g, ""); return /^[\x20-\x7e]*$/.test(v) ? `"${v}"` : encWord(v); };
const clean = (s) => String(s || "").replace(/[\r\n<>]/g, "").trim();

/** A message as plain text (what a person would send) or text + HTML. Gmail adds its own Message-ID. */
export function buildMime({ from, fromName, to, replyTo, subject, text, html, headers = {} }) {
  const head = [
    `From: ${fromName ? quoteName(fromName) + " " : ""}<${clean(from)}>`,
    `To: <${clean(to)}>`,
    ...(replyTo ? [`Reply-To: <${clean(replyTo)}>`] : []),
    `Subject: ${encWord(String(subject).replace(/[\r\n]/g, " "))}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    ...Object.entries(headers).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, " ")}`),
  ];
  if (!html) {
    return [...head, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(text || "")), ""].join("\r\n");
  }
  const boundary = "b_" + crypto.randomUUID().replace(/-/g, "");
  return [
    ...head, `Content-Type: multipart/alternative; boundary="${boundary}"`, "",
    `--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(text || "")),
    `--${boundary}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(html)),
    `--${boundary}--`, "",
  ].join("\r\n");
}

const friendly = (e) => {
  const msg = String((e && e.message) || e);
  return /Sign-in/.test(msg) || (e && e.code === 535)
    ? "Gmail rejected the sign-in. Check the Gmail address and app password in Settings → Reminders → Email."
    : msg.slice(0, 300);
};

/**
 * Opens a signed-in session. Returns { send(message) → {ok, detail}, close() }.
 * Throws (with a friendly message) only if connecting or signing in fails.
 */
export async function openSmtp({ host = "smtp.gmail.com", port = 465, user, pass }, connect) {
  const sock = await connect(host, port);
  const reader = sock.readable.getReader();
  const writer = sock.writable.getWriter();
  let buf = "";
  const reply = async () => {
    for (;;) {
      // A reply is complete when a line has a space after its 3-digit code ("250 OK", not "250-...").
      const m = buf.match(/^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/);
      if (m) { buf = buf.slice(m[0].length); return { code: Number(m[1]), text: m[0].trim() }; }
      const { value, done } = await reader.read();
      if (done) throw new Error("Mail server closed the connection");
      buf += td.decode(value, { stream: true });
    }
  };
  const line = (l) => writer.write(te.encode(l + "\r\n"));
  const expect = async (codes, what) => {
    const r = await reply();
    if (!codes.includes(r.code)) { const e = new Error(`${what}: ${r.text}`); e.code = r.code; throw e; }
    return r;
  };
  const close = async () => { try { await line("QUIT"); await reply(); } catch {} try { sock.close(); } catch {} };
  try {
    await expect([220], "Connect");
    await line("EHLO mail.local"); await expect([250], "EHLO");
    await line(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`); await expect([235], "Sign-in");
  } catch (e) {
    try { sock.close(); } catch {}
    throw new Error(friendly(e));
  }
  let broken = false;
  return {
    async send(msg) {
      if (broken) return { ok: false, detail: "Mail connection was lost" };
      try {
        await line(`MAIL FROM:<${clean(user)}>`); await expect([250], "Sender");
        await line(`RCPT TO:<${clean(msg.to)}>`); await expect([250, 251], "Recipient");
        await line("DATA"); await expect([354], "Data");
        const body = buildMime({ ...msg, from: user }).replace(/\r\n\./g, "\r\n..");
        await writer.write(te.encode(body + "\r\n.\r\n")); await expect([250], "Send");
        return { ok: true, detail: "" };
      } catch (e) {
        // A rejected recipient leaves the session usable; reset and carry on with the next message.
        if (e && e.code) { try { await line("RSET"); await expect([250], "Reset"); } catch { broken = true; } }
        else broken = true;
        return { ok: false, detail: friendly(e) };
      }
    },
    close,
  };
}

/** Sends one message in its own session. Resolves { ok, detail }; never throws. */
export async function smtpSend(opts, connect) {
  let s;
  try { s = await openSmtp(opts, connect); }
  catch (e) { return { ok: false, detail: String(e.message || e) }; }
  try { return await s.send(opts); } finally { await s.close(); }
}
