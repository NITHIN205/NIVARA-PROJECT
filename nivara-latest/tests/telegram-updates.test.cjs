// Telegram: connected once from the welcome email, only by the person who got it.
const test = require("node:test");
const assert = require("node:assert/strict");
const updates = require("../api/email-updates.js");
const tg = require("../api/_lib/telegram.js");
const { keyOfEmail } = require("../api/_lib/mail.js");

const env = { UPSTASH_REDIS_REST_URL: "x", UPSTASH_REDIS_REST_TOKEN: "s", NIVARA_TELEGRAM_TOKEN: `123456:${"a".repeat(35)}`, NIVARA_MAIL_USER: "c@gmail.com", NIVARA_MAIL_PASS: "x" };
const KEY = keyOfEmail("ravi@example.com");
const report = (o = {}) => ({ id: "NVR-ABCDE", title: "Deep pothole", status: "Reported", reporterKey: KEY, slaHours: 12, ...o });

function setup({ broken = false } = {}) {
  const kv = new Map(), sent = [], mails = [], hooks = [], blocked = new Set();
  const redis = {
    get: async (k) => kv.get(k) ?? null, set: async (k, v, o) => { if (o?.nx && kv.has(k)) return null; kv.set(k, v); return "OK"; }, del: async (k) => (kv.delete(k) ? 1 : 0),
    incr: async (k) => { const n = Number(kv.get(k) || 0) + 1; kv.set(k, String(n)); return n; }, expire: async () => 1,
  };
  const telegramApi = async (_t, method, p) => {
    if (broken) throw new Error("telegram down");
    if (method === "getMe") return { username: "nivara_test_bot" };
    if (method === "setWebhook") { hooks.push(p); return true; }
    if (blocked.has(p.chat_id)) throw Object.assign(new Error("blocked"), { code: 403 });
    sent.push(p);
  };
  const h = updates.createHandler({ redis, env, telegramApi, send: async (m) => { mails.push(m); } });
  const call = async (body, url = "/", headers = {}) => {
    let out; const res = { setHeader() {}, end(b) { out = JSON.parse(b); } };
    await h({ method: "POST", url, headers, body }, res);
    return { ...out, status: res.statusCode };
  };
  const say = (chat, text, type = "private", secret = tg.hookSecret(env)) => call({ update_id: 1, message: { chat: { id: chat, type }, text } }, "/api/email-updates?telegram=1", { "x-telegram-bot-api-secret-token": secret });
  const joinMail = async (email = "ravi@example.com") => { await call({ mode: "join", email }); return /\/start [\w-]{32}/.exec(mails.at(-1).text)?.[0]; };
  return { sent, mails, hooks, blocked, call, say, joinMail, redis, tell: (a, b, who = {}) => tg.notify(redis, a, b, who, { env, telegramApi }) };
}

test("the welcome email connects its reader once, and updates follow", async () => {
  const s = setup(), code = await s.joinMail();
  assert.match(s.mails[0].html, /https:\/\/t\.me\/nivara_test_bot\?start&#61;|https:\/\/t\.me\/nivara_test_bot\?start=/);
  assert.equal(s.hooks[0].url, "https://nivara-xi.vercel.app/api/email-updates?telegram=1");
  assert.equal(s.hooks[0].secret_token, tg.hookSecret(env));
  await s.joinMail("two@example.com");
  assert.equal(s.hooks.length, 1, "Telegram is told our address once");
  await s.say(1, code); await s.say(2, code);
  assert.match(s.sent[0].text, /You are connected/);
  assert.match(s.sent[1].text, /welcome email/, "a code works once");
  assert.equal(await s.tell(null, report()), 1);
  assert.match(s.sent[2].text, /^We received your report\n\nDeep pothole\nNVR-ABCDE/);
});

test("only Telegram itself is believed, and groups cannot connect", async () => {
  const s = setup(), code = await s.joinMail();
  assert.equal((await s.say(1, code, "private", "wrong")).status, 401);
  assert.equal((await s.say(1, code, "private", "")).status, 401);
  await s.say(-5, code, "group");
  assert.equal(await s.tell(null, report()), 0);
});

test("/stop ends it, blocking ends it, and a chat follows one account at a time", async () => {
  const s = setup(), a = await s.joinMail(), b = await s.joinMail("two@example.com");
  await s.say(1, a); await s.say(1, b);
  assert.equal(await s.tell(null, report()), 0);
  assert.equal(await s.tell(null, report({ reporterKey: keyOfEmail("two@example.com") })), 1);
  await s.say(1, "/stop");
  assert.equal(await s.tell(null, report({ reporterKey: keyOfEmail("two@example.com") })), 0);
  const t = setup(); await t.say(7, await t.joinMail()); t.blocked.add(7);
  assert.equal(await t.tell(null, report()), 0);
});

test("a Telegram problem never stops the welcome email", async () => {
  const s = setup({ broken: true });
  assert.equal((await s.call({ mode: "join", email: "ravi@example.com" })).ok, true);
  assert.ok(!/telegram/i.test(s.mails[0].text));
  assert.equal(tg.settings({}), null);
});
