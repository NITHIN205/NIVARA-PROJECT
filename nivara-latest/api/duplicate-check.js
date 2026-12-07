// Vercel serverless function — cross-device duplicate civic report detection.
//
// POST /api/duplicate-check
//   mode "check"    → look for an existing report with a matching image at
//                     the same location (SHA-256 exact + pHash similarity,
//                     both required, within a 30–50 m radius).
//                     Duplicate → HTTP 409. Clean → HTTP 200 {duplicate:false}.
//   mode "register" → store the hashes of an accepted report so future
//                     submissions from ANY device can be compared against it.
//
// Storage: Upstash Redis (REST). Set UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN in the Vercel project environment (Production).
//
// Redis client: @upstash/redis v1.40 typed command methods only
// (get / set / hget / hset / geoadd / geosearch). This version of the SDK
// does NOT expose a generic sendCommand()/customCommand() method, so all
// raw command arrays were replaced with the real API. Client is built with
// automaticDeserialization:false so stored strings round-trip verbatim
// (report IDs are never JSON.parsed).
//
// The handler takes an injectable Redis client so the matching flow can be
// unit-tested without network access. The injected client must implement the
// same typed method surface as @upstash/redis v1.40.

const { Redis } = require("@upstash/redis");
const {
  withinRadius,
  haversineMetres,
  pHashesMatch,
  parseCheckRequest,
  parseRegisterRequest,
  normalizeRadius,
} = require("./_lib/matching.js");

const KEY_PREFIX = "nivara:dup";
const GEO_KEY = `${KEY_PREFIX}:geo`;
const shaKey = (hash) => `${KEY_PREFIX}:sha:${hash}`;
const reportKey = (id) => `${KEY_PREFIX}:report:${id}`;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [key, value] of Object.entries(corsHeaders())) res.setHeader(key, value);
  res.end(JSON.stringify(payload));
}

// GEOSEARCH returns member IDs either as plain strings or as {member} objects
// depending on how the SDK's per-command transform composes with the
// deserializer. Accept both shapes so neither mode can break matching.
function geosearchMemberId(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && entry.member != null) {
    return typeof entry.member === "string" ? entry.member : String(entry.member);
  }
  return null;
}

async function findDuplicate(redis, { sha256, pHashes, latitude, longitude, radiusMeters }) {
  const radius = normalizeRadius(radiusMeters);

  // 1 · exact SHA-256 match — same file uploaded again. Only a duplicate
  // when it is also at the same place, so the same photo reused for an
  // unrelated issue elsewhere is not blocked.
  for (const hash of sha256) {
    const existingId = await redis.get(shaKey(hash));
    if (!existingId) continue;
    const reportId = String(existingId);
    const lat = await redis.hget(reportKey(reportId), "lat");
    const lng = await redis.hget(reportKey(reportId), "lng");
    if (lat == null || lng == null) continue;
    if (!withinRadius(latitude, longitude, Number(lat), Number(lng), radius)) continue;
    return {
      existingReportId: reportId,
      match: "sha256",
      distanceMeters: Math.round(haversineMetres(latitude, longitude, Number(lat), Number(lng))),
    };
  }

  // 2 · nearby reports (Redis geospatial index), then perceptual similarity.
  // GEOSEARCH BYRADIUS is inherently radius-limited, so every candidate is
  // already in place. A geo-index failure must not take down the SHA path.
  let nearby = [];
  try {
    nearby =
      (await redis.geosearch(
        GEO_KEY,
        { type: "FROMLONLAT", coordinate: { lon: Number(longitude), lat: Number(latitude) } },
        { type: "BYRADIUS", radius, radiusType: "m" },
        "ASC",
        { count: { limit: 100 } },
      )) || [];
  } catch {
    nearby = [];
  }
  for (const entry of nearby) {
    const reportId = geosearchMemberId(entry);
    if (!reportId) continue;
    const stored = await redis.hget(reportKey(reportId), "pHashes");
    if (!stored) continue;
    const storedHashes = String(stored).split(",").filter(Boolean);
    if (pHashesMatch(pHashes, storedHashes)) {
      const lat = await redis.hget(reportKey(reportId), "lat");
      const lng = await redis.hget(reportKey(reportId), "lng");
      const near = withinRadius(latitude, longitude, Number(lat), Number(lng), radius);
      return {
        existingReportId: reportId,
        match: "phash",
        distanceMeters: near
          ? Math.round(haversineMetres(latitude, longitude, Number(lat), Number(lng)))
          : null,
      };
    }
  }
  return null;
}

async function registerReport(redis, { reportId, sha256, pHashes, latitude, longitude }) {
  for (const hash of sha256) await redis.set(shaKey(hash), reportId);
  await redis.hset(reportKey(reportId), {
    pHashes: pHashes.join(","),
    sha256s: sha256.join(","),
    lat: String(latitude),
    lng: String(longitude),
    at: new Date().toISOString(),
  });
  await redis.geoadd(GEO_KEY, {
    longitude: Number(longitude),
    latitude: Number(latitude),
    member: reportId,
  });
  return { ok: true };
}

async function handle(req, res, redis) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    for (const [key, value] of Object.entries(corsHeaders())) res.setHeader(key, value);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = null;
    }
  }
  if (!body || typeof body !== "object") {
    sendJson(res, 400, { error: "A JSON body is required." });
    return;
  }

  const mode = body.mode === "register" ? "register" : "check";
  const parsed = mode === "register" ? parseRegisterRequest(body) : parseCheckRequest(body);
  if (!parsed.ok) {
    sendJson(res, 400, { error: parsed.error });
    return;
  }

  try {
    if (parsed.mode === "register") {
      const result = await registerReport(redis, parsed);
      sendJson(res, 200, result);
      return;
    }
    const duplicate = await findDuplicate(redis, parsed);
    if (duplicate) {
      // Duplicate → HTTP 409 Conflict. The frontend treats 409 as the
      // authoritative "already reported" signal and blocks the submission.
      sendJson(res, 409, {
        duplicate: true,
        existingReportId: duplicate.existingReportId,
        match: duplicate.match,
        ...(duplicate.distanceMeters != null ? { distanceMeters: duplicate.distanceMeters } : {}),
      });
      return;
    }
    sendJson(res, 200, { duplicate: false });
  } catch (err) {
    console.error("NIVARA duplicate-check failed:", err);
    sendJson(res, 503, {
      error: "Duplicate check is temporarily unavailable.",
      unavailable: true,
    });
  }
}

module.exports = async function handler(req, res) {
  // Explicit env check: @upstash/redis@1.x Redis.fromEnv() does NOT throw
  // when the variables are missing — it logs and returns a broken client
  // whose requests fail later with a confusing error. Detect it here so
  // production returns a truthful 503 immediately.
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    console.warn("NIVARA duplicate-check: Upstash Redis env vars are not set (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).");
    sendJson(res, 503, { error: "Duplicate check is not configured.", unavailable: true, redisConfigured: false });
    return;
  }
  let redis;
  try {
    // automaticDeserialization:false → raw strings from Upstash, never
    // JSON.parse'd. Report IDs and hash hex strings are stored as plain
    // strings; this keeps get()/hget() returning them verbatim.
    redis = new Redis({ url, token, automaticDeserialization: false });
  } catch (err) {
    console.error("NIVARA duplicate-check: could not construct Redis client.", err);
    sendJson(res, 503, { error: "Duplicate check is not configured.", unavailable: true, redisConfigured: false });
    return;
  }
  return handle(req, res, redis);
};

module.exports.handle = handle;
