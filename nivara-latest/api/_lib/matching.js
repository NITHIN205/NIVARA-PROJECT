// Pure duplicate-matching helpers shared by the serverless function and tests.
// No Redis, no HTTP — safe to require from Node or bundle anywhere.

const DEFAULT_RADIUS_METRES = 40;
const MIN_RADIUS_METRES = 30;
const MAX_RADIUS_METRES = 50;
const PHASH_DISTANCE = 10; // max Hamming distance (of 64 bits) to call two images a match
const MAX_IMAGES = 4; // matches the compose form's limit

const SHA256_RE = /^[0-9a-f]{64}$/i;
const PHASH_RE = /^[0-9a-f]{16}$/i;
const REPORT_ID_RE = /^NVR-[A-Z0-9]{1,12}$/i;

/** Clamp the client-requested radius into the supported 30–50 m window. */
function normalizeRadius(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_RADIUS_METRES;
  return Math.min(MAX_RADIUS_METRES, Math.max(MIN_RADIUS_METRES, n));
}

function isFiniteCoord(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max;
}

function normalizeLat(value) {
  return isFiniteCoord(value, -90, 90) ? Number(value) : null;
}

function normalizeLng(value) {
  return isFiniteCoord(value, -180, 180) ? Number(value) : null;
}

/** Great-circle distance in metres between two WGS-84 points. */
function haversineMetres(lat1, lng1, lat2, lng2) {
  const R = 6371008.8; // mean Earth radius, metres
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** True when two points sit within `radiusMeters` of each other. */
function withinRadius(lat1, lng1, lat2, lng2, radiusMeters) {
  if ([lat1, lng1, lat2, lng2].some((v) => v == null || !Number.isFinite(Number(v)))) {
    return false;
  }
  return haversineMetres(Number(lat1), Number(lng1), Number(lat2), Number(lng2)) <= radiusMeters;
}

/** Hamming distance between two 64-bit pHashes given as 16 hex characters. */
function hammingHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return Infinity;
  if (!PHASH_RE.test(a) || !PHASH_RE.test(b)) return Infinity;
  let x = BigInt(`0x${a.toLowerCase()}`) ^ BigInt(`0x${b.toLowerCase()}`);
  let count = 0;
  while (x > 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

/** True when any incoming pHash visually matches any stored pHash. */
function pHashesMatch(incoming = [], stored = []) {
  for (const a of incoming) {
    for (const b of stored) {
      if (hammingHex(a, b) <= PHASH_DISTANCE) return true;
    }
  }
  return false;
}

function cleanHexList(value, re) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string" && re.test(item)) out.push(item.toLowerCase());
    if (out.length >= MAX_IMAGES) break;
  }
  return out;
}

function cleanSha256List(value) {
  return cleanHexList(value, SHA256_RE);
}

function cleanPhashList(value) {
  return cleanHexList(value, PHASH_RE);
}

function cleanReportId(value) {
  const id = String(value || "").trim().toUpperCase();
  return REPORT_ID_RE.test(id) ? id : null;
}

/**
 * Normalise a duplicate-check request body.
 * Returns { ok: true, ... } with cleaned values, or { ok: false, error }.
 */
function parseCheckRequest(body) {
  const latitude = normalizeLat(body?.latitude);
  const longitude = normalizeLng(body?.longitude);
  const sha256 = cleanSha256List(body?.sha256);
  const pHashes = cleanPhashList(body?.pHashes);
  const radiusMeters = normalizeRadius(body?.radiusMeters);
  if (!sha256.length && !pHashes.length) {
    return { ok: false, error: "At least one image hash is required." };
  }
  if (latitude == null || longitude == null) {
    return { ok: false, error: "Valid latitude and longitude are required." };
  }
  return { ok: true, mode: "check", sha256, pHashes, latitude, longitude, radiusMeters };
}

/** Normalise a register-request body (store hashes for a created report). */
function parseRegisterRequest(body) {
  const reportId = cleanReportId(body?.reportId);
  const latitude = normalizeLat(body?.latitude);
  const longitude = normalizeLng(body?.longitude);
  const sha256 = cleanSha256List(body?.sha256);
  const pHashes = cleanPhashList(body?.pHashes);
  if (!reportId) return { ok: false, error: "A valid reportId is required." };
  if (!sha256.length && !pHashes.length) {
    return { ok: false, error: "At least one image hash is required." };
  }
  if (latitude == null || longitude == null) {
    return { ok: false, error: "Valid latitude and longitude are required." };
  }
  return { ok: true, mode: "register", reportId, sha256, pHashes, latitude, longitude };
}

module.exports = {
  DEFAULT_RADIUS_METRES,
  MIN_RADIUS_METRES,
  MAX_RADIUS_METRES,
  PHASH_DISTANCE,
  MAX_IMAGES,
  normalizeRadius,
  haversineMetres,
  withinRadius,
  hammingHex,
  pHashesMatch,
  cleanSha256List,
  cleanPhashList,
  cleanReportId,
  parseCheckRequest,
  parseRegisterRequest,
};
