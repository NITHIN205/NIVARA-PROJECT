// NIVARA Guide — client helper tests (js/chatbot.js v2 additions).
// Run: node --test tests/guide-client.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../js/chatbot.js");

test("parseDirectives separates answer text from actions, asks and sources", () => {
  const p = G.parseDirectives(
    "The calculator estimates a week.\n\n[[go:#calculator|Open the calculator]]\n[[set:#districtSelect=harbour|Show Harbour Belt]]\n[[click:#x|Press]]\n[[ask:How is CO2 computed?]]\n[[sources:c3, c12,bad]]"
  );
  assert.equal(p.text, "The calculator estimates a week.");
  assert.deepEqual(p.actions.map((a) => [a.kind, a.target, a.label]), [
    ["go", "#calculator", "Open the calculator"],
    ["set", "#districtSelect=harbour", "Show Harbour Belt"],
    ["click", "#x", "Press"],
  ]);
  assert.deepEqual(p.asks, ["How is CO2 computed?"]);
  assert.deepEqual(p.sources, ["c3", "c12"]);
});

test("visibleStreamText hides directives while they stream in", () => {
  assert.equal(G.visibleStreamText("Hello [[go:#cal"), "Hello");
  assert.equal(G.visibleStreamText("Hello [[go:#calculator|Open]] there"), "Hello  there");
  assert.equal(G.visibleStreamText("Hi ["), "Hi");
});

test("safeNavTarget allows only site anchors and pages", () => {
  assert.equal(G.safeNavTarget("#live-city"), "#live-city");
  assert.equal(G.safeNavTarget("map.html"), "map.html");
  assert.equal(G.safeNavTarget("login.html?next=report.html&msg=report"), "login.html?next=report.html&msg=report");
  assert.equal(G.safeNavTarget("report.html#composePanel"), "report.html#composePanel");
  for (const bad of ["https://evil.example", "javascript:alert(1)", "//evil.example/x.html", "../x.html", "#a b", ""]) assert.equal(G.safeNavTarget(bad), null, bad);
});

test("parseSetTarget reads #id=value", () => {
  assert.deepEqual(G.parseSetTarget("#districtSelect=harbour"), { id: "districtSelect", value: "harbour" });
  assert.equal(G.parseSetTarget("districtSelect=harbour"), null);
});

test("renderRich formats AI markdown safely and keeps the original format", () => {
  const html = G.renderRich("### Steps\n1. Open **Map**\n- first\n  - nested\n_Note_ text\n• old bullet\n<img src=x onerror=alert(1)>");
  assert.match(html, /cb-h"><strong>Steps<\/strong>/);
  assert.match(html, /cb-num">1\. Open <strong>Map<\/strong>/);
  assert.match(html, /cb-bullet">first/);
  assert.match(html, /cb-bullet cb-sub">nested/);
  assert.match(html, /<em>Note<\/em>/);
  assert.match(html, /cb-line cb-bullet">old bullet/);
  assert.ok(!html.includes("<img"));
});

test("offline fallback engine is still available", () => {
  assert.equal(G.matchIntent("how do i report an issue").intent.id, "report");
  assert.ok(G.answer("what is nivara").reply.includes("SDG 11") || G.answer("what is nivara").reply.includes("Goal 11"));
});
