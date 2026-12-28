// NIVARA SMS: a small paid demo, sent through Fast2SMS (route "q").
//
// SMS costs money, so it works for ONE account and ONE number, chosen by the
// project's owner, and stops for good after a fixed number of messages:
//   FAST2SMS_API_KEY    the key from Fast2SMS
//   NIVARA_SMS_ACCOUNT  email of the NIVARA account whose reports send SMS
//   NIVARA_SMS_TO       the 10-digit mobile number that receives them
//   NIVARA_SMS_LIMIT    how many SMS in total (5 when not set)
// The receiver sees a random sender, never the owner's number.
//
// Storage: nivara:sms:sent   how many have been used

const mail = require("./mail.js");

const URL_ = "https://www.fast2sms.com/dev/bulkV2";
const SENT = "nivara:sms:sent";
const SEND_MS = 8000;
const ONE_SMS = 160; // characters; a longer text is charged as two

function settings(env = process.env) {
  const tidy = (v) => String(v || "").replace(/["'\s]/g, "");
  const to = tidy(env.NIVARA_SMS_TO).replace(/^(\+?91|0)(?=\d{10}$)/, "");
  const key = tidy(env.FAST2SMS_API_KEY), account = tidy(env.NIVARA_SMS_ACCOUNT);
  if (!key || !account.includes("@") || !/^[6-9]\d{9}$/.test(to)) return null;
  const limit = Number(tidy(env.NIVARA_SMS_LIMIT) || 5);
  return { key, to, owner: mail.keyOfEmail(account), limit: Number.isInteger(limit) && limit >= 0 ? limit : 5 };
}

/** Plain letters only: one unusual character would make the SMS cost double. */
function wording(event, r) {
  const title = mail.plain(r.title, 200).replace(/[^A-Za-z0-9 .,()\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  const report = `${r.id}${title ? ` (${title})` : ""}`;
  return {
    received: `NIVARA: We received your report ${report}. Follow it in My reports.`,
    check: `NIVARA: The officer says ${report} is fixed. Please check and confirm in My reports.`,
  }[event]?.slice(0, ONE_SMS);
}

async function fast2sms({ key, to }, message) {
  const r = await fetch(URL_, {
    method: "POST", signal: AbortSignal.timeout(SEND_MS),
    headers: { authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ route: "q", message, numbers: to }),
  });
  const reply = await r.json().catch(() => null);
  if (reply?.return === true) return;
  throw Object.assign(new Error(`Fast2SMS ${reply?.status_code || r.status}: ${String(reply?.message || "no answer").slice(0, 160)}`), { refused: Boolean(reply) });
}

async function left(redis, s) {
  return Math.max(0, s.limit - (Number(await redis.get(SENT)) || 0));
}

/** { on, left } for this person; nobody else learns that SMS exists. */
async function status(redis, key, env) {
  const s = settings(env);
  return s && key === s.owner ? { on: true, left: await left(redis, s) } : { on: false };
}

/** SMS the owner about a saved change. Never throws and never blocks the save. */
async function notify(redis, before, after, who, { env = process.env, sendSms = fast2sms } = {}) {
  try {
    const s = settings(env);
    if (!s || after?.reporterKey !== s.owner) return false;
    const message = wording(mail.eventOf(before, after, who), after);
    if (!message) return false;
    // Counted before sending, so two changes at once can't pass the limit.
    if (Number(await redis.incr(SENT)) > s.limit) { await redis.decr(SENT); return false; }
    try { await sendSms(s, message); } catch (err) {
      if (err.refused) await redis.decr(SENT); // not sent, not charged
      throw err;
    }
    return true;
  } catch (err) {
    console.error("NIVARA SMS failed:", err?.message || err);
    return false;
  }
}

module.exports = { settings, wording, status, notify };
