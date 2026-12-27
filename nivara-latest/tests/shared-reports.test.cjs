// Shared report database: rules, access and simultaneous edits.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHandler } = require("../api/reports.js");
const photoModule = require("../api/photo.js");

function fakeRedis() {
  const kv = new Map(), z = new Map();
  return {
    kv,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async mget(...ks) { return ks.map((k) => (kv.has(k) ? kv.get(k) : null)); },
    async set(k, v, o) { if (o?.nx && kv.has(k)) return null; kv.set(k, v); return "OK"; },
    async incr(k) { const n = Number(kv.get(k) || 0) + 1; kv.set(k, String(n)); return n; },
    async expire() { return 1; },
    async zrange(_k, min, _max, { count }) {
      const from = Number(String(min).slice(1));
      return [...z].filter(([, s]) => s > from).sort((a, b) => a[1] - b[1]).slice(0, count).flatMap(([m, s]) => [m, String(s)]);
    },
    async eval(_s, [doc, , seq], [rev, json, id]) {
      const cur = kv.get(doc);
      if ((cur ? cur.split("|")[0] : "") !== rev) return -1;
      const n = Number(kv.get(seq) || 0) + 1;
      kv.set(seq, String(n)); kv.set(doc, `${n}|${json}`); z.set(id, n);
      return n;
    },
  };
}
const env = { UPSTASH_REDIS_REST_URL: "x", UPSTASH_REDIS_REST_TOKEN: "secret" };
const A = "a".repeat(64), B = "b".repeat(64);
function setup() {
  const redis = fakeRedis();
  const handler = createHandler({ redis, env });
  const call = async (body, token, ip = "1.1.1.1") => {
    let out; const res = { setHeader() {}, end(b) { out = JSON.parse(b); } };
    await handler({ method: "POST", headers: { "x-forwarded-for": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body }, res);
    return { status: res.statusCode, ...out };
  };
  return { redis, call, officer: async () => (await call({ mode: "officer", employeeId: "NVR-OFF-2291", code: "secure@123" })).token };
}
const report = (o = {}) => ({ id: "NVR-ABCDE", title: "Pothole", category: "Pothole", description: "Deep", location: "MG Road", ward: "Ward 12", priority: "High", latitude: 12.97, longitude: 77.59, images: [], isPublic: true, reporter: "Anya Rao", reporterKey: A, status: "Reported", department: "Roads & Civil Works", slaHours: 12, reportedAt: "2026-12-26T10:00:00.000Z", updates: [{ at: "2026-12-26T10:00:00.000Z", status: "Reported", note: "Received" }], workLog: [], ...o });
const create = (call, o, key = A) => call({ mode: "push", id: (o && o.id) || "NVR-ABCDE", create: report(o), key });

test("a citizen's report reaches everyone, without exposing who sent it", async () => {
  const { call, officer } = setup();
  assert.equal((await create(call)).ok, true);
  const pub = await call({ mode: "pull", since: 0, key: B });
  assert.equal(pub.reports[0].doc.title, "Pothole");
  assert.equal(pub.reports[0].doc.reporter, "A citizen");
  assert.equal(pub.reports[0].doc.reporterKey, "other");
  assert.equal((await call({ mode: "pull", since: pub.cursor, key: B })).reports.length, 0);
  assert.equal((await call({ mode: "pull", since: 0 }, await officer())).reports[0].doc.reporter, "Anya Rao");
});

test("private reports are only for officers and their reporter", async () => {
  const { call, officer } = setup();
  await create(call, { isPublic: false });
  assert.equal((await call({ mode: "pull", since: 0, key: B })).reports[0].doc, null);
  assert.equal((await call({ mode: "pull", since: 0, key: A })).reports[0].doc.title, "Pothole");
  assert.equal((await call({ mode: "pull", since: 0 }, await officer())).reports[0].doc.title, "Pothole");
});

test("only officers can change status, assign or delete", async () => {
  const { call, officer } = setup();
  await create(call);
  const patch = { status: "In Progress", officer: { name: "S. Nair", employeeId: "NVR-OFF-3101" } };
  assert.equal((await call({ mode: "push", id: "NVR-ABCDE", patch, key: A })).status, 403);
  assert.equal((await call({ mode: "push", id: "NVR-ABCDE", remove: true, key: A })).status, 403);
  const token = await officer();
  assert.equal((await call({ mode: "push", id: "NVR-ABCDE", patch }, token)).report.doc.officer.name, "S. Nair");
  assert.equal((await call({ mode: "push", id: "NVR-ABCDE", remove: true }, token)).report.doc, null);
  assert.equal((await create(call)).report.doc, null, "a deleted report does not come back");
});

test("wrong codes and altered passes are refused", async () => {
  const { call, officer } = setup();
  assert.equal((await call({ mode: "officer", employeeId: "NVR-OFF-2291", code: "nope" })).status, 401);
  const token = await officer();
  const forged = `${Buffer.from(JSON.stringify({ id: "X", exp: Date.now() + 1e9 })).toString("base64url")}.${token.split(".")[1]}`;
  assert.equal((await call({ mode: "pull", since: 0 }, forged)).status, 401);
});

test("two officers' notes are both kept", async () => {
  const { call, officer } = setup();
  await create(call);
  const token = await officer();
  const base = report().updates;
  const note = (n) => ({ at: `2026-12-26T11:0${n}:00.000Z`, status: "Reported", note: `note ${n}` });
  await call({ mode: "push", id: "NVR-ABCDE", patch: { updates: [...base, note(2)] } }, token);
  const r = await call({ mode: "push", id: "NVR-ABCDE", patch: { updates: [...base, note(1)] } }, token);
  assert.deepEqual(r.report.doc.updates.map((u) => u.note), ["Received", "note 1", "note 2"]);
});

test("a claimed fix closes only for its reporter, or two other citizens", async () => {
  const { call, officer } = setup();
  await create(call);
  const token = await officer();
  const at = "2026-12-26T12:00:00.000Z";
  const v = { state: "pending", round: 1, claimedAt: at, deadline: at, claimBy: { name: "S. Nair" }, confirmations: [], disputes: [], driveHits: [] };
  await call({ mode: "push", id: "NVR-ABCDE", patch: { status: "Verifying", verification: v } }, token);
  const vote = (key, role) => ({ key, name: "X", at: "2026-12-26T13:00:00.000Z", role });
  const close = (key, votes) => call({ mode: "push", id: "NVR-ABCDE", key, patch: { status: "Resolved", payment: "released", verification: { ...v, state: "confirmed", confirmations: votes } } });
  assert.equal((await close(B, [vote(B, "reporter")])).status, 403);
  assert.equal((await close(A, [vote(A, "reporter")])).report.doc.status, "Resolved");
});

test("unsafe content is neutralised", async () => {
  const { call } = setup();
  const r = await create(call, { title: "<img src=x onerror=alert(1)>", category: "Nope", latitude: "x", images: ["javascript:alert(1)", "data:image/png;base64,AA"], evil: "x", updates: [{ at: '"><b>', status: "Reported", note: "<script>" }] });
  const d = r.report.doc;
  assert.ok(!/[<>]/.test(JSON.stringify(d)));
  assert.deepEqual([d.category, d.latitude, d.images, d.evil], ["Other", null, [], undefined]);
});

test("sample reports and bad ids are not stored", async () => {
  const { call } = setup();
  assert.equal((await create(call, { id: "NVR-1000" })).status, 400);
  assert.equal((await create(call, { id: "NVR-<b>" })).status, 400);
});

test("photos are stored once and served as images", async () => {
  const { redis, call } = setup();
  const data = `data:image/jpeg;base64,${Buffer.from("hello").toString("base64")}`;
  const { url } = await call({ mode: "photo", data });
  assert.match(url, /^\/api\/photo\?id=[a-f0-9]{64}$/);
  assert.equal((await call({ mode: "photo", data: "data:text/html;base64,AAAA" })).status, 400);
  let body; const headers = {};
  const res = { setHeader(k, v) { headers[k] = v; }, end(b) { body = b; } };
  await photoModule.createHandler({ redis, env })({ method: "GET", url }, res);
  assert.equal(headers["Content-Type"], "image/jpeg");
  assert.equal(body.toString(), "hello");
});

test("one visitor cannot flood the database", async () => {
  const { call } = setup();
  let last;
  for (let i = 0; i < 31; i++) last = await call({ mode: "officer", employeeId: "x", code: "y" }, null, "9.9.9.9");
  assert.equal(last.status, 429);
});

test("a line break pasted after the database address does not matter", () => {
  const { redisEnv } = require("../api/_lib/redis-env.js");
  const got = { url: "https://a.upstash.io", token: "tok=" };
  assert.deepEqual(redisEnv({ UPSTASH_REDIS_REST_URL: "https://a.upstash.io\n", UPSTASH_REDIS_REST_TOKEN: "tok=\\n" }), got);
  assert.deepEqual(redisEnv({ UPSTASH_REDIS_REST_URL: "https://a.upstash.io", UPSTASH_REDIS_REST_TOKEN: "tok=" }), got);
});
