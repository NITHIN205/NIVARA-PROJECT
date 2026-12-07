// Local fallback for duplicate civic report detection.
//
// NIVARA's canonical report store is the citizen's own browser (localStorage —
// see js/store.js). When the serverless duplicate-check backend (Upstash
// Redis) is unconfigured or unreachable, this module compares a submission's
// SHA-256 image hashes against the imageHashes persisted on previously
// submitted LOCAL reports, using the same GPS-radius rule as the backend.
//
// Pure functions only — the caller supplies the report list (readReports()),
// so this file runs unchanged in Node tests and never touches storage itself.

const DEFAULT_RADIUS_METERS = 40;
const MIN_RADIUS_METERS = 30;
const MAX_RADIUS_METERS = 50;
const EARTH_RADIUS_M = 6371000;
const SHA256_HEX_LENGTH = 64;

/** Configurable radius, clamped to the supported 30–50 m window. */
export function clampRadius(radiusMeters) {
  const n = Number(radiusMeters);
  if (!Number.isFinite(n)) return DEFAULT_RADIUS_METERS;
  return Math.min(MAX_RADIUS_METERS, Math.max(MIN_RADIUS_METERS, n));
}

/** Great-circle distance in metres. */
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

/**
 * Find a previously submitted local report that duplicates this submission:
 * identical image bytes (SHA-256 match) AND within the GPS radius.
 *
 * @param {Array} reports           — the local report list (readReports())
 * @param {object} params           — { sha256Hashes, latitude, longitude, radiusMeters }
 * @returns {{ report, distanceMeters, match } | null}
 */
export function findLocalDuplicate(
  reports,
  { sha256Hashes = [], latitude, longitude, radiusMeters } = {},
) {
  if (!Array.isArray(reports) || !reports.length) return null;
  const hashes = sha256Hashes.filter(
    (h) => typeof h === "string" && h.length === SHA256_HEX_LENGTH,
  );
  if (!hashes.length) return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const radius = clampRadius(radiusMeters);

  for (const report of reports) {
    if (!report || !Array.isArray(report.imageHashes) || !report.imageHashes.length) continue;
    const reportLat = Number(report.latitude);
    const reportLng = Number(report.longitude);
    if (!Number.isFinite(reportLat) || !Number.isFinite(reportLng)) continue;
    const distance = haversineMeters(lat, lng, reportLat, reportLng);
    if (distance > radius) continue;
    if (report.imageHashes.some((h) => hashes.includes(h))) {
      return { report, distanceMeters: Math.round(distance), match: "sha256" };
    }
  }
  return null;
}
