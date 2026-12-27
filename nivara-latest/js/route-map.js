// One officer's repair route on a Google map (authority console, "Repair
// routes"): Start → 1 → 2 …, along the real roads. Each step has its own colour,
// used for its line, its pin and its row in the list. The map is created once
// and moved back into the card each time the card is redrawn.
// If Google cannot be used, js/city-officer.js keeps its own sketch.

import { loadGoogleMaps, getMapId, googleMapsRejected, onMapsRejected } from "./maps.js?v=20261020d";

export const START = { lat: 12.9716, lng: 77.5946 }; // DEPOT in api/_lib/planner.js
export const STEP_COLORS = ["#00e5ff", "#ffb020", "#b58cff", "#00ffc6", "#ff5d73", "#ffd23f"];
const host = document.createElement("div");
host.className = "co-gmap";
host.setAttribute("aria-label", "Google map of the selected repair route");

let state = null; // { maps, map, Adv, pins, lines, legs }
let starting = null;
let sig = "";
let focused = null; // number of the step picked in the list, or null for all
const roads = new Map(); // route -> Promise<legs | null>, so each is asked for once
const known = new Map(); // route -> legs, once they have arrived

async function create() {
  if (googleMapsRejected()) throw new Error("Google Maps key rejected");
  const maps = await loadGoogleMaps();
  if (googleMapsRejected()) throw new Error("Google Maps key rejected");
  const { Map: MapClass } = await maps.importLibrary("maps");
  let Adv = null;
  try { ({ AdvancedMarkerElement: Adv } = await maps.importLibrary("marker")); } catch { Adv = null; }
  const options = {
    center: START, zoom: 12, mapTypeId: "roadmap",
    renderingType: maps.RenderingType?.RASTER || "RASTER",
    colorScheme: maps.ColorScheme?.DARK || "DARK",
    disableDefaultUI: true, zoomControl: true, fullscreenControl: true, clickableIcons: false, isFractionalZoomEnabled: true, gestureHandling: "cooperative",
  };
  let map;
  try { map = new MapClass(host, { ...options, mapId: getMapId() }); }
  catch { map = new MapClass(host, options); Adv = null; }
  state = { maps, map, Adv, pins: [], lines: [], legs: [] };
  map.addListener("zoom_changed", drawLines);
}

const at = (s) => ({ lat: s.lat, lng: s.lng });
const keyOf = (stops) => stops.map((s) => `${s.lat},${s.lng}`).join("|");

/** Driving legs from the start through every stop: [{ path, metres, minutes }], or null. */
function roadLegs(maps, stops) {
  const key = keyOf(stops);
  if (!roads.has(key)) {
    roads.set(key, (async () => {
      const { Route } = await maps.importLibrary("routes");
      const { routes } = await Route.computeRoutes({
        origin: START, destination: at(stops[stops.length - 1]), travelMode: "DRIVING", fields: ["path", "legs"],
        intermediates: stops.slice(0, -1).map((s) => ({ location: at(s) })),
      });
      const legs = routes?.[0]?.legs || [];
      if (legs.length !== stops.length || legs.some((l) => !l.path?.length)) return null;
      const out = legs.map((l) => ({
        path: l.path.map((p) => ({ lat: typeof p.lat === "function" ? p.lat() : p.lat, lng: typeof p.lng === "function" ? p.lng() : p.lng })),
        metres: l.distanceMeters, minutes: Math.max(1, Math.round(l.durationMillis / 6e4)),
      }));
      known.set(key, out);
      return out;
    })().catch(() => { roads.delete(key); return null; }));
  }
  return roads.get(key);
}

/** Distance and time of each step, once Google has answered. */
export const legInfo = (route) => known.get(keyOf(route.stops)) || null;

/* The way out and the way back often use the same road. Each line is moved a few
   pixels to the left of its direction of travel (the side people drive on in
   India), so both stay visible at every zoom. */
function besideRoad(path, zoom, px) {
  const size = 256 * 2 ** zoom;
  const pts = [];
  for (const p of path) {
    const sin = Math.sin((p.lat * Math.PI) / 180);
    const q = [((p.lng + 180) / 360) * size, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size];
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 4) pts.push(q);
  }
  if (pts.length < 2) return path;
  const side = (a, b) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[1] - a[1]) / d, -(b[0] - a[0]) / d]; };
  return pts.map((p, i) => {
    const a = side(pts[Math.max(0, i - 1)], pts[Math.max(1, i)]), b = side(pts[Math.min(i, pts.length - 2)], pts[Math.min(i + 1, pts.length - 1)]);
    const n = [a[0] + b[0], a[1] + b[1]], len = Math.max(0.8, Math.hypot(...n));
    const x = p[0] + (n[0] / len) * px, y = p[1] + (n[1] / len) * px;
    return { lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / size))) * 180) / Math.PI, lng: (x / size) * 360 - 180 };
  });
}

function drawLines() {
  if (!state) return;
  const { maps, map, legs } = state;
  state.lines.forEach((l) => l.setMap(null));
  state.lines = [];
  const zoom = map.getZoom() || 13;
  legs.forEach((leg, i) => {
    const color = STEP_COLORS[i % STEP_COLORS.length];
    const dim = focused !== null && focused !== i;
    const path = legs.length > 1 && leg.road ? besideRoad(leg.path, zoom, 4) : leg.path;
    const add = (o) => state.lines.push(new maps.Polyline({ map, path, clickable: false, ...o }));
    if (!dim) add({ strokeColor: "#02060a", strokeWeight: 9, strokeOpacity: 0.75, zIndex: 10 + i });
    add({
      strokeColor: color, strokeWeight: 5, strokeOpacity: dim ? 0.18 : leg.road ? 1 : 0.5, zIndex: dim ? 1 : 30 + i,
      icons: dim ? [] : [{ icon: { path: maps.SymbolPath?.FORWARD_CLOSED_ARROW, scale: 2.6, strokeColor: "#02060a", strokeWeight: 1.5, fillColor: "#ffffff", fillOpacity: 1 }, offset: "45px", repeat: "95px" }],
    });
  });
}

function addPin(position, text, color, name, title, { left = false, shift = 0 } = {}) {
  const { maps, map, Adv } = state;
  if (Adv) {
    const el = document.createElement("div");
    el.className = `hs-pin co-pin${left ? " is-left" : ""}`;
    el.style.borderColor = color;
    if (shift) el.style.marginBottom = `${shift * 60}px`; // jobs at the same spot are stacked
    el.textContent = text;
    const tag = document.createElement("span");
    tag.textContent = name;
    el.append(tag);
    state.pins.push(new Adv({ map, position, content: el, title, zIndex: 100 }));
  } else {
    state.pins.push(new maps.Marker({
      map, position, title, label: { text, color: "#eaf6ff", fontWeight: "700" },
      icon: { path: maps.SymbolPath.CIRCLE, scale: 12, fillColor: "#02060a", fillOpacity: 1, strokeColor: color, strokeWeight: 3 },
    }));
  }
}

function fit(points) {
  const { maps, map } = state;
  const bounds = new maps.LatLngBounds();
  points.forEach((p) => bounds.extend(p));
  maps.event.addListenerOnce(map, "idle", () => { if (map.getZoom() > 16) map.setZoom(16); });
  map.fitBounds(bounds, { top: 44, bottom: 46, left: 40, right: 68 }); // clear of the map's buttons
}

function draw(route, onRoads) {
  const next = JSON.stringify([route.officer.employeeId, route.stops]);
  if (next === sig) return;
  sig = next;
  focused = null;
  state.pins.forEach((p) => { if (p.setMap) p.setMap(null); else p.map = null; });
  state.pins = [];
  const points = [START, ...route.stops.map(at)];
  const middle = (Math.min(...points.map((p) => p.lng)) + Math.max(...points.map((p) => p.lng))) / 2;
  addPin(START, "S", "#ffffff", "Start", "Start: city centre", { left: START.lng > middle });
  route.stops.forEach((s, i) => {
    const shift = route.stops.slice(0, i).filter((u) => Math.abs(u.lat - s.lat) < 2e-4 && Math.abs(u.lng - s.lng) < 2e-4).length;
    addPin(at(s), String(i + 1), STEP_COLORS[i % STEP_COLORS.length], s.place || s.title, `Stop ${i + 1}: ${s.title}`, { left: s.lng > middle, shift });
  });
  state.legs = [];
  drawLines();
  fit(points);
  roadLegs(state.maps, route.stops).then((legs) => {
    if (sig !== next) return; // another officer was picked meanwhile
    state.legs = legs ? legs.map((l) => ({ path: l.path, road: true })) : route.stops.map((s, i) => ({ path: [points[i], points[i + 1]], road: false }));
    drawLines();
    if (legs) { fit([...points, ...legs.flatMap((l) => l.path)]); onRoads?.(); }
  });
}

/** Show only one step of the route (its number from 0), or all of it with null. */
export function focusStep(step) {
  if (!state?.legs.length) return;
  focused = step;
  drawLines();
  // The place name is shown for the picked step only, so names never hide the route.
  state.pins.forEach((p, i) => p.content?.classList?.toggle("is-named", step !== null && i === step + 1));
  fit(state.legs.filter((_, i) => step === null || i === step).flatMap((l) => l.path));
}

/** Put the map into `slot` in place of the sketch. The sketch stays until the map is ready. */
export function showRouteMap(slot, route, onRoads) {
  if (!slot || !route || googleMapsRejected()) return;
  if (state) {
    const moved = !slot.contains(host);
    if (moved) slot.replaceChildren(host);
    draw(route, onRoads);
    // Google drops the pins when the map is moved on the page: put them back.
    if (moved && state.Adv) requestAnimationFrame(() => state.pins.forEach((p) => { p.map = null; p.map = state.map; }));
    return;
  }
  starting = starting || create();
  starting.then(() => {
    if (slot.isConnected) showRouteMap(slot, route, onRoads);
  }, () => { starting = null; });
}

/** Run `cb` if Google refuses the key later on, so the sketch can come back. */
export const onRouteMapLost = (cb) => onMapsRejected(() => { host.remove(); cb(); });
