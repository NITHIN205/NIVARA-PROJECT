// NIVARA WhatsApp messages, through Meta's official WhatsApp Cloud API.
//
// Made for Meta's free test number, which can message only phones that the
// project's owner added and confirmed with a code in Meta's dashboard:
//   NIVARA_WHATSAPP_TOKEN     access token
//   NIVARA_WHATSAPP_PHONE_ID  "Phone number ID" of the sending (test) number
//   NIVARA_WHATSAPP_ACCOUNT   email of the NIVARA account whose reports send messages
//   NIVARA_WHATSAPP_TO        the mobile number that gets the messages (of several, the first)
// The receiver sees the test number, never the owner's number.
//
// Meta wants a pre-approved text ("template") for messages it did not get a
// question for. add-whatsapp.command creates it. While it is being approved a
// plain message is tried, which arrives only within 24 hours after the
// receiver last wrote to the test number.

const mail = require("./mail.js");

const GRAPH = "https://graph.facebook.com/v24.0";
const TEMPLATE = "nivara_report_update"; // same name in add-whatsapp.command
const MAX_PHONES = 1; // only the first number is used; Meta's free test number allows up to 5
const MAX_PER_DAY = 40;
const SEND_MS = 7000;

const tidy = (v) => String(v || "").replace(/["'\s]/g, "");
function settings(env = process.env) {
  const token = tidy(env.NIVARA_WHATSAPP_TOKEN), phoneId = tidy(env.NIVARA_WHATSAPP_PHONE_ID), account = tidy(env.NIVARA_WHATSAPP_ACCOUNT);
  const to = [...new Set(tidy(env.NIVARA_WHATSAPP_TO).split(",").map((n) => n.replace(/^(\+?91|0)(?=\d{10}$)/, "")).filter((n) => /^[6-9]\d{9}$/.test(n)))].slice(0, MAX_PHONES);
  return token && /^\d+$/.test(phoneId) && account.includes("@") && to.length ? { token, phoneId, to, owner: mail.keyOfEmail(account) } : null;
}

async function whatsapp({ token, phoneId }, message) {
  let reply = null;
  try {
    const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
      method: "POST", signal: AbortSignal.timeout(SEND_MS),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...message }),
    });
    reply = await r.json();
  } catch { /* handled below */ }
  if (reply?.messages?.length) return;
  throw Object.assign(new Error(`WhatsApp ${reply?.error?.code || ""} ${String(reply?.error?.message || "no answer").slice(0, 200)}`), { code: reply?.error?.code });
}

/** Send to every chosen phone. Returns { sent, plain, code } (code of the last problem). */
async function show(s, [heading, report, body], api = whatsapp) {
  const line = (t) => String(t).replace(/\s+/g, " ").trim(); // templates refuse line breaks
  const template = { type: "template", template: { name: TEMPLATE, language: { code: "en" }, components: [{ type: "body", parameters: [heading, report, body].map((t) => ({ type: "text", text: line(t) })) }] } };
  const text = { type: "text", text: { preview_url: false, body: `*${heading}*\n\n${report}\n\n${body}` } };
  const out = { sent: 0, plain: false, code: null };
  await Promise.all(s.to.map(async (n) => {
    const to = `91${n}`;
    try {
      await api(s, { to, ...template }).catch(async (err) => {
        if (!(err.code >= 132000 && err.code < 133000)) throw err; // only when the template is not ready
        await api(s, { to, ...text });
        out.plain = true;
      });
      out.sent++;
    } catch (err) {
      out.code = err.code || "no_answer";
      console.error("NIVARA:", err.message);
    }
  }));
  return out;
}

async function allowance(redis, limit, name) {
  const key = `nivara:wa:${name}:${new Date().toISOString().slice(0, 10)}`;
  const n = Number(await redis.incr(key));
  if (n === 1) await redis.expire(key, 90000);
  return n <= limit;
}

/** { on, phones } for the chosen account; nobody else learns that it exists. */
function status(key, env) {
  const s = settings(env);
  return s && key === s.owner ? { on: true, phones: s.to.length } : { on: false };
}

async function trial(redis, env, api) {
  if (!(await allowance(redis, 10, "test"))) return { sent: 0, code: "too_many" };
  return show(settings(env), ["Test message", "No report", "WhatsApp messages from NIVARA are working."], api);
}

/** Message the owner about a saved change. Never throws and never blocks the save. */
async function notify(redis, before, after, who, { env = process.env, whatsappApi } = {}) {
  try {
    const s = settings(env);
    if (!s || after?.reporterKey !== s.owner) return 0;
    const event = mail.eventOf(before, after, who);
    if (!event || !(await allowance(redis, MAX_PER_DAY, "n"))) return 0;
    const [heading, body] = mail.wording(event, after);
    return (await show(s, [heading, `${mail.plain(after.title, 80) || "Your report"} (${after.id})`, body], whatsappApi)).sent;
  } catch (err) {
    console.error("NIVARA WhatsApp failed:", err?.message || err);
    return 0;
  }
}

module.exports = { TEMPLATE, settings, status, trial, notify };
