// Pure rules for the shared report database (api/reports.js): what a stored
// report may contain, who may see it, and who may change what. No Redis, no
// HTTP, so it can be unit-tested on its own.

const crypto = require("node:crypto");

const ID_RE = /^NVR-[A-Z0-9]{5,12}$/;
const SAMPLE_RE = /^NVR-1\d{3}$/; // demonstration reports stay in each browser
const KEY_RE = /^[a-f0-9]{64}$/;
const PHOTO_RE = /^\/api\/photo\?id=[a-f0-9]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

const CATEGORIES = ["Pothole", "Road damage", "Streetlight", "Garbage", "Drainage", "Water leak", "Sidewalk", "Traffic signal", "Public toilet", "Park / green space", "Accessibility", "Other"];
const PRIORITIES = ["Low", "Medium", "High", "Critical"];
const STATUSES = ["Reported", "Acknowledged", "In Progress", "Verifying", "Resolved"];
const COMMUNITY_CONFIRMS_NEEDED = 2; // same as js/store.js
const MAX_DOC_CHARS = 120000;

const FIELDS = [
  "id", "title", "category", "description", "location", "ward", "priority", "latitude", "longitude", "images",
  "isPublic", "reporter", "reporterKey", "status", "department", "slaHours", "reportedAt", "officer", "workLog",
  "acknowledgedAt", "startedAt", "resolvedAt", "updates", "imageHashes", "verification", "proofHistory", "payment",
  "reopenCount", "escalation", "audit", "severity", "governmentCharge", "chargeCurrency", "chargedTo", "source",
  "detection", "joltPeak",
];
const NUMERIC = new Set(["latitude", "longitude", "slaHours", "reopenCount", "governmentCharge", "joltPeak", "distanceM", "round", "confidence", "lat", "lng"]);
const DATES = new Set(["at", "reportedAt", "acknowledgedAt", "startedAt", "resolvedAt", "settledAt", "claimedAt", "deadline", "confirmedAt", "reopenedAt", "takenAt", "doneAt"]);
const PHOTOS = new Set(["image", "images"]);
const LOGS = ["updates", "workLog", "proofHistory"];
const VOTES = ["confirmations", "disputes", "driveHits"];
const PUBLIC_PATCH = new Set(["status", "updates", "workLog", "verification", "proofHistory", "payment", "reopenCount", "escalation", "resolvedAt"]);
const OWNER_PATCH = new Set(["images", "imageHashes", "severity", "governmentCharge", "chargeCurrency", "chargedTo", "source", "detection", "joltPeak"]);

// Every value ends up on other people's screens, so types are enforced and
// angle brackets are removed whatever the page does with it later.
function clean(value, key = "", depth = 0) {
  if (value == null || depth > 7) return null;
  if (NUMERIC.has(key)) return Number.isFinite(Number(value)) ? Number(value) : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (key === "key" && value.includes("@")) return crypto.createHash("sha256").update(value.toLowerCase()).digest("hex");
    if (PHOTOS.has(key)) return PHOTO_RE.test(value) ? value : null;
    if (DATES.has(key)) return DATE_RE.test(value) || Number.isFinite(Date.parse(value)) && !/[<>"'&]/.test(value) ? value.slice(0, 40) : null;
    return value.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ").replace(/</g, "‹").replace(/>/g, "›").slice(0, 2000);
  }
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => clean(v, key, depth + 1)).filter((v) => v != null);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 60)) {
      if (/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k) && k !== "constructor") out[k] = clean(v, k, depth + 1);
    }
    return out;
  }
  return null;
}

const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** A complete, safe report, or null. */
function normalizeReport(input) {
  if (!input || typeof input !== "object" || !ID_RE.test(input.id) || SAMPLE_RE.test(input.id)) return null;
  const r = {};
  for (const f of FIELDS) if (input[f] !== undefined) r[f] = clean(input[f], f);
  r.title = String(r.title || "Untitled report").slice(0, 160);
  r.category = CATEGORIES.includes(r.category) ? r.category : "Other";
  r.priority = PRIORITIES.includes(r.priority) ? r.priority : "Medium";
  r.status = STATUSES.includes(r.status) ? r.status : "Reported";
  for (const f of ["description", "location", "ward", "reporter", "department"]) r[f] = String(r[f] ?? "");
  r.isPublic = r.isPublic !== false;
  r.slaHours = r.slaHours > 0 ? r.slaHours : 24;
  r.reportedAt = r.reportedAt || new Date().toISOString();
  r.images = Array.isArray(r.images) ? r.images.slice(0, 4) : [];
  if (r.latitude != null && Math.abs(r.latitude) > 90) r.latitude = null;
  if (r.longitude != null && Math.abs(r.longitude) > 180) r.longitude = null;
  r.reporterKey = KEY_RE.test(r.reporterKey || "") ? r.reporterKey : "";
  r.updates = list(r.updates);
  r.workLog = list(r.workLog);
  if (r.proofHistory !== undefined) r.proofHistory = list(r.proofHistory);
  r.officer = r.officer && r.officer.name ? r.officer : null;
  if (r.verification) for (const k of VOTES) r.verification[k] = list(r.verification[k]);
  return JSON.stringify(r).length <= MAX_DOC_CHARS ? r : null;
}

/* Two people can act on one report at the same time, so histories are joined
   rather than overwritten. Entries already stored always win. */
const entryKey = (e) => e.key || [e.at, e.status || e.action || e.hash || e.driveId || ""].join("|");
function union(stored, incoming) {
  const seen = new Set(list(stored).map(entryKey));
  const extra = list(incoming).filter((e) => !seen.has(entryKey(e)));
  return [...list(stored), ...extra].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}

function mergeProofs(stored, incoming) {
  const settled = new Map(list(incoming).filter((p) => p.outcome && p.outcome !== "pending").map((p) => [entryKey(p), p]));
  return union(stored, incoming).map((p) => {
    const next = settled.get(entryKey(p));
    return next ? { ...p, outcome: next.outcome, settledAt: next.settledAt || p.settledAt } : p;
  });
}

function mergeVerification(stored, incoming) {
  if (!incoming) return stored || null;
  if (!stored || (incoming.round || 0) > (stored.round || 0)) return incoming;
  const out = { ...stored, ...incoming };
  for (const k of ["proof", "claimBy", "claimedAt", "deadline", "round"]) if (stored[k] !== undefined) out[k] = stored[k];
  for (const k of VOTES) out[k] = union(stored[k], incoming[k]);
  return out;
}

/** Apply changed fields to the stored report. */
function mergePatch(stored, patch) {
  const next = { ...stored };
  for (const [k, v] of Object.entries(patch)) {
    if (!FIELDS.includes(k) || ["id", "reporterKey", "reporter", "reportedAt", "isPublic"].includes(k)) continue;
    if (k === "proofHistory") next[k] = mergeProofs(stored[k], v);
    else if (LOGS.includes(k)) next[k] = union(stored[k], v);
    else if (k === "verification") next[k] = mergeVerification(stored[k], v);
    else next[k] = v;
  }
  return normalizeReport(next);
}

const ownerOf = (report, who) => Boolean(who.key && report.reporterKey && who.key === report.reporterKey);

/**
 * May this person make this change? Officers may change anything. Citizens can
 * add photos and details to their own new report, and answer whether a claimed
 * fix is real. Returns the merged report or null.
 */
function authorizePatch(stored, patch, who) {
  if (who.officer) return mergePatch(stored, patch);
  const owner = ownerOf(stored, who);
  const safe = {};
  for (const [k, v] of Object.entries(patch)) {
    if (OWNER_PATCH.has(k) && owner && !(k === "images" && stored.images.length)) safe[k] = v;
    else if (PUBLIC_PATCH.has(k)) safe[k] = v;
  }
  if (Object.keys(safe).some((k) => PUBLIC_PATCH.has(k))) {
    if (stored.status !== "Verifying" && stored.status !== "Resolved") return null;
    if (safe.verification && (safe.verification.round || 0) > (stored.verification?.round || 0)) return null;
    if (safe.workLog) safe.workLog = list(safe.workLog).map((e) => ({ ...e, by: { name: String(e.by?.name || "Citizen"), employeeId: "" } }));
  }
  if (safe.status === undefined || safe.status === stored.status) {
    // Just a vote or a Drive mode hit: nothing else about the report moves.
    for (const k of ["payment", "reopenCount", "escalation", "resolvedAt", "proofHistory"]) delete safe[k];
  }
  if (safe.verification && !owner) {
    safe.verification = { ...safe.verification };
    for (const k of ["confirmations", "disputes"]) safe.verification[k] = list(safe.verification[k]).map((v) => ({ ...v, role: "community" }));
  }
  if (!Object.keys(safe).length) return null;
  const next = mergePatch(stored, safe);
  if (!next) return null;
  if (next.status !== stored.status) {
    const reopened = next.status === "In Progress";
    const closed = stored.status === "Verifying" && next.status === "Resolved";
    if (!reopened && !closed) return null;
    const votes = list(next.verification?.confirmations);
    if (closed && !owner && votes.filter((c) => c.role === "community").length < COMMUNITY_CONFIRMS_NEEDED) return null;
  }
  return next;
}

/** What this person is allowed to see of a report; null when it is private. */
function viewFor(report, who) {
  if (who.officer || ownerOf(report, who)) return report;
  if (!report.isPublic) return null;
  const name = report.reporter.trim();
  const generic = !name || ["anonymous", "community", "nivara user"].includes(name.toLowerCase());
  const hide = (v) => (typeof v === "string" ? v.split(name).join("the reporter")
    : Array.isArray(v) ? v.map(hide)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hide(x)])) : v);
  const out = !generic && name.length > 2 ? { ...report, updates: hide(report.updates), workLog: hide(report.workLog), verification: hide(report.verification) } : { ...report };
  if (!generic) out.reporter = "A citizen";
  out.reporterKey = report.reporterKey ? "other" : "";
  return out;
}

module.exports = { ID_RE, SAMPLE_RE, KEY_RE, normalizeReport, authorizePatch, mergePatch, viewFor, union };
