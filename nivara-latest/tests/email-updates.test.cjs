// Status emails: start by themselves, who gets which email, and never blocking a save.
const test = require("node:test");
const assert = require("node:assert/strict");
const reports = require("../api/reports.js");
const updates = require("../api/email-updates.js");
const mail = require("../api/_lib/mail.js");

function fakeRedis() {
  const kv = new Map(), z = new Map();
  return {
    kv,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async mget(...ks) { return ks.map((k) => kv.get(k) ?? null); },
    async set(k, v, o) { if (o?.nx && kv.has(k)) return null; kv.set(k, v); return "OK"; },
    async del(k) { return kv.delete(k) ? 1 : 0; },
    async incr(k) { const n = Number(kv.get(k) || 0) + 1; kv.set(k, String(n)); return n; },
    async expire() { return 1; },
    async eval(_s, [doc, , seq], [rev, json, id]) {
      const cur = kv.get(doc);
      if ((cur ? cur.split("|")[0] : "") !== rev) return -1;
      const n = Number(kv.get(seq) || 0) + 1;
      kv.set(seq, String(n)); kv.set(doc, `${n}|${json}`); z.set(id, n);
      return n;
    },
  };
}
const base = { UPSTASH_REDIS_REST_URL: "x", UPSTASH_REDIS_REST_TOKEN: "secret" };
const env = { ...base, NIVARA_MAIL_USER: "city@gmail.com", NIVARA_MAIL_PASS: "abcd efgh ijkl mnop" };
const ME = "ravi@example.com", KEY = mail.keyOfEmail(ME), ID = "NVR-ABCDE";

function setup({ e = env, fail = false } = {}) {
  const redis = fakeRedis(), sent = [];
  const send = async (m) => { if (fail) throw new Error("smtp down"); sent.push(m); };
  const R = reports.createHandler({ redis, env: e, send }), U = updates.createHandler({ redis, env: e, send });
  const run = async (h, method, url, body, token, ip = "1.1.1.1") => {
    let out; const res = { setHeader() {}, end(b) { out = b; } };
    await h({ method, url, headers: { "x-forwarded-for": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body }, res);
    let json = {}; try { json = JSON.parse(out); } catch { /* a page */ }
    return { ...json, status: res.statusCode, html: out };
  };
  const api = (body, token) => run(R, "POST", "/api/reports", body, token);
  const upd = (body, ip) => run(U, "POST", "/api/email-updates", body, null, ip);
  const open = (method, link) => run(U, method, link.replace("https://nivara-xi.vercel.app", ""), {});
  return {
    redis, sent, api, upd, open,
    officer: async () => (await api({ mode: "officer", employeeId: "NVR-OFF-2291", code: "secure@123" })).token,
    subscribe: () => redis.set(`${mail.PRE}to:${KEY}`, ME),
    create: (o = {}) => api({ mode: "push", id: ID, key: KEY, create: { id: ID, title: "Deep pothole", category: "Pothole", location: "MG Road", department: "Roads & Civil Works", priority: "High", slaHours: 12, status: "Reported", reporter: "Ravi", reporterKey: KEY, reportedAt: "2026-12-28T08:00:00.000Z", ...o } }),
  };
}
const linkIn = (m, name) => m.text.match(new RegExp(`https://\\S+\\?${name}=\\S+`))[0];

test("the reporter is emailed at each step, once", async () => {
  const s = setup(); await s.subscribe(); await s.create(); await s.create();
  const t = await s.officer(), officer = { name: "S. Nair", employeeId: "NVR-OFF-3101" };
  const at = "2026-12-28T09:00:00.000Z";
  await s.api({ mode: "push", id: ID, patch: { officer, status: "Acknowledged" } }, t);
  await s.api({ mode: "push", id: ID, patch: { workLog: [{ at, action: "note" }] } }, t);
  await s.api({ mode: "push", id: ID, patch: { status: "In Progress" } }, t);
  await s.api({ mode: "push", id: ID, patch: { status: "Verifying", verification: { state: "pending", round: 1, claimedAt: at, deadline: at } } }, t);
  assert.deepEqual(s.sent.map((m) => m.subject.split(":")[0]), ["We received your report", "An officer is on your report", "Repair work has started", "Is it fixed? Please check"]);
  assert.ok(s.sent.every((m) => m.to === ME));
  await s.api({ mode: "push", id: ID, key: KEY, patch: { status: "Resolved", verification: { state: "confirmed", round: 1, confirmations: [{ key: KEY, role: "reporter", at }] } } });
  assert.equal(s.sent.length, 4, "no email about something they did themselves");
});

test("a reopened report and a new officer are both told", () => {
  const r = (o) => ({ status: "In Progress", reporterKey: KEY, ...o });
  assert.equal(mail.eventOf(r({ status: "Verifying" }), r(), { key: "x" }), "reopened");
  assert.equal(mail.eventOf(r({ officer: { employeeId: "A" } }), r({ officer: { employeeId: "B" } }), { officer: {} }), "assigned");
});

test("nobody without an account is emailed, and the address never appears in a report", async () => {
  const s = setup(); await s.create();
  assert.equal(s.sent.length, 0);
  assert.ok(!s.redis.kv.get(`nivara:db:r:${ID}`).includes("@"));
});

test("a broken mail server or missing setup never stops a report being saved", async () => {
  const down = setup({ fail: true }); await down.subscribe();
  assert.equal((await down.create()).ok, true);
  const none = setup({ e: base }); await none.subscribe();
  assert.equal((await none.create()).ok, true);
  assert.equal(none.sent.length, 0);
  assert.equal((await none.upd({ mode: "join", email: ME })).status, 503);
});

test("text typed into a report cannot add links or HTML to the email", async () => {
  const s = setup(); await s.subscribe();
  await s.create({ title: 'Win https://bad.example/x "><img src=x>' });
  assert.ok(!/bad\.example|<img src=x/.test(s.sent[0].html + s.sent[0].subject + s.sent[0].text));
});

test("creating an account is enough: one welcome, then every update", async () => {
  const s = setup();
  await Promise.all([s.upd({ mode: "join", email: " Ravi@Example.com " }), s.upd({ mode: "join", email: ME }), s.upd({ mode: "join", email: ME })]);
  assert.deepEqual(s.sent.map((m) => [m.to, m.subject]), [[ME, "Welcome to NIVARA"]]);
  await s.create();
  assert.match(s.sent[1].subject, /^We received your report/);
});

test("stopping is remembered, needs a button, and can be undone; forged links fail", async () => {
  const s = setup(); await s.upd({ mode: "join", email: ME });
  const stop = linkIn(s.sent[0], "stop"), resume = stop.replace("?stop=", "?resume=");
  assert.equal((await s.open("POST", `${stop.slice(0, -3)}AAA`)).status, 400);
  await s.open("GET", stop); await s.create();
  assert.equal(s.sent.length, 2, "opening the link is not enough");
  await s.open("POST", stop);
  await s.upd({ mode: "join", email: ME });
  await s.create({ id: ID });
  assert.equal(s.sent.length, 2);
  await s.open("POST", resume); await s.upd({ mode: "join", email: ME });
  assert.equal(s.sent.length, 3);
});

test("welcome emails are limited, retried after a failure, and refuse bad addresses", async () => {
  const s = setup();
  for (let i = 0; i < 20; i++) await s.upd({ mode: "join", email: `u${i}@example.com` });
  assert.equal((await s.upd({ mode: "join", email: "late@example.com" })).status, 429);
  assert.equal((await s.upd({ mode: "join", email: "a@b.com\nBcc: x@y.com" }, "3.3.3.3")).status, 400);
  assert.equal((await s.upd({ mode: "join", email: "anya.rao@nivara.demo" }, "3.3.3.3")).ok, true);
  assert.equal(s.sent.length, 20);
  const down = setup({ fail: true });
  assert.equal((await down.upd({ mode: "join", email: ME })).status, 503);
  assert.equal(down.redis.kv.has(`${mail.PRE}to:${KEY}`), false);
});

test("photos come only from NIVARA, with before and after when a fix is checked", () => {
  const id = (c) => `/api/photo?id=${c.repeat(64)}`;
  const r = { id: ID, title: "Pothole", status: "Verifying", reporterKey: KEY, reporter: "Ravi Kumar", reportedAt: "2026-12-28T08:00:00.000Z", slaHours: 24, images: [id("a")], verification: { proof: { image: id("b") } } };
  const m = mail.statusEmail("check", r, env);
  assert.ok(m.html.includes(id("a")) && m.html.includes(id("b")) && m.text.includes("Hi Ravi,"));
  assert.ok(!mail.statusEmail("started", r, env).html.includes(id("b")));
  assert.ok(!mail.statusEmail("check", { ...r, images: ["https://bad.example/a.png"], verification: {} }, env).html.includes("bad.example"));
  assert.ok(!mail.statusEmail("check", { ...r, reporter: "<b>x" }, env).html.includes("<b>x"));
});
