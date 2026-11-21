// Prints a new key pair for push notifications. `npm run setup` does this for you.
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const vapid = {
  publicKey: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)),
  privateKey: (await crypto.subtle.exportKey("jwk", kp.privateKey)).d,
};
if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(vapid, null, 2));
