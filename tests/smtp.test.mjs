// Runs the SMTP client against a fake mail server that speaks just enough SMTP.
import net from "node:net";
import { Duplex } from "node:stream";
import assert from "node:assert/strict";
import { smtpSend } from "../shared/smtp.js";

function fakeServer({ password = "apppassword" } = {}) {
  const got = { auth: null, logins: 0, from: null, to: null, tos: [], data: "" };
  const server = net.createServer((s) => {
    let buf = "", inData = false;
    s.write("220 smtp.fake ESMTP\r\n");
    s.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) { if (line === ".") { inData = false; s.write("250 2.0.0 OK queued\r\n"); } else got.data += line + "\n"; continue; }
        if (line.startsWith("EHLO")) s.write("250-smtp.fake\r\n250-AUTH PLAIN LOGIN\r\n250 SMTPUTF8\r\n");
        else if (line.startsWith("AUTH PLAIN")) {
          const [, u, p] = Buffer.from(line.slice(11), "base64").toString().split("\0");
          got.auth = u; got.logins++; s.write(p === password ? "235 2.7.0 Accepted\r\n" : "535 5.7.8 Username and Password not accepted\r\n");
        } else if (line.startsWith("MAIL FROM")) { got.from = line; s.write("250 OK\r\n"); }
        else if (line.startsWith("RCPT TO")) { got.to = line; got.tos.push(line); s.write(line.includes("bounce@") ? "550 5.1.1 No such user\r\n" : "250 OK\r\n"); }
        else if (line === "RSET") s.write("250 OK\r\n");
        else if (line === "DATA") { inData = true; s.write("354 Go ahead\r\n"); }
        else if (line === "QUIT") { s.write("221 Bye\r\n"); s.end(); }
      }
    });
  });
  return new Promise((r) => server.listen(0, () => r({ server, port: server.address().port, got })));
}
const connect = (host, port) => new Promise((res) => {
  const sock = net.connect(port, "127.0.0.1", () => { const { readable, writable } = Duplex.toWeb(sock); res({ readable, writable, close: () => sock.destroy() }); });
});

const { server, port, got } = await fakeServer();
const r = await smtpSend({ host: "x", port, user: "greenleaf.mech@gmail.com", pass: "apppassword", to: "linda@example.com", fromName: "Greenleaf Mechanical",
  replyTo: "jayden@greenleafmech.com", subject: "Time for your tune-up ✓", text: "Hi Linda,\n.leading dot line\nThanks", html: "<p>Hi Linda</p>",
  headers: { "List-Unsubscribe": "<https://app.example/u/tok>" } }, connect);
assert.deepEqual(r, { ok: true, detail: "" });
assert.equal(got.auth, "greenleaf.mech@gmail.com");
assert.equal(got.to, "RCPT TO:<linda@example.com>");
assert.match(got.data, /^From: "Greenleaf Mechanical" <greenleaf.mech@gmail.com>/m);
assert.match(got.data, /^Reply-To: <jayden@greenleafmech.com>/m);
assert.match(got.data, /^Subject: =\?UTF-8\?B\?/m);
assert.match(got.data, /^List-Unsubscribe: <https:\/\/app.example\/u\/tok>/m);
const textPart = got.data.split("Content-Transfer-Encoding: base64\n\n")[1].split("\n--")[0].replace(/\n/g, "");
assert.equal(Buffer.from(textPart, "base64").toString(), "Hi Linda,\n.leading dot line\nThanks");

const bad = await smtpSend({ host: "x", port, user: "a@gmail.com", pass: "wrong", to: "b@example.com", subject: "s", text: "t" }, connect);
assert.equal(bad.ok, false); assert.match(bad.detail, /Gmail rejected the sign-in/);
// A company with Gmail connected: its automatic reminders go out through its own Gmail, not Resend.
const { runOrg } = await import("../shared/notify.js");
got.data = ""; got.to = null; got.tos = []; got.logins = 0;
const org = { id: "o1", name: "Greenleaf Mechanical", phone: "(905) 724-0636", email: "jayden@greenleafmech.com", brand_color: "#226633", settings: {} };
const T = "2026-11-20";
const store = {
  integration: async () => ({ gmail_address: "greenleaf.mech@gmail.com", gmail_app_password: "apppassword" }),
  customers: async () => [
    { id: "c1", unsub_token: "tok1", data: { name: "Linda M", email: "linda@example.com", autoNotify: { on: true, email: true }, visits: [{ date: "2025-11-25", type: "Maintenance" }], plan: { active: true, name: "Gold Plan", nextDue: "2026-11-25" } } },
    { id: "c2", unsub_token: "tok2", data: { name: "Bad Address", email: "bounce@example.com", autoNotify: { on: true, email: true }, visits: [{ date: "2025-11-26", type: "Maintenance" }] } },
    { id: "c3", unsub_token: "tok3", data: { name: "Raj P", email: "raj@example.com", autoNotify: { on: true, email: true }, visits: [{ date: "2025-11-27", type: "Maintenance" }] } },
  ],
  sent: async () => false, log: async () => {}, saveCustomer: async () => {}, pushSubs: async () => [], deleteSub: async () => {},
};
let resendCalled = false;
const rep = await runOrg({ APP_URL: "https://app.example", RESEND_API_KEY: "re_x", EMAIL_FROM_ADDRESS: "x@informa.app" }, store, org,
  { today: T, connect: (h, p) => connect(h, port), fetch: async () => { resendCalled = true; return new Response("{}"); } });
assert.deepEqual(rep.sent.map((x) => x.customer), ["Linda M", "Raj P"], "one bad address doesn't stop the rest");
assert.equal(rep.failed.length, 1);
assert.equal(resendCalled, false, "Gmail used instead of Resend");
assert.equal(got.logins, 1, "one Gmail sign-in for the whole run");
assert.deepEqual(got.tos, ["RCPT TO:<linda@example.com>", "RCPT TO:<bounce@example.com>", "RCPT TO:<raj@example.com>"]);
assert.match(got.data, /^Subject: Time for your Gold Plan tune-up/m);
assert.doesNotMatch(got.data, /List-Unsubscribe|Reply-To|text\/html|Message-ID/, "plain personal-style email through Gmail");
assert.match(got.data, /^Content-Type: text\/plain/m);

// Sending a message written in the app.
const { sendManualEmail } = await import("../shared/notify.js");
got.logins = 0;
const man = await sendManualEmail({}, org, await store.integration(), "linda@example.com", "Your quote", "Hi Linda,\nFollowing up.\n\nRobin", { connect: (h, p) => connect(h, port) });
assert.equal(man.ok, true); assert.equal(got.logins, 1);
server.close();
console.log("smtp tests passed");
