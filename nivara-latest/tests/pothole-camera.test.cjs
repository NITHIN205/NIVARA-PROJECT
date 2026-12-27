// Camera pothole detection: following potholes between frames and grading size.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const code = fs.readFileSync(path.join(__dirname, "../js/pothole-camera.js"), "utf8");
const load = () => import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
const box = (y, score, x = 100) => ({ x, y, w: 60, h: 30, score });

test("one pothole seen in several frames counts once", async () => {
  const t = (await load()).createTracker();
  let n = 0;
  for (let i = 0; i < 8; i++) n += t.update([box(100 + i * 12, 0.8)], i * 200).confirmed.length;
  assert.equal(n, 1);
});
test("a single glimpse or a doubtful shape is not reported", async () => {
  const { createTracker } = await load();
  const a = createTracker(); assert.equal(a.update([box(100, 0.95)], 0).confirmed.length, 0);
  const b = createTracker(); let n = 0;
  for (let i = 0; i < 8; i++) n += b.update([box(100, 0.56)], i * 200).confirmed.length;
  assert.equal(n, 0);
});
test("two potholes side by side are counted separately", async () => {
  const t = (await load()).createTracker(); let n = 0;
  for (let i = 0; i < 4; i++) n += t.update([box(100, 0.8, 50), box(100, 0.9, 400)], i * 200).confirmed.length;
  assert.equal(n, 2);
});
test("size grades stay cautious", async () => {
  const { estimate, severityFrom } = await load();
  assert.equal(estimate({ x: 0, y: 100, w: 50, h: 20 }, 1280, 720), null, "above the horizon");
  const near = estimate({ x: 300, y: 500, w: 500, h: 180 }, 1280, 720);
  assert.ok(near.distance < 6 && near.width > 0.9);
  assert.equal(severityFrom(near.width, 500 / 1280, 680 / 720), "big");
  assert.equal(severityFrom(2, 0.05, 0.9), "small", "tiny in the picture");
  assert.equal(severityFrom(3, 0.25, 0.48), "small", "too close to the horizon to judge");
});
