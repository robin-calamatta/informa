import assert from "node:assert/strict";
import crypto from "node:crypto";
import ece from "http_ece";
import { encryptPayload, vapidHeader, b64uEncode, b64uDecode } from "../shared/push.js";
import { runOrg, buildMessage, toE164, orgSettings } from "../shared/notify.js";
import { addDays, addMonths, diff, todayIn, maintDue } from "../shared/logic.js";

// --- date rules
assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
assert.equal(addDays("2026-12-31", 1), "2027-01-01");
assert.equal(diff("2026-11-20", "2026-11-18"), -2);
assert.match(todayIn("America/Toronto"), /^\d{4}-\d{2}-\d{2}$/);
assert.equal(maintDue({ visits: [{ date: "2025-11-05", type: "Maintenance" }] }).date, "2026-11-05");
assert.equal(toE164("705-555-0142"), "+17055550142");

// --- browser side of push: a real P-256 key pair and auth secret, like a phone would make
const ua = crypto.createECDH("prime256v1"); ua.generateKeys();
const authSecret = crypto.randomBytes(16);
const sub = { endpoint: "https://web.push.apple.com/abc", p256dh: b64uEncode(ua.getPublicKey()), auth: b64uEncode(authSecret) };
const body = await encryptPayload(sub, JSON.stringify({ title: "Hi", body: "Test ✓" }));
const plain = ece.decrypt(Buffer.from(body), { version: "aes128gcm", privateKey: ua, dh: undefined, authSecret });
assert.deepEqual(JSON.parse(plain.toString()), { title: "Hi", body: "Test ✓" }, "push payload decrypts with the reference library");

// --- VAPID token verifies with the public key
const kp = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const env = { VAPID_PUBLIC_KEY: b64uEncode(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey)), VAPID_PRIVATE_KEY: (await globalThis.crypto.subtle.exportKey("jwk", kp.privateKey)).d, APP_URL: "https://app.example.com" };
const h = await vapidHeader(sub.endpoint, env);
const [, jwt, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
const [hd, cl, sig] = jwt.split(".");
const ok = await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, kp.publicKey, b64uDecode(sig), new TextEncoder().encode(`${hd}.${cl}`));
assert.ok(ok, "VAPID signature verifies");
const claims = JSON.parse(Buffer.from(b64uDecode(cl)).toString());
assert.equal(claims.aud, "https://web.push.apple.com"); assert.equal(k, env.VAPID_PUBLIC_KEY);

// --- reminder run against a fake store and fake network
const T = "2026-11-20";
const org = { id: "org1", name: "Greenleaf Mechanical", phone: "(905) 724-0636", email: "jayden@greenleafmech.com", review_link: "https://g.page/r/test", brand_color: "#226633", settings: { ownerName: "Jayden" } };
const customers = [
  { id: "c1", unsub_token: "tok1", data: { name: "Linda Marchetti", email: "linda@example.com", phone: "705-555-0142", autoNotify: { on: true, email: true, sms: true },
      visits: [{ date: "2025-11-25", type: "Maintenance" }], followups: [] } },                      // tune-up due in 5 days -> email + text
  { id: "c2", unsub_token: "tok2", data: { name: "Sophie T", email: "sophie@example.com", autoNotify: { on: true, email: true },
      visits: [{ date: "2026-11-17", type: "Install" }], followups: [{ id: "f1", kind: "review", due: "2026-11-19", done: false }, { id: "f2", kind: "quote", due: "2026-11-18", done: false }] } },
  { id: "c3", unsub_token: "tok3", data: { name: "No Consent", email: "nc@example.com", visits: [{ date: "2025-11-25", type: "Maintenance" }] } }, // never contacted
];
const logs = [], saved = {};
const store = {
  customers: async () => customers.map((c) => ({ ...c, data: structuredClone(c.data) })),
  integration: async () => ({ textbee_api_key: "tb-key" }),
  sent: async (d) => logs.some((l) => l.dedupe === d && l.status === "sent"),
  log: async (r) => logs.push(r),
  saveCustomer: async (o, id, data) => { saved[id] = data; },
  pushSubs: async () => [sub],
  deleteSub: async () => {},
};
const calls = [];
const fakeFetch = async (url, init) => { calls.push({ url, init }); return new Response("{}", { status: url.includes("push") ? 201 : 200 }); };
const fullEnv = { ...env, RESEND_API_KEY: "re_x", EMAIL_FROM_ADDRESS: "reminders@informa.app" };

const dry = await runOrg(fullEnv, store, org, { today: T, dry: true, fetch: fakeFetch });
assert.equal(calls.length, 0, "preview sends nothing"); assert.equal(dry.sent.length, 3);

const r1 = await runOrg(fullEnv, store, org, { today: T, fetch: fakeFetch });
assert.deepEqual(r1.sent.map((x) => `${x.customer}:${x.kind}:${x.channel}`).sort(), ["Linda Marchetti:maint:email", "Linda Marchetti:maint:sms", "Sophie T:review:email"]);
const email = calls.find((c) => c.url.includes("resend") && JSON.parse(c.init.body).to[0] === "linda@example.com");
const eb = JSON.parse(email.init.body);
assert.equal(eb.from, "Greenleaf Mechanical <reminders@informa.app>"); assert.equal(eb.reply_to, "jayden@greenleafmech.com");
assert.match(eb.html, /#226633/); assert.match(eb.text, /app\.example\.com\/u\/tok1/);
const sms = JSON.parse(calls.find((c) => c.url.includes("textbee")).init.body);
assert.deepEqual(sms.recipients, ["+17055550142"]); assert.match(sms.message, /Reply STOP/);
assert.ok(!calls.some((c) => c.init.body && String(c.init.body).includes("nc@example.com")), "no consent, no message");
assert.equal(saved.c2.followups.find((f) => f.id === "f1").done, true, "review follow-up marked done");
assert.equal(saved.c2.followups.find((f) => f.id === "f2").done, false, "quote follow-ups stay manual");
assert.ok(calls.some((c) => c.url === sub.endpoint), "morning summary pushed");
assert.match(r1.digest.text, /reminders sent for you/);

calls.length = 0;
const r2 = await runOrg(fullEnv, store, org, { today: T, fetch: fakeFetch });
assert.equal(r2.sent.length, 0, "nothing goes out twice"); assert.ok(!calls.some((c) => c.url.includes("resend") || c.url.includes("textbee")));
assert.ok(!calls.some((c) => c.url === sub.endpoint), "summary only once a day");

const m = buildMessage("maint", customers[0].data, orgSettings(org), { due: "2026-11-25" });
console.log("\nSample email subject:", m.subject, "\n" + m.text, "\n\nSample text:", m.sms);
console.log("\nreminder tests passed");
