// /api/email-updates — starts report updates by itself; nothing to turn on.
//
//   POST { mode:"join", email }                → { ok }      new account: welcome email
//   POST { mode:"push-key" }                   → { ok, publicKey }
//   POST { mode:"push-status", key, endpoint } → { ok, on }
//   POST { mode:"push-on", key, device }       → { ok }      shows a first notification
//   POST { mode:"push-off", key, endpoint }    → { ok }      somebody else uses the device now
//   POST { mode:"wa-status"|"wa-test", key }   → { ok, on, … }
//   POST { mode:"sms-status", key }            → { ok, on, left }
//   POST ?telegram=1                           messages sent to the Telegram bot
//   GET  ?stop=…   → a small page with one button
//   POST ?stop=… | ?resume=…   → does it (also Gmail's own "Unsubscribe")
//
// Opening a link changes nothing by itself, because mail scanners open links.
// Wording, sending and storage: _lib/mail.js, push.js, telegram.js.

const crypto = require("node:crypto");
const mail = require("./_lib/mail.js");
const phone = require("./_lib/push.js");
const sms = require("./_lib/sms.js");
const telegram = require("./_lib/telegram.js");
const whatsapp = require("./_lib/whatsapp.js");
const { redisEnv } = require("./_lib/redis-env.js");
const { readBody } = require("./reports.js");

const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/i;
const KEY_RE = /^[a-f0-9]{64}$/;
const SAMPLE_RE = /@nivara\.(demo|gov)$/i; // sample accounts have no inbox
const DAY = 86400;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function page(res, status, heading, text, button = "", action = "") {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${heading} | NIVARA</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#050b12;color:#e8f4f8;font:17px/1.55 system-ui,Arial,sans-serif}main{max-width:440px;padding:32px}b{color:#00ffc6;letter-spacing:3px}h1{font-size:28px;line-height:1.25;margin:18px 0 10px}p{margin:0 0 24px;color:#b4c6cf}button,a{display:inline-block;border:0;border-radius:10px;padding:14px 24px;background:#00ffc6;color:#04121a;font:700 16px system-ui,Arial,sans-serif;text-decoration:none;cursor:pointer}</style></head>
<body><main><b>NIVARA</b><h1>${heading}</h1><p>${text}</p>${button ? `<form method="post" action="${action}"><button>${button}</button></form>` : `<a href="/my-reports.html">Go to My reports</a>`}</main></body></html>`);
}

async function over(redis, name, limit, seconds) {
  const key = `${mail.PRE}rl:${name}:${Math.floor(Date.now() / 1000 / seconds)}`;
  const n = Number(await redis.incr(key));
  if (n === 1) await redis.expire(key, seconds + 100);
  return n > limit;
}

const visitor = (req) => crypto.createHash("sha256").update(String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown").digest("hex").slice(0, 16);

async function pushModes(redis, req, res, body, deps) {
  if (body.mode === "push-key") return send(res, 200, { ok: true, publicKey: (await phone.signingKeys(redis)).publicKey });
  if (!KEY_RE.test(body.key || "")) return send(res, 400, { ok: false, error: "bad_key" });
  if (body.mode === "push-status") return send(res, 200, { ok: true, on: await phone.has(redis, body.key, String(body.endpoint || "")) });
  if (body.mode === "push-off") {
    await phone.remove(redis, body.key, String(body.endpoint || ""));
    return send(res, 200, { ok: true, on: false });
  }
  if (body.mode === "push-on") {
    const device = phone.cleanDevice(body.device);
    if (!device) return send(res, 400, { ok: false, error: "bad_device" });
    if (await over(redis, `push:${visitor(req)}`, 20, 3600)) return send(res, 429, { ok: false, error: "too_many_requests" });
    await phone.add(redis, body.key, device);
    const shown = await phone.show(redis, body.key, { title: "Notifications are on", body: "We will tell you here when your report moves forward.", tag: "nivara-on" }, { ...deps, only: device.endpoint });
    if (!shown) await phone.remove(redis, body.key, device.endpoint);
    return shown ? send(res, 200, { ok: true, on: true }) : send(res, 502, { ok: false, error: "not_shown" });
  }
  return send(res, 400, { ok: false, error: "unknown_mode" });
}

async function join(redis, req, res, body, env, deps) {
  const email = String(body.email || "").trim().toLowerCase();
  if (email.length > 160 || !EMAIL_RE.test(email)) return send(res, 400, { ok: false, error: "bad_email" });
  if (SAMPLE_RE.test(email)) return send(res, 200, { ok: true });
  const key = mail.keyOfEmail(email), place = `${mail.PRE}to:${key}`;
  if ((await redis.get(place)) || (await redis.get(`${mail.PRE}no:${key}`))) return send(res, 200, { ok: true });
  if (await over(redis, `ip:${visitor(req)}`, 20, 3600)) return send(res, 429, { ok: false, error: "too_many_requests" });
  if (await over(redis, `to:${key}`, 3, DAY)) return send(res, 429, { ok: false, error: "too_many_requests" });
  if (await over(redis, "all", 150, DAY)) return send(res, 429, { ok: false, error: "too_many_requests" });
  if (!(await redis.set(place, email, { nx: true }))) return send(res, 200, { ok: true }); // another tab was first
  const chat = await telegram.invite(redis, key, { env, api: deps.telegramApi }).catch((err) => { console.error("NIVARA:", err.message); return null; });
  try { await mail.deliver({ to: email, ...mail.welcomeEmail(key, chat, env) }, env, deps.send); } catch (err) {
    await redis.del(place); // tried again on the next visit
    throw err;
  }
  return send(res, 200, { ok: true });
}

function createHandler(deps = {}) {
  let client = deps.redis || null;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const { url, token } = redisEnv(env);
    if (!["GET", "POST"].includes(req.method)) return send(res, 405, { ok: false, error: "method_not_allowed" });
    if (!token || (!client && !url)) return send(res, 503, { ok: false, error: "not_configured" });
    try {
      if (!client) {
        const { Redis } = require("@upstash/redis");
        client = new Redis({ url, token, automaticDeserialization: false });
      }
      const body = req.method === "POST" ? await readBody(req) : {};
      if (String(body.mode).startsWith("push-")) return await pushModes(client, req, res, body, { env, sendPush: deps.sendPush });
      if (body.mode === "wa-status" || body.mode === "wa-test") {
        const known = whatsapp.status(String(body.key || ""), env);
        return send(res, 200, { ok: true, ...known, ...(known.on && body.mode === "wa-test" ? await whatsapp.trial(client, env, deps.whatsappApi) : {}) });
      }
      if (body.mode === "sms-status") return send(res, 200, { ok: true, ...(await sms.status(client, String(body.key || ""), env)) });
      const query = new URL(req.url || "/", "http://x").searchParams;
      if (query.has("telegram")) {
        const given = Buffer.from(String(req.headers["x-telegram-bot-api-secret-token"] || "")), good = Buffer.from(telegram.hookSecret(env));
        if (given.length !== good.length || !crypto.timingSafeEqual(given, good)) return send(res, 401, { ok: false });
        await telegram.receive(client, body, { env, api: deps.telegramApi });
        return send(res, 200, { ok: true });
      }
      if (query.has("stop") || query.has("resume")) {
        const given = query.get("stop") || query.get("resume");
        const key = mail.readStopToken(given, env);
        if (!key) return page(res, 400, "This link does not work", "Use the link at the bottom of the newest email from NIVARA.");
        if (req.method === "GET") return page(res, 200, "Stop email updates?", "You can still follow your reports in NIVARA.", "Stop emails", `?stop=${given}`);
        if (query.has("resume")) {
          await client.del(`${mail.PRE}no:${key}`);
          return page(res, 200, "Email updates are back", "They start again the next time you open NIVARA.");
        }
        await client.set(`${mail.PRE}no:${key}`, "1");
        await client.del(`${mail.PRE}to:${key}`);
        return page(res, 200, "Email updates are off", "You will not get any more emails from NIVARA.", "Turn them on again", `?resume=${given}`);
      }
      if (req.method === "GET") return send(res, 400, { ok: false, error: "bad_request" });
      if (body.mode === "join") {
        if (!mail.mailReady(env)) return send(res, 503, { ok: false, error: "not_configured" });
        return await join(client, req, res, body, env, deps);
      }
      return send(res, 400, { ok: false, error: "unknown_mode" });
    } catch (err) {
      console.error("NIVARA email updates failed:", err?.message || err);
      return send(res, 503, { ok: false, error: "unavailable" });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
