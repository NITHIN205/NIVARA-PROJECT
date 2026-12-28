// NIVARA Telegram messages: free chat messages from the project's own bot.
//   NIVARA_TELEGRAM_TOKEN   the bot's token from @BotFather
//
// Telegram lets a bot write only to people who pressed Start, so each citizen's
// welcome email (mail.js) has a personal link that connects them once. After
// that every update arrives by itself. Sending /stop to the bot ends it.
// Nobody's phone number is seen or kept.
//
// Storage (same Upstash database as the reports):
//   nivara:tg:to:<reporterKey>   connected chats
//   nivara:tg:of:<chat>          whose reports that chat hears about
//   nivara:tg:c:<random>         a connect link waiting for "Start" (30 days)
//   nivara:tg:bot:<fingerprint>  the bot's username; exists once Telegram knows our address

const crypto = require("node:crypto");
const mail = require("./mail.js");
const { redisEnv } = require("./redis-env.js");

const PRE = "nivara:tg:";
const MAX_CHATS = 2; // per account
const MAX_PER_DAY = 60; // per account
const SEND_MS = 7000;
const LINK_DAYS = 30;

function settings(env = process.env) {
  const token = String(env.NIVARA_TELEGRAM_TOKEN || "").replace(/["'\s]/g, "");
  return /^\d+:[A-Za-z0-9_-]{30,}$/.test(token) ? { token, site: mail.mailEnv(env).site } : null;
}
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
/** Telegram repeats this with every message, so nobody else can pretend to be it. */
const hookSecret = (env) => crypto.createHmac("sha256", `nivara-telegram:${redisEnv(env).token}`).update("hook").digest("hex");

// The token is part of the address, so errors never repeat the address.
async function telegram(token, method, params) {
  let reply = null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params || {}), signal: AbortSignal.timeout(SEND_MS),
    });
    reply = await r.json();
  } catch { /* handled below */ }
  if (reply?.ok) return reply.result;
  throw Object.assign(new Error(`Telegram ${method}: ${reply?.error_code || ""} ${String(reply?.description || "no answer").slice(0, 160)}`), { code: reply?.error_code });
}

const place = (key) => `${PRE}to:${key}`;
async function chats(redis, key) {
  try { const v = JSON.parse((await redis.get(place(key))) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
const store = (redis, key, list) => (list.length ? redis.set(place(key), JSON.stringify(list)) : redis.del(place(key)));

/** The bot's name. The first time, also tells Telegram where to send messages. */
async function connectBot(redis, { env, api = telegram }) {
  const { token, site } = settings(env);
  const kept = `${PRE}bot:${hash(`${token}|${site}|${hookSecret(env)}`).slice(0, 16)}`;
  const known = await redis.get(kept);
  if (known) return known;
  const name = String((await api(token, "getMe")).username);
  await api(token, "setWebhook", { url: `${site}/api/email-updates?telegram=1`, secret_token: hookSecret(env), allowed_updates: ["message"] });
  await redis.set(kept, name);
  return name;
}

/** A personal link for the welcome email, or null when there is no bot. */
async function invite(redis, key, { env, api } = {}) {
  if (!settings(env)) return null;
  const bot = await connectBot(redis, { env, api });
  const code = crypto.randomBytes(24).toString("base64url");
  await redis.set(`${PRE}c:${code}`, key, { ex: LINK_DAYS * 86400 });
  return { bot, code, link: `https://t.me/${bot}?start=${code}` };
}

const button = (s) => ({ link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "Open My reports", url: `${s.site}/my-reports.html` }]] } });

async function leave(redis, chat) {
  const key = await redis.get(`${PRE}of:${chat}`);
  if (key) await store(redis, key, (await chats(redis, key)).filter((id) => id !== chat));
  await redis.del(`${PRE}of:${chat}`);
}

/** A message somebody sent to the bot. */
async function receive(redis, update, { env, api = telegram } = {}) {
  const s = settings(env);
  const chat = update?.message?.chat;
  if (!s || chat?.type !== "private" || !Number.isSafeInteger(chat.id)) return;
  const said = String(update.message.text || "").trim();
  const say = (text) => api(s.token, "sendMessage", { chat_id: chat.id, text, ...button(s) }).catch((err) => console.error("NIVARA:", err.message));
  if (/^\/stop\b/.test(said)) {
    await leave(redis, chat.id);
    return say("You will not get any more NIVARA messages here.");
  }
  const code = /^\/start ([A-Za-z0-9_-]{32})$/.exec(said)?.[1];
  const key = code && await redis.get(`${PRE}c:${code}`);
  if (!key) return say("To connect NIVARA, use the Telegram link in your NIVARA welcome email.");
  const list = await chats(redis, key);
  if (!list.includes(chat.id) && list.length >= MAX_CHATS) return say("Two people are already connected to this NIVARA account.");
  await redis.del(`${PRE}c:${code}`);
  await leave(redis, chat.id); // from another NIVARA account
  await store(redis, key, [...(await chats(redis, key)), chat.id]);
  await redis.set(`${PRE}of:${chat.id}`, key);
  return say("You are connected to NIVARA. We will message you here when your report moves forward. Send /stop to end this.");
}

/** Message the reporter about a saved change. Never throws and never blocks the save. */
async function notify(redis, before, after, who, { env = process.env, telegramApi: api = telegram } = {}) {
  try {
    if (!after?.reporterKey || !settings(env)) return 0;
    const event = mail.eventOf(before, after, who);
    const list = event ? await chats(redis, after.reporterKey) : [];
    if (!list.length) return 0;
    await Promise.all(list.map((id) => redis.set(`${PRE}of:${id}`, after.reporterKey, { nx: true }))); // so /stop finds it
    const count = `${PRE}n:${after.reporterKey}:${new Date().toISOString().slice(0, 10)}`;
    const n = Number(await redis.incr(count));
    if (n === 1) await redis.expire(count, 90000);
    if (n > MAX_PER_DAY) return 0;
    const s = settings(env);
    const [heading, body] = mail.wording(event, after);
    const text = `${heading}\n\n${mail.plain(after.title) || "Your report"}\n${after.id}\n\n${body}`;
    const results = await Promise.allSettled(list.map((id) => api(s.token, "sendMessage", { chat_id: id, text, ...button(s) })));
    const gone = list.filter((_, i) => results[i].reason?.code === 403); // they blocked the bot
    if (gone.length) await store(redis, after.reporterKey, list.filter((id) => !gone.includes(id)));
    for (const r of results) if (r.status === "rejected") console.error("NIVARA:", r.reason?.message);
    return results.filter((r) => r.status === "fulfilled").length;
  } catch (err) {
    console.error("NIVARA Telegram failed:", err?.message || err);
    return 0;
  }
}

module.exports = { PRE, settings, hookSecret, invite, receive, notify };
