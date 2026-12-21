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
import { createReport, updateReport } from "./store.js?v=20261020d";
import { getSession } from "./auth.js?v=20261020d";
import { reverseLookup } from "./maps.js?v=20261020d";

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
  };

  /* ---------- static UI ---------- */
  el.sev.innerHTML = ORDER.map((k, i) => {
    const s = SEVERITY[k];
    return `<button type="button" class="sev-btn" data-sev="${k}" style="--sev:${s.color}">
      <span class="sev-btn__key">${i + 1}</span>
      <span class="sev-btn__label">${s.label}</span>
      <span class="sev-btn__amt">${rupees(GOVERNMENT_CHARGE[k])}</span>
    </button>`;
  }).join("");
  el.rates.innerHTML = ORDER.map((k) => {
    const s = SEVERITY[k];
    return `<div class="rate" style="--sev:${s.color}"><b>${s.label}</b><span>${rupees(GOVERNMENT_CHARGE[k])}</span><small>${s.hint} · ${s.priority} priority</small></div>`;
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

  function renderTrip() {
    const total = trip.reduce((sum, p) => sum + p.charge, 0);
    el.total.textContent = rupees(total);
    el.counts.innerHTML = ORDER.map((k) => {
      const n = trip.filter((p) => p.severity === k).length;
      return `<span class="chip" style="--sev:${SEVERITY[k].color}"><i class="sev-dot"></i>${SEVERITY[k].label}<span class="count">${n}</span></span>`;
    }).join("");
    el.log.innerHTML = trip.length
      ? trip.map((p) => `<li style="--sev:${SEVERITY[p.severity].color}">
          <i class="sev-dot"></i>
          <div><b>${SEVERITY[p.severity].label} pothole</b> · ${escapeHtml(p.id)}
            <small>${escapeHtml(p.time)} · ${p.auto ? `auto-detected (${p.peak.toFixed(1)} m/s²)` : "marked by you"} · ${escapeHtml(p.where)}</small></div>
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
  function speak(text) {
    try {
      if (!("speechSynthesis" in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-IN"; u.rate = 1.05;
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } catch { /* speech not available */ }
  }

  /* ---------- logging a pothole ---------- */
  function distanceM(a, b) {
    const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function logPothole(severity, { auto = false, peakValue = 0 } = {}) {
    const s = SEVERITY[severity];
    const charge = GOVERNMENT_CHARGE[severity];
    const here = fix ? { lat: fix.lat, lng: fix.lng } : null;

    if (auto && here && trip.some((p) => p.pos && distanceM(p.pos, here) < SAME_SPOT_M)) return;

    const session = getSession();
    const coordText = here ? `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}` : "Location pending (no GPS fix)";
    const how = auto
      ? `Automatically detected by the motion sensor (peak jolt ${peakValue.toFixed(1)} m/s²)`
      : "Marked by the citizen";
    const report = createReport({
      title: `${s.label} pothole · ${rupees(charge)} charged to government`,
      category: "Pothole",
      priority: s.priority,
      description: `${how} during a live drive in NIVARA Drive mode${speedKmh != null ? ` at about ${Math.round(speedKmh)} km/h` : ""}. Severity: ${s.label}. Amount charged to the government: ${rupees(charge)}.`,
      location: coordText,
      latitude: here?.lat ?? null,
      longitude: here?.lng ?? null,
      reporter: session?.name || "Anonymous",
      isPublic: true,
    });
    updateReport(report.id, {
      severity,
      governmentCharge: charge,
      chargeCurrency: "INR",
      chargedTo: "Government · Roads & Civil Works",
      source: "drive-mode",
      detection: auto ? "auto" : "manual",
      joltPeak: auto ? Number(peakValue.toFixed(2)) : null,
    });

    const entry = {
      id: report.id, severity, charge, auto, peak: peakValue, pos: here,
      where: coordText, time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    };
    trip.unshift(entry);
    renderTrip();

    beep(s.tone);
    try { navigator.vibrate?.(severity === "big" ? [120, 60, 120, 60, 120] : severity === "moderate" ? [120, 60, 120] : 120); } catch { /* no vibration */ }
    speak(`${s.label} pothole. ${charge} rupees charged to the government.`);
    showToast(`${s.label} pothole logged · ${rupees(charge)} charged to the government.`, severity === "big" ? "error" : "success", auto ? "Auto-detected" : "Pothole reported");

    if (here) {
      reverseLookup(here.lat, here.lng).then((address) => {
        const text = typeof address === "string" ? address : address?.formatted || address?.address || address?.display_name;
        if (!text) return;
        updateReport(report.id, { location: text });
        entry.where = text;
        renderTrip();
      }).catch(() => { /* keep coordinates */ });
    }
  }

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
  function onPosition(pos) {
    const { latitude: lat, longitude: lng, accuracy, speed } = pos.coords;
    const now = pos.timestamp || Date.now();
    if (speed != null && !Number.isNaN(speed)) {
      speedKmh = speed * 3.6;
    } else if (fix) {
      const dt = (now - fix.at) / 1000;
      if (dt > 0.5) speedKmh = (distanceM(fix, { lat, lng }) / dt) * 3.6;
    }
    fix = { lat, lng, accuracy, at: now };
    el.gps.textContent = `±${Math.round(accuracy)} m`;
    el.speed.textContent = speedKmh != null ? `${Math.round(speedKmh)} km/h` : "—";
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
    driving = true;
    trip = [];
    renderTrip();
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
    speak("Drive mode started. Watching for potholes.");
  });

  el.stop.addEventListener("click", () => {
    driving = false;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    window.removeEventListener("devicemotion", onMotion);
    try { wakeLock?.release(); } catch { /* ignore */ }
    wakeLock = null;
    el.start.hidden = false; el.stop.hidden = true;
    el.meter.style.width = "0%";
    const total = trip.reduce((s, p) => s + p.charge, 0);
    setStatus("Drive ended", "Idle", "badge-muted");
    el.hint.textContent = trip.length
      ? `${trip.length} pothole${trip.length === 1 ? "" : "s"} reported · ${rupees(total)} charged to the government. They are on the map and in My reports.`
      : "No potholes logged on this drive.";
    if (trip.length) showToast(`${trip.length} pothole report${trip.length === 1 ? "" : "s"} · ${rupees(total)} charged to the government.`, "success", "Drive summary");
  });

  // Re-acquire the wake lock when the page comes back to the front.
  document.addEventListener("visibilitychange", async () => {
    if (driving && document.visibilityState === "visible" && !wakeLock) {
      try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* ignore */ }
    }
  });

  renderTrip();
}
