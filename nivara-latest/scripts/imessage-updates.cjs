// Sends NIVARA report updates to the owner's own phone, from this Mac, as free
// iMessages. start-imessage.command makes the Mac run it quietly from login on;
// stop-imessage.command ends that.
//
// It looks at the live report database every few seconds, the same way the
// website does, and only at the owner's own accounts. The phone number and the
// accounts' emails are read from .vercel/imessage.json, which is never
// published. Messages are sent as iMessage only, so they never cost an SMS.

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const mail = require("../api/_lib/mail.js");

const CONFIG = path.join(__dirname, "..", ".vercel", "imessage.json");
const SEEN = path.join(__dirname, "..", ".vercel", "imessage-seen.json"); // how each report was when last looked at
const NEW_MS = 30 * 60e3; // the very first time, reports this new are still told
const LOOK_MS = 3000;
const MAX_MESSAGES = 40; // a day

/** The message for a change, or null when there is nothing to tell. */
function textFor(before, after) {
  const event = mail.eventOf(before, after, {});
  if (!event) return null;
  const [heading, body] = mail.wording(event, after);
  return `NIVARA: ${heading}\n\n${mail.plain(after.title) || "Your report"} (${after.id})\n${body}`;
}

/**
 * Watches one account's reports. `seen` is what was known when the window was
 * last open: changes since then are sent at the start, so closing the window
 * loses nothing. Without it, the first look only learns how things are.
 */
function createWatcher({ email, pull, say, seen = null, keep = () => {}, now = Date.now }) {
  const key = mail.keyOfEmail(email), known = new Map(Object.entries(seen || {}));
  let cursor = 0, started = Boolean(seen), sent = 0, day = "";
  return async function look() {
    const today = new Date(now()).toDateString();
    if (day !== today) { day = today; sent = 0; }
    for (let more = true; more;) {
      const page = await pull({ mode: "pull", since: cursor, key });
      if (!page?.ok) throw new Error(page?.error || "no answer");
      for (const { id, doc } of page.reports) {
        if (!doc) { known.delete(id); continue; }
        if (doc.reporterKey !== key) continue;
        const fresh = started || now() - Date.parse(doc.reportedAt) < NEW_MS;
        const text = fresh ? textFor(known.get(id) || null, doc) : null;
        if (text && sent < MAX_MESSAGES) { await say(text, doc); sent += 1; }
        known.set(id, { status: doc.status, officer: doc.officer ? { employeeId: doc.officer.employeeId } : null });
        keep(Object.fromEntries(known));
      }
      cursor = page.cursor;
      more = page.more;
    }
    started = true;
    return known.size;
  };
}

const NOT_ALLOWED = /-1743|not allowed|not authori[sz]ed/i;

/** Asks macOS for permission to use Messages at the start, not at the first update. */
const askPermission = () => new Promise((resolve) => {
  execFile("/usr/bin/osascript", ["-e", 'tell application "Messages" to count accounts'], { timeout: 300000 }, (err, _out, problem) => resolve(err ? String(problem || err.message).trim() : ""));
});

function sendIMessage(phone, text) {
  // The text is handed over as a value, never as part of the script.
  const script = ["on run argv", "tell application \"Messages\" to send (item 1 of argv) to participant (item 2 of argv) of (1st account whose service type = iMessage)", "end run"];
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", [...script.flatMap((line) => ["-e", line]), text, phone], { timeout: 20000 }, (err, _out, problem) => (err ? reject(new Error(String(problem || err.message).trim())) : resolve()));
  });
}

async function main() {
  let settings;
  try { settings = JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { /* reported below */ }
  const emails = (settings?.emails || []).filter((e) => String(e).includes("@"));
  if (!/^\+\d{8,15}$/.test(settings?.phone || "") || !emails.length) {
    console.log("❌ The phone number or email is missing. Please tell Claude.");
    process.exit(1);
  }
  const { site } = mail.mailEnv();
  const pull = async (body) => (await fetch(`${site}/api/reports`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const clock = () => new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const say = async (text, doc) => {
    try {
      await sendIMessage(settings.phone, text);
      console.log(`✅ ${clock()}  Sent: ${text.split("\n")[0].slice(8)} (${doc.id})`);
    } catch (err) {
      if (NOT_ALLOWED.test(err.message)) throw new Error("macOS has not allowed Messages yet"); // tried again, nothing is lost
      console.log(`❌ ${clock()}  Not sent (${doc.id}): ${err.message}`);
    }
  };
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SEEN, "utf8")) || {}; } catch { /* first time */ }
  const accounts = emails.map((email) => {
    const keep = (reports) => { saved[email] = reports; fs.writeFileSync(SEEN, JSON.stringify(saved)); };
    return { email, look: createWatcher({ email, pull, say, seen: saved[email] || null, keep }) };
  });
  const problem = await askPermission();
  console.log(problem ? `❌ ${clock()}  Messages can't be used yet: ${problem}` : `${clock()}  Started. Messages can be used.`);
  let first = true, offline = false;
  for (;;) {
    try {
      const counts = [];
      for (const a of accounts) counts.push(`  ${a.email}: ${await a.look()} so far`);
      if (first) console.log(`Watching the reports of:\n${counts.join("\n")}`);
      else if (offline) console.log(`${clock()}  Connected again.`);
      first = false; offline = false;
    } catch (err) {
      if (!offline) console.log(`${clock()}  Waiting (${err.message}). Trying again…`);
      offline = true;
    }
    await new Promise((r) => setTimeout(r, offline ? 15000 : LOOK_MS));
  }
}

module.exports = { textFor, createWatcher };
if (require.main === module) main();
