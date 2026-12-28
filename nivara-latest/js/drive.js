// Drive mode — live pothole detection while driving.
//
// Two ways to log a pothole during a drive:
//   1. Automatic: the phone's motion sensor (DeviceMotion) watches for the
//      sharp vertical jolt a wheel makes in a pothole. The size of the jolt
//      grades it small / moderate / big.
//   2. Manual: the citizen (or a passenger) taps Small / Moderate / Big.
//
// Every pothole becomes a normal NIVARA report (category "Pothole") at the
// current GPS position, so it shows up on the Map, in My reports and in the
// authority console like any other report. Each one also records the amount
// charged to the government for that severity (GOVERNMENT_CHARGE below).

import { initBackground } from "./background.js?v=20261020d";
import { mountNav, initPageChrome, showToast, escapeHtml } from "./ui.js?v=20261020d";
import { createReport, updateReport, readReports, recordDriveHit } from "./store.js?v=20261224v";
import { createPotholeCamera } from "./pothole-camera.js?v=20261226o";
import { getSession } from "./auth.js?v=20261020d";
import { reverseLookup, loadGoogleMaps, getMapId, mapsPlaceholder } from "./maps.js?v=20261020d";

/* ------------------------------------------------------------------ config */

/** Amount (₹) charged to the government per pothole, by severity. */
export const GOVERNMENT_CHARGE = { small: 500, moderate: 2000, big: 5000 };

export const SEVERITY = {
  small:    { key: "small",    label: "Small",    priority: "Medium",   color: "#ffd23f", tone: 660, hint: "Shallow dip, under ~5 cm" },
  moderate: { key: "moderate", label: "Moderate", priority: "High",     color: "#ff8f4d", tone: 520, hint: "Noticeable jolt, ~5–10 cm" },
  big:      { key: "big",      label: "Big",      priority: "Critical", color: "#ff5d73", tone: 380, hint: "Hard hit, deeper than ~10 cm" },
};
const ORDER = ["small", "moderate", "big"];

/** Jolt thresholds (m/s², gravity removed) for automatic grading. */
export const JOLT = { small: 4.5, moderate: 7.5, big: 11 };
const PEAK_WINDOW_MS = 350;    // collect the peak of one impact
const COOLDOWN_MS = 2500;      // one pothole = one report
const MIN_SPEED_KMH = 8;       // ignore phone handling while parked
const SAME_SPOT_M = 15;        // auto: don't re-log the same pothole

export function classifyJolt(peak) {
  if (peak >= JOLT.big) return "big";
  if (peak >= JOLT.moderate) return "moderate";
  if (peak >= JOLT.small) return "small";
  return null;
}

export const rupees = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");

/* -------------------------------------------------------------- auth gate */

const LOGIN = "login.html?next=drive.html&msg=report";
if (typeof document !== "undefined") {
  if (!getSession()) location.replace(LOGIN);
  else boot();
}

function boot() {
  initBackground();
  mountNav("drive");
  initPageChrome();

  const $ = (id) => document.getElementById(id);
  const el = {
    state: $("driveState"), badge: $("driveBadge"), speed: $("driveSpeed"),
    gps: $("driveGps"), jolt: $("driveJolt"), meter: $("driveMeter"),
    auto: $("autoDetect"), start: $("driveStart"), stop: $("driveStop"),
    hint: $("driveHint"), sev: $("sevButtons"), total: $("tripTotal"),
    counts: $("tripCounts"), log: $("tripLog"), rates: $("rateCard"),
    map: $("driveMap"), mapNote: $("mapNote"), recenter: $("mapRecenter"), demo: $("demoRide"),
    dClock: $("dashClock"), dState: $("dashState"), dSpeed: $("dashSpeed"), dDist: $("dashDist"), dJolt: $("dashJolt"), dMode: $("dashMode"),
    dash: $("dash"), dTape: $("dashTape"), dHead: $("dashHeading"), dAhead: $("dashAhead"), dAheadDist: $("dashAheadDist"), dAheadText: $("dashAheadText"),
    dBill: $("dashBill"), dCount: $("dashCount"), dPop: $("dashPop"), dBoot: $("dashBoot"), dBootText: $("dashBootText"),
    dSkyline: $("dashSkyline"), dStreaks: $("dashStreaks"), dDone: $("dashDone"), doneKm: $("doneKm"), donePot: $("donePot"), doneBill: $("doneBill"), doneClose: $("doneClose"),
  };

  /* ---------- static UI ---------- */
  const LEVEL = { small: 1, moderate: 2, big: 3 };
  const lvl = (k) => `<i class="lvl lvl-${LEVEL[k]}" aria-hidden="true"><b></b><b></b><b></b></i>`;
  el.sev.innerHTML = ORDER.map((k, i) => {
    const s = SEVERITY[k];
    return `<button type="button" class="sev-btn" data-sev="${k}">
      <span class="sev-btn__key">${i + 1}</span>
      <span class="sev-btn__text"><span class="sev-btn__label">${s.label}</span><span class="sev-btn__hint">${s.hint}</span></span>
      ${lvl(k)}
      <span class="sev-btn__amt">${rupees(GOVERNMENT_CHARGE[k])}</span>
    </button>`;
  }).join("");
  el.rates.innerHTML = ORDER.map((k) => {
    const s = SEVERITY[k];
    return `<div class="rate"><div class="rate__top"><b>${s.label}</b>${lvl(k)}</div><span>${rupees(GOVERNMENT_CHARGE[k])}</span><small>${s.hint} · ${s.priority} priority</small></div>`;
  }).join("");
  document.querySelectorAll(".drive-meter__mark").forEach((m) => {
    m.style.left = `${Math.min(98, (JOLT[m.dataset.level] / 14) * 100)}%`;
  });

  /* ---------- trip state ---------- */
  let driving = false;
  let watchId = null;
  let wakeLock = null;
  let fix = null;            // { lat, lng, accuracy, at }
  let speedKmh = null;
  let lastAuto = 0;
  let peak = 0;
  let peakTimer = null;
  let gravity = null;
  let trip = [];
  let driveRunId = null; // one id per real drive, so repeat hits from one ride count once

  function renderTrip() {
    const total = trip.reduce((sum, p) => sum + p.charge, 0);
    el.total.textContent = rupees(total);
    if (el.dBill) { el.dBill.textContent = rupees(total); el.dCount.textContent = String(trip.length); }
    el.counts.innerHTML = ORDER.map((k) => {
      const n = trip.filter((p) => p.severity === k).length;
      return `<span class="chip">${lvl(k)}${SEVERITY[k].label}<span class="count">${n}</span></span>`;
    }).join("");
    el.log.innerHTML = trip.length
      ? trip.map((p) => `<li>
          ${lvl(p.severity)}
          <div><b>${SEVERITY[p.severity].label} pothole</b> · ${escapeHtml(p.id)}
            <small>${escapeHtml(p.time)} · ${p.demo ? "demo ride · " : ""}${p.camera ? `seen by the camera (${Math.round(p.camera * 100)}% sure)` : p.auto ? `auto-detected (${p.peak.toFixed(1)} m/s²)` : "marked by you"} · ${escapeHtml(p.where)}</small></div>
          <span class="drive-log__amt">${rupees(p.charge)}</span>
        </li>`).join("")
      : `<li class="drive-log__empty">No potholes logged yet. Start a drive, or tap a size when you see one.</li>`;
  }

  function setStatus(text, badgeText, tone) {
    el.state.textContent = text;
    el.badge.className = `badge ${tone}`;
    el.badge.innerHTML = `<i class="badge-dot"></i> ${badgeText}`;
  }

  /* ---------- feedback: beep, vibrate, short spoken line ---------- */
  let audio = null;
  function beep(freq) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const o = audio.createOscillator(); const g = audio.createGain();
      o.frequency.value = freq; o.type = "sine";
      g.gain.setValueAtTime(0.0001, audio.currentTime);
      g.gain.exponentialRampToValueAtTime(0.3, audio.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.35);
      o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.4);
    } catch { /* audio not available */ }
  }
  // Same voice as the chatbot: each line has a ready-made recording in that
  // voice (js/voice-player.js), fetched on page load so alerts play without a
  // wait. A line that was changed since is generated by /api/tts instead, and
  // the browser's own voice is only the last resort.
  const potholeLine = (severity) => `That was a ${SEVERITY[severity].label.toLowerCase()} pothole. ${GOVERNMENT_CHARGE[severity]} rupees charged to the government.`;
  const AHEAD_LINE = "Careful, pothole ahead.";
  const START_LINE = "Okay, drive mode is on. I'll watch out for potholes. Drive safe!";
  const clips = new Map(); // text -> Promise<object URL | null>
  let player = null, playerReady = false, speechRun = 0;

  function clipFor(text) {
    if (!clips.has(text)) {
      clips.set(text, Promise.resolve(window.NivaraVoice?.recorded(text))
        .then((saved) => saved || fetch("/api/tts?v=m2&text=" + encodeURIComponent(text))
          .then((r) => (r.ok && /audio/.test(r.headers.get("content-type") || "") ? r.blob() : null)))
        .then((b) => (b ? URL.createObjectURL(b) : null))
        .catch(() => null)
        .then((url) => { if (!url) clips.delete(text); return url; })); // try again next time
    }
    return clips.get(text);
  }
  [START_LINE, AHEAD_LINE, ...Object.keys(GOVERNMENT_CHARGE).map(potholeLine)].forEach(clipFor);

  // Safari only allows later sounds from a player first used during a tap.
  function unlockPlayer() {
    if (playerReady) return;
    player = player || new Audio();
    if (!player.paused) return;
    try {
      player.src = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA";
      player.play().then(() => { playerReady = true; }, () => {});
    } catch { /* try again on the next tap */ }
  }
  ["pointerdown", "touchend", "keydown"].forEach((ev) => document.addEventListener(ev, unlockPlayer, { capture: true, passive: true }));

  async function speak(text) {
    const myRun = ++speechRun; // a newer alert replaces this one
    try { player?.pause(); window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    const url = await clipFor(text);
    if (myRun !== speechRun) return;
    if (!url) { speakBrowser(text); return; }
    try {
      player = player || new Audio();
      player.src = url;
      await player.play();
      playerReady = true;
    } catch {
      if (myRun === speechRun) speakBrowser(text);
    }
  }
  function speakBrowser(text) {
    try {
      if (!("speechSynthesis" in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-IN"; u.rate = 1.05;
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } catch { /* speech not available */ }
  }

  /* ---------- live map (same Google roadmap as the Map page) ---------- */
  const PIN_COLOR = { small: "#00ffc6", moderate: "#00e5ff", big: "#ff5d73" }; // NIVARA mint / cyan / danger
  const RIDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
    <circle cx="20" cy="20" r="15" fill="#071018" stroke="#00e5ff" stroke-width="2.5"/>
    <path d="M20 9 L28 29 L20 24.5 L12 29 Z" fill="#ffffff"/>
  </svg>`;

  /* ---------- dashboard overlay (clock, status, speed, distance, jolt, mode) ---------- */
  let tripMeters = 0;
  const tickClock = () => { el.dClock.textContent = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
  tickClock(); setInterval(tickClock, 1000);

  // Compass tape: a strip of headings that slides under the centre mark.
  const TAPE_STEP = 15, TAPE_W = 22; // degrees per tick, px per tick
  const CARD = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };
  (function buildTape() {
    if (!el.dTape) return;
    let html = "";
    for (let d = -360; d <= 720; d += TAPE_STEP) {
      const n = ((d % 360) + 360) % 360;
      html += CARD[n] != null ? `<span class="c">${CARD[n]}</span>` : `<span>${n % 45 === 0 ? n : "·"}</span>`;
    }
    el.dTape.innerHTML = html;
  })();
  const cardinal = (h) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(h / 45) % 8];
  function dashCompass(h) {
    h = ((h % 360) + 360) % 360;
    const ticks = (h + 360) / TAPE_STEP; // the strip starts at -360°
    if (el.dTape) el.dTape.style.transform = `translateX(${-(ticks * TAPE_W + TAPE_W / 2)}px)`;
    el.dHead.textContent = `${cardinal(h)} ${String(Math.round(h)).padStart(3, "0")}°`;
  }
  dashCompass(0);

  // Hit effects: glitch + red flash, floating amount, bill bump, ripple on the map.
  function dashHit(severity, charge, pos) {
    el.dash.classList.remove("hit"); void el.dash.offsetWidth; el.dash.classList.add("hit");
    setTimeout(() => el.dash.classList.remove("hit"), 450);
    el.dPop.textContent = `+${rupees(charge)}`; el.dPop.style.color = PIN_COLOR[severity];
    el.dPop.classList.remove("show"); void el.dPop.offsetWidth; el.dPop.classList.add("show");
    el.dBill.classList.remove("bump"); void el.dBill.offsetWidth; el.dBill.classList.add("bump");
    if (liveMap.g && pos) {
      const r = document.createElement("div"); r.className = "cy-ripple"; r.style.borderColor = PIN_COLOR[severity];
      const m = new liveMap.Adv({ map: liveMap.g, position: pos, content: r, zIndex: 4 });
      setTimeout(() => (m.map = null), 1500);
    }
  }

  // Boot sequence shown when a drive or demo starts.
  function dashBoot() {
    const lines = ["CONNECTING GPS", "SENSORS ON", "READY TO RIDE"];
    el.dBoot.hidden = false; let i = 0; el.dBootText.textContent = lines[0];
    const t = setInterval(() => { i++; if (i < lines.length) el.dBootText.textContent = lines[i]; else { clearInterval(t); el.dBoot.hidden = true; } }, 480);
  }

  // Pothole-ahead warning: potholes already reported (or the demo's upcoming ones).
  let knownPotholes = [], warned = new Set();
  const SEV_FROM_PRIORITY = { Critical: "big", High: "moderate", Medium: "small", Low: "small" };
  function loadKnownPotholes() {
    try {
      knownPotholes = readReports()
        .filter((r) => r.category === "Pothole" && Number.isFinite(r.latitude) && Number.isFinite(r.longitude))
        .map((r) => ({ id: r.id, lat: r.latitude, lng: r.longitude, sev: r.severity || SEV_FROM_PRIORITY[r.priority] || "moderate" }));
    } catch { knownPotholes = []; }
    warned = new Set();
  }
  function showAhead(dist, sev, id) {
    if (dist == null) { el.dAhead.hidden = true; return; }
    el.dAhead.hidden = false;
    el.dAheadDist.textContent = `${Math.max(10, Math.round(dist / 10) * 10)} M`;
    el.dAheadText.textContent = `${SEVERITY[sev].label.toUpperCase()} POTHOLE AHEAD`;
    el.dAhead.querySelector(".hex").style.background = PIN_COLOR[sev];
    el.dAhead.classList.toggle("is-near", dist < 120);
    if (dist < 150 && id != null && !warned.has(id)) { warned.add(id); beep(880); }
  }
  function updateAheadFromGps(pos, heading) {
    if (!pos || heading == null || !knownPotholes.length) return showAhead(null);
    let best = null;
    for (const p of knownPotholes) {
      const d = distanceM(pos, p); if (d < 15 || d > 400) continue;
      const diff = Math.abs(((bearingDeg(pos, p) - heading + 540) % 360) - 180);
      if (diff < 40 && (!best || d < best.d)) best = { d, p };
    }
    best ? showAhead(best.d, best.p.sev, best.p.id) : showAhead(null);
  }
  function dashStatus(kind) {
    const map = { idle: ["READY", "is-idle"], drive: ["DRIVE ON", ""], demo: ["DEMO RIDE", "is-demo"], ended: ["DRIVE ENDED", "is-idle"] };
    const [text, cls] = map[kind] || map.idle;
    el.dState.textContent = text; el.dState.className = `dash-state ${cls}`.trim();
  }
  function dashSpeed(kmh) { el.dSpeed.textContent = kmh == null ? "0" : String(Math.max(0, Math.round(kmh))); }
  function dashDist() { el.dDist.textContent = (tripMeters / 1000).toFixed(1); }
  function dashJolt(jolt) {
    const pct = Math.max(6, Math.min(100, (jolt / 14) * 100));
    el.dJolt.style.width = `${pct}%`;
    el.dJolt.style.background = jolt >= JOLT.big ? PIN_COLOR.big : jolt >= JOLT.moderate ? PIN_COLOR.moderate : jolt >= JOLT.small ? PIN_COLOR.small : "linear-gradient(90deg, #00e5ff, #00ffc6)";
  }
  function dashMode() { const auto = el.auto.checked; el.dMode.textContent = auto ? "A" : "M"; el.dMode.className = auto ? "" : "is-manual"; }
  el.auto.addEventListener("change", dashMode);
  dashStatus("idle"); dashMode(); dashJolt(0);
  // Lift Google's logo exactly above the speed cluster, whatever its height.
  const panel = document.querySelector(".mb-panel");
  const fitLogo = () => panel && el.map.parentElement.style.setProperty("--panel-w", `${panel.offsetWidth + 4}px`);
  fitLogo(); window.addEventListener("resize", fitLogo);
  const liveMap = { g: null, Adv: null, puck: null, puckEl: null, trail: null, glow: null, pins: [], follow: true };

  async function initLiveMap() {
    try {
      const maps = await loadGoogleMaps();
      const { Map: MapClass } = await maps.importLibrary("maps");
      const { AdvancedMarkerElement } = await maps.importLibrary("marker");
      el.map.innerHTML = "";
      const options = {
        center: { lat: 12.9716, lng: 77.5946 }, zoom: 15, mapTypeId: "roadmap",
        renderingType: maps.RenderingType?.RASTER || "RASTER",
        colorScheme: maps.ColorScheme?.DARK || "DARK",
        disableDefaultUI: true, clickableIcons: false, keyboardShortcuts: false, gestureHandling: "greedy",
      };
      try { liveMap.g = new MapClass(el.map, { ...options, mapId: getMapId() }); }
      catch { liveMap.g = new MapClass(el.map, options); }
      liveMap.Adv = AdvancedMarkerElement;
      liveMap.glow = new maps.Polyline({ map: liveMap.g, path: [], strokeColor: "#00e5ff", strokeWeight: 12, strokeOpacity: 0.2, zIndex: 1 });
      liveMap.trail = new maps.Polyline({ map: liveMap.g, path: [], strokeColor: "#00ffc6", strokeWeight: 5, strokeOpacity: 1, zIndex: 2 });
      liveMap.g.addListener("dragstart", () => {
        if (driving || demoRunning) { liveMap.follow = false; el.recenter.hidden = false; el.dash.classList.remove("is-following"); }
      });
    } catch (err) {
      el.map.innerHTML = mapsPlaceholder("Map unavailable right now", "Potholes are still detected and reported.");
    }
  }
  /* ---------- 3D drive camera: tilted, heading-up, speed-based zoom ---------- */
  const cam = { cur: null, tgt: null, raf: 0, intro: false };
  let riderHeading = 0, shownHeading = 0; // shownHeading eases toward riderHeading (no snapping)
  const CAM_TILT = 0, HEADING_UP = false; // flat, north-up map
  // Same city-level zoom as the map before a ride (whole zoom levels keep labels crisp).
  const zoomForSpeed = () => 15;
  function camLoop() {
    cam.raf = 0;
    if (!liveMap.g || !cam.tgt) return;
    if (!cam.cur) cam.cur = cam.intro ? { ...cam.tgt, zoom: 13.2, tilt: 0, heading: 0 } : { ...cam.tgt };
    cam.intro = false;
    const c = cam.cur, t = cam.tgt;
    const kPos = 0.35, kView = 0.06, kHead = 0.13;
    c.lat += (t.lat - c.lat) * kPos; c.lng += (t.lng - c.lng) * kPos;
    c.zoom += (t.zoom - c.zoom) * kView; c.tilt += (t.tilt - c.tilt) * kView;
    if (Math.abs(t.zoom - c.zoom) < 0.03) c.zoom = t.zoom; // land exactly on the zoom level
    if (Math.abs(t.tilt - c.tilt) < 0.1) c.tilt = t.tilt;
    c.heading = (c.heading + ((((t.heading - c.heading + 540) % 360) - 180) * kHead) + 360) % 360;
    liveMap.puck && (liveMap.puck.position = { lat: c.lat, lng: c.lng });
    if (liveMap.follow) liveMap.g.moveCamera({ center: { lat: c.lat, lng: c.lng }, heading: c.heading, tilt: c.tilt, zoom: c.zoom });
    const viewHeading = liveMap.follow ? c.heading : (liveMap.g.getHeading() || 0);
    const viewTilt = liveMap.follow ? c.tilt : (liveMap.g.getTilt() || 0);
    // Turn the arrow smoothly (max ~240°/s) instead of snapping at every bend of the route.
    const turn = ((riderHeading - shownHeading + 540) % 360) - 180;
    shownHeading = (shownHeading + Math.max(-4, Math.min(4, turn * 0.15)) + 360) % 360;
    if (liveMap.puckEl) liveMap.puckEl.style.transform = `rotate(${(shownHeading - viewHeading + 360) % 360}deg)`;
    el.dash.style.setProperty("--tilt", `${viewTilt.toFixed(1)}deg`);
    el.dash.classList.toggle("is-3d", viewTilt > 30);
    el.dash.classList.toggle("is-following", liveMap.follow && (driving || demoRunning));
    el.dash.style.setProperty("--spd", String(Math.max(0, Math.min(1, ((speedKmh || 0) - 15) / 45))));
    if (driving || demoRunning || Math.abs(t.zoom - c.zoom) > 0.01 || Math.abs(t.tilt - c.tilt) > 0.1) cam.raf = requestAnimationFrame(camLoop);
  }
  function mapMove(pos, headingDeg) {
    if (!liveMap.g || !pos) return;
    if (!liveMap.puck) {
      const wrap = document.createElement("div");
      liveMap.puckEl = document.createElement("div");
      liveMap.puckEl.className = "mb-rider"; liveMap.puckEl.innerHTML = RIDER_SVG;
      wrap.append(liveMap.puckEl); wrap.style.transform = "translateY(50%)"; // centre sits on the map point
      liveMap.puck = new liveMap.Adv({ map: liveMap.g, position: pos, content: wrap, zIndex: 10, title: "You" });
    }
    if (headingDeg != null && !Number.isNaN(headingDeg)) { riderHeading = headingDeg; dashCompass(headingDeg); }
    if (!liveMap.puckEl || !cam.cur) shownHeading = riderHeading;
    cam.tgt = { lat: pos.lat, lng: pos.lng, heading: HEADING_UP ? riderHeading : 0, tilt: CAM_TILT, zoom: zoomForSpeed() };
    if (!cam.raf) cam.raf = requestAnimationFrame(camLoop);
  }
  function camStart() { cam.cur = null; cam.intro = true; liveMap.follow = true; }

  /* Ride complete: pull the camera up to an overview of the whole route. */
  function showSummary() {
    const total = trip.reduce((s, p) => s + p.charge, 0);
    el.doneKm.textContent = (tripMeters / 1000).toFixed(1);
    el.donePot.textContent = String(trip.length);
    el.doneBill.textContent = rupees(total);
    el.dDone.hidden = false;
    el.dash.classList.remove("is-following");
    const path = liveMap.trail?.getPath();
    if (liveMap.g && path && path.getLength() > 1) {
      liveMap.follow = false;
      const b = new window.google.maps.LatLngBounds();
      path.forEach((ll) => b.extend(ll));
      liveMap.g.moveCamera({ tilt: 0, heading: 0 });
      liveMap.g.fitBounds(b, { top: 50, bottom: 40, left: 160, right: 40 });
      setTimeout(() => { if (liveMap.puckEl) liveMap.puckEl.style.transform = `rotate(${riderHeading}deg)`; el.dash.classList.remove("is-3d"); el.dash.style.setProperty("--tilt", "0deg"); }, 50);
    }
  }
  el.doneClose.addEventListener("click", () => { el.dDone.hidden = true; });

  /* Distant skyline with lit windows for the horizon. */
  (function buildSkyline() {
    if (!el.dSkyline) return;
    let x = 0, svg = "";
    let seed = 7; const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    while (x < 600) {
      const w = 14 + rnd() * 26, h = 12 + rnd() * 44;
      svg += `<rect x="${x.toFixed(1)}" y="${(60 - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="#04121a" stroke="rgba(0,229,255,.25)" stroke-width=".6"/>`;
      for (let wy = 60 - h + 4; wy < 58; wy += 6) for (let wx = x + 3; wx < x + w - 3; wx += 5) {
        if (rnd() > 0.72) svg += `<rect x="${wx.toFixed(1)}" y="${wy.toFixed(1)}" width="2" height="2" fill="${rnd() > 0.8 ? "#ff2bd6" : "#00e5ff"}" opacity=".85"/>`;
      }
      x += w + 2;
    }
    el.dSkyline.innerHTML = svg;
  })();

  /* Speed streaks along the left and right edges. */
  (function buildStreaks() {
    if (!el.dStreaks) return;
    let html = "";
    for (let i = 0; i < 14; i++) {
      const left = i % 2 ? 2 + Math.random() * 16 : 82 + Math.random() * 16;
      html += `<i style="left:${left.toFixed(1)}%;--d:${(0.45 + Math.random() * 0.5).toFixed(2)}s;--delay:${(-Math.random()).toFixed(2)}s"></i>`;
    }
    el.dStreaks.innerHTML = html;
  })();
  function mapTrailAdd(pos) {
    if (!liveMap.trail || !pos) return;
    const ll = new window.google.maps.LatLng(pos.lat, pos.lng);
    liveMap.trail.getPath().push(ll); liveMap.glow?.getPath().push(ll);
  }
  function mapPin(pos, severity) {
    if (!liveMap.g || !pos) return;
    const dot = document.createElement("div"); dot.className = `mb-pin ${severity}`;
    dot.style.setProperty("--pc", PIN_COLOR[severity]);
    const pin = new liveMap.Adv({ map: liveMap.g, position: pos, content: dot, zIndex: 5, title: `${SEVERITY[severity].label} pothole · ${rupees(GOVERNMENT_CHARGE[severity])}` });
    liveMap.pins.push(pin);
  }
  // Beacons for potholes ahead (already reported, or the demo's upcoming ones).
  let ghosts = [];
  function mapGhost(pos, severity) {
    if (!liveMap.g || !pos) return null;
    const dot = document.createElement("div"); dot.className = `mb-pin ghost ${severity}`;
    dot.style.setProperty("--pc", PIN_COLOR[severity]);
    const m = new liveMap.Adv({ map: liveMap.g, position: pos, content: dot, zIndex: 3, title: `${SEVERITY[severity].label} pothole reported here` });
    ghosts.push(m); return m;
  }
  function clearGhosts() { ghosts.forEach((g) => (g.map = null)); ghosts = []; }
  function mapReset() {
    clearGhosts();
    liveMap.trail?.setPath([]); liveMap.glow?.setPath([]); showAhead(null);
    liveMap.pins.forEach((p) => (p.map = null)); liveMap.pins = [];
    liveMap.follow = true; el.recenter.hidden = true; el.dDone.hidden = true;
  }
  el.recenter.addEventListener("click", () => {
    liveMap.follow = true; el.recenter.hidden = true;
    if (fix) mapMove({ lat: fix.lat, lng: fix.lng }, null);
  });
  initLiveMap();

  /* ---------- logging a pothole ---------- */
  function distanceM(a, b) {
    const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // A pothole is only saved with its place, so it can be found and repaired.
  // Without one, a tap asks the phone where it is and saves once it answers.
  let askingPlace = false, lastAsked = 0;
  function needPlace(severity, auto) {
    if (askingPlace || (auto && Date.now() - lastAsked < 20000)) return;
    lastAsked = Date.now();
    const notSaved = (why) => showToast(`This pothole was not saved. ${why}`, "warning", "Location needed");
    if (auto) return notSaved("Waiting for a GPS signal.");
    if (!("geolocation" in navigator)) return notSaved("This device cannot give its location.");
    askingPlace = true;
    showToast("Getting your location…", "info", "One moment");
    navigator.geolocation.getCurrentPosition(
      (pos) => { askingPlace = false; onPosition(pos); fix.at = Date.now(); logPothole(severity); },
      (err) => { askingPlace = false; notSaved(err.code === 1 ? "Allow location for this site, then tap again." : "There is no GPS signal yet. Try again in the open."); },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 12000 });
  }

  function logPothole(severity, { auto = false, peakValue = 0, camera = null } = {}) {
    if (!demoRunning && (!fix || (!driving && Date.now() - fix.at > 60000))) return needPlace(severity, auto);
    const s = SEVERITY[severity];
    const charge = GOVERNMENT_CHARGE[severity];
    const here = fix ? { lat: fix.lat, lng: fix.lng } : null;

    if (auto && here && trip.some((p) => p.pos && distanceM(p.pos, here) < SAME_SPOT_M)) return;

    if (here) mapPin(here, severity);
    const coordText = here ? `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}` : "Location pending (no GPS fix)";
    const how = camera
      ? `Spotted ahead by the phone camera's AI (${Math.round(camera.score * 100)}% sure, size estimated from the picture)`
      : auto
      ? `Automatically detected by the motion sensor (peak jolt ${peakValue.toFixed(1)} m/s²)`
      : "Marked by the citizen";
    const session = getSession();
    // A pothole that was claimed fixed (or closed) at this spot? Then this hit is
    // evidence against that fix instead of a brand-new report.
    const fixedMatch = !demoRunning && here && !camera
      ? recordDriveHit({ lat: here.lat, lng: here.lng, severity, joltPeak: auto ? Number(peakValue.toFixed(2)) : null, driveId: driveRunId, rider: session?.name || "" })
      : null;
    const report = demoRunning ? { id: `DEMO-${trip.length + 1}` } : fixedMatch ? fixedMatch.report : createReport({
      title: `${s.label} pothole · ${rupees(charge)} charged to government`,
      category: "Pothole",
      priority: s.priority,
      description: `${how} during a live drive in NIVARA Drive mode${speedKmh != null ? ` at about ${Math.round(speedKmh)} km/h` : ""}. Severity: ${s.label}. Amount charged to the government: ${rupees(charge)}.`,
      location: coordText,
      latitude: here?.lat ?? null,
      longitude: here?.lng ?? null,
      reporter: session?.name || "Anonymous",
      reporterEmail: session?.email || "",
      isPublic: true,
    });
    if (!demoRunning && !fixedMatch) updateReport(report.id, {
      severity,
      governmentCharge: charge,
      chargeCurrency: "INR",
      chargedTo: "Government · Roads & Civil Works",
      source: "drive-mode",
      detection: camera ? "camera" : auto ? "auto" : "manual",
      joltPeak: auto && !camera ? Number(peakValue.toFixed(2)) : null,
      ...(camera ? { images: [camera.photo] } : {}),
    });

    const entry = {
      id: report.id, severity, charge, auto, peak: peakValue, camera: camera ? camera.score : null, pos: here, demo: demoRunning,
      where: coordText, time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    };
    trip.unshift(entry);
    renderTrip();

    beep(s.tone);
    dashHit(severity, charge, here);
    try { navigator.vibrate?.(severity === "big" ? [120, 60, 120, 60, 120] : severity === "moderate" ? [120, 60, 120] : 120); } catch { /* no vibration */ }
    if (!camera) speak(potholeLine(severity)); // the camera has already said "pothole ahead"
    showToast(`${s.label} pothole ${demoRunning ? "(demo)" : "logged"} · ${rupees(charge)} charged to the government.`, severity === "big" ? "error" : "success", auto ? "Auto-detected" : "Pothole reported");
    if (fixedMatch) {
      showToast(fixedMatch.reopened
        ? `${fixedMatch.report.id} was marked fixed, but riders keep hitting it. It's reopened and escalated.`
        : `${fixedMatch.report.id} was marked fixed here. Your hit was sent as evidence (${fixedMatch.rides} ride so far).`,
        "warning", fixedMatch.reopened ? "Fix reopened" : "Fixed pothole still felt");
    }

    if (here && !demoRunning && !fixedMatch) {
      reverseLookup(here.lat, here.lng).then((address) => {
        const text = typeof address === "string" ? address : address?.formatted || address?.address || address?.display_name;
        if (!text) return;
        updateReport(report.id, { location: text });
        entry.where = text;
        renderTrip();
      }).catch(() => { /* keep coordinates */ });
    }
  }

  /* ---------- camera AI: potholes ahead ---------- */
  const camBox = $("camDetect");
  const KNOWN_NEAR_M = 20; // an open report this close is the same pothole
  let lastAhead = 0;
  const potholeCam = createPotholeCamera(
    { box: $("camPanel"), video: $("camVideo"), canvas: $("camCanvas"), status: $("camStatus") },
    { onPothole: cameraPothole, onStop: () => { camBox.checked = false; } }
  );
  function cameraPothole({ score, severity, distance, test, photo }) {
    if (Date.now() - lastAhead > 6000) { // one spoken warning, not one per pothole
      lastAhead = Date.now();
      beep(880);
      speak(AHEAD_LINE);
    }
    if (test || !driving) return; // trying it out: nothing is reported
    if (distance != null) {
      showAhead(distance, severity, null);
      setTimeout(() => showAhead(null), 2500);
    }
    if (!fix || (speedKmh != null && speedKmh < MIN_SPEED_KMH)) return; // no place to pin it, or not moving
    const known = readReports().some((r) => r.category === "Pothole" && r.status !== "Resolved" && Number.isFinite(r.latitude) &&
      distanceM(fix, { lat: r.latitude, lng: r.longitude }) < KNOWN_NEAR_M);
    if (!known) logPothole(severity, { auto: true, camera: { score, photo: photo() } });
  }
  camBox.addEventListener("change", async () => {
    if (!camBox.checked) return potholeCam.stop();
    clipFor(AHEAD_LINE);
    if (!(await potholeCam.startCamera())) camBox.checked = false;
  });
  const tryCamera = (what) => { camBox.checked = false; clipFor(AHEAD_LINE); potholeCam.startTest(what); };
  $("camSample").addEventListener("click", () => tryCamera("assets/video/pothole-sample.mp4"));
  $("camFile").addEventListener("change", (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) tryCamera(f); });

  el.sev.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sev]");
    if (btn) logPothole(btn.dataset.sev);
  });
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, select")) return;
    const k = { 1: "small", 2: "moderate", 3: "big" }[e.key];
    if (k) logPothole(k);
  });

  /* ---------- GPS ---------- */
  function bearingDeg(a, b) {
    const r = (d) => (d * Math.PI) / 180;
    const y = Math.sin(r(b.lng - a.lng)) * Math.cos(r(b.lat));
    const x = Math.cos(r(a.lat)) * Math.sin(r(b.lat)) - Math.sin(r(a.lat)) * Math.cos(r(b.lat)) * Math.cos(r(b.lng - a.lng));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }
  function onPosition(pos) {
    const { latitude: lat, longitude: lng, accuracy, speed } = pos.coords;
    const now = pos.timestamp || Date.now();
    if (speed != null && !Number.isNaN(speed)) {
      speedKmh = speed * 3.6;
    } else if (fix) {
      const dt = (now - fix.at) / 1000;
      if (dt > 0.5) speedKmh = (distanceM(fix, { lat, lng }) / dt) * 3.6;
    }
    const prev = fix;
    fix = { lat, lng, accuracy, at: now };
    if (driving) {
      const gpsHeading = pos.coords.heading;
      const moving = (speedKmh || 0) >= 5;
      const heading = !moving ? null
        : gpsHeading != null && !Number.isNaN(gpsHeading) ? gpsHeading
        : prev && distanceM(prev, fix) > 5 ? bearingDeg(prev, fix) : null;
      if (prev && accuracy < 60) { const step = distanceM(prev, fix); if (step > 2 && step < 500) { tripMeters += step; dashDist(); } }
      mapTrailAdd(fix); mapMove({ lat, lng }, heading);
      updateAheadFromGps({ lat, lng }, heading);
    }
    el.gps.textContent = `±${Math.round(accuracy)} m`;
    el.speed.textContent = speedKmh != null ? `${Math.round(speedKmh)} km/h` : "—";
    if (driving) dashSpeed(speedKmh);
  }
  function onPositionError(err) {
    if (err.code !== 1 && fix) return; // brief GPS gap — keep the last fix
    el.gps.textContent = "Off";
    el.hint.textContent = err.code === 1
      ? "Location is blocked. Allow location for this site so potholes are pinned on the map."
      : "Waiting for a GPS signal…";
  }

  /* ---------- motion sensor ---------- */
  function onMotion(e) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null) return;
    // Low-pass to track gravity, subtract it to get the road jolt.
    if (!gravity) gravity = { x: a.x, y: a.y, z: a.z };
    const k = 0.9;
    gravity = { x: k * gravity.x + (1 - k) * a.x, y: k * gravity.y + (1 - k) * a.y, z: k * gravity.z + (1 - k) * a.z };
    const jolt = Math.hypot(a.x - gravity.x, a.y - gravity.y, a.z - gravity.z);

    el.meter.style.width = `${Math.min(100, (jolt / 14) * 100)}%`;
    el.meter.style.background = jolt >= JOLT.big ? SEVERITY.big.color : jolt >= JOLT.moderate ? SEVERITY.moderate.color : jolt >= JOLT.small ? SEVERITY.small.color : "var(--primary)";
    el.jolt.textContent = `${jolt.toFixed(1)} m/s²`;
    if (driving) dashJolt(jolt);

    if (!driving || !el.auto.checked) return;
    if (Date.now() - lastAuto < COOLDOWN_MS) return;
    if (speedKmh != null && speedKmh < MIN_SPEED_KMH) return;
    if (jolt < JOLT.small && !peakTimer) return;

    peak = Math.max(peak, jolt);
    if (!peakTimer) {
      peakTimer = setTimeout(() => {
        const severity = classifyJolt(peak);
        if (severity) { lastAuto = Date.now(); logPothole(severity, { auto: true, peakValue: peak }); }
        peak = 0; peakTimer = null;
      }, PEAK_WINDOW_MS);
    }
  }

  async function enableMotion() {
    if (typeof DeviceMotionEvent === "undefined") return false;
    if (typeof DeviceMotionEvent.requestPermission === "function") {
      // iPhone / iPad ask the user; only an explicit "denied" turns it off.
      try {
        const answer = await DeviceMotionEvent.requestPermission();
        if (answer === "denied") return false;
      } catch { /* not supported here — listen anyway */ }
    }
    window.addEventListener("devicemotion", onMotion);
    return true;
  }

  /* ---------- start / stop ---------- */
  el.start.addEventListener("click", async () => {
    if (demoRunning) stopDemo();
    driving = true;
    driveRunId = "DRV-" + Date.now().toString(36).toUpperCase();
    trip = [];
    fix = null;
    renderTrip();
    mapReset();
    el.demo.hidden = true;
    el.mapNote.textContent = "Following your GPS position…";
    tripMeters = 0; dashDist(); dashSpeed(0); dashStatus("drive");
    loadKnownPotholes(); dashBoot(); camStart();
    knownPotholes.slice(0, 150).forEach((p) => mapGhost({ lat: p.lat, lng: p.lng }, p.sev));
    el.start.hidden = true; el.stop.hidden = false;
    setStatus("Driving — watching the road", "Live", "badge-success");
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch { /* ignore */ }

    if ("geolocation" in navigator) {
      watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
    } else {
      el.gps.textContent = "Unavailable";
    }

    const motionOk = await enableMotion();
    el.hint.textContent = motionOk
      ? "Automatic detection is on. Potholes are logged when the car hits one above walking speed."
      : "This device has no motion sensor access, so use the Small / Moderate / Big buttons.";
    if (!motionOk) { el.auto.checked = false; el.jolt.textContent = "n/a"; }

    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* screen may sleep */ }
    speak(START_LINE);
  });

  el.stop.addEventListener("click", () => {
    driving = false;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    window.removeEventListener("devicemotion", onMotion);
    try { wakeLock?.release(); } catch { /* ignore */ }
    wakeLock = null;
    el.start.hidden = false; el.stop.hidden = true; el.demo.hidden = false;
    el.meter.style.width = "0%";
    el.recenter.hidden = true;
    el.mapNote.textContent = trip.length ? "Your route and the potholes from this drive." : "Your route from this drive.";
    dashStatus("ended"); dashSpeed(0); dashJolt(0); showAhead(null); speedKmh = 0;
    if (trip.length || tripMeters > 50) showSummary();
    const total = trip.reduce((s, p) => s + p.charge, 0);
    setStatus("Drive ended", "Idle", "badge-muted");
    el.hint.textContent = trip.length
      ? `${trip.length} pothole${trip.length === 1 ? "" : "s"} reported · ${rupees(total)} charged to the government. They are on the map and in My reports.`
      : "No potholes logged on this drive.";
    if (trip.length) showToast(`${trip.length} pothole report${trip.length === 1 ? "" : "s"} · ${rupees(total)} charged to the government.`, "success", "Drive summary");
  });

  /* ---------- demo ride (simulated, nothing is reported) ---------- */
  // Plays a ride through central Bengaluru in the same map, so Drive mode can be
  // shown on a laptop that is not moving. Demo potholes are not saved.
  let demoRunning = false, demoRoute = null, demoRaf = 0;
  // Cubbon Park (Kasturba Rd) → MG Road → Richmond Rd → Koramangala.
  const DEMO_START = { lat: 12.9745, lng: 77.5960 }, DEMO_END = { lat: 12.9352, lng: 77.6245 };
  const DEMO_POTHOLES = [[0.1, "small", 5.4], [0.22, "moderate", 8.3], [0.37, "big", 12.6], [0.5, "small", 5.1], [0.63, "moderate", 8.9], [0.78, "big", 11.8], [0.9, "small", 4.9]];
  async function loadDemoRoute() {
    if (demoRoute) return demoRoute;
    let pts = [DEMO_START, DEMO_END];
    const lastKm = (all) => { // keep at most the first ~6 km of the ride
      let acc = 0, i = 1;
      for (; i < all.length && acc < 6000; i++) acc += distanceM(all[i - 1], all[i]);
      return all.slice(0, i);
    };
    // 1) Google's own two-wheeler route, so the ride sits exactly on Google's roads.
    try {
      const maps = await loadGoogleMaps();
      const { Route } = await maps.importLibrary("routes");
      const { routes } = await Route.computeRoutes({ origin: DEMO_START, destination: DEMO_END, travelMode: "TWO_WHEELER", fields: ["path"] });
      const g = (routes?.[0]?.path || []).map((p) => ({ lat: typeof p.lat === "function" ? p.lat() : p.lat, lng: typeof p.lng === "function" ? p.lng() : p.lng }));
      if (g.length > 5) pts = lastKm(g);
    } catch { /* fall back to OpenStreetMap routing below */ }
    if (pts.length <= 2) try {
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${DEMO_START.lng},${DEMO_START.lat};${DEMO_END.lng},${DEMO_END.lat}?overview=full&geometries=geojson`);
      const j = await r.json();
      const all = j.routes[0].geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
      pts = lastKm(all);
    } catch { /* straight line fallback */ }
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distanceM(pts[i - 1], pts[i]));
    demoRoute = { pts, cum, total: cum[cum.length - 1] };
    return demoRoute;
  }
  function demoAt(d) {
    const { pts, cum, total } = demoRoute; d = Math.max(0, Math.min(total, d));
    let i = cum.findIndex((c) => c >= d); if (i <= 0) i = 1;
    const t = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
    return { lat: pts[i - 1].lat + (pts[i].lat - pts[i - 1].lat) * t, lng: pts[i - 1].lng + (pts[i].lng - pts[i - 1].lng) * t };
  }
  async function startDemo() {
    el.demo.disabled = true; el.mapNote.textContent = "Loading the demo route…";
    await loadDemoRoute();
    el.demo.disabled = false;
    demoRunning = true; trip = []; renderTrip(); mapReset();
    el.demo.textContent = "■ Stop demo"; el.start.disabled = true;
    setStatus("Demo ride — Bengaluru city", "Demo", "badge-success");
    el.mapNote.textContent = "Demo ride · fast-forward ×12 · simulated, nothing is reported";
    tripMeters = 0; dashDist(); dashStatus("demo"); dashBoot(); warned = new Set(); camStart();
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch { /* ignore */ }
    // 40 km/h shown on the dashboard, played 12× faster so the city map visibly flows past.
    const SPEED = 40, SCALE = 12, potholes = DEMO_POTHOLES.map(([f, sev, peak]) => ({ d: f * demoRoute.total, sev, peak, done: false }));
    potholes.forEach((p) => { p.ghost = mapGhost(demoAt(p.d), p.sev); });
    let d = 0, last = 0, lastTrail = -99, roadNoise = 1.5;
    const step = (t) => {
      if (!demoRunning) return;
      const dt = last ? Math.min(1, (t - last) / 1000) : 0; last = t; // real elapsed time, so slow frames don't slow the ride
      d += (SPEED / 3.6) * SCALE * dt;
      const pos = demoAt(d), heading = bearingDeg(pos, demoAt(d + 60));
      speedKmh = SPEED + Math.sin(t / 900) * 4;
      fix = { lat: pos.lat, lng: pos.lng, accuracy: 5, at: Date.now() };
      el.speed.textContent = `${Math.round(speedKmh)} km/h`; el.gps.textContent = "±5 m";
      dashSpeed(speedKmh); tripMeters = Math.min(d, demoRoute.total); dashDist();
      if (d - lastTrail > 8) { mapTrailAdd(pos); lastTrail = d; }
      mapMove(pos, heading);
      roadNoise += ((1 + Math.random() * 1.5) - roadNoise) * 0.05; // gentle, not flickering
      let jolt = roadNoise;
      for (const p of potholes) {
        if (!p.done && d >= p.d) { p.done = true; jolt = p.peak; if (p.ghost) p.ghost.map = null; logPothole(p.sev, { auto: true, peakValue: p.peak }); }
      }
      const next = potholes.find((p) => !p.done);
      next && next.d - d < 400 ? showAhead(next.d - d, next.sev, `demo-${next.d}`) : showAhead(null);
      el.jolt.textContent = `${jolt.toFixed(1)} m/s²`;
      dashJolt(jolt);
      el.meter.style.width = `${Math.min(100, (jolt / 14) * 100)}%`;
      el.meter.style.background = jolt >= JOLT.big ? SEVERITY.big.color : jolt >= JOLT.moderate ? SEVERITY.moderate.color : jolt >= JOLT.small ? SEVERITY.small.color : "var(--primary)";
      if (d >= demoRoute.total) {
        const total = trip.reduce((s, p) => s + p.charge, 0);
        stopDemo();
        showSummary();
        el.hint.textContent = `Demo finished · ${trip.length} potholes · ${rupees(total)} would be charged to the government.`;
        return;
      }
      demoRaf = requestAnimationFrame(step);
    };
    demoRaf = requestAnimationFrame(step);
  }
  function stopDemo() {
    demoRunning = false; cancelAnimationFrame(demoRaf);
    el.demo.textContent = "▶ Demo ride"; el.start.disabled = false;
    el.meter.style.width = "0%"; el.recenter.hidden = true;
    setStatus("Ready to start", "Idle", "badge-muted");
    el.mapNote.textContent = "Demo ride · simulated, nothing is reported";
    dashStatus("idle"); dashSpeed(0); dashJolt(0); showAhead(null);
    speedKmh = null; fix = null;
  }
  el.demo.addEventListener("click", () => (demoRunning ? stopDemo() : startDemo()));

  // Re-acquire the wake lock when the page comes back to the front.
  document.addEventListener("visibilitychange", async () => {
    if (driving && document.visibilityState === "visible" && !wakeLock) {
      try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* ignore */ }
    }
  });

  renderTrip();
}
