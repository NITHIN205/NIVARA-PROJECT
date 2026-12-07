#!/usr/bin/env node
// NIVARA Guide — acceptance test against the REAL AI model.
//
//   GROQ_API_KEY=gsk_… node scripts/guide-eval.cjs            # all questions (free)
//   GROQ_API_KEY=gsk_… node scripts/guide-eval.cjs calculator # only matching ones
//   (GEMINI_API_KEY or ANTHROPIC_API_KEY work too)
// Free tiers allow only a few thousand tokens per minute, so the script
// pauses between questions (GUIDE_EVAL_DELAY_MS, default 9000 with Groq).
//
// Runs api/chat.js in-process over this checkout and asks questions about
// every page, feature, form, metric, calculation and workflow — including
// misspelled, informal, multilingual, follow-up and unanswerable ones.
// Each answer is checked for facts that must (or must not) appear. Answers
// are written to a report in your temp folder (path printed at the end).

"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { createHandler } = require("../api/chat.js");

const ROOT = path.join(__dirname, "..");
const home = (section, extra = {}) => ({ page: "index.html", section, ...extra });

// [question, context, mustMatch[], mustNotMatch[], followUps?]
const CASES = [
  ["What is NIVARA?", home({ id: "home", heading: "Building cities that hold everyone and last." }), [/SDG ?11|Goal 11/i, /demonstration|academic|exhibition/i]],
  ["Why did you build this website?", null, [/SDG ?11|sustainable cit/i]],
  ["How does this project help society?", null, [/report|civic|SDG/i]],
  ["Explain the entire Live City dashboard.", home({ id: "live-city", heading: "See the city as a system, not a skyline." }), [/Ridge District/i, /Harbour Belt/i, /Meadow Arc/i, /Peak commute|time of day/i, /demonstration|not connected|synthetic|simulated/i]],
  ["What does this number mean?", home({ id: "live-city", heading: "See the city as a system" }, { pointed: 'pointed at <article class="glass kpi">, text "Air quality index 70"' }), [/air/i]],
  ["How does your sustainability calculator work?", home({ id: "calculator", heading: "Illustrate a week of quieter impact." }), [/8 ?km/i, /120/, /40/, /0\.7 ?kWh/i, /40 ?(litres|liters|L)\b/i]],
  ["If I take 10 public transport trips a week, how much CO2 does the calculator say I save?", null, [/6\.4/]],
  ["What are the differences between your challenges and solutions?", null, [/challenge/i, /solution/i, /filter|modal/i]],
  ["Can you explain every feature of this website?", null, [/Live City/i, /calculator/i, /map/i, /report/i, /sign/i, /console|authority/i]],
  ["How do I use the map?", { page: "map.html" }, [/map/i, /filter|search|categor/i]],
  ["Can you explain this page in simple language?", { page: "report.html", section: { id: "", heading: "Report or track an issue", text: "Track a report … Create a new complaint" } }, [/track/i, /reference|NVR/i]],
  ["Tell me everything about NIVARA.", null, [/SDG ?11/i, /Live City/i]],
  ["what happens when i click Report an issue", null, [/sign[ -]?in|login/i, /report\.html/i]],
  ["How do I track my report?", null, [/NVR-/i, /Reported|Acknowledged|In Progress|Resolved/i]],
  ["which demo account can i use", null, [/anya\.rao@nivara\.demo|arjun@nivara\.demo/i, /city1234/]],
  ["how do officers sign in", null, [/NVR-OFF-/i, /OTP|one-time|6-digit/i]],
  ["What information does the issue report form need?", { page: "report.html" }, [/photo|image/i, /categor/i, /location/i, /description/i]],
  ["Where is my data stored?", null, [/localStorage|browser/i]],
  ["How does duplicate report detection work?", null, [/hash|pHash|SHA-?256/i, /radius|metre|meter|distance|location/i]],
  ["What does the SLA mean in the resolution console?", { page: "console.html" }, [/SLA|service level/i, /hour/i]],
  ["What are the six pillars?", null, [/housing/i, /transport/i, /public space/i, /resilien/i, /planning/i]],
  ["Which SDG 11 targets does the impact map cover?", null, [/11\.1/, /11\.2/, /11\.b/i]],
  ["Does the Live City dashboard use real sensor data?", null, [/no|not|demonstration|synthetic|simulated/i], [/\byes, it uses real/i]],
  ["Can I pay my property tax on NIVARA?", null, [/not|doesn't|does not|no /i]],
  // GitHub repository
  ["What is in the NIVARA GitHub repository?", null, [/GitHub|repositor/i, /backend|server|MongoDB|frontend/i]],
  ["Which database does the backend in the GitHub repo use?", null, [/MongoDB/i]],
  ["How does seeder.js in the repo work?", null, [/seed/i, /import|destroy|delete|insert/i]],
  ["Does the live website use the MongoDB backend?", null, [/not|doesn't|does not|localStorage|browser/i]],
  // misspelled / informal / multilingual
  ["hw do i reprot a pothol", null, [/report/i]],
  ["wat is the chalenges sectoin", null, [/challenge/i, /Mobility|Safety|Environment|Access/i]],
  ["¿Cómo puedo reportar un problema en la ciudad?", null, [/report|reportar|informe/i, /\b(el|la|de|para)\b/i]],
  ["NIVARA में लाइव सिटी डैशबोर्ड क्या है?", null, [/[ऀ-ॿ]/]],
  // follow-up
  ["Tell me about the Solutions section.", null, [/solar|rainwater|electric|rooftop/i], [], [["How does the first one help the community?", [/walk|safer|shift workers|students|community/i]]]],
];

function mockRes() {
  const res = { statusCode: 0, chunks: [], setHeader() {}, write: (c) => res.chunks.push(String(c)), end: (c) => c && res.chunks.push(String(c)) };
  return res;
}

async function ask(handler, messages, context) {
  const res = mockRes();
  await handler({ method: "POST", headers: { "x-forwarded-for": "127.0.0.1" }, body: { messages, context } }, res);
  const events = res.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  let text = "";
  for (const e of events) {
    if (e.type === "text") text += e.text;
    if (e.type === "reset") text = "";
  }
  const done = events.find((e) => e.type === "done") || {};
  return { text, mode: done.mode, searches: events.filter((e) => e.type === "status").map((e) => e.text) };
}

(async () => {
  if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    console.error("Set GROQ_API_KEY (free), GEMINI_API_KEY or ANTHROPIC_API_KEY to run the acceptance test against a real model.");
    process.exit(2);
  }
  const delay = Number(process.env.GUIDE_EVAL_DELAY_MS || (process.env.GROQ_API_KEY ? 9000 : 0));
  const filter = (process.argv[2] || "").toLowerCase();
  const handler = createHandler({ env: { ...process.env, NIVARA_GUIDE_RATE_LIMIT: "0" }, root: ROOT, redisFactory: null });
  const report = ["# NIVARA Guide — acceptance run", "", `Providers: ${["GROQ_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"].filter((k) => process.env[k]).join(", ")} · ${new Date().toISOString()}`, ""];
  let pass = 0;
  let fail = 0;
  for (const [q, ctx, must, mustNot = [], followUps = []] of CASES) {
    if (filter && !q.toLowerCase().includes(filter)) continue;
    const messages = [{ role: "user", content: q }];
    const turns = [[q, must, mustNot]].concat(followUps.map(([fq, fm]) => [fq, fm, []]));
    for (let t = 0; t < turns.length; t++) {
      const [question, req, forbid] = turns[t];
      if (t > 0) messages.push({ role: "user", content: question });
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const r = await ask(handler, messages, ctx);
      messages.push({ role: "assistant", content: r.text });
      const missing = req.filter((re) => !re.test(r.text));
      const bad = forbid.filter((re) => re.test(r.text));
      const ok = r.mode === "ai" && !missing.length && !bad.length;
      ok ? pass++ : fail++;
      console.log(`${ok ? "PASS" : "FAIL"}  ${question}${r.mode !== "ai" ? `  [mode=${r.mode}]` : ""}${missing.length ? `  missing ${missing.join(" ")}` : ""}${bad.length ? `  forbidden ${bad.join(" ")}` : ""}`);
      report.push(`## ${ok ? "✅" : "❌"} ${question}`, "", r.searches.length ? `_Searches: ${r.searches.join("; ")}_\n` : "", r.text, "");
    }
  }
  report.splice(3, 0, `**${pass} passed, ${fail} failed**`, "");
  const out = path.join(os.tmpdir(), "nivara-guide-eval-report.md");
  fs.writeFileSync(out, report.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed — answers saved to ${out}`);
  process.exit(fail ? 1 : 0);
})();
