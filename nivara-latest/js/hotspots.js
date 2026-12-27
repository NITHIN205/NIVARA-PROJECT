// Pothole hotspot prediction.
//
// A spatio-temporal risk model over everything NIVARA already knows about the
// roads. The city is divided into ~450 m grid cells. Each cell is scored from:
//   • road-damage reports in it (potholes count most; road damage, drainage
//     and water leaks also count, because standing water breaks roads up)
//   • how severe they were (big / moderate / small, or report priority)
//   • how recent they were (exponential decay, 30-day half-life)
//   • repairs that failed (reopened claims) and Drive mode hits after a fix
//   • issues still open, and Drive mode sensor detections
//   • neighbouring cells (damage spreads along the same road)
// The score is turned into a 0–100% risk of new potholes in the next 30 days,
// with the main reasons and a recommended action for each hotspot.

const CELL = 0.004; // degrees ≈ 450 m in Bengaluru
const HALF_LIFE_DAYS = 30;
const TYPE_WEIGHT = { Pothole: 1, "Road damage": 0.8, Drainage: 0.5, "Water leak": 0.5 };
const SEVERITY = { big: 3, moderate: 2, small: 1 };
const PRIORITY_SEV = { Critical: 3, High: 2.5, Medium: 1.5, Low: 1 };

const key = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
const hasCoords = (r) =>
  r.latitude != null && r.longitude != null && r.latitude !== "" && r.longitude !== "" &&
  Number.isFinite(Number(r.latitude)) && Number.isFinite(Number(r.longitude)) &&
  !(Number(r.latitude) === 0 && Number(r.longitude) === 0);

function placeName(reports) {
  const counts = new Map();
  reports.forEach((r) => {
    const loc = String(r.location || "");
    if (!loc || /pending|no gps/i.test(loc) || /^-?\d+\.\d+,/.test(loc)) return;
    const short = loc.split(",").slice(0, 2).join(",").trim().slice(0, 48);
    counts.set(short, (counts.get(short) || 0) + 1);
  });
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  const ward = reports.find((r) => r.ward && !/pending/i.test(r.ward))?.ward;
  return ward || null; // the console looks up a street name for these
}

/**
 * @returns {{ hotspots: Array, cellsScored: number, reportsUsed: number, withoutGps: number }}
 */
export function predictHotspots(reports, { now = Date.now(), limit = 6 } = {}) {
  const cells = new Map();
  let reportsUsed = 0, withoutGps = 0;

  for (const r of reports || []) {
    const typeW = TYPE_WEIGHT[r.category];
    if (!typeW) continue;
    if (!hasCoords(r)) { withoutGps += 1; continue; }
    reportsUsed += 1;
    const lat = Number(r.latitude), lng = Number(r.longitude);
    const k = key(lat, lng);
    const cell = cells.get(k) || {
      key: k, lat: 0, lng: 0, n: 0, score: 0, reports: [], potholes: 0, recent: 0, previous: 0,
      reopened: 0, driveHits: 0, open: 0, sensor: 0, water: 0,
    };
    const ageDays = Math.max(0, (now - Date.parse(r.reportedAt || now)) / 864e5);
    const decay = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    const sev = SEVERITY[r.severity] || PRIORITY_SEV[r.priority] || 1.5;
    let s = typeW * sev * decay;

    const reopened = r.reopenCount || 0;
    const hits = r.verification?.driveHits?.length || 0;
    s += reopened * 1.5 + hits * 1.0;
    if (r.status !== "Resolved") { s += 0.6 * typeW; cell.open += 1; }
    if (r.source === "drive-mode") { s += 0.5; cell.sensor += 1; }

    cell.score += s;
    cell.n += 1;
    cell.lat += lat; cell.lng += lng;
    cell.reports.push(r);
    if (r.category === "Pothole") cell.potholes += 1;
    if (r.category === "Drainage" || r.category === "Water leak") cell.water += 1;
    if (ageDays <= 14) cell.recent += 1; else if (ageDays <= 28) cell.previous += 1;
    cell.reopened += reopened;
    cell.driveHits += hits;
    cells.set(k, cell);
  }

  // Spatial smoothing: damage spreads along the same roads.
  const list = [...cells.values()];
  const smoothed = list.map((c) => {
    const [y, x] = c.key.split(":").map(Number);
    let neighbour = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dy && !dx) continue;
      neighbour += cells.get(`${y + dy}:${x + dx}`)?.score || 0;
    }
    return { c, total: c.score + 0.35 * neighbour, neighbour };
  });

  const hotspots = smoothed.map(({ c, total, neighbour }) => {
    const risk = Math.round((1 - Math.exp(-total / 4)) * 100);
    const reasons = [];
    if (c.potholes) reasons.push(`${c.potholes} pothole report${c.potholes > 1 ? "s" : ""}`);
    if (c.reopened) reasons.push(`${c.reopened} failed repair${c.reopened > 1 ? "s" : ""}`);
    if (c.driveHits) reasons.push(`${c.driveHits} Drive mode hit${c.driveHits > 1 ? "s" : ""} after a fix`);
    if (c.sensor) reasons.push(`${c.sensor} sensor detection${c.sensor > 1 ? "s" : ""}`);
    if (c.water) reasons.push("water damage nearby");
    if (c.open) reasons.push(`${c.open} still open`);
    if (neighbour > 1) reasons.push("damage on nearby roads");
    const trend = !c.previous && c.recent ? "new" : c.recent > c.previous ? "rising" : c.recent < c.previous ? "falling" : "steady";
    const expected = Math.max(0, Math.round((total / 4) * 0.8));
    const action = risk >= 70 ? "Inspect this week and plan resurfacing"
      : risk >= 40 ? "Add to the next inspection round" : "Keep monitoring";
    return {
      key: c.key,
      lat: c.lat / c.n, lng: c.lng / c.n,
      name: placeName(c.reports),
      risk, trend, expected, action,
      reasons: reasons.slice(0, 4),
      reportIds: c.reports.map((r) => r.id),
    };
  }).filter((h) => h.risk >= 10).sort((a, b) => b.risk - a.risk);

  // One row per named area: neighbouring cells on the same road are merged,
  // keeping the highest risk and combining the reasons.
  const byName = new Map();
  for (const h of hotspots) {
    const id = h.name || h.key;
    const prev = byName.get(id);
    if (!prev) { byName.set(id, { ...h }); continue; }
    prev.reasons = [...new Set([...prev.reasons, ...h.reasons])].slice(0, 4);
    prev.reportIds = [...prev.reportIds, ...h.reportIds];
    prev.expected = Math.max(prev.expected, h.expected);
  }
  const merged = [...byName.values()];

  return { hotspots: merged.slice(0, limit), all: hotspots, cellsScored: list.length, reportsUsed, withoutGps };
}
