// iMessage updates from the owner's Mac: one message per change, own reports only.
const test = require("node:test");
const assert = require("node:assert/strict");
const mail = require("../api/_lib/mail.js");
const { createWatcher } = require("../scripts/imessage-updates.cjs");

const ME = "ravi@example.com", KEY = mail.keyOfEmail(ME);
const doc = (o = {}) => ({ id: "NVR-ABCDE", title: "Deep pothole", department: "Roads & Civil Works", slaHours: 12, status: "Reported", reporterKey: KEY, ...o });

function setup(first = []) {
  const said = [];
  let next = first, n = 0, down = false;
  const look = createWatcher({
    email: ME, say: async (t) => { said.push(t); },
    pull: async (b) => { if (down) throw new Error("offline"); assert.equal(b.key, KEY); const reports = next.map((d) => ({ id: d.id, doc: d.gone ? null : d })); next = []; return { ok: true, reports, cursor: (n += 1), more: false }; },
  });
  return { said, look, change: async (...docs) => { next = docs; await look(); }, down: (v) => { down = v; } };
}

test("nothing is sent for reports that were already there", async () => {
  const s = setup([doc(), doc({ id: "NVR-OLD01", status: "Resolved" })]);
  assert.equal(await s.look(), 2);
  await s.look();
  assert.equal(s.said.length, 0);
});

test("every step sends one message, in order", async () => {
  const s = setup(); await s.look();
  const officer = { name: "S. Nair", employeeId: "A" };
  await s.change(doc());
  await s.change(doc({ status: "Acknowledged", officer }));
  await s.change(doc({ status: "In Progress", officer }));
  await s.change(doc({ status: "In Progress", officer, workLog: [{}] })); // not a step
  await s.change(doc({ status: "Verifying", officer }));
  await s.change(doc({ status: "Resolved", officer }));
  assert.deepEqual(s.said.map((t) => t.split("\n")[0]), ["NIVARA: We received your report", "NIVARA: An officer is on your report", "NIVARA: Repair work has started", "NIVARA: Is it fixed? Please check", "NIVARA: Your report is closed"]);
  assert.match(s.said[2], /Deep pothole \(NVR-ABCDE\)\nS\. Nair has started/);
});

test("other people's reports are ignored, links are removed, and a lost connection loses nothing", async () => {
  const s = setup(); await s.look();
  await s.change(doc({ id: "NVR-OTHER", reporterKey: "b".repeat(64) }));
  assert.equal(s.said.length, 0);
  s.down(true); await assert.rejects(s.look()); s.down(false);
  await s.change(doc({ title: "Win https://bad.example/x now" }));
  assert.equal(s.said.length, 1);
  assert.ok(!s.said[0].includes("bad.example"));
});

test("what happened while the window was closed is sent at the next start, once", async () => {
  let seen = null; const said = [];
  const start = (docs, now) => createWatcher({ email: ME, seen, keep: (v) => { seen = JSON.parse(JSON.stringify(v)); }, now: () => now, say: async (t) => { said.push(t.split("\n")[0]); }, pull: async () => ({ ok: true, reports: docs.map((d) => ({ id: d.id, doc: d })), cursor: 1, more: false }) })();
  const at = "2026-12-28T16:27:16.000Z", t = Date.parse(at);
  await start([doc({ reportedAt: at }), doc({ id: "NVR-OLD01", reportedAt: "2026-12-01T00:00:00.000Z" })], t + 6e4);
  assert.deepEqual(said, ["NIVARA: We received your report"], "a report made minutes ago is told, an old one is not");
  await start([doc({ reportedAt: at, status: "In Progress" })], t + 864e5);
  await start([doc({ reportedAt: at, status: "In Progress" })], t + 864e5);
  assert.deepEqual(said.slice(1), ["NIVARA: Repair work has started"]);
});
