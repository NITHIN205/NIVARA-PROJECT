// AI city officer: ranking, teams, routes, and what happens when AI misbehaves.
const test = require("node:test");
const assert = require("node:assert/strict");
const planner = require("../api/_lib/planner.js");
const { createHandler } = require("../api/city-officer.js");

const now = Date.now();
const ago = (h) => new Date(now - h * 36e5).toISOString();
const rep = (id, o = {}) => ({ id, title: `Job ${id}`, category: "Pothole", priority: "Medium", status: "Reported", ward: "W", location: "L", department: "Roads & Civil Works", reportedAt: ago(1), slaHours: 24, latitude: 12.97, longitude: 77.59, ...o });
const reports = [
  rep("NVR-AAAA1", { priority: "Low" }), rep("NVR-AAAA2", { priority: "Critical", slaHours: 4, reportedAt: ago(10), latitude: 12.95 }),
  rep("NVR-AAAA3", { status: "Resolved" }), rep("NVR-AAAA4", { category: "Traffic signal", department: "Traffic Engineering", priority: "High", latitude: null }),
];
const ai = (content) => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
async function ask(body, deps = {}) {
  let out; const res = { setHeader() {}, end(b) { out = JSON.parse(b); } };
  await createHandler({ env: { GROQ_API_KEY: "k" }, fetch: async () => ({ ok: false }), ...deps })({ method: "POST", headers: {}, body }, res);
  return { status: res.statusCode, ...out };
}

test("urgent work comes first and closed reports are left out", () => {
  const r = planner.rank(reports, now);
  assert.deepEqual(r.map((x) => x.id), ["NVR-AAAA2", "NVR-AAAA4", "NVR-AAAA1"]);
  assert.match(r[0].reasons.join(), /past its deadline/);
});

test("jobs go to the right team and are shared out", () => {
  const open = planner.rank([rep("NVR-BBBB1"), rep("NVR-BBBB2"), rep("NVR-BBBB3", { department: "Traffic Engineering" })], now);
  const jobs = planner.assignTeams(open, open);
  assert.equal(jobs.find((j) => j.id === "NVR-BBBB3").team, "Mobility & Traffic");
  assert.equal(new Set(jobs.filter((j) => j.team === "Roads & Civil Works").map((j) => j.assignee.name)).size, 2);
});

test("the route is the shortest one", () => {
  const p = (id, lng) => ({ id, lat: 12.97, lng });
  assert.deepEqual(planner.shortest({ lat: 12.97, lng: 77.5 }, [p("c", 77.8), p("a", 77.6), p("b", 77.7)]).map((s) => s.id), ["a", "b", "c"]);
});

test("a plan is still made when no AI answers", async () => {
  const r = await ask({ mode: "plan", reports });
  assert.equal(r.plan.ai, null);
  assert.equal(r.plan.jobs[0].id, "NVR-AAAA2");
  assert.ok(r.plan.briefing && r.plan.jobs[0].why && r.plan.routes.length);
});

test("the AI can reorder and explain, but not drop, invent or demote critical jobs", async () => {
  const r = await ask({ mode: "plan", reports }, { fetch: ai(JSON.stringify({ briefing: "Busy <b>day</b>", order: [{ id: "NVR-AAAA1", why: "Quick win", do: "Patch" }, { id: "NVR-FAKE9", why: "x" }, { id: "NVR-AAAA2", why: "Danger" }], watch: "" })) });
  assert.deepEqual(r.plan.jobs.map((j) => j.id), ["NVR-AAAA2", "NVR-AAAA1", "NVR-AAAA4"]);
  assert.equal(r.plan.jobs[1].why, "Quick win");
  assert.ok(!/[<>]/.test(r.plan.briefing) && r.plan.ai);
});

test("nonsense from the AI falls back to the rules", async () => {
  assert.equal((await ask({ mode: "plan", reports }, { fetch: ai("sorry, no") })).plan.ai, null);
});

test("the stored plan is only for signed-in officers", async () => {
  const redis = { get: async () => JSON.stringify({ day: "x" }), set: async () => {} };
  assert.equal((await ask({ mode: "today" }, { redis, env: { UPSTASH_REDIS_REST_TOKEN: "s", UPSTASH_REDIS_REST_URL: "u" } })).plan, null);
});

test("a critical job is the first stop even when it is further away", () => {
  const far = rep("NVR-CCCC1", { priority: "Critical", latitude: 12.8 }), close = rep("NVR-CCCC2", { priority: "High", slaHours: 1, reportedAt: ago(5) });
  const open = planner.rank([far, close].map((r) => ({ ...r, officer: { name: "S. Nair", employeeId: "NVR-OFF-3101" } })), now);
  assert.deepEqual(planner.routes(planner.assignTeams(open, open))[0].stops.map((s) => s.id), ["NVR-CCCC1", "NVR-CCCC2"]);
});
