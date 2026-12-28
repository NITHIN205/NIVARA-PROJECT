// NIVARA status emails: who gets one, what it says, and sending it.
//
// Everyone who creates an account is told about their reports by email, without
// turning anything on. The first email says so, and every email has a "Stop
// these emails" link for anyone whose address was typed by somebody else.
//
// Sent from the project's own Gmail address:
//   NIVARA_MAIL_USER   the Gmail address
//   NIVARA_MAIL_PASS   its 16-letter app password (not the normal password)
// Without these two nothing is sent and the site works as before.
//
// Storage (same Upstash database as the reports):
//   nivara:mail:to:<reporterKey>   the address
//   nivara:mail:no:<reporterKey>   this person stopped the emails

const crypto = require("node:crypto");
const { redisEnv } = require("./redis-env.js");

const PRE = "nivara:mail:";
const MAX_PER_PERSON = 30; // emails per person per day
const SEND_MS = 8000;

const tidy = (v) => String(v || "").replace(/["'\s]/g, "");
function mailEnv(env = process.env) {
  const site = tidy(env.NIVARA_SITE_URL) || "https://nivara-xi.vercel.app";
  return { user: tidy(env.NIVARA_MAIL_USER), pass: tidy(env.NIVARA_MAIL_PASS), site: site.replace(/\/+$/, "") };
}
const mailReady = (env) => { const m = mailEnv(env); return Boolean(m.user && m.pass); };

/** Same fingerprint js/sync.js makes, so a report leads to its reporter's address. */
const keyOfEmail = (email) => crypto.createHash("sha256").update(`nivara-reporter:${String(email).trim().toLowerCase()}`).digest("hex");

/* ---------- unsubscribe links (signed, no address inside) ---------- */
const mac = (key, env) => crypto.createHmac("sha256", `nivara-mail-stop:${redisEnv(env).token}`).update(key).digest("base64url");
const stopToken = (key, env) => `${key}.${mac(key, env)}`;
function readStopToken(token, env) {
  const [key, given] = String(token || "").split(".");
  if (!/^[a-f0-9]{64}$/.test(key || "") || !given) return null;
  const a = Buffer.from(mac(key, env)), b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? key : null;
}

/* ---------- wording ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Report text is typed by people: links in it are not passed on by email.
const plain = (s, max = 120) => String(s ?? "").replace(/(https?:\/\/|www\.)\S+/gi, "").replace(/\s+/g, " ").trim().slice(0, max);
const when = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `${new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}` : ""; };

/** What just happened to a report, or null when it is not worth an email. */
function eventOf(before, after, who = {}) {
  if (!after) return null;
  if (!before) return after.status === "Reported" ? "received" : null;
  const byReporter = !who.officer && who.key && who.key === after.reporterKey;
  if (byReporter) return null; // they have just done it themselves
  if (before.status !== after.status) {
    if (after.status === "Acknowledged") return after.officer ? "assigned" : "accepted";
    if (after.status === "In Progress") return ["Verifying", "Resolved"].includes(before.status) ? "reopened" : "started";
    if (after.status === "Verifying") return "check";
    if (after.status === "Resolved") return "closed";
    return null;
  }
  const officer = after.officer?.employeeId || "";
  return officer && officer !== (before.officer?.employeeId || "") ? "assigned" : null;
}

function wording(event, r) {
  const officer = plain(r.officer?.name, 60), dept = plain(r.department, 60);
  return {
    received: ["We received your report", `Your report has reached ${dept || "the city team"}. The target time for fixing it is ${r.slaHours} hours.`, "See my report"],
    accepted: ["Your report was accepted", `${dept || "The city team"} has accepted your report and will assign someone to it.`, "See my report"],
    assigned: ["An officer is on your report", `${officer || "An officer"}${dept ? ` from ${dept}` : ""} is now responsible for your report.`, "See my report"],
    started: ["Repair work has started", `${officer || "The repair team"} has started work on your report.`, "See my report"],
    check: ["Is it fixed? Please check", `${officer || "The officer"} says the problem is fixed and has added a photo. The report closes only after a citizen confirms, so please look and tell us.`, "Check the fix"],
    closed: ["Your report is closed", "Citizens confirmed the repair, so your report is now closed. Thank you for helping your city.", "See the before and after"],
    reopened: ["Your report was opened again", "The problem was found to be not fully fixed, so the report has gone back to the repair team.", "See my report"],
  }[event];
}

const STEPS = ["Reported", "Accepted", "Repair", "Check", "Closed"];
const STEP_OF = { Reported: 0, Acknowledged: 1, "In Progress": 2, Verifying: 3, Resolved: 4 };
const NEXT = {
  received: "The city team reviews your report and gives it to an officer. We will email you when that happens.",
  accepted: "An officer will be put in charge. We will email you their name.",
  assigned: "The officer starts the repair. We will email you when work begins.",
  started: "When the work is done, the officer adds a photo and we ask you to check it.",
  check: "If it is fixed, confirm it and the report closes. If it is not, say so and it goes back to the repair team.",
  closed: "",
  reopened: "The team works on it again, and we ask you to check once more before it closes.",
};

/* ---------- design ----------
   Email apps ignore most modern CSS, so this is tables with inline styles. */
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const table = (inner, style = "", attrs = "") => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ${attrs} style="${style}">${inner}</table>`;
const PHOTO_RE = /^\/api\/photo\?id=[a-f0-9]{64}$/;
const photoOf = (site, path) => (PHOTO_RE.test(path || "") ? site + path : "");
const TONES = { teal: ["#00ffc6", "#0b2f33"], amber: ["#ffc65c", "#3a2c10"] };

function layout({ site, preview, label, tone = "teal", heading, body, rows = "", button, link, foot }) {
  const [ink, fill] = TONES[tone];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${heading}</title>
<style>@media (max-width:480px){.pad{padding-left:22px!important;padding-right:22px!important}.h1{font-size:26px!important}.cta{display:block!important;text-align:center!important}.step{font-size:11px!important}}</style></head>
<body style="margin:0;padding:0;background:#e9eff2;${FONT};color:#0f1f29;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preview}</div>
${table(`<tr><td align="center" style="padding:28px 12px">
${table(`<tr><td class="pad" style="background:#0b141b;padding:22px 36px 0">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding-right:10px"><img src="${esc(site)}/assets/icons/app-192.png" width="36" height="36" alt="" style="display:block;border:0;border-radius:9px"></td><td style="color:#ffffff;font-size:17px;font-weight:800;letter-spacing:3px">NIVARA</td></tr></table>
</td></tr>
<tr><td class="pad" style="background:#0b141b;padding:34px 36px 36px">
<span style="display:inline-block;background:${fill};color:${ink};font-size:13px;font-weight:700;line-height:1;padding:8px 13px;border-radius:20px">${label}</span>
<h1 class="h1" style="margin:18px 0 12px;color:#ffffff;font-size:31px;line-height:1.2;font-weight:800;letter-spacing:-.4px">${heading}</h1>
<p style="margin:0;color:#c3d2da;font-size:16px;line-height:1.6">${body}</p>
</td></tr>
<tr><td class="pad" style="padding:32px 36px 36px">
${rows}
<a class="cta" href="${esc(link)}" style="display:inline-block;background:#007f6d;color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;line-height:1;padding:17px 30px;border-radius:10px">${button}</a>
</td></tr>
<tr><td class="pad" style="background:#f5f8f9;border-top:1px solid #dde6ea;padding:22px 36px;font-size:13px;line-height:1.6;color:#566a75">${foot}</td></tr>`, "max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden")}
</td></tr>`, "background:#e9eff2")}</body></html>`;
}

function tracker(at, closed) {
  const line = (on, show) => `<td style="font-size:0;line-height:0">${show ? `<div style="height:3px;background:${on ? "#00a88f" : "#dde6ea"}">&nbsp;</div>` : "&nbsp;"}</td>`;
  const cells = STEPS.map((s, i) => {
    const done = i < at || closed, now = i === at && !closed;
    const look = done ? "background:#00a88f;border:2px solid #00a88f;color:#ffffff" : now ? "background:#ffffff;border:2px solid #007f6d;color:#007f6d" : "background:#ffffff;border:2px solid #dde6ea;color:#6b7f8a";
    return `<td width="20%" valign="top" align="center">${table(`<tr>${line(i <= at, i > 0)}<td width="30" style="width:30px"><div style="width:26px;height:26px;line-height:26px;border-radius:15px;text-align:center;font-size:13px;font-weight:700;${look}">${done ? "&#10003;" : i + 1}</div></td>${line(i < at, i < STEPS.length - 1)}</tr>`)}<div class="step" style="padding-top:8px;font-size:13px;line-height:1.3;color:${now || done ? "#0f1f29" : "#566a75"};font-weight:${now ? 700 : 400}">${s}</div></td>`;
  }).join("");
  return table(`<tr>${cells}</tr>`, "margin:0 0 30px;table-layout:fixed");
}

/** The report's own photo; before and after once the officer has added proof. */
function photos(event, r, site) {
  const before = photoOf(site, r.images?.[0]);
  const after = ["check", "closed"].includes(event) ? photoOf(site, r.verification?.proof?.image) : "";
  // Never cropped: some email apps ignore object-fit and would stretch the photo.
  const img = (src, alt, h) => table(`<tr><td align="center" style="background:#e9eff2;border-radius:12px;padding:8px"><img src="${esc(src)}" alt="${alt}" style="display:block;width:auto;height:auto;max-width:100%;max-height:${h}px;border:0;border-radius:7px"></td></tr>`);
  const name = (s) => `<div style="padding:0 0 8px;font-size:13px;font-weight:700;color:#566a75">${s}</div>`;
  if (before && after) return table(`<tr><td width="50%" valign="top" style="padding-right:7px">${name("Before")}${img(before, "Before the repair", 180)}</td><td width="50%" valign="top" style="padding-left:7px">${name("After")}${img(after, "After the repair", 180)}</td></tr>`, "margin:0 0 26px;table-layout:fixed");
  const one = after || before;
  return one ? table(`<tr><td>${img(one, after ? "Photo of the repair" : "Your photo of the problem", 300)}</td></tr>`, "margin:0 0 26px;table-layout:fixed") : "";
}

const firstName = (name) => {
  const first = plain(name, 60).split(" ")[0];
  return /^[\p{L}\p{M}'’.-]{2,24}$/u.test(first) && !/^(anonymous|community|citizen|guest|user)$/i.test(first) ? first : "";
};

function statusEmail(event, r, env) {
  const [heading, said, button] = wording(event, r);
  const { site } = mailEnv(env);
  const link = `${site}/my-reports.html`;
  const stop = `${site}/api/email-updates?stop=${stopToken(r.reporterKey, env)}`;
  const title = plain(r.title) || "Your report", place = plain(r.location, 160), at = STEP_OF[r.status] ?? 0;
  const name = firstName(r.reporter), body = `${name ? `Hi ${name}, ` : ""}${name ? said.replace(/^(Your|The|An|Citizens)\b/, (w) => w.toLowerCase()) : said}`;
  const target = Date.parse(r.reportedAt) + Number(r.slaHours) * 36e5;
  const facts = [
    ["Report number", r.id], ["Place", place], ["Reported", when(r.reportedAt)], ["Department", plain(r.department, 60)],
    ["Officer", plain(r.officer?.name, 60)], ["Target time", at < 3 && Number.isFinite(target) ? when(new Date(target).toISOString()) : ""],
  ].filter(([, v]) => v);
  const next = NEXT[event];
  const rows = `${tracker(at, r.status === "Resolved")}${photos(event, r, site)}
<h2 style="margin:0 0 10px;font-size:20px;line-height:1.35;font-weight:700">${esc(title)}</h2>
${table(facts.map(([k, v]) => `<tr><td width="124" valign="top" style="width:124px;padding:11px 12px 11px 0;border-top:1px solid #e3eaed;font-size:14px;line-height:1.5;color:#566a75">${k}</td><td valign="top" style="padding:11px 0;border-top:1px solid #e3eaed;font-size:14px;line-height:1.5;font-weight:600">${esc(v)}</td></tr>`).join(""), "margin:0 0 26px")}
${next ? `<p style="margin:0 0 28px;font-size:15px;line-height:1.6"><b>What happens next</b><br>${next}</p>` : ""}`;
  return {
    subject: `${heading}: ${title} (${r.id})`,
    html: layout({
      site, preview: esc(`${title}. ${said}`), rows, button: esc(button), link, heading: esc(heading), body: esc(body),
      label: { check: "Your answer is needed", closed: "Closed", reopened: "Opened again" }[event] || `Step ${at + 1} of ${STEPS.length}`,
      tone: ["check", "reopened"].includes(event) ? "amber" : "teal",
      foot: `You get this because you reported this in NIVARA. <a href="${esc(stop)}" style="color:#566a75">Stop these emails</a><br>NIVARA is an academic demonstration, not a government service.`,
    }),
    text: `${heading}\n\n${body}\n\n${title}\n${facts.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${next ? `What happens next: ${next}\n\n` : ""}${button}: ${link}\n\nStop these emails: ${stop}\nNIVARA is an academic demonstration, not a government service.`,
    stop,
  };
}

/** The first email. `chat` is { link, bot, code } when Telegram is set up. */
function welcomeEmail(key, chat, env) {
  const { site, user } = mailEnv(env);
  const link = `${site}/report.html`, stop = `${site}/api/email-updates?stop=${stopToken(key, env)}`;
  const heading = "Welcome to NIVARA";
  const body = "Your account is ready. Report a problem in your city, and we will email you each time it moves forward. You don't need to turn anything on.";
  const how = [["Report it", "Add a photo and the place."], ["Follow it", "See who is responsible and when work starts."], ["Check the fix", "A report closes only after a citizen confirms the repair."]];
  const save = `Add ${user} to your contacts. Gmail then knows you want these updates in your main inbox.`;
  const block = (title, inner) => table(`<tr><td style="background:#f1f6f7;border-radius:12px;padding:18px 20px;font-size:15px;line-height:1.6"><b>${title}</b><br>${inner}</td></tr>`, "margin:0 0 16px");
  const rows = `<h2 style="margin:0 0 16px;font-size:20px;line-height:1.35;font-weight:700">How it works</h2>
${table(how.map(([t, d], i) => `<tr><td width="44" valign="top" style="width:44px;padding:0 0 18px"><div style="width:30px;height:30px;line-height:30px;border-radius:15px;background:#007f6d;color:#ffffff;text-align:center;font-size:14px;font-weight:700">${i + 1}</div></td><td valign="top" style="padding:3px 0 18px;font-size:15px;line-height:1.55"><b>${t}</b><br><span style="color:#40545f">${d}</span></td></tr>`).join(""), "margin:0 0 8px")}
${block("Don't miss an update", esc(save))}
${chat ? block("Want it on Telegram too?", `<a href="${esc(chat.link)}" style="color:#007f6d;font-weight:700">Open our Telegram bot</a> and press Start. If the link does not open, search for <b>@${esc(chat.bot)}</b> in Telegram and send it this message:<br><span style="font-family:Consolas,Menlo,monospace;font-size:14px;word-break:break-all">/start ${esc(chat.code)}</span>`) : ""}<div style="height:12px;font-size:0;line-height:0">&nbsp;</div>`;
  return {
    subject: "Welcome to NIVARA",
    html: layout({ site, preview: "Your account is ready.", label: "Account ready", heading, body, rows, button: "Report an issue", link, foot: `You get this because this address was used to create a NIVARA account. Not you, or don't want these emails? <a href="${esc(stop)}" style="color:#566a75">Stop these emails</a><br>NIVARA is an academic demonstration, not a government service.` }),
    text: `${heading}\n\n${body}\n\n${how.map(([t, d], i) => `${i + 1}. ${t}: ${d}`).join("\n")}\n\n${save}\n\n${chat ? `Want it on Telegram too? Open ${chat.link} and press Start, or send @${chat.bot} this message:\n/start ${chat.code}\n\n` : ""}Report an issue: ${link}\n\nNot you, or don't want these emails? Stop them: ${stop}\nNIVARA is an academic demonstration, not a government service.`,
    stop,
  };
}

/* ---------- sending ---------- */
let transport = null;
async function gmail(message, env) {
  const { user, pass } = mailEnv(env);
  if (!transport) {
    transport = require("nodemailer").createTransport({
      host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass },
      connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: SEND_MS,
    });
  }
  // No List-Unsubscribe header: it marks mailing lists, and these are single
  // messages about the reader's own report. The "Stop these emails" link stays.
  const { stop, ...rest } = message;
  return transport.sendMail({ from: { name: "NIVARA", address: user }, ...rest });
}
function deliver(message, env, send = gmail) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("mail took too long")), SEND_MS); });
  return Promise.race([send(message, env), late]).finally(() => clearTimeout(timer));
}

/** Email the reporter about a saved change. Never throws and never blocks the save. */
async function notify(redis, before, after, who, { env = process.env, send } = {}) {
  try {
    if (!mailReady(env) || !after?.reporterKey) return false;
    const event = eventOf(before, after, who);
    if (!event) return false;
    const to = await redis.get(`${PRE}to:${after.reporterKey}`);
    if (!to) return false;
    const count = `${PRE}n:${after.reporterKey}:${new Date().toISOString().slice(0, 10)}`;
    const n = Number(await redis.incr(count));
    if (n === 1) await redis.expire(count, 90000);
    if (n > MAX_PER_PERSON) return false;
    await deliver({ to, ...statusEmail(event, after, env) }, env, send);
    return true;
  } catch (err) {
    console.error("NIVARA status email failed:", err?.message || err);
    return false;
  }
}

module.exports = { PRE, mailEnv, mailReady, keyOfEmail, stopToken, readStopToken, eventOf, wording, plain, statusEmail, welcomeEmail, deliver, notify };
