// Sends one browser notification with Node's own crypto, no extra packages.
//   RFC 8291  the message is encrypted so only the citizen's browser can read it
//   RFC 8292  the request is signed so the notification service knows the sender

const crypto = require("node:crypto");

const b64 = (v) => Buffer.from(v).toString("base64url");
const raw = (s) => Buffer.from(s, "base64url");
const hkdf = (secret, salt, info, size) => Buffer.from(crypto.hkdfSync("sha256", secret, salt, info, size));

/** A signing key pair: publicKey is given to browsers, privateKey stays on the server. */
function makeKeys() {
  const { x, y, d } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  return { publicKey: b64(Buffer.concat([Buffer.from([4]), raw(x), raw(y)])), privateKey: d };
}

function encrypt(device, payload) {
  const theirs = raw(device.keys.p256dh);
  const once = crypto.createECDH("prime256v1");
  const ours = once.generateKeys();
  const secret = hkdf(once.computeSecret(theirs), raw(device.keys.auth), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const salt = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-128-gcm", hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16), hkdf(secret, salt, "Content-Encoding: nonce\0", 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([ours.length]), ours, cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}

function authorization(endpoint, { subject, publicKey, privateKey }) {
  const pub = raw(publicKey);
  const key = crypto.createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)), d: privateKey } });
  const text = `${b64(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }))}`;
  return `vapid t=${text}.${b64(crypto.sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }))}, k=${publicKey}`;
}

async function sendPush(device, payload, vapid, { fetchImpl = fetch, timeout = 6000 } = {}) {
  const r = await fetchImpl(device.endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout), body: encrypt(device, payload),
    headers: { Authorization: authorization(device.endpoint, vapid), "Content-Type": "application/octet-stream", "Content-Encoding": "aes128gcm", TTL: "86400", Urgency: "high" },
  });
  if (!r.ok) throw Object.assign(new Error(`notification service answered ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`), { statusCode: r.status });
}

module.exports = { makeKeys, sendPush };
