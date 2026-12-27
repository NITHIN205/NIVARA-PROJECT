// Every fixed spoken line in Drive mode and the duplicate-report window (and the
// chatbot's welcome) must have a recording, so all of them use the same voice.
// If a line was reworded, record it again: see scripts/build-voice.py.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const clips = JSON.parse(read("assets/voice/clips.json"));

function check(line) {
  assert.ok(clips[line], `no recording for: ${line}`);
  const file = path.join(root, "assets/voice", clips[line]);
  assert.ok(fs.statSync(file).size > 2000, `empty recording: ${clips[line]}`);
}

test("duplicate-report lines are recorded for every category", () => {
  const src = read("js/report.js");
  const code = src.slice(src.indexOf("const DUPLICATE_WORDS"), src.indexOf("function showDuplicateModal"));
  const { words, names, extra } = new Function(`${code}; return { words: duplicateWords, names: Object.keys(DUPLICATE_WORDS), extra: [DUPLICATE_TITLE, DUPLICATE_REFERENCE] };`)();
  assert.ok(names.length >= 11);
  extra.forEach(check);
  for (const name of [...names, "Other"]) {
    const w = words(name);
    [w.withId, w.withoutId, w.next].forEach(check);
  }
});

test("report-submitted lines are recorded and match the popup", () => {
  const src = read("js/report.js");
  const code = src.slice(src.indexOf("const SUBMITTED_WORDS"), src.indexOf("function preloadSubmittedVoice"));
  const { words, thanks } = new Function(`${code.replace(/\/\*[^*]*$/, "")}; return { words: SUBMITTED_WORDS, thanks: SUBMITTED_THANKS };`)();
  [...words.sent, ...words.waiting, thanks].forEach(check);
  assert.ok(src.split(words.sent[1]).length > 2 && src.split(words.waiting[1]).length > 2, "the voice and the popup say different things");
});

test("every letter and digit of a reference number is recorded as 24 kHz mono WAV", () => {
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") {
    check(c);
    const head = fs.readFileSync(path.join(root, "assets/voice", clips[c])).subarray(0, 44);
    assert.equal(head.toString("latin1", 36, 40), "data", c); // js/report.js joins them after byte 44
    assert.equal(head.readUInt32LE(24), 24000, c);
    assert.equal(head.readUInt16LE(22), 1, c);
  }
});

test("Drive mode lines are recorded", () => {
  const src = read("js/drive.js");
  const grab = (re) => src.match(re)[1];
  const charge = new Function(`return ${grab(/GOVERNMENT_CHARGE = (\{[^}]+\})/)}`)();
  for (const [size, amount] of Object.entries(charge)) check(`That was a ${size} pothole. ${amount} rupees charged to the government.`);
  check(JSON.parse(grab(/const AHEAD_LINE = (".*?");/)));
  check(JSON.parse(grab(/const START_LINE = (".*?");/)));
});

test("the chatbot's welcome is recorded", () => {
  const src = read("js/chatbot-voice.js");
  check(new Function(`return (${src.match(/const INTRO =([\s\S]*?);\n/)[1]})`)());
});

const say = (() => {
  const src = read("js/chatbot-voice.js");
  return new Function(`${src.slice(src.indexOf("function speakable"), src.indexOf("// The message as it is on the screen"))}; return speakable;`)();
})();

test("the spoken welcome is the welcome on the screen", () => {
  const src = read("js/chatbot.js");
  const shown = new Function(`return (${src.match(/"Hi! I'm the \*\*NIVARA Guide[\s\S]*?in your language\."/)[0]})`)();
  const intro = new Function(`return (${read("js/chatbot-voice.js").match(/const INTRO =([\s\S]*?);\n/)[1]})`)();
  assert.equal(shown.split(/\n+/).map(say).filter(Boolean).join(" "), intro);
});

test("chatbot replies are written the way they are said", () => {
  const cases = {
    "1. Open the “Log a city issue” panel": "1: Open the “Log a city issue” panel.",
    "On the home page (index.html) scroll down to the section 【c11】.": "On the home page (index page) scroll down to the section.",
    "That’s all you need to do in NIVARA!": "That’s all you need to do in Nivara!",
    "Issue category – choose a type (e.g., Pothole, Garbage, etc.) from the list.": "Issue category, choose a type (for example, Pothole, Garbage, et cetera) from the list.",
    "Saved in localStorage 【c412】【c411】": "Saved in local storage.",
    "Track NVR-8K58K for SDG 11": "Track N V R, 8 K 5 8 K for S D G 11.",
    "A big pothole costs ₹5,000 & 40% more": "A big pothole costs 5,000 rupees and 40 percent more.",
    "Press ＋ Report an issue →": "Press Report an issue.",
    "Response target: 24h": "Response target: 24 hours.",
    "→": "",
  };
  for (const [text, spoken] of Object.entries(cases)) assert.equal(say(text), spoken);
});
