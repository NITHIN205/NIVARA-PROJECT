// Report store — this browser's working copy, with optional demo seeding.
// js/sync.js keeps it the same as the shared database (/api/reports).

const KEY = "nivara.reports";
const SEED_FLAG = "nivara.seeded";

export const CATEGORIES = [
  "Pothole",
  "Road damage",
  "Streetlight",
  "Garbage",
  "Drainage",
  "Water leak",
  "Sidewalk",
  "Traffic signal",
  "Public toilet",
  "Park / green space",
  "Accessibility",
  "Other",
];

export const PRIORITIES = ["Low", "Medium", "High", "Critical"];

export const CATEGORY_COLORS = {
  Pothole: "#ff5d73",
  "Road damage": "#ff8f4d",
  Streetlight: "#ffd23f",
  Garbage: "#8bd450",
  Drainage: "#38bdf8",
  "Water leak": "#22d3ee",
  Sidewalk: "#a78bfa",
  "Traffic signal": "#f472b6",
  "Public toilet": "#c084fc",
  "Park / green space": "#34d399",
  Accessibility: "#60a5fa",
  Other: "#94a3b8",
};

const DEPARTMENT = {
  Pothole: "Roads & Civil Works",
  "Road damage": "Roads & Civil Works",
  Sidewalk: "Roads & Civil Works",
  Garbage: "Sanitation",
  "Public toilet": "Sanitation",
  Streetlight: "Electrical Quick Response",
  "Traffic signal": "Traffic Engineering",
  Drainage: "Water & Drainage",
  "Water leak": "Water & Drainage",
  "Park / green space": "Parks & Horticulture",
  Accessibility: "Accessibility Cell",
  Other: "General Services",
};

const SLA = { Critical: 4, High: 12, Medium: 24, Low: 36 };

// localStorage can reject writes (quota — reports carry base64 photos — or
// private browsing). Keeping the last written list in memory means the map
// and dashboards still render for the session instead of the whole page
// module dying on a thrown setItem.
let memoryReports = null;

export function readReports() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return memoryReports ? [...memoryReports] : [];
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : (memoryReports ? [...memoryReports] : []);
  } catch {
    return memoryReports ? [...memoryReports] : [];
  }
}

function writeReports(list) {
  memoryReports = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch (err) {
    console.warn("NIVARA: report storage is full or blocked — keeping reports in memory for this session.", err);
  }
  window.dispatchEvent(new CustomEvent("nivara:reports-changed"));
  return list;
}

export function makeId() {
  return "NVR-" + Math.random().toString(36).slice(2, 7).toUpperCase();
}

export function createReport(input) {
  const now = Date.now();
  const report = {
    id: makeId(),
    title: input.title || "Untitled report",
    category: input.category || "Other",
    description: input.description || "",
    location: input.location || "Location pending",
    ward: input.ward || "Ward pending",
    priority: input.priority || "Medium",
    latitude: input.latitude != null ? Number(input.latitude) : null,
    longitude: input.longitude != null ? Number(input.longitude) : null,
    images: Array.isArray(input.images) ? input.images.slice(0, 4) : [],
    isPublic: input.isPublic !== false,
    reporter: input.reporter || "Anonymous",
    reporterEmail: input.reporterEmail || "",
    status: "Reported",
    department: DEPARTMENT[input.category] || "General Services",
    slaHours: SLA[input.priority] || 24,
    reportedAt: new Date(now).toISOString(),
    officer: null,
    workLog: [],
    acknowledgedAt: null,
    startedAt: null,
    resolvedAt: null,
    updates: [{ at: new Date(now).toISOString(), status: "Reported", note: "Report received and queued for triage." }],
  };
  const list = readReports();
  list.unshift(report);
  writeReports(list);
  return report;
}

export function updateReport(id, patch) {
  const list = readReports().map((r) => (r.id === id ? { ...r, ...patch } : r));
  writeReports(list);
  return list.find((r) => r.id === id) || null;
}

/** Write a whole new list in one shot (single storage event). */
export function applyReports(list) {
  return writeReports(list);
}

export function deleteReport(id) {
  const list = readReports().filter((r) => r.id !== id);
  writeReports(list);
  window.dispatchEvent(new CustomEvent("nivara:report-deleted", { detail: { id } }));
  return list;
}

// "Verifying": the officer has claimed the fix with a live on-site photo, and
// the issue only becomes Resolved once a citizen (or the community) confirms it.
export const STATUSES = ["Reported", "Acknowledged", "In Progress", "Verifying", "Resolved"];

const ALLOW_DIRECT_RESOLVE = false;

const STATUS_TIME_FIELD = { Acknowledged: "acknowledgedAt", "In Progress": "startedAt", Resolved: "resolvedAt" };

function nowIso() {
  return new Date().toISOString();
}

function mutate(id, fn) {
  const list = readReports();
  const index = list.findIndex((r) => r.id === id);
  if (index === -1) return null;
  const next = fn({ ...list[index] });
  if (!next) return null;
  list[index] = next;
  writeReports(list);
  return next;
}

function logAction(report, by, action, note) {
  const entry = { at: nowIso(), by: by || { name: "System", employeeId: "" }, action, note: note || "" };
  return { ...report, workLog: [...(report.workLog || []), entry] };
}

function logUpdate(report, status, note) {
  return { ...report, updates: [...(report.updates || []), { at: nowIso(), status, note: note || "" }] };
}

function actorLabel(by) {
  if (!by) return "System";
  return by.employeeId ? `${by.name} (${by.employeeId})` : by.name || "System";
}

export function advanceReport(id, by) {
  const report = readReports().find((r) => r.id === id);
  if (!report) return null;
  const order = STATUSES;
  const next = order[Math.min(order.indexOf(report.status) + 1, order.length - 1)];
  if (next === report.status) return report;
  if (next === "Verifying" || next === "Resolved") return null; // needs live proof + citizen confirmation
  return mutate(id, (r) => {
    const patch = { status: next };
    const field = STATUS_TIME_FIELD[next];
    if (field && !r[field]) patch[field] = nowIso();
    return { ...r, ...patch };
  });
}

/* ------------------------------------------------------- resolution workflow
   The authority flow: review → assign officer → initiate repair →
   update status / add notes → resolve (or reopen). Every action is
   attributed to the acting officer and mirrored into the citizen-visible
   updates[] timeline.                                                  */

/** Assign an officer. Auto-acknowledges a still-Reported issue. */
export function assignOfficer(id, officer, by, note) {
  if (!officer || !officer.employeeId) return null;
  return mutate(id, (r) => {
    let next = { ...r, officer: { name: officer.name, employeeId: officer.employeeId, designation: officer.designation || "" } };
    const detail = `Assigned to ${officer.name} (${officer.employeeId}) by ${actorLabel(by)}.${note ? " " + note : ""}`;
    next = logAction(next, by, "assign", detail);
    next = logUpdate(next, next.status, detail);
    if (next.status === "Reported") {
      next = { ...next, status: "Acknowledged", acknowledgedAt: next.acknowledgedAt || nowIso() };
    }
    return next;
  });
}

/** Initiate repair work. Requires the issue to be acknowledged already. */
export function startRepair(id, by, note) {
  return mutate(id, (r) => {
    if (r.status === "Resolved" || r.status === "In Progress") return null;
    let next = { ...r, status: "In Progress", startedAt: r.startedAt || nowIso() };
    if (!next.officer && by) {
      next.officer = { name: by.name, employeeId: by.employeeId, designation: by.designation || "" };
    }
    next.acknowledgedAt = next.acknowledgedAt || nowIso();
    const detail = `Repair work initiated by ${actorLabel(by)}.${note ? " " + note : ""}`;
    next = logAction(next, by, "start", detail);
    return logUpdate(next, "In Progress", detail);
  });
}

export function resolveReport(id, by, note) {
  // Kept for older callers, but an issue can no longer be closed without a
  // live proof photo and a citizen confirmation — see submitFixProof().
  if (!ALLOW_DIRECT_RESOLVE) return null;
  return mutate(id, (r) => {
    if (r.status === "Resolved") return null;
    let next = {
      ...r,
      status: "Resolved",
      acknowledgedAt: r.acknowledgedAt || nowIso(),
      startedAt: r.startedAt || nowIso(),
      resolvedAt: nowIso(),
    };
    const detail = `Marked resolved by ${actorLabel(by)}.${note ? " " + note : ""}`;
    next = logAction(next, by, "resolve", detail);
    return logUpdate(next, "Resolved", detail);
  });
}

/** Explicit status move with validation. Allowed: any forward step, or reopen. */
export function setReportStatus(id, status, by, note) {
  if (!STATUSES.includes(status)) return null;
  return mutate(id, (r) => {
    const from = STATUSES.indexOf(r.status);
    const to = STATUSES.indexOf(status);
    const reopening = r.status === "Resolved" && status === "In Progress";
    if (to <= from && !reopening) return null;
    // Verifying and Resolved can only be reached through proof + confirmation.
    if (status === "Verifying" || status === "Resolved") return null;
    if (r.status === "Verifying") return null;
    let next = { ...r, status };
    const field = STATUS_TIME_FIELD[status];
    if (field && !next[field]) next[field] = nowIso();
    if (reopening) next.resolvedAt = null;
    const detail = `Status set to ${status} by ${actorLabel(by)}.${note ? " " + note : ""}`;
    next = logAction(next, by, reopening ? "reopen" : "status", detail);
    return logUpdate(next, status, detail);
  });
}

/** Status-only note (crew dispatched, parts ordered…). Stays citizen-visible. */
export function addWorkNote(id, by, note) {
  if (!note || !note.trim()) return null;
  return mutate(id, (r) => {
    const detail = `${note.trim()} — ${actorLabel(by)}`;
    const next = logAction(r, by, "note", detail);
    return logUpdate(next, next.status, detail);
  });
}

export function reopenReport(id, by, note) {
  return setReportStatus(id, "In Progress", by, note || "Reopened for re-inspection.");
}

/* ------------------------------------------------------------- SLA helpers */

function lastUpdateAt(report, status) {
  const list = (report.updates || []).filter((u) => u.status === status && u.at);
  return list.length ? Date.parse(list[list.length - 1].at) : NaN;
}

export function resolutionHours(report) {
  const start = Date.parse(report.reportedAt);
  const end = report.resolvedAt ? Date.parse(report.resolvedAt) : lastUpdateAt(report, "Resolved");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, (end - start) / 36e5);
}

export function firstResponseHours(report) {
  const start = Date.parse(report.reportedAt);
  const ack = report.acknowledgedAt ? Date.parse(report.acknowledgedAt) : lastUpdateAt(report, "Acknowledged");
  if (!Number.isFinite(start) || !Number.isFinite(ack)) return null;
  return Math.max(0, (ack - start) / 36e5);
}

/**
 * SLA position of a report.
 * Returns { kind: "met"|"missed"|"on-track"|"at-risk"|"breached", hours }
 * where hours is resolution time (resolved) or remaining time (open).
 */
export function slaState(report, now = Date.now()) {
  const target = Date.parse(report.reportedAt) + (report.slaHours || 24) * 36e5;
  if (report.status === "Resolved") {
    const hours = resolutionHours(report);
    if (hours == null) return { kind: "met", hours: null };
    const end = Date.parse(report.reportedAt) + hours * 36e5;
    return { kind: end <= target ? "met" : "missed", hours };
  }
  const left = (target - now) / 36e5;
  if (left <= 0) return { kind: "breached", hours: left };
  if (left <= (report.slaHours || 24) * 0.25) return { kind: "at-risk", hours: left };
  return { kind: "on-track", hours: left };
}

// Seed a few demonstration reports once, so the map and dashboard are not empty.
export function seedDemoReports(DEMO) {
  let flagged = false;
  try { flagged = localStorage.getItem(SEED_FLAG) === "1"; } catch { flagged = false; }

  const existing = readReports();
  if (flagged && existing.length) return;
  // The flag can be set while the list itself is empty (a cleared or failed
  // write). Returning there left "Current reports" empty forever, so fall
  // through and seed again instead.
  if (existing.length) {
    try { localStorage.setItem(SEED_FLAG, "1"); } catch { /* memory-only session */ }
    return;
  }

  const now = Date.now();
  const seeded = DEMO.map((d, i) => ({
    id: "NVR-" + (1000 + i),
    title: d.title,
    category: d.category,
    description: d.description,
    location: d.location,
    ward: d.ward,
    priority: d.priority,
    latitude: d.latitude,
    longitude: d.longitude,
    images: [],
    isPublic: true,
    reporter: d.reporter || "Community",
    status: d.status,
    department: DEPARTMENT[d.category] || "General Services",
    slaHours: SLA[d.priority] || 24,
    reportedAt: new Date(now - (i + 1) * 3600e3 * 6).toISOString(),
    officer: null,
    workLog: [],
    acknowledgedAt: d.status === "Reported" ? null : new Date(now - (i + 1) * 3600e3 * 5).toISOString(),
    startedAt: d.status === "In Progress" ? new Date(now - (i + 1) * 3600e3 * 3).toISOString() : null,
    resolvedAt: null,
    updates: [
      { at: new Date(now - (i + 1) * 3600e3 * 6).toISOString(), status: "Reported", note: "Report received and queued for triage." },
      ...(d.status !== "Reported"
        ? [{ at: new Date(now - i * 3600e3 * 3).toISOString(), status: d.status, note: `Status moved to ${d.status}.` }]
        : []),
    ],
  }));
  writeReports(seeded);
  try { localStorage.setItem(SEED_FLAG, "1"); } catch { /* memory-only session */ }
  return seeded;
}

export const DEMO_REPORTS = [
  { title: "Large pothole near bus stop", category: "Pothole", description: "Deep pothole on the left lane, two-wheelers swerve into traffic.", location: "MG Road near Central Library", ward: "Ward 12", priority: "High", latitude: 12.9756, longitude: 77.5963, status: "In Progress", reporter: "A. Rao" },
  { title: "Streetlight out for a week", category: "Streetlight", description: "Three poles dark along the park boundary, unsafe after dusk.", location: "Ridge Park west gate", ward: "Ward 7", priority: "Medium", latitude: 12.9611, longitude: 77.5842, status: "Acknowledged", reporter: "S. Iyer" },
  { title: "Overflowing garbage bin", category: "Garbage", description: "Bin not collected for three days, waste spilling onto footpath.", location: "Harbour Market Lane", ward: "Ward 21", priority: "High", latitude: 12.9489, longitude: 77.6039, status: "Reported", reporter: "Anonymous" },
  { title: "Blocked storm drain", category: "Drainage", description: "Plastic blocking the drain, water pools across the crossing after rain.", location: "Meadow Arc junction", ward: "Ward 3", priority: "Critical", latitude: 12.9536, longitude: 77.6266, status: "In Progress", reporter: "K. Menon" },
  { title: "Water leak flooding kerb", category: "Water leak", description: "Continuous leak from a valve, drinking water washing into the drain.", location: "Ridge 4th Cross", ward: "Ward 7", priority: "High", latitude: 12.9701, longitude: 77.5761, status: "Acknowledged", reporter: "P. Sharma" },
  { title: "Parked cars blocking footpath", category: "Sidewalk", description: "Footpath used as parking, pedestrians forced onto the road.", location: "Meadow Arc main street", ward: "Ward 3", priority: "Medium", latitude: 12.9590, longitude: 77.6312, status: "Reported", reporter: "Community" },
  { title: "Broken footpath tiles", category: "Accessibility", description: "Loose tiles and a missing kerb cut make the route impassable for wheelchairs.", location: "Harbour Belt promenade", ward: "Ward 21", priority: "Medium", latitude: 12.9441, longitude: 77.6108, status: "Resolved", reporter: "R. Das" },
  { title: "Traffic signal stuck on red", category: "Traffic signal", description: "Signal at the junction stays red, long queues build each morning.", location: "Ridge–Meadow junction", ward: "Ward 12", priority: "High", latitude: 12.9667, longitude: 77.6110, status: "In Progress", reporter: "N. Gupta" },
];

/* ============================================================ fix verification
   An officer's "it's fixed" is a claim, not a closure:
   1. Proof must be a live camera photo taken on site (checked in proof-camera.js:
      GPS distance, time, reused-photo and unchanged-photo checks).
   2. The issue moves to "Verifying". The citizen who reported it confirms or
      says it is still not fixed. If they do not answer in 7 days (or the report
      has no known reporter) any other citizen can verify: 2 confirmations close
      it, 1 "still not fixed" reopens it.
   3. Drive mode riders who still hit a pothole at a "fixed" spot count as
      evidence: hits from 2 separate rides reopen it automatically.
   4. Every reopen is escalated, counts against the officer's trust score, and
      holds back the contractor payment. Supervisors can also spot-audit
      closed issues.                                                       */

export const VERIFY_WINDOW_DAYS = 7;
export const COMMUNITY_CONFIRMS_NEEDED = 2;
export const PROOF_MAX_DISTANCE_M = 50;
export const DRIVE_MATCH_M = 30;
export const DRIVE_REOPEN_RIDES = 2;
const ESCALATE_TO = "Ward Executive Engineer";
const GENERIC_REPORTERS = new Set(["", "anonymous", "community", "nivara user"]);

export function distanceMeters(a, b) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Does this signed-in citizen own the report? (email first, then name.) */
export function isReporter(report, who) {
  if (!report || !who) return false;
  if (report.reporterEmail && who.email) return report.reporterEmail.toLowerCase() === String(who.email).toLowerCase();
  if (report.reporterKey) return false; // someone else's, from the shared database
  const name = String(report.reporter || "").trim().toLowerCase();
  return !GENERIC_REPORTERS.has(name) && name === String(who.name || "").trim().toLowerCase();
}

/** Community check opens when the reporter is unknown or has not answered in time. */
export function communityOpen(report, now = Date.now()) {
  const v = report?.verification;
  if (!v || v.state !== "pending") return false;
  const unknown = GENERIC_REPORTERS.has(String(report.reporter || "").trim().toLowerCase()) && !report.reporterEmail && !report.reporterKey;
  return unknown || now >= Date.parse(v.deadline);
}

function finishProofRound(r, outcome) {
  const history = [...(r.proofHistory || [])];
  let i = history.length - 1;
  while (i >= 0 && history[i].outcome !== "pending") i--;
  // Nothing pending but reopened anyway (failed audit, Drive mode hits after
  // closing): the last confirmed claim turned out to be false.
  if (i < 0 && outcome === "reopened") {
    i = history.length - 1;
    while (i >= 0 && history[i].outcome !== "confirmed") i--;
  }
  if (i >= 0) history[i] = { ...history[i], outcome, settledAt: nowIso() };
  return history;
}

/** Officer submits a live, checked proof photo. Status → Verifying. */
export function submitFixProof(id, by, proof, note) {
  return mutate(id, (r) => {
    if (r.status === "Resolved" || r.status === "Verifying") return null;
    if (!proof || proof.source !== "live-camera" || !proof.image || !proof.hash) return null;
    if (proof.checks && Object.values(proof.checks).some((c) => c && c.ok === false)) return null;
    const claimedAt = nowIso();
    const officer = r.officer || (by ? { name: by.name, employeeId: by.employeeId, designation: by.designation || "" } : null);
    const claimBy = by || officer;
    let next = {
      ...r,
      status: "Verifying",
      officer,
      acknowledgedAt: r.acknowledgedAt || claimedAt,
      startedAt: r.startedAt || claimedAt,
      resolvedAt: null,
      payment: "held",
      verification: {
        state: "pending",
        round: (r.verification?.round || 0) + 1,
        claimedAt,
        deadline: new Date(Date.now() + VERIFY_WINDOW_DAYS * 864e5).toISOString(),
        claimBy,
        proof,
        note: note || "",
        confirmations: [],
        disputes: [],
        driveHits: [],
      },
      proofHistory: [...(r.proofHistory || []), {
        at: claimedAt, by: claimBy, hash: proof.hash, distanceM: proof.distanceM ?? null, outcome: "pending",
      }],
    };
    const where = proof.distanceM != null ? ` ${Math.round(proof.distanceM)} m from the reported spot` : "";
    const ai = proof.aiCheck;
    const aiLine = ai && ai.verdict && ai.verdict !== "unavailable"
      ? ` AI repair check: ${{ fixed: "repair looks done", not_fixed: "problem still visible", unclear: "could not tell" }[ai.verdict]}${ai.confidence != null ? ` (${Math.round(ai.confidence * 100)}% sure)` : ""}.`
      : "";
    if (ai && ai.verdict === "not_fixed") next.verification.aiFlag = true;
    const detail = `Fix claimed by ${actorLabel(claimBy)} with a live on-site photo${where}.${aiLine} Waiting for the citizen to confirm the work.${note ? " " + note : ""}`;
    next = logAction(next, claimBy, "claim", detail);
    return logUpdate(next, "Verifying", detail);
  });
}

/** Reopen after evidence that the work is not done. Escalates and withholds payment. */
function reopenWithEvidence(r, reason, by, action) {
  let next = {
    ...r,
    status: "In Progress",
    resolvedAt: null,
    payment: "withheld",
    reopenCount: (r.reopenCount || 0) + 1,
    escalation: { at: nowIso(), to: ESCALATE_TO, reason, officer: r.officer || null },
    verification: r.verification ? { ...r.verification, state: "reopened", reopenedAt: nowIso(), reopenReason: reason } : r.verification,
    proofHistory: finishProofRound(r, "reopened"),
  };
  const detail = `Reopened: ${reason} Escalated to the ${ESCALATE_TO}; contractor payment withheld.`;
  next = logAction(next, by, action, detail);
  return logUpdate(next, "In Progress", detail);
}

/**
 * A citizen's verdict on a claimed fix.
 * verdict: "fixed" | "not-fixed". Returns { report, outcome } or null.
 * outcome: "confirmed" | "reopened" | "counted" (community vote recorded).
 */
export function citizenVerify(id, who, verdict, { note = "", image = null } = {}) {
  if (!who || !who.name) return null;
  let outcome = null;
  const report = mutate(id, (r) => {
    const v = r.verification;
    if (r.status !== "Verifying" || !v || v.state !== "pending") return null;
    const owner = isReporter(r, who);
    if (!owner && !communityOpen(r)) return null;
    const key = (who.email || who.name).toLowerCase();
    const seen = [...v.confirmations, ...v.disputes].some((x) => x.key === key);
    if (seen) return null;
    const entry = { key, name: who.name, at: nowIso(), role: owner ? "reporter" : "community", note: note || "", image: image || null };
    const by = { name: `${who.name} (${owner ? "reporter" : "citizen"})`, employeeId: "" };

    if (verdict === "not-fixed") {
      outcome = "reopened";
      const base = { ...r, verification: { ...v, disputes: [...v.disputes, entry] } };
      const reason = owner
        ? `the citizen who reported it says the work is not done${note ? ` (“${note}”)` : ""}.`
        : `a citizen nearby says the work is not done${note ? ` (“${note}”)` : ""}.`;
      return reopenWithEvidence(base, reason, by, "dispute");
    }
    if (verdict !== "fixed") return null;
    const confirmations = [...v.confirmations, entry];
    const community = confirmations.filter((c) => c.role === "community").length;
    if (owner || community >= COMMUNITY_CONFIRMS_NEEDED) {
      outcome = "confirmed";
      let next = {
        ...r,
        status: "Resolved",
        // SLA is judged on when the work was claimed, not on how fast citizens answered.
        resolvedAt: v.claimedAt,
        payment: "released",
        verification: { ...v, confirmations, state: "confirmed", confirmedAt: nowIso() },
        proofHistory: finishProofRound(r, "confirmed"),
      };
      const detail = owner
        ? `Fix confirmed by the citizen who reported it (${who.name}). Contractor payment released.`
        : `Fix confirmed by ${community} citizens nearby. Contractor payment released.`;
      next = logAction(next, by, "confirm", detail);
      return logUpdate(next, "Resolved", detail);
    }
    outcome = "counted";
    const detail = `${who.name} confirmed the fix (${community}/${COMMUNITY_CONFIRMS_NEEDED} community confirmations).`;
    const next = logAction({ ...r, verification: { ...v, confirmations } }, by, "vote", detail);
    return logUpdate(next, "Verifying", detail);
  });
  return report ? { report, outcome } : null;
}

/**
 * Drive mode evidence: a rider hit a pothole at (lat,lng). If that spot belongs
 * to a pothole that was claimed fixed (Verifying) or closed (Resolved), the hit
 * is recorded on it, and hits from DRIVE_REOPEN_RIDES separate rides reopen it.
 * Returns { report, rides, reopened } or null when no fixed pothole is nearby.
 */
export function recordDriveHit({ lat, lng, severity, joltPeak = null, driveId, rider = "" }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = null;
  readReports().forEach((r) => {
    if (r.category !== "Pothole" || !(r.status === "Verifying" || r.status === "Resolved")) return;
    if (!Number.isFinite(r.latitude) || !Number.isFinite(r.longitude)) return;
    const d = distanceMeters({ lat, lng }, { lat: r.latitude, lng: r.longitude });
    if (d <= DRIVE_MATCH_M && (!best || d < best.d)) best = { id: r.id, d };
  });
  if (!best) return null;
  let rides = 0, reopened = false;
  const report = mutate(best.id, (r) => {
    const v = r.verification || { state: "legacy", round: 0, confirmations: [], disputes: [], driveHits: [] };
    const hit = { at: nowIso(), lat, lng, severity, joltPeak, driveId: driveId || "drive", rider, distanceM: Math.round(best.d) };
    const driveHits = [...(v.driveHits || []), hit];
    rides = new Set(driveHits.map((h) => h.driveId)).size;
    const base = { ...r, verification: { ...v, driveHits } };
    if (rides >= DRIVE_REOPEN_RIDES) {
      reopened = true;
      const reason = `Drive mode sensors on ${rides} separate rides still hit a ${severity || ""} pothole within ${DRIVE_MATCH_M} m of the “fixed” spot.`.replace("  ", " ");
      return reopenWithEvidence(base, reason, { name: "Drive mode sensors", employeeId: "" }, "drive-reopen");
    }
    const detail = `A Drive mode rider still hit a pothole here (${Math.round(best.d)} m away). ${DRIVE_REOPEN_RIDES - rides} more ride will reopen it.`;
    const next = logAction(base, { name: "Drive mode sensors", employeeId: "" }, "drive-hit", detail);
    return logUpdate(next, r.status, detail);
  });
  return report ? { report, rides, reopened } : null;
}

/** Supervisor spot audit: pick up to n random closed issues not audited yet. */
export function drawAuditSample(by, n = 2) {
  const pool = readReports().filter((r) => r.status === "Resolved" && !r.audit);
  const picked = [];
  while (pool.length && picked.length < n) picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0].id);
  picked.forEach((id) => mutate(id, (r) => logAction(
    { ...r, audit: { state: "pending", at: nowIso(), by } }, by, "audit",
    `Picked for a random supervisor site audit by ${actorLabel(by)}.`)));
  return picked;
}

export function recordAudit(id, by, passed, note) {
  return mutate(id, (r) => {
    if (!r.audit || r.audit.state !== "pending") return null;
    const audit = { ...r.audit, state: passed ? "passed" : "failed", doneAt: nowIso(), doneBy: by, note: note || "" };
    if (passed) {
      const next = { ...r, audit };
      return logAction(next, by, "audit", `Site audit passed — ${actorLabel(by)}.${note ? " " + note : ""}`);
    }
    return reopenWithEvidence({ ...r, audit }, `failed a supervisor site audit by ${actorLabel(by)}${note ? ` (“${note}”)` : ""}.`, by, "audit-fail");
  });
}

/**
 * Accountability per officer, from every proof they ever submitted.
 * trust = confirmed / (confirmed + reopened); null until one claim is settled.
 */
export function officerTrust(reports = readReports()) {
  const map = new Map();
  reports.forEach((r) => (r.proofHistory || []).forEach((h) => {
    const id = h.by?.employeeId || h.by?.name;
    if (!id) return;
    const row = map.get(id) || { employeeId: h.by?.employeeId || "", name: h.by?.name || id, claims: 0, confirmed: 0, reopened: 0, pending: 0 };
    row.claims += 1;
    if (h.outcome === "confirmed") row.confirmed += 1;
    else if (h.outcome === "reopened") row.reopened += 1;
    else row.pending += 1;
    map.set(id, row);
  }));
  return [...map.values()].map((o) => {
    const settled = o.confirmed + o.reopened;
    return { ...o, trust: settled ? Math.round((o.confirmed / settled) * 100) : null, underReview: o.reopened >= 2 };
  }).sort((a, b) => (a.trust ?? 101) - (b.trust ?? 101) || b.reopened - a.reopened);
}

/**
 * Small perceptual hash (dHash, 64 bits as hex) of an image URL or element.
 * The image is drawn at 144×128 and averaged in 16×16 blocks, so the hash
 * reflects the whole picture rather than a few sampled pixels.
 */
export async function imageDHash(src) {
  const img = typeof src === "string" ? await new Promise((res, rej) => {
    const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src;
  }) : src;
  const W = 144, H = 128, B = 16;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  const cells = [];
  for (let cy = 0; cy < 8; cy++) for (let cx = 0; cx < 9; cx++) {
    let sum = 0;
    for (let y = cy * B; y < cy * B + B; y++) for (let x = cx * B; x < cx * B + B; x++) {
      const k = (y * W + x) * 4; sum += d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114;
    }
    cells.push(sum / (B * B));
  }
  let bits = "";
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += cells[y * 9 + x] > cells[y * 9 + x + 1] ? "1" : "0";
  let hex = "";
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

export function hashDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { n += x & 1; x >>= 1; }
  }
  return n;
}
