// NIVARA Guide — knowledge index coverage & retrieval tests.
// Run: node --test tests/guide-knowledge.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const K = require("../api/_lib/guide-knowledge.js");

const ROOT = path.join(__dirname, "..");
let indexPromise;
const getIndex = () => (indexPromise ||= K.buildIndex({ loader: K.diskLoader(ROOT) }));
const top = async (q, opts) => K.retrieve(await getIndex(), q, { k: 5, ...opts });
const titles = (rs) => rs.map((r) => r.title).join(" | ");

test("indexes every HTML page in the project", async () => {
  const ix = await getIndex();
  const pages = fs.readdirSync(ROOT).filter((f) => f.endsWith(".html"));
  for (const p of pages) assert.ok(ix.pages.some((x) => x.file === p), `page not indexed: ${p}`);
});

test("indexes every script that a page loads or imports", async () => {
  const ix = await getIndex();
  for (const p of ix.pages) {
    for (const src of p.scripts) {
      if (/config\.local|chatbot/.test(src)) continue;
      assert.ok(ix.files.includes(src), `${p.file} loads ${src} but it is not indexed`);
    }
  }
  for (const f of ["js/main.js", "js/city-simulation.js", "js/store.js", "js/auth.js", "js/console.js", "js/analytics.js", "js/report.js"]) {
    assert.ok(ix.files.includes(f), `missing ${f}`);
  }
});

test("indexes the serverless API and README", async () => {
  const ix = await getIndex();
  for (const f of ["api/duplicate-check.js", "api/health.js", "api/_lib/matching.js", "README.md"]) assert.ok(ix.files.includes(f), f);
});

test("never indexes secrets or the guide itself", async () => {
  const ix = await getIndex();
  assert.ok(!ix.files.includes("js/config.local.js"));
  assert.ok(!ix.files.includes("js/chatbot.js"));
  for (const c of ix.chunks) assert.ok(!/AIza[0-9A-Za-z_\-]{35}/.test(c.text), `unredacted key in ${c.title}`);
});

test("every home-page section is its own passage with its anchor", async () => {
  const ix = await getIndex();
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const ids = [...html.matchAll(/<section[^>]*id="([\w-]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 8);
  for (const id of ids) assert.ok(ix.chunks.some((c) => c.source === "index.html" && c.anchor === "#" + id), `no passage for #${id}`);
});

test("forms, dropdowns, buttons and dialogs are described", async () => {
  const ix = await getIndex();
  const all = ix.chunks.filter((c) => c.kind === "page").map((c) => c.text).join("\n");
  assert.match(all, /\[Dropdown #districtSelect[^\]]*Ridge District \(value "ridge"\) \| Harbour Belt/);
  assert.match(all, /\[Input type=range "Weekly public-transport trips[^\]]*name=trips\] \(min=0, max=20/);
  assert.match(all, /\[Button #modalClose: "Close"/);
  assert.match(all, /dialog\/modal/);
  assert.match(all, /\[Text area #description/);
});

test("site map lists all pages and sections", async () => {
  const ix = await getIndex();
  const map = K.siteMap(ix);
  for (const p of ix.pages) assert.ok(map.includes(p.file), p.file);
  for (const id of ["#live-city", "#calculator", "#challenges", "#solutions", "#impact"]) assert.ok(map.includes(id), id);
});

test("retrieval finds the right place for natural questions", async () => {
  const cases = [
    ["how does the sustainability calculator work", /calculator|quieter impact|initCalculator/i],
    ["what are the districts in live city", /See the city as a system|city-simulation/i],
    ["how do I reset my password", /Reset your password/i],
    ["how are duplicate photos detected", /duplicate/i],
    ["what are the six pillars of SDG 11", /Six pillars/i],
    ["how do officers verify with OTP", /Two-factor|otp/i],
    ["how do I track my report with a reference number", /Track|report\.html|reference/i],
    ["what is the SLA in the resolution console", /console|sla/i],
  ];
  for (const [q, re] of cases) {
    const rs = await top(q);
    assert.ok(rs.length, q);
    assert.match(titles(rs.slice(0, 3)), re, `"${q}" → ${titles(rs)}`);
  }
});

test("retrieval tolerates misspellings", async () => {
  for (const [q, re] of [
    ["sustainabilty calcuator", /calculator|quieter impact/i],
    ["chalenges filtr", /fractures|challenge/i],
    ["pasword reset", /Reset your password/i],
  ]) {
    assert.match(titles(await top(q)), re, q);
  }
});

test("implementation questions surface the actual code", async () => {
  const rs = await top("how is the CO2 saving calculated in code");
  assert.ok(rs.some((r) => r.source === "js/main.js" && /initCalculator/.test(r.title)), titles(rs));
  const store = await top("where are reports stored localStorage key");
  assert.ok(store.some((r) => /store\.js|sync\.js|offline\.js|reports-api|main\.js/.test(r.source)), titles(store));
});

test("current page and section boost relevant passages", async () => {
  const plain = await top("what does this number mean");
  const boosted = await top("what does this number mean", { page: "index.html", section: "#live-city" });
  assert.ok(boosted.length);
  assert.notEqual(titles(plain), titles(boosted));
});

test("readSource returns exact numbered lines", async () => {
  const ix = await getIndex();
  const r = K.readSource(ix, "js/main.js", 1, 3);
  assert.equal(r.start, 1);
  assert.match(r.text, /^1: import/);
  assert.equal(K.readSource(ix, "js/config.local.js"), null);
  assert.equal(K.readSource(ix, "../etc/passwd"), null);
});

test("index reflects content changes without code changes", async () => {
  const files = new Map([["index.html", '<html><head><title>T</title></head><body><main><section id="zeta"><h2>Brand new widget</h2><p>Quokka mode explained.</p></section></main></body></html>']]);
  const ix = K.buildIndexFromFiles(files);
  const rs = K.retrieve(ix, "what is quokka mode");
  assert.equal(rs[0].anchor, "#zeta");
});

test("http loader crawls a deployed site from index.html", async () => {
  const site = {
    "/index.html": '<html><body><a href="about.html">About</a><script type="module" src="js/app.js?v=1"></script></body></html>',
    "/about.html": "<html><body><section id='a'><h2>About us</h2><p>Hello there world.</p></section></body></html>",
    "/js/app.js": 'import { x } from "./lib.js?v=2";\nexport function boot() { location.href = "secret.html"; }',
    "/js/lib.js": "export const x = 1;",
    "/secret.html": "<html><body><p>Found via script link.</p></body></html>",
    "/README.md": "# Readme\nDocs here for the project.",
  };
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    const body = site[p];
    return { ok: !!body, headers: { get: () => (p.endsWith(".html") ? "text/html" : "text/plain") }, text: async () => body || "" };
  };
  const files = await K.crawl(K.httpLoader("https://example.test", fetchImpl));
  for (const f of ["index.html", "about.html", "js/app.js", "js/lib.js", "secret.html", "README.md"]) assert.ok(files.has(f), f);
});
