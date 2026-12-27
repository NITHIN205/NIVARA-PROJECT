// Pothole hotspot forecast on a Google map (authority console).
// Dark Google map (same style as Drive mode) with a coloured risk zone per
// area and a numbered marker for each ranked hotspot. The map is created once;
// later updates only redraw the zones and markers.
// If Google refuses the key (quota/billing), the caller falls back to the
// built-in chart — see renderHotspots() in console.js.

import { loadGoogleMaps, getMapId, googleMapsRejected } from "./maps.js?v=20261020d";

const TONE = (r) => (r >= 70 ? "#ff5d73" : r >= 40 ? "#ffb020" : "#00ffc6");
let state = null; // { maps, map, Adv, zones:[], markers:[], sig, onSelect }

export async function createHotspotMap(container, { onSelect } = {}) {
  if (googleMapsRejected()) throw new Error("Google Maps key rejected");
  const maps = await loadGoogleMaps();
  if (googleMapsRejected()) throw new Error("Google Maps key rejected");
  const { Map: MapClass } = await maps.importLibrary("maps");
  let Adv = null;
  try { ({ AdvancedMarkerElement: Adv } = await maps.importLibrary("marker")); } catch { Adv = null; }
  container.innerHTML = "";
  const options = {
    center: { lat: 12.9716, lng: 77.5946 }, zoom: 12, mapTypeId: "roadmap",
    renderingType: maps.RenderingType?.RASTER || "RASTER",
    colorScheme: maps.ColorScheme?.DARK || "DARK",
    disableDefaultUI: true, zoomControl: true, clickableIcons: false, gestureHandling: "cooperative",
  };
  let map;
  try { map = new MapClass(container, { ...options, mapId: getMapId() }); }
  catch { map = new MapClass(container, options); Adv = null; }
  state = { maps, map, Adv, zones: [], markers: [], sig: "", onSelect };
  return state;
}

function clear() {
  state.zones.forEach((z) => z.setMap(null));
  state.markers.forEach((m) => { if ("map" in m) m.map = null; else m.setMap?.(null); });
  state.zones = []; state.markers = [];
}

function markerContent(rank, color) {
  const el = document.createElement("div");
  el.className = "hs-pin";
  el.style.borderColor = color;
  el.textContent = String(rank);
  return el;
}

/** Draw zones for every scored area and numbered markers for the ranked ones. */
export function updateHotspotMap(all, top) {
  if (!state) return;
  const sig = JSON.stringify([all.map((h) => [h.key, h.risk]), top.map((h) => h.key)]);
  if (sig === state.sig) return;
  state.sig = sig;
  clear();
  const { maps, map, Adv } = state;
  const bounds = new maps.LatLngBounds();
  all.forEach((h) => {
    const center = { lat: h.lat, lng: h.lng };
    const color = TONE(h.risk);
    bounds.extend(center);
    // outer soft zone + inner core
    state.zones.push(new maps.Circle({
      map, center, radius: 220 + h.risk * 4, strokeColor: color, strokeOpacity: 0.55, strokeWeight: 1,
      fillColor: color, fillOpacity: 0.16, clickable: false, zIndex: 1,
    }));
    state.zones.push(new maps.Circle({
      map, center, radius: 90 + h.risk * 1.6, strokeOpacity: 0, fillColor: color, fillOpacity: 0.32, clickable: false, zIndex: 2,
    }));
  });
  top.forEach((h, i) => {
    const position = { lat: h.lat, lng: h.lng };
    const color = TONE(h.risk);
    let marker;
    if (Adv) {
      marker = new Adv({ map, position, content: markerContent(i + 1, color), title: `${h.name || "Area"} · ${h.risk}% risk` });
      marker.addListener("click", () => state.onSelect?.(h));
    } else {
      marker = new maps.Marker({
        map, position, title: `${h.name || "Area"} · ${h.risk}% risk`,
        label: { text: String(i + 1), color: "#eaf6ff", fontWeight: "700" },
        icon: { path: maps.SymbolPath.CIRCLE, scale: 11, fillColor: "#02060a", fillOpacity: 1, strokeColor: color, strokeWeight: 3 },
      });
      marker.addListener("click", () => state.onSelect?.(h));
    }
    state.markers.push(marker);
  });
  if (all.length === 1) { map.setCenter({ lat: all[0].lat, lng: all[0].lng }); map.setZoom(14); }
  else if (all.length > 1) map.fitBounds(bounds, 40);
}

/** Pan to one hotspot (when its row is clicked). */
export function focusHotspot(h) {
  if (!state || !h) return;
  state.map.panTo({ lat: h.lat, lng: h.lng });
  if (state.map.getZoom() < 14) state.map.setZoom(14);
}

export function hotspotMapReady() {
  return Boolean(state);
}
