// NIVARA phone notifications: the same news as the status emails (mail.js),
// shown on the citizen's phone or computer even when NIVARA is closed.
//
// Free, and needs no account or key to set up: the signing keys are made on
// first use and kept in the database.
//
// Storage (same Upstash database as the reports):
//   nivara:push:keys            { publicKey, privateKey }
//   nivara:push:to:<reporterKey>  the reporter's devices, newest last

const mail = require("./mail.js");
const webPush = require("./web-push.js");

const PRE = "nivara:push:";
const MAX_DEVICES = 5;
const MAX_PER_PERSON = 40; // reports' notifications per person per day
// Only the browsers' own notification services, so the server can't be made to call other addresses.
const SERVICES = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
const B64 = /^[A-Za-z0-9_-]+=*$/;

function cleanDevice(d) {
  try {
    const u = new URL(String(d?.endpoint));
    const { p256dh, auth } = d.keys || {};
    if (u.protocol !== "https:" || u.port || u.username || !SERVICES.test(u.hostname) || u.href.length > 1000) return null;
    if (!B64.test(p256dh || "") || p256dh.length > 120 || !B64.test(auth || "") || auth.length > 60) return null;
    return { endpoint: u.href, keys: { p256dh, auth } };
  } catch { return null; }
}

const place = (key) => `${PRE}to:${key}`;
async function devices(redis, key) {
  try { const v = JSON.parse((await redis.get(place(key))) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
const store = (redis, key, list) => (list.length ? redis.set(place(key), JSON.stringify(list.slice(-MAX_DEVICES))) : redis.del(place(key)));

async function add(redis, key, device) {
  await store(redis, key, [...(await devices(redis, key)).filter((d) => d.endpoint !== device.endpoint), device]);
}
async function remove(redis, key, endpoint) {
  await store(redis, key, (await devices(redis, key)).filter((d) => d.endpoint !== endpoint));
}
const has = async (redis, key, endpoint) => (await devices(redis, key)).some((d) => d.endpoint === endpoint);

async function signingKeys(redis) {
  const read = async () => JSON.parse((await redis.get(`${PRE}keys`)) || "null");
  const known = await read();
  if (known) return known;
  // "nx": if two visitors arrive together, both end up using the first pair.
  await redis.set(`${PRE}keys`, JSON.stringify(webPush.makeKeys()), { nx: true });
  return read();
}

/** Show a notification on all of a person's devices; forgets devices that are gone. */
async function show(redis, key, message, { env = process.env, sendPush = webPush.sendPush, only } = {}) {
  const list = (await devices(redis, key)).filter((d) => !only || d.endpoint === only);
  if (!list.length) return 0;
  const vapid = { subject: mail.mailEnv(env).site, ...(await signingKeys(redis)) };
  const results = await Promise.allSettled(list.map((d) => sendPush(d, JSON.stringify(message), vapid)));
  let shown = 0;
  for (const [i, r] of results.entries()) {
    if (r.status === "fulfilled") shown++;
    else if ([404, 410].includes(r.reason?.statusCode)) await remove(redis, key, list[i].endpoint);
    else console.error("NIVARA notification failed:", r.reason?.message);
  }
  return shown;
}

/** Notify the reporter about a saved change. Never throws and never blocks the save. */
async function notify(redis, before, after, who, deps = {}) {
  try {
    if (!after?.reporterKey) return 0;
    const event = mail.eventOf(before, after, who);
    if (!event || !(await redis.get(place(after.reporterKey)))) return 0;
    const count = `${PRE}n:${after.reporterKey}:${new Date().toISOString().slice(0, 10)}`;
    const n = Number(await redis.incr(count));
    if (n === 1) await redis.expire(count, 90000);
    if (n > MAX_PER_PERSON) return 0;
    const [title, body] = mail.wording(event, after);
    return await show(redis, after.reporterKey, { title, body: `${mail.plain(after.title, 80) || "Your report"} (${after.id}). ${body}`, tag: after.id }, deps);
  } catch (err) {
    console.error("NIVARA notification failed:", err?.message || err);
    return 0;
  }
}

module.exports = { PRE, cleanDevice, add, remove, has, signingKeys, show, notify };
