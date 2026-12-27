// The working part of the AI city officer (api/city-officer.js): scores every
// open report, picks a team, and orders each team's stops into a short route.
// Plain rules, so a plan is always possible even when no AI answers; the AI
// then reviews the order and explains it.

const HOUR = 36e5;
const DEPOT = { lat: 12.9716, lng: 77.5946 }; // centre of Bengaluru
const MAX_JOBS = 12;
const PRIORITY = { Critical: 40, High: 26, Medium: 13, Low: 5 };
const HAZARD = { Pothole: 8, "Traffic signal": 12, "Water leak": 8, Drainage: 8, Streetlight: 6, "Road damage": 6, Accessibility: 5, Sidewalk: 3 };
const TEAM = { // report department → roster department
  "Traffic Engineering": "Mobility & Traffic",
};

const ROSTER = [ // same people as DEMO_OFFICERS in js/auth.js
  ["NVR-OFF-3101", "S. Nair", "Junior Engineer", "Roads & Civil Works"], ["NVR-OFF-3102", "T. Bhattacharya", "Site Supervisor", "Roads & Civil Works"],
  ["NVR-OFF-3201", "L. Fernandes", "Sanitary Inspector", "Sanitation"], ["NVR-OFF-3301", "P. Iyengar", "Lineman Crew Lead", "Water & Drainage"],
  ["NVR-OFF-3401", "G. Reddy", "Electrical Foreman", "Electrical Quick Response"], ["NVR-OFF-3501", "H. Kaur", "Horticulture Officer", "Parks & Horticulture"],
  ["NVR-OFF-3601", "D. Pillai", "Accessibility Officer", "Accessibility Cell"], ["NVR-OFF-3701", "V. Sharma", "Traffic Engineer", "Mobility & Traffic"],
  ["NVR-OFF-3702", "A. Bose", "Signal Technician", "Mobility & Traffic"], ["NVR-OFF-3801", "M. Joshi", "Ward Officer", "General Services"],
].map(([employeeId, name, designation, department]) => ({ employeeId, name, designation, department }));

const text = (v, n) => String(v ?? "").replace(/[\u0000-\u001F\u007F<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

function km(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/** Only what planning needs, in a safe shape. */
function tidy(r) {
  if (!r || !/^NVR-[A-Z0-9]{4,12}$/.test(r.id)) return null;
  const lat = num(r.latitude), lng = num(r.longitude);
  return {
    id: r.id, title: text(r.title, 90), category: text(r.category, 30), priority: PRIORITY[r.priority] ? r.priority : "Medium",
    status: text(r.status, 20), ward: text(r.ward, 30), location: text(r.location, 80), department: text(r.department, 40) || "General Services",
    severity: ["small", "moderate", "big"].includes(r.severity) ? r.severity : null,
    reportedAt: Date.parse(r.reportedAt) || Date.now(), slaHours: num(r.slaHours) || 24, reopenCount: num(r.reopenCount) || 0,
    officer: r.officer && r.officer.employeeId ? { name: text(r.officer.name, 40), employeeId: text(r.officer.employeeId, 20) } : null,
    lat: lat != null && lng != null && Math.abs(lat) <= 90 ? lat : null, lng: lat != null && lng != null && Math.abs(lng) <= 180 ? lng : null,
  };
}

const isOpen = (r) => r && !["Resolved", "Verifying"].includes(r.status);

function score(r, all, now) {
  const reasons = [];
  let s = PRIORITY[r.priority] + (HAZARD[r.category] || 0);
  if (r.priority === "Critical" || r.priority === "High") reasons.push(`${r.priority} priority`);
  const left = r.slaHours - (now - r.reportedAt) / HOUR;
  if (left <= 0) {
    s += 25 + Math.min(15, -left / 12);
    reasons.push(`${-left >= 48 ? `${Math.round(-left / 24)} days` : `${Math.max(1, Math.round(-left))} h`} past its deadline`);
  } else if (left <= r.slaHours * 0.25) { s += 14; reasons.push(`deadline in ${Math.max(1, Math.round(left))} h`); }
  if (r.reopenCount) { s += 14 * Math.min(2, r.reopenCount); reasons.push(`repair already failed ${r.reopenCount}×`); }
  if (r.severity === "big") { s += 8; reasons.push("big pothole"); }
  if (r.lat != null) {
    const near = all.filter((o) => o.id !== r.id && o.lat != null && km(r, o) < 0.4).length;
    if (near) { s += Math.min(9, near * 3); reasons.push(`${near} more open within 400 m`); }
  }
  return { score: Math.round(s), overdue: left <= 0, reasons };
}

/** The candidate jobs, most urgent first. */
function rank(reports, now = Date.now()) {
  const open = reports.map(tidy).filter(isOpen);
  return open.map((r) => ({ ...r, ...score(r, open, now) })).sort((a, b) => b.score - a.score || a.reportedAt - b.reportedAt);
}

/** Give each job to the least busy officer of the right team. */
function assignTeams(jobs, open, roster = ROSTER) {
  const load = new Map(roster.map((o) => [o.employeeId, open.filter((r) => r.officer?.employeeId === o.employeeId).length]));
  return jobs.map((j) => {
    const department = TEAM[j.department] || j.department;
    const current = roster.find((o) => o.employeeId === j.officer?.employeeId);
    const pool = roster.filter((o) => o.department === department);
    const pick = current || (pool.length ? pool : roster.filter((o) => o.department === "General Services"))
      .sort((a, b) => load.get(a.employeeId) - load.get(b.employeeId))[0];
    if (!current && pick) load.set(pick.employeeId, load.get(pick.employeeId) + 1);
    return { ...j, team: pick ? pick.department : department, assignee: pick || null, alreadyAssigned: Boolean(current) };
  });
}

/** Shortest order through the stops (exact up to 7, nearest-next beyond). */
function shortest(from, stops) {
  if (stops.length < 2) return stops;
  if (stops.length > 7) {
    const left = [...stops], out = [];
    let at = from;
    while (left.length) {
      left.sort((a, b) => km(at, a) - km(at, b));
      out.push((at = left.shift()));
    }
    return out;
  }
  let best = null, bestKm = Infinity;
  (function go(at, left, path, total) {
    if (total >= bestKm) return;
    if (!left.length) { best = path; bestKm = total; return; }
    left.forEach((s, i) => go(s, left.filter((_, k) => k !== i), [...path, s], total + km(at, s)));
  })(from, stops, [], 0);
  return best;
}

/** One route per officer: critical stops, then overdue ones, then the rest, each part as short as possible. */
function routes(jobs) {
  const by = new Map();
  jobs.forEach((j) => { if (j.assignee && j.lat != null) by.set(j.assignee.employeeId, [...(by.get(j.assignee.employeeId) || []), j]); });
  return [...by.values()].map((list) => {
    const level = (j) => (j.priority === "Critical" ? 0 : j.overdue && j.priority === "High" ? 1 : 2);
    const stops = [];
    for (const n of [0, 1, 2]) stops.push(...shortest(stops[stops.length - 1] || DEPOT, list.filter((j) => level(j) === n)));
    let total = 0, at = DEPOT;
    stops.forEach((s) => { total += km(at, s); at = s; });
    return {
      officer: list[0].assignee, team: list[0].team, km: Math.round(total * 13) / 10, // roads run about 1.3× the straight line
      stops: stops.map((s) => ({ id: s.id, title: s.title, lat: s.lat, lng: s.lng })),
    };
  }).sort((a, b) => b.stops.length - a.stops.length);
}

module.exports = { ROSTER, DEPOT, MAX_JOBS, rank, assignTeams, routes, shortest, km, text };
