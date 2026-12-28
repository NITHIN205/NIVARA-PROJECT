// /api/reports — NIVARA's shared report database.
//
// Every browser keeps its own copy (js/store.js) and js/sync.js keeps those
// copies and this database the same, so a citizen's report reaches an officer
// on another device within seconds.
//
//   POST { mode:"pull", since, key }      → { ok, reports:[{id,rev,doc|null}], cursor, more }
//   POST { mode:"push", id, create|patch|remove, key }
//                                         → { ok, report:{id,rev,doc|null} }
//   POST { mode:"photo", data }           → { ok, url }        (served by /api/photo)
//   POST { mode:"officer", employeeId, code } → { ok, token }
//
// `key` identifies the reporter without sending an email address (SHA-256 of
// it). Officers send the token from "officer" as "Authorization: Bearer …".
// Rules about who may see and change what live in _lib/report-rules.js.
//
// Storage: the Upstash Redis database already used by /api/duplicate-check
// (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).
//   nivara:db:r:<id>   "<rev>|<json>"   (json is "null" once deleted)
//   nivara:db:log      sorted set: id scored by its latest rev
//   nivara:db:seq      rev counter
//   nivara:db:photo:<sha256>   the image as a data URL

const crypto = require("node:crypto");
const rules = require("./_lib/report-rules.js");
const { redisEnv } = require("./_lib/redis-env.js");
const { checkOfficer } = require("./_lib/officers.js");
const mail = require("./_lib/mail.js");
const phone = require("./_lib/push.js");
const sms = require("./_lib/sms.js");
const telegram = require("./_lib/telegram.js");
const whatsapp = require("./_lib/whatsapp.js");

const PRE = "nivara:db:";
const docKey = (id) => `${PRE}r:${id}`;
const LOG = `${PRE}log`;
const SEQ = `${PRE}seq`;
const PAGE = 200;
const MAX_PHOTO_CHARS = 900000;
const TOKEN_DAYS = 30;
const LIMITS = { push: 240, photo: 120, officer: 30 }; // per visitor per hour

// Saves only if nobody else changed the report since it was read.
const SAVE = `
local cur = redis.call('GET', KEYS[1])
local rev = cur and string.match(cur, '^(%d+)|') or ''
if rev ~= ARGV[1] then return -1 end
local s = redis.call('INCR', KEYS[3])
redis.call('SET', KEYS[1], s .. '|' .. ARGV[2])
redis.call('ZADD', KEYS[2], s, ARGV[3])
return s`;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  let raw = req.body;
  if (raw == null) {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    raw = Buffer.concat(chunks).toString("utf8");
  }
  try { return JSON.parse(String(raw)) || {}; } catch { return {}; }
}

const parse = (raw) => {
  if (typeof raw !== "string") return null;
  const cut = raw.indexOf("|");
  return { rev: raw.slice(0, cut), doc: JSON.parse(raw.slice(cut + 1)) };
};

/* ---------- officer tokens (signed, nothing stored) ---------- */
const sign = (secret, text) => crypto.createHmac("sha256", `nivara-officer:${secret}`).update(text).digest("base64url");
function makeToken(secret, officer) {
  const body = Buffer.from(JSON.stringify({ id: officer.employeeId, exp: Date.now() + TOKEN_DAYS * 864e5 })).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}
function readToken(secret, header) {
  const [body, mac] = String(header || "").replace(/^Bearer\s+/i, "").split(".");
  if (!body || !mac) return null;
  const good = Buffer.from(sign(secret, body));
  const given = Buffer.from(mac);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return t.exp > Date.now() ? { employeeId: t.id } : null;
  } catch { return null; }
}

/* ---------- operations ---------- */

async function pull(redis, body, who) {
  const since = Math.max(0, Math.floor(Number(body.since) || 0));
  const rows = (await redis.zrange(LOG, `(${since}`, "+inf", { byScore: true, withScores: true, offset: 0, count: PAGE })) || [];
  const ids = [];
  let cursor = since;
  for (let i = 0; i < rows.length; i += 2) {
    ids.push(String(rows[i]));
    cursor = Math.max(cursor, Number(rows[i + 1]));
  }
  const raws = ids.length ? await redis.mget(...ids.map(docKey)) : [];
  const reports = raws.map((raw, i) => {
    const item = parse(raw);
    if (!item) return null;
    return { id: ids[i], rev: item.rev, doc: item.doc ? rules.viewFor(item.doc, who) : null };
  }).filter(Boolean);
  return { ok: true, reports, cursor, more: ids.length === PAGE };
}

async function push(redis, body, who, deps) {
  const id = String(body.id || "");
  if (!rules.ID_RE.test(id) || rules.SAMPLE_RE.test(id)) return [400, { ok: false, error: "bad_id" }];
  for (let attempt = 0; attempt < 6; attempt++) {
    const current = parse(await redis.get(docKey(id)));
    const reply = (rev, doc) => ({ id, rev: String(rev), doc: doc ? rules.viewFor(doc, who) : null });
    let next;
    if (body.remove) {
      if (!who.officer) return [403, { ok: false, error: "officers_only", report: current && reply(current.rev, current.doc) }];
      if (!current || !current.doc) return [200, { ok: true, report: { id, rev: current ? current.rev : "0", doc: null } }];
      next = null;
    } else if (!current) {
      if (!body.create) return [404, { ok: false, error: "not_found" }];
      next = rules.normalizeReport({ ...body.create, id });
      if (!next) return [400, { ok: false, error: "bad_report" }];
    } else if (!current.doc) {
      return [200, { ok: true, report: reply(current.rev, null) }]; // deleted by an officer
    } else if (body.create) {
      return [200, { ok: true, report: reply(current.rev, current.doc) }]; // already saved
    } else {
      next = rules.authorizePatch(current.doc, body.patch && typeof body.patch === "object" ? body.patch : {}, who);
      if (!next) return [403, { ok: false, error: "not_allowed", report: reply(current.rev, current.doc) }];
      if (JSON.stringify(next) === JSON.stringify(current.doc)) return [200, { ok: true, report: reply(current.rev, current.doc) }];
    }
    const rev = await redis.eval(SAVE, [docKey(id), LOG, SEQ], [current ? current.rev : "", JSON.stringify(next), id]);
    if (Number(rev) > 0) {
      // Status email, phone notification, SMS, Telegram and WhatsApp, if the reporter asked for them.
      const change = [redis, current && current.doc, next, who, deps];
      await Promise.all([mail.notify(...change), phone.notify(...change), sms.notify(...change), telegram.notify(...change), whatsapp.notify(...change)]);
      return [200, { ok: true, report: reply(rev, next) }];
    }
  }
  return [409, { ok: false, error: "busy" }];
}

async function photo(redis, body) {
  const data = String(body.data || "");
  if (data.length > MAX_PHOTO_CHARS) return [413, { ok: false, error: "too_large" }];
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(data)) return [400, { ok: false, error: "bad_photo" }];
  const id = crypto.createHash("sha256").update(data).digest("hex");
  await redis.set(`${PRE}photo:${id}`, data, { nx: true });
  return [200, { ok: true, url: `/api/photo?id=${id}` }];
}

async function overLimit(redis, req, mode) {
  if (!LIMITS[mode]) return false;
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const key = `${PRE}rl:${mode}:${crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16)}:${Math.floor(Date.now() / 36e5)}`;
  const n = Number(await redis.incr(key));
  if (n === 1) await redis.expire(key, 3700);
  return n > LIMITS[mode];
}

function createHandler(deps = {}) {
  let client = deps.redis || null;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    if (req.method !== "POST") return send(res, 405, { ok: false, error: "method_not_allowed" });
    const { url, token: secret } = redisEnv(env);
    if (!secret || (!client && !url)) return send(res, 503, { ok: false, error: "not_configured" });
    try {
      if (!client) {
        const { Redis } = require("@upstash/redis");
        client = new Redis({ url, token: secret, automaticDeserialization: false });
      }
      const body = await readBody(req);
      const mode = String(body.mode || "");
      if (await overLimit(client, req, mode)) return send(res, 429, { ok: false, error: "too_many_requests" });
      const auth = req.headers.authorization;
      const officer = auth ? readToken(secret, auth) : null;
      if (auth && !officer) return send(res, 401, { ok: false, error: "sign_in_again" });
      const who = { officer, key: rules.KEY_RE.test(body.key || "") ? body.key : "" };
      if (mode === "pull") return send(res, 200, await pull(client, body, who));
      if (mode === "push") return send(res, ...(await push(client, body, who, { env, send: deps.send, sendPush: deps.sendPush, sendSms: deps.sendSms, telegramApi: deps.telegramApi, whatsappApi: deps.whatsappApi })));
      if (mode === "photo") return send(res, ...(await photo(client, body)));
      if (mode === "officer") {
        const found = checkOfficer(body.employeeId, body.code);
        return found ? send(res, 200, { ok: true, token: makeToken(secret, found) }) : send(res, 401, { ok: false, error: "wrong_credentials" });
      }
      return send(res, 400, { ok: false, error: "unknown_mode" });
    } catch (err) {
      console.error("NIVARA reports database failed:", err);
      return send(res, 503, { ok: false, error: "unavailable" });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports.readBody = readBody;
module.exports.readToken = readToken;
