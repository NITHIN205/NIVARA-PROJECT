// SMS costs money: one account, one number, and never more than the limit.
const test = require("node:test");
const assert = require("node:assert/strict");
const sms = require("../api/_lib/sms.js");
const { keyOfEmail } = require("../api/_lib/mail.js");

const env = { FAST2SMS_API_KEY: "k".repeat(40), NIVARA_SMS_ACCOUNT: "Ravi@Example.com", NIVARA_SMS_TO: "+91 98765 43210" };
const KEY = keyOfEmail("ravi@example.com");
const r = (o = {}) => ({ id: "NVR-ABCDE", title: "Deep pothole", status: "Reported", reporterKey: KEY, ...o });
function fakeRedis() {
  const kv = new Map(), step = (n) => async (k) => { const v = (Number(kv.get(k)) || 0) + n; kv.set(k, String(v)); return v; };
  return { kv, get: async (k) => kv.get(k) ?? null, incr: step(1), decr: step(-1) };
}

test("stops after 5, even when many changes arrive together", async () => {
  const redis = fakeRedis(), sent = [];
  const deps = { env, sendSms: async (s, m) => { sent.push([s.to, m]); } };
  assert.deepEqual(await sms.status(redis, KEY, env), { on: true, left: 5 });
  await Promise.all(Array.from({ length: 12 }, () => sms.notify(redis, null, r(), {}, deps)));
  assert.equal(sent.length, 5);
  assert.equal(sent[0][0], "9876543210");
  assert.deepEqual(await sms.status(redis, KEY, env), { on: true, left: 0 });
});

test("only the chosen account, and only the two important steps", async () => {
  const redis = fakeRedis(), sent = [], officer = { officer: {} };
  const deps = { env, sendSms: async (_s, m) => { sent.push(m); } };
  await sms.notify(redis, null, r({ reporterKey: keyOfEmail("other@example.com") }), {}, deps);
  await sms.notify(redis, r(), r({ status: "Acknowledged" }), officer, deps);
  await sms.notify(redis, r({ status: "Acknowledged" }), r({ status: "In Progress" }), officer, deps);
  assert.equal(sent.length, 0);
  await sms.notify(redis, r({ status: "In Progress" }), r({ status: "Verifying" }), officer, deps);
  assert.match(sent[0], /^NIVARA: The officer says NVR-ABCDE \(Deep pothole\) is fixed/);
  assert.deepEqual(await sms.status(redis, "someone", env), { on: false });
});

test("a refused SMS is not counted, an unanswered one is, and neither throws", async () => {
  const redis = fakeRedis();
  await sms.notify(redis, null, r(), {}, { env, sendSms: async () => { throw Object.assign(new Error("999"), { refused: true }); } });
  assert.equal((await sms.status(redis, KEY, env)).left, 5);
  await sms.notify(redis, null, r(), {}, { env, sendSms: async () => { throw new Error("timeout"); } });
  assert.equal((await sms.status(redis, KEY, env)).left, 4);
});

test("always one plain SMS, and off without complete settings", () => {
  for (const event of ["received", "check"]) {
    const m = sms.wording(event, r({ id: "NVR-ABCDEFGHIJKL", title: "₹500 गड्ढा https://bad.example/x " + "very long pothole ".repeat(9) }));
    assert.ok(m.length <= 160 && /^[\x20-\x7e]+$/.test(m) && !m.includes("bad.example"), m);
    assert.ok(m.endsWith("My reports."), m);
  }
  assert.equal(sms.settings({ ...env, NIVARA_SMS_TO: "12345" }), null);
  assert.equal(sms.settings({}), null);
});
