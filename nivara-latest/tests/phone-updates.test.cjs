// Phone notifications: per device, only the reporter, never blocking a save.
const test = require("node:test");
const assert = require("node:assert/strict");
const reports = require("../api/reports.js");
const updates = require("../api/email-updates.js");
const phone = require("../api/_lib/push.js");
const { keyOfEmail } = require("../api/_lib/mail.js");

const env = { UPSTASH_REDIS_REST_URL: "x", UPSTASH_REDIS_REST_TOKEN: "secret" }; // no mail account
const KEY = keyOfEmail("ravi@example.com"), ID = "NVR-ABCDE";
const device = (n = 1) => ({ endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } });

function setup(sendPush) {
  const kv = new Map(), sent = [];
  const redis = {
    kv,
    async get(k) { return kv.get(k) ?? null; },
    async set(k, v, o) { if (o?.nx && kv.has(k)) return null; kv.set(k, v); return "OK"; },
    async del(k) { return kv.delete(k) ? 1 : 0; },
    async incr(k) { const n = Number(kv.get(k) || 0) + 1; kv.set(k, String(n)); return n; },
    async expire() { return 1; },
    async eval(_s, [doc, , seq], [rev, json]) {
      const cur = kv.get(doc);
      if ((cur ? cur.split("|")[0] : "") !== rev) return -1;
      const n = Number(kv.get(seq) || 0) + 1; kv.set(seq, String(n)); kv.set(doc, `${n}|${json}`); return n;
    },
  };
  const deps = { redis, env, sendPush: sendPush || (async (d, p, v) => { sent.push({ to: d.endpoint, ...JSON.parse(p), v }); }) };
  const R = reports.createHandler(deps), U = updates.createHandler(deps);
  const run = async (h, body, token) => {
    let out; const res = { setHeader() {}, end(b) { out = JSON.parse(b); } };
    await h({ method: "POST", url: "/", headers: { "x-forwarded-for": "1.1.1.1", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body }, res);
    return { ...out, status: res.statusCode };
  };
  return {
    kv, sent, api: (b, t) => run(R, b, t), upd: (b) => run(U, b),
    create: () => run(R, { mode: "push", id: ID, key: KEY, create: { id: ID, title: "Deep pothole", category: "Pothole", status: "Reported", reporterKey: KEY, slaHours: 12 } }),
  };
}

test("works without a mail account, and confirms with a first notification", async () => {
  const s = setup();
  const a = await s.upd({ mode: "push-key" }), b = await s.upd({ mode: "push-key" });
  assert.ok(a.publicKey.length > 80 && a.publicKey === b.publicKey);
  assert.equal((await s.upd({ mode: "push-on", key: KEY, device: device() })).ok, true);
  assert.equal(s.sent[0].title, "Notifications are on");
  assert.equal((await s.upd({ mode: "push-status", key: KEY, endpoint: device().endpoint })).on, true);
  assert.equal((await s.upd({ mode: "push-status", key: KEY, endpoint: device(2).endpoint })).on, false);
  assert.equal((await s.upd({ mode: "join", email: "ravi@example.com" })).status, 503, "email still needs its account");
});

test("every device of the reporter hears about each step; turning one off leaves the other", async () => {
  const s = setup();
  for (const n of [1, 2]) await s.upd({ mode: "push-on", key: KEY, device: device(n) });
  s.sent.length = 0;
  await s.create();
  assert.deepEqual(s.sent.map((m) => m.title), ["We received your report", "We received your report"]);
  await s.upd({ mode: "push-off", key: KEY, endpoint: device(1).endpoint });
  const { token } = await s.api({ mode: "officer", employeeId: "NVR-OFF-2291", code: "secure@123" });
  await s.api({ mode: "push", id: ID, patch: { status: "Acknowledged", officer: { name: "S. Nair", employeeId: "NVR-OFF-3101" } } }, token);
  assert.equal(s.sent.length, 3);
  assert.equal(s.sent[2].to, device(2).endpoint);
  assert.match(s.sent[2].body, /Deep pothole \(NVR-ABCDE\)\. S\. Nair/);
});

test("a device that is gone is forgotten, and failures never stop a save", async () => {
  let fail = null;
  const s = setup(async () => { if (fail) throw fail; });
  await s.upd({ mode: "push-on", key: KEY, device: device() });
  fail = Object.assign(new Error("gone"), { statusCode: 410 });
  assert.equal((await s.create()).ok, true);
  assert.equal(s.kv.has(`${phone.PRE}to:${KEY}`), false);
});

test("only real notification services are accepted", () => {
  const at = (endpoint) => phone.cleanDevice({ ...device(), endpoint });
  for (const ok of ["https://fcm.googleapis.com/fcm/send/x", "https://web.push.apple.com/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-pn1p.notify.windows.com/w/?token=x"]) assert.ok(at(ok), ok);
  for (const no of ["http://fcm.googleapis.com/x", "https://localhost/x", "https://evil.com/fcm.googleapis.com", "https://fcm.googleapis.com.evil.com/x", "https://fcm.googleapis.com:8080/x", "nope"]) assert.equal(at(no), null, no);
});

test("a sent message is signed, and only the citizen's browser can read it", async () => {
  const crypto = require("node:crypto");
  const { makeKeys, sendPush } = require("../api/_lib/web-push.js");
  const browser = crypto.createECDH("prime256v1"), pub = browser.generateKeys(), auth = crypto.randomBytes(16), keys = makeKeys();
  let req;
  await sendPush({ endpoint: "https://web.push.apple.com/x", keys: { p256dh: pub.toString("base64url"), auth: auth.toString("base64url") } }, "नमस्ते", { subject: "https://nivara-xi.vercel.app", ...keys }, { fetchImpl: async (u, o) => { req = o; return { ok: true }; } });
  const [, jwt, k] = req.headers.Authorization.match(/^vapid t=(\S+), k=(\S+)$/);
  const [h, c, sig] = jwt.split("."), p = Buffer.from(k, "base64url");
  const key = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: p.subarray(1, 33).toString("base64url"), y: p.subarray(33).toString("base64url") } });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
  assert.equal(JSON.parse(Buffer.from(c, "base64url")).aud, "https://web.push.apple.com");
  const b = req.body, salt = b.subarray(0, 16), server = b.subarray(21, 86), data = b.subarray(86);
  const kdf = (s, sl, i, n) => Buffer.from(crypto.hkdfSync("sha256", s, sl, i, n));
  const ikm = kdf(browser.computeSecret(server), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pub, server]), 32);
  const d = crypto.createDecipheriv("aes-128-gcm", kdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16), kdf(ikm, salt, "Content-Encoding: nonce\0", 12));
  d.setAuthTag(data.subarray(-16));
  const text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  assert.equal(text.subarray(0, -1).toString(), "नमस्ते");
});
