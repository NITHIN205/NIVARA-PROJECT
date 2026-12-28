// "Live city" on the Home page: the shared reports on a real map, six numbers
// worked out from them, and a feed of what just happened.
//
// The reports are the ones js/sync.js already keeps in this browser, so this
// asks the database for nothing extra. Only public reports that are in the
// shared database count; js/sync.js says when it has looked for news.
import { escapeHtml } from "./ui.js?v=20261020d";
import { readReports, DEMO_REPORTS } from "./store.js?v=20261224v";
import { loadGoogleMaps, getMapId, googleMapsRejected, onMapsRejected } from "./maps.js?v=20261020d";
import { loadLeaflet, createOsmIssueMap } from "./osm-map.js?v=20261224g3";

const CENTER = { lat: 12.9716, lng: 77.5946 };
const CITY = [{ lat: 12.86, lng: 77.48 }, { lat: 13.09, lng: 77.75 }]; // corners of the view the map starts with
const DAY = 864e5;
const GROUPS = { open: ["Open", "#ff5d73"], work: ["In progress", "#ffb020"], done: ["Fixed", "#00ffc6"] };
const groupOf = (r) => (r.status === "Resolved" ? "done" : r.status === "In Progress" || r.status === "Verifying" ? "work" : "open");
const STATUS = { Reported: "Reported, not started", Acknowledged: "Seen by the city team", "In Progress": "Repair in progress", Verifying: "Fixed, waiting for a citizen to confirm", Resolved: "Fixed" };

/* ---------- areas: the nearest of these to the report's location ---------- */
const AREAS = { "MG Road": [12.9756, 77.606], Shivajinagar: [12.9857, 77.6057], Malleshwaram: [13.0035, 77.5709], Rajajinagar: [12.9882, 77.5549], Vijayanagar: [12.9719, 77.5304], Basavanagudi: [12.9417, 77.5755], Jayanagar: [12.9299, 77.5826], "JP Nagar": [12.9063, 77.5857], Banashankari: [12.9255, 77.5468], "BTM Layout": [12.9166, 77.6101], Koramangala: [12.9352, 77.6245], "HSR Layout": [12.9121, 77.6446], Indiranagar: [12.9784, 77.6408], Domlur: [12.961, 77.6387], Marathahalli: [12.9569, 77.7011], Whitefield: [12.9698, 77.75], Bellandur: [12.9304, 77.6784], "Electronic City": [12.8452, 77.6602], "KR Puram": [13.0075, 77.6959], Banaswadi: [13.0104, 77.6482], Hebbal: [13.0358, 77.597], Yelahanka: [13.1007, 77.5963], Yeshwanthpur: [13.0287, 77.5408], Peenya: [13.0285, 77.5197], Kengeri: [12.9177, 77.4838], "RR Nagar": [12.9274, 77.5155], Nagarbhavi: [12.9592, 77.5094], "Majestic": [12.9767, 77.5713], "Bannerghatta Road": [12.8763, 77.5963], Varthur: [12.9389, 77.7412] };
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const placed = (r) => Number.isFinite(num(r.latitude)) && Number.isFinite(num(r.longitude)) && !(num(r.latitude) === 0 && num(r.longitude) === 0);
function areaOf(r) {
  const text = `${r.location || ""} ${r.ward || ""}`.toLowerCase();
  const named = Object.keys(AREAS).find((a) => text.includes(a.toLowerCase()));
  if (named) return named;
  if (!placed(r)) return null;
  let best = null, least = 5; // km
  for (const [name, [lat, lng]] of Object.entries(AREAS)) {
    const km = Math.hypot((num(r.latitude) - lat) * 111, (num(r.longitude) - lng) * 108);
    if (km < least) { least = km; best = name; }
  }
  return best;
}

/* ---------- page ---------- */
// Satellite designs. Google's pictures stay as they are; the names can be hidden,
// and a see-through colour layer and glows of our own are drawn over them.
const DESIGNS = {
  natural: { name: "Natural", type: "hybrid" },
  clean: { name: "No names", type: "satellite" },
  neon: { name: "NIVARA glow", type: "hybrid", tint: ["#002a33", 0.5], glow: true },
};
let look = "natural";

const section = document.getElementById("live-city");
section.querySelector("[data-live-city]").innerHTML = `
  <div class="lc-top">
    <span class="lc-live" data-live><i class="lc-pulse"></i><span data-updated>Loading reports…</span></span>
  </div>
  <div class="lc-kpis" data-kpis></div>
  <div class="lc-main">
    <div class="glass lc-panel">
      <div class="lc-head"><h3>Reports on the map</h3><div class="lc-legend" role="group" aria-label="Show on the map">${Object.entries(GROUPS).map(([k, [name, c]]) => `<button type="button" class="is-on" aria-pressed="true" data-group="${k}" style="--c:${c}"><i class="lc-dot"></i><span>${name}</span></button>`).join("")}</div></div>
      <div class="lc-map"><div class="lc-canvas" data-canvas aria-label="Map of reports in Bengaluru"></div><p class="lc-empty" data-empty hidden></p><div class="lc-look" role="group" aria-label="Map style" data-look hidden><button type="button" data-kind="map">Map</button><button type="button" data-kind="satellite">Satellite</button></div><div class="lc-card" data-card hidden></div></div>
      <div class="lc-designs" role="group" aria-label="Satellite design" data-designs hidden>${Object.entries(DESIGNS).map(([k, d]) => `<button type="button" data-design="${k}">${d.name}</button>`).join("")}</div>
      <p class="lc-note" data-note></p>
    </div>
    <div class="glass lc-panel"><div class="lc-head"><h3>Happening now</h3></div><ol class="lc-feed" data-feed aria-live="polite"></ol></div>
  </div>`;
const $ = (s) => section.querySelector(s);

let reachedAt = 0, failed = false, air = null, loaded = false;
let reports = [], picked = null, map = null, fitted = false, seen = null, last = {};
const shown = new Set(Object.keys(GROUPS));

function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 50) return "just now";
  const m = Math.max(1, Math.round(s / 60));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} day${m >= 2160 ? "s" : ""} ago`;
}
const span = (ms) => (ms < 36e5 ? [Math.max(1, Math.round(ms / 6e4)), "min"] : ms < 2 * DAY ? [Math.round(ms / 36e5), "hours"] : [(ms / DAY).toFixed(1).replace(".0", ""), "days"]);

/* ---------- numbers ---------- */
function top(list) {
  const n = new Map();
  list.filter(Boolean).forEach((k) => n.set(k, (n.get(k) || 0) + 1));
  return [...n].sort((a, b) => b[1] - a[1])[0] || null;
}
const s = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
function renderNumbers() {
  const active = reports.filter((r) => groupOf(r) !== "done"), done = reports.filter((r) => groupOf(r) === "done");
  const working = active.filter((r) => groupOf(r) === "work").length;
  const week = done.filter((r) => Date.parse(r.resolvedAt) > Date.now() - 7 * DAY).length;
  const times = done.map((r) => Date.parse(r.resolvedAt) - Date.parse(r.reportedAt)).filter((t) => t > 0);
  const [n, unit] = times.length ? span(times.reduce((a, b) => a + b, 0) / times.length) : ["–", ""];
  const type = top(active.map((r) => r.category)), area = top(active.map(areaOf));
  const level = air == null ? null : [[50, "Good", "done"], [100, "Moderate", "work"], [150, "Unhealthy for some people", "work"], [200, "Unhealthy", "open"], [300, "Very unhealthy", "open"], [Infinity, "Hazardous", "open"]].find(([max]) => air <= max);
  const cards = [
    ["Open issues", active.length, "", working ? `${working} being repaired` : active.length ? "None being repaired yet" : "Nothing open", active.length ? "is-open" : "is-done"],
    ["Fixed this week", week, "", `${done.length} fixed in total`, week ? "is-done" : ""],
    ["Average time to fix", n, unit, times.length ? `From ${s(times.length, "repair")}` : "No repairs finished yet", ""],
    ["Most reported", type ? type[0] : "–", "", type ? `${type[1]} of ${active.length} open` : "Nothing open", "is-word"],
    ["Busiest area", area ? area[0] : "–", "", area ? `${s(area[1], "open issue")}` : active.length ? "Reports have no location" : "Nothing open", "is-word"],
    ["Air quality now", level ? Math.round(air) : "–", level ? "US AQI" : "", level ? level[1] : "Not available", level ? `is-${level[2]}` : ""],
  ];
  $("[data-kpis]").innerHTML = cards.map(([label, value, u, note, cls]) => {
    const changed = loaded && last[label] !== undefined && last[label] !== value;
    last[label] = value;
    return `<div class="glass lc-kpi${changed ? " is-new" : ""}"><small>${label}</small><strong class="${cls}">${escapeHtml(value)}${u ? `<i>${u}</i>` : ""}</strong><span>${escapeHtml(note)}</span></div>`;
  }).join("");
  setTimeout(() => section.querySelectorAll(".lc-kpi.is-new").forEach((e) => e.classList.remove("is-new")), 1800);
}

/* ---------- what happened ---------- */
function eventsOf(r) {
  const where = areaOf(r), out = [];
  let before = null;
  const updates = (r.updates?.length ? r.updates : [{ at: r.reportedAt, status: "Reported" }]).filter((u) => Number.isFinite(Date.parse(u.at)));
  updates.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).forEach((u) => {
    const assigned = u.status !== "Resolved" && /^assigned to/i.test(u.note || "");
    let text = null, g = "open";
    if (assigned) text = `Officer assigned to ${r.category.toLowerCase()}`;
    else if (u.status !== before) {
      if (u.status === "Reported") text = `${r.category} reported`;
      else if (u.status === "Acknowledged") text = `${r.category} seen by the city team`;
      else if (u.status === "In Progress") { g = "work"; text = before === "Verifying" || before === "Resolved" ? `${r.category} is not fixed, reopened` : `Repair started: ${r.category.toLowerCase()}`; }
      else if (u.status === "Verifying") { g = "work"; text = `${r.category} repaired, waiting for a citizen to confirm`; }
      else if (u.status === "Resolved") { g = "done"; text = `${r.category} fixed`; }
    }
    before = u.status;
    if (text) out.push({ key: `${r.id}|${u.at}|${text}`, id: r.id, at: Date.parse(u.at), text, where, g });
  });
  return out;
}
let fresh = new Set();
function renderFeed() {
  const events = reports.flatMap(eventsOf).filter((e) => e.at <= Date.now() + 6e4).sort((a, b) => b.at - a.at).slice(0, 25);
  const isNew = (e) => seen && !seen.has(e.key);
  fresh = new Set(events.filter(isNew).map((e) => e.id));
  const list = $("[data-feed]");
  const html = events.length
    ? events.map((e) => `<li${isNew(e) ? ' class="is-new"' : ""}><button type="button" data-id="${escapeHtml(e.id)}" style="--c:${GROUPS[e.g][1]}"><i class="lc-dot"></i><span><strong>${escapeHtml(e.text)}</strong><small>${e.where ? `${escapeHtml(e.where)} · ` : ""}<time data-at="${e.at}">${ago(e.at)}</time></small></span></button></li>`).join("")
    : `<li class="lc-none">${failed ? "Reports could not be loaded." : "Nothing has been reported yet."}</li>`;
  if (list.dataset.sig !== events.map((e) => e.key).join()) { list.innerHTML = html; list.dataset.sig = events.map((e) => e.key).join(); list.querySelectorAll("[data-id]").forEach((b) => b.classList.toggle("is-picked", b.dataset.id === picked)); }
  seen = new Set([...(seen || []), ...events.map((e) => e.key)]);
}

/* The Map tab's example reports, so the map is not empty while there are few
   real ones with a location. On the map only: never in the numbers or the feed. */
const EXAMPLES = DEMO_REPORTS.map((r, i) => ({ ...r, id: `EXAMPLE-${i + 1}`, example: true }));
const ENOUGH = 5;
const onMap = () => {
  const real = reports.filter(placed);
  return loaded && real.length < ENOUGH ? [...real, ...EXAMPLES] : real;
};

/* ---------- map: Google, or OpenStreetMap if Google cannot be used ---------- */
const PIN = { open: "#ff4560", work: "#f59e0b", done: "#10b981" }; // a little deeper, to stand out on the light map
const pinOf = (r) => {
  const el = document.createElement("div");
  el.className = `lc-pin${picked === r.id ? " is-picked" : ""}${fresh.has(r.id) ? " is-fresh" : ""}`;
  // The Map tab's pin shape, coloured by status.
  el.innerHTML = `<svg width="26" height="36" viewBox="0 0 26 36" aria-hidden="true"><path d="M13 35s11-12.6 11-21.5C24 6.6 19.1 2 13 2S2 6.6 2 13.5C2 22.4 13 35 13 35z" fill="${PIN[groupOf(r)]}" stroke="#ffffff" stroke-width="2"/><circle cx="13" cy="13.5" r="4.2" fill="#ffffff"/></svg>${picked === r.id ? `<i class="lc-ring" style="--c:${PIN[groupOf(r)]}"></i>` : ""}`;
  return el;
};
const spot = (r) => ({ lat: num(r.latitude), lng: num(r.longitude) });
const CLOSE = { map: 18, satellite: 19 }; // zoom when a report is opened: the street, or the road surface itself
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** The camera on its way from one view to another, k from 0 to 1. It rises on
 *  the way when the two places are far apart, so the streets do not rush by. */
function cameraAt(from, to, k) {
  const e = k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
  const px = Math.hypot(from.lat - to.lat, from.lng - to.lng) * (256 / 360) * 2 ** Math.min(from.zoom, to.zoom);
  const rise = Math.min(Math.max(0, Math.log2(px / 500)), Math.max(0, Math.min(from.zoom, to.zoom) - 12));
  const zoom = from.zoom + (to.zoom - from.zoom) * e - rise * Math.sin(Math.PI * e);
  const left = (1 - e) * 2 ** Math.min(0, from.zoom - zoom); // zooming in, the place moves evenly to the middle
  return { lat: to.lat + (from.lat - to.lat) * left, lng: to.lng + (from.lng - to.lng) * left, zoom };
}
async function googleMap(host) {
  if (googleMapsRejected()) throw new Error("Google Maps key rejected");
  const maps = await loadGoogleMaps();
  const { Map: MapClass } = await maps.importLibrary("maps");
  const { AdvancedMarkerElement: Adv } = await maps.importLibrary("marker");
  // The same look as the Map tab (js/map.js): Google's standard light map.
  const g = new MapClass(host, { center: CENTER, zoom: 11, mapId: getMapId(), mapTypeId: "roadmap", disableDefaultUI: false, zoomControl: true, clickableIcons: true, streetViewControl: false, mapTypeControl: false, fullscreenControl: false, gestureHandling: "cooperative" });
  let pins = [], glows = [], design = DESIGNS.natural, rowsNow = [];
  // Our own colour layer over the pictures (three pieces, to cover the whole world).
  const tint = [[-180, -60], [-60, 60], [60, 180]].map(([west, east]) => new maps.Rectangle({ bounds: { north: 85, south: -85, west, east }, strokeWeight: 0, clickable: false }));
  const paintGlow = () => {
    glows.forEach((c) => c.setMap(null)); glows = [];
    const metres = (156543 * Math.cos(CENTER.lat * Math.PI / 180)) / 2 ** g.getZoom(); // per pixel, so the glow keeps its size on the screen
    if (design.glow) glows = rowsNow.flatMap((r) => [[36, 0.16], [24, 0.22], [13, 0.35]].map(([px, fillOpacity]) => new maps.Circle({ map: g, center: spot(r), radius: px * metres, fillColor: GROUPS[groupOf(r)][1], fillOpacity, strokeWeight: 0, clickable: false })));
  };
  function dress() { // the chosen design
    g.setMapTypeId(design.type);
    tint.forEach((t) => { t.setOptions({ fillColor: design.tint?.[0] || "#000", fillOpacity: design.tint?.[1] || 0 }); t.setMap(design.tint ? g : null); });
    paintGlow();
  }
  g.addListener("zoom_changed", () => design.glow && !flight && paintGlow());
  let flight = 0;
  const land = () => { if (!flight) return; cancelAnimationFrame(flight); flight = 0; g.setOptions({ isFractionalZoomEnabled: false }); if (design.glow) paintGlow(); };
  function fly(to) {
    land();
    const c = g.getCenter(), from = { lat: c.lat(), lng: c.lng(), zoom: g.getZoom() };
    const end = () => { land(); g.moveCamera({ center: { lat: to.lat, lng: to.lng }, zoom: to.zoom }); };
    if (calm()) return end();
    g.setOptions({ isFractionalZoomEnabled: true });
    let began = 0;
    const step = (now) => {
      began ||= now;
      const k = (now - began) / 1700;
      if (k >= 1) return end();
      const at = cameraAt(from, to, k);
      g.moveCamera({ center: { lat: at.lat, lng: at.lng }, zoom: at.zoom });
      flight = requestAnimationFrame(step);
    };
    flight = requestAnimationFrame(step);
  }
  for (const act of ["pointerdown", "wheel", "keydown"]) host.addEventListener(act, land, { passive: true, capture: true }); // the visitor takes over
  return {
    draw(rows) {
      rowsNow = rows; paintGlow();
      pins.forEach((p) => { p.map = null; });
      pins = rows.map((r) => { const p = new Adv({ map: g, position: spot(r), title: r.example ? `Example: ${r.title}` : r.title, zIndex: r.id === picked ? 1000 : 100 }); p.append(pinOf(r)); p.addListener("click", () => pick(r.id, false)); return p; });
    },
    fit(rows) {
      const inside = (p) => p.lat > CITY[0].lat - 0.03 && p.lat < CITY[1].lat + 0.03 && p.lng > CITY[0].lng - 0.03 && p.lng < CITY[1].lng + 0.03;
      if (rows.map(spot).every(inside)) { g.setCenter(CENTER); g.setZoom(host.clientWidth < 500 ? 10 : 11); return; }
      const b = new maps.LatLngBounds(); // the whole city, and any report outside it
      [...CITY, ...rows.map(spot)].forEach((p) => b.extend(p)); g.fitBounds(b, 0);
    },
    look(kind) {
      design = kind === "satellite" ? DESIGNS[look] : { type: "roadmap" };
      dress();
    },
    go(r) { fly({ ...spot(r), zoom: CLOSE[kind] }); },
    city() { fly({ ...CENTER, zoom: host.clientWidth < 500 ? 10 : 11 }); },
  };
}
async function streetMap(host) {
  const L = await loadLeaflet();
  host.innerHTML = "";
  let m = null;
  L.Map.addInitHook(function () { if (this.getContainer() === host) m = this; });
  await createOsmIssueMap(host, { center: CENTER, zoom: 11 }); // the Map tab's own backup map
  m.scrollWheelZoom.disable();
  const layer = L.layerGroup().addTo(m);
  return {
    draw(rows) { layer.clearLayers(); rows.forEach((r) => L.marker(spot(r), { title: r.title, icon: L.divIcon({ className: "", iconSize: [26, 36], iconAnchor: [13, 35], html: pinOf(r).outerHTML }) }).on("click", () => pick(r.id, false)).addTo(layer)); },
    fit(rows) { m.fitBounds([...CITY, ...rows.map(spot)].map((p) => [p.lat, p.lng])); },
    go(r) { m.flyTo(spot(r), CLOSE.map, { animate: !calm(), duration: 1.7 }); },
    city() { m.flyTo(CENTER, 11, { animate: !calm(), duration: 1.4 }); },
  };
}
const script = (src) => new Promise((done) => { const e = document.createElement("script"); e.src = src; e.onload = e.onerror = done; document.head.append(e); });
async function startMap() {
  if (!window.NIVARA_CONFIG) { await script("js/config.js"); } // the Google Maps key
  const useStreet = async () => {
    const old = $("[data-canvas]"), host = old.cloneNode(false);
    old.replaceWith(host); map = null;
    try { map = await streetMap(host); fitted = false; showLook(); renderMap(); } catch { $("[data-note]").textContent = "The map could not be loaded."; }
  };
  try { map = await googleMap($("[data-canvas]")); onMapsRejected(useStreet); fitted = false; showLook(); renderMap(); } catch { await useStreet(); }
}
function renderMap() {
  const rows = onMap(), examples = rows.some((r) => r.example), visible = rows.filter((r) => shown.has(groupOf(r)));
  for (const k of Object.keys(GROUPS)) $(`[data-group="${k}"] span`).textContent = `${GROUPS[k][0]} ${rows.filter((r) => groupOf(r) === k).length}`;
  const missing = reports.length - reports.filter(placed).length;
  $("[data-note]").textContent = examples ? `The map shows ${EXAMPLES.length} example reports until more real ones come in.${missing ? ` ${s(missing, "real report")} ${missing === 1 ? "has" : "have"} no location, so ${missing === 1 ? "it" : "they"} can't be placed.` : ""}` : missing && rows.length ? `${s(missing, "report")} ${missing === 1 ? "has" : "have"} no location, so ${missing === 1 ? "it is" : "they are"} not on the map.` : rows.length ? "Click a pin to see the report." : "";
  const empty = $("[data-empty]");
  empty.hidden = !loaded || visible.length > 0;
  empty.textContent = rows.length ? "Nothing to show with these filters." : reports.length ? `${reports.length === 1 ? "The 1 report was" : `All ${reports.length} reports were`} sent without a location, so there is nothing to place on the map yet.` : failed ? "Reports could not be loaded." : "No reports yet.";
  if (!map || !loaded) return;
  const sig = visible.map((r) => `${r.id}${groupOf(r)}${num(r.latitude)}${num(r.longitude)}`).join() + picked;
  if (map.sig !== sig) { map.draw(visible); map.sig = sig; } // only when something changed
  if (!fitted) { map.fit(rows); fitted = true; }
}
/** "1st Main Road, Further Extension" from the report's full address. */
const streetOf = (r) => (placed(r) && /[a-z]/i.test(r.location || "") ? r.location.split(",").slice(0, 2).map((t) => t.trim()).filter(Boolean).join(", ") : "");
let near = false; // the map is zoomed in on a report that was opened from the list
function pick(id, move = true) {
  const r = [...reports, ...onMap()].find((x) => x.id === id), card = $("[data-card]");
  picked = r ? id : null;
  card.hidden = !r;
  if (!r && near) { near = false; map?.city(); } // closing the card goes back to the whole city
  section.querySelectorAll("[data-feed] [data-id]").forEach((b) => b.classList.toggle("is-picked", b.dataset.id === picked));
  if (r) {
    const g = groupOf(r), photo = (r.images || []).find((i) => /^(\/api\/photo\?id=[a-f0-9]{64}$|data:image\/)/.test(i));
    card.style.setProperty("--c", GROUPS[g][1]);
    card.innerHTML = `${photo ? `<img src="${escapeHtml(photo)}" alt="Photo of the report">` : ""}<div><strong>${escapeHtml(r.title)}</strong><em>${STATUS[r.status] || escapeHtml(r.status)}</em>${r.example ? `<span>${escapeHtml(r.location)}</span><span class="lc-eg">Example report</span>` : `<span>${escapeHtml(streetOf(r) || areaOf(r) || "No location")} · ${ago(Date.parse(r.reportedAt))}</span><span>Reference ${escapeHtml(r.id)}</span>${placed(r) ? "" : '<span class="lc-eg">Sent without a location, so it can\'t be shown on the map</span>'}`}</div><button type="button" data-close aria-label="Close">×</button>`;
    if (move) {
      if (!shown.has(g)) section.querySelector(`[data-group="${g}"]`).click(); // its pins were switched off
      const box = $(".lc-map").getBoundingClientRect(), seenPart = Math.min(box.bottom, innerHeight) - Math.max(box.top, 80);
      if (seenPart < box.height * 0.7) $(".lc-map").scrollIntoView({ block: "center" }); // on a phone the list is below the map
      if (map && placed(r)) { near = true; map.go(r); }
      else if (map && near) { near = false; map.city(); }
    }
  }
  renderMap();
}

let kind = "map";
try { const d = localStorage.getItem("nivara.liveCityStyle"); if (Object.hasOwn(DESIGNS, d)) look = d; } catch { /* natural */ }
try { kind = localStorage.getItem("nivara.liveCityMap") === "satellite" ? "satellite" : "map"; } catch { /* standard map */ }
function showLook() { // satellite pictures come from Google only
  $("[data-look]").hidden = !map?.look;
  map?.look?.(kind);
  $(".lc-map").classList.toggle("is-dark", kind === "satellite");
  $("[data-designs]").hidden = !map?.look || kind !== "satellite";
  section.querySelectorAll("[data-design]").forEach((b) => { b.classList.toggle("is-on", b.dataset.design === look); b.setAttribute("aria-pressed", b.dataset.design === look); });
  section.querySelectorAll("[data-kind]").forEach((b) => { b.classList.toggle("is-on", b.dataset.kind === kind); b.setAttribute("aria-pressed", b.dataset.kind === kind); });
}

/* ---------- data ---------- */
function gather() {
  let shared = {};
  try { shared = JSON.parse(localStorage.getItem("nivara.sync"))?.base || {}; } catch { /* nothing yet */ }
  reports = readReports().filter((r) => shared[r.id] && r.isPublic !== false);
}
function render() {
  gather();
  renderFeed(); renderNumbers(); renderMap(); renderTime();
}
function renderTime() {
  $("[data-live]").classList.toggle("is-off", failed);
  $("[data-updated]").innerHTML = failed ? (reachedAt ? `Connection lost · last updated ${ago(reachedAt)}` : "The live reports could not be reached")
    : !reachedAt ? "Loading reports…" : `<b>Live</b> · updated ${ago(reachedAt)}`;
  section.querySelectorAll("time[data-at]").forEach((t) => { t.textContent = ago(Number(t.dataset.at)); });
}
window.addEventListener("nivara:synced", (e) => { // from js/sync.js, after every look
  failed = !e.detail.ok;
  if (!failed) reachedAt = Date.now();
  if (!loaded) seen = null; // what was already there is not news
  loaded = true;
  render();
});
window.addEventListener("nivara:reports-changed", () => { if (loaded) render(); });
async function loadAir() {
  try { air = (await (await fetch("/api/news")).json()).air?.aqi ?? null; } catch { /* shows as not available */ }
  renderNumbers();
}

/* ---------- start ---------- */
section.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.design) { look = b.dataset.design; try { localStorage.setItem("nivara.liveCityStyle", look); } catch { /* not remembered */ } showLook(); }
  else if (b.dataset.kind) { kind = b.dataset.kind; try { localStorage.setItem("nivara.liveCityMap", kind); } catch { /* not remembered */ } showLook(); }
  else if (b.dataset.id) pick(b.dataset.id);
  else if ("close" in b.dataset) pick(null);
  else if (b.dataset.group) {
    const k = b.dataset.group;
    shown.has(k) ? shown.delete(k) : shown.add(k);
    b.classList.toggle("is-on", shown.has(k)); b.setAttribute("aria-pressed", shown.has(k));
    if (picked && !shown.has(groupOf(onMap().find((r) => r.id === picked) || {}))) pick(null); else renderMap();
  }
});
render(); loadAir();
setInterval(renderTime, 5000);
setInterval(loadAir, 30 * 6e4);
new IntersectionObserver((hit, io) => { if (hit.some((h) => h.isIntersecting)) { io.disconnect(); startMap(); } }, { rootMargin: "600px" }).observe(section);
