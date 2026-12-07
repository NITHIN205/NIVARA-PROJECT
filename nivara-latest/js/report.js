import { initBackground } from "./background.js?v=20261020d";
import { mountNav, initPageChrome, initReveals, showToast, escapeHtml, formatDate } from "./ui.js?v=20261020d";
import {
  CATEGORIES, PRIORITIES, STATUSES,
  createReport, updateReport, readReports, seedDemoReports, DEMO_REPORTS,
} from "./store.js?v=20261020d";
import { getSession } from "./auth.js?v=20261020d";
import {
  loadGoogleMaps, getMapId, attachAddressAutocomplete,
  lookupAddress, reverseLookup, addressLookupAvailable,
  googleMapsRejected, onMapsRejected,
} from "./maps.js?v=20261020d";
import { createOsmPicker } from "./osm-map.js?v=20261020d";
import {
  computeImageHashes, checkDuplicateReport, registerReportHashes,
} from "./api/duplicate-api.js?v=20261101c";
import { findLocalDuplicate } from "./api/duplicate-local.js?v=20261101c";

initBackground();
mountNav("report");
initPageChrome();
initReveals();
try {
  seedDemoReports(DEMO_REPORTS);
} catch (err) {
  console.warn("NIVARA: could not seed demo reports.", err);
}

const params = new URLSearchParams(location.search);
const LOGIN_URL = "login.html?next=report.html&msg=report";

const STATUS_BADGE = { Reported: "badge-warning", Acknowledged: "badge", "In Progress": "badge-success", Resolved: "badge-success" };
const ACTION_LABEL = {
  assign: "Officer assigned",
  start: "Repair initiated",
  resolve: "Marked resolved",
  status: "Status changed",
  note: "Update note",
  reopen: "Reopened for inspection",
};

/* =========================================================
   1 · Status lookup — public, no sign-in required.
   Visitors enter a reference number and see the current
   status, the progress timeline, and the authority's
   action history for that report.
   ========================================================= */

const trackForm = document.getElementById("trackForm");
const trackIdInput = document.getElementById("trackId");
const trackResult = document.getElementById("trackResult");

function actorName(by) {
  if (!by) return "System";
  return by.employeeId ? `${by.name} (${by.employeeId})` : by.name || "System";
}

function clip(text, max = 90) {
  const value = String(text || "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function timelineHtml(report) {
  const done = STATUSES.indexOf(report.status);
  return `<div class="timeline-track">${STATUSES.map((status, i) => {
    const update = (report.updates || []).find((u) => u.status === status);
    const when = update ? `${formatDate(update.at)}${update.note ? ` · ${clip(update.note)}` : ""}` : (i <= done ? "Completed" : "Pending");
    return `<div class="timeline-step${i <= done ? " is-done" : ""}">
      <div class="timeline-step__marker"><span class="timeline-step__dot"></span></div>
      <div class="timeline-step__body"><b>${status}</b><small>${escapeHtml(when)}</small></div>
    </div>`;
  }).join("")}</div>`;
}

function actionHistoryHtml(report) {
  const log = [...(report.workLog || [])].reverse();
  if (!log.length) {
    return `<span class="form-hint">No authority actions recorded yet — the report is queued for triage.</span>`;
  }
  return `<ul class="action-log">${log.map((entry) => `
    <li>
      <b>${escapeHtml(ACTION_LABEL[entry.action] || "Authority action")}</b>
      <small>${escapeHtml(actorName(entry.by))} · ${formatDate(entry.at)}</small>
      ${entry.note ? `<p>${escapeHtml(entry.note)}</p>` : ""}
    </li>`).join("")}</ul>`;
}

function renderLookup(report) {
  trackResult.innerHTML = `
    <article class="track-report">
      <div class="track-report__head">
        <div>
          <h3>${escapeHtml(report.title)}</h3>
          <div class="track-report__meta">${escapeHtml(report.id)} · ${escapeHtml(report.category)} · ${escapeHtml(report.department)} · ${escapeHtml(report.ward)}</div>
        </div>
        <span class="badge ${STATUS_BADGE[report.status] || "badge-muted"}"><span class="badge-dot"></span>${escapeHtml(report.status)}</span>
      </div>
      <p class="track-report__desc">${escapeHtml(report.description)}</p>
      <div class="track-report__meta">📍 ${escapeHtml(report.location)} · SLA ${report.slaHours}h · priority ${escapeHtml(report.priority)} · reported ${formatDate(report.reportedAt)}${report.officer ? ` · officer ${escapeHtml(report.officer.name)} (${escapeHtml(report.officer.employeeId)})` : ""}</div>
      <div class="track-section"><h4>Progress timeline</h4>${timelineHtml(report)}</div>
      <div class="track-section"><h4>Authority action history</h4>${actionHistoryHtml(report)}</div>
    </article>`;
}

function lookup(rawId) {
  const query = String(rawId || "").trim();
  if (!query) {
    trackResult.innerHTML = `<div class="empty-state">Enter a reference number such as NVR-1000.</div>`;
    return null;
  }
  const report = readReports().find((r) => String(r.id).toLowerCase() === query.toLowerCase());
  if (!report) {
    trackResult.innerHTML = `<div class="empty-state">No report found for “${escapeHtml(query)}” on this device. Check the reference number and try again.</div>`;
    return null;
  }
  renderLookup(report);
  return report;
}

trackForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const found = lookup(trackIdInput.value);
  if (found) trackResult.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

/* --------------------------------------------------- duplicate report modal
   Shown when the backend detects the same image has already been reported at
   this location. Reuses the site's existing modal classes — no styling
   changes. The new report is NOT saved. */

const duplicateModal = document.getElementById("duplicateModal");
const duplicateModalReport = document.getElementById("duplicateModalReport");

function showDuplicateModal(reportId) {
  if (!duplicateModal) return;
  if (duplicateModalReport) {
    duplicateModalReport.textContent = reportId ? `Existing report: ${reportId}` : "";
  }
  duplicateModal.hidden = false;
  requestAnimationFrame(() => duplicateModal.classList.add("is-open"));
  speakDuplicateNotice(reportId);
}

/* Spoken notice for duplicate reports — same natural Indian-English voice as
   the NIVARA Guide chatbot (server endpoint /api/tts, Sarvam "Bulbul" with an
   OpenAI backup). If that endpoint is unavailable it falls back to the
   browser's own voice, picked the same way the chatbot picks it. The
   reference number is read character by character ("N V R, A B 1 2 C") so
   random IDs are not pronounced as words. Never blocks the popup. */
let duplicateAudio = null;
let duplicateSpeechRun = 0;

function stopDuplicateNotice() {
  duplicateSpeechRun++;
  if (duplicateAudio) {
    try { duplicateAudio.pause(); } catch { /* ignore */ }
    duplicateAudio = null;
  }
  try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
}

function pickBrowserVoice() {
  const voices = window.speechSynthesis?.getVoices() || [];
  const isIN = (v) => /^en[-_]IN$/i.test(v.lang) || /india/i.test(v.name);
  const PREFERRED = [
    /Neerja/i, /Prabhat/i,
    /(Isha|Veena|Rishi).*(Premium|Enhanced)/i,
    /Google.*(India|IN)/i,
    /Isha/i, /Veena/i, /Rishi/i, /Heera/i, /Ravi/i,
  ];
  const indian = voices.filter(isIN);
  return PREFERRED.map((re) => indian.find((v) => re.test(v.name))).find(Boolean)
    || indian.find((v) => /natural|online|premium|enhanced/i.test(v.name))
    || indian[0]
    || voices.find((v) => /^hi[-_]IN$/i.test(v.lang) && /google|natural|online/i.test(v.name))
    || null;
}

function speakDuplicateBrowser(text) {
  const synth = window.speechSynthesis;
  if (!synth || !window.SpeechSynthesisUtterance) return;
  const u = new SpeechSynthesisUtterance(text);
  const voice = pickBrowserVoice();
  if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = "en-IN";
  u.rate = 0.85;
  synth.speak(u);
}

/* Instant start: the two fixed sentences are generated once on page load
   (GET /api/tts is cached at Vercel's edge, so this is fast and free after
   the first time) and kept ready in memory. When a duplicate is found the
   first sentence plays immediately while the reference-number sentence is
   generated in the background, then the closing sentence plays. */
const DUP_LINE_1 = "This issue has already been reported.";
const DUP_LINE_3 = "Please try reporting a new issue.";
const dupClipCache = new Map(); // text -> Promise<Blob>

function fetchDupClip(text, cacheable) {
  if (cacheable && dupClipCache.has(text)) return dupClipCache.get(text);
  const req = (cacheable
    ? fetch("/api/tts?text=" + encodeURIComponent(text))
    : fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      })
  ).then((r) => {
    const type = r.headers.get("content-type") || "";
    if (!r.ok || !/audio/.test(type)) throw new Error("tts " + r.status);
    return r.blob();
  });
  if (cacheable) {
    dupClipCache.set(text, req);
    req.catch(() => dupClipCache.delete(text)); // retry next time
  }
  req.catch(() => {}); // avoid unhandled rejections
  return req;
}

function preloadDuplicateVoice() {
  fetchDupClip(DUP_LINE_1, true);
  fetchDupClip(DUP_LINE_3, true);
}
if (document.readyState === "complete") setTimeout(preloadDuplicateVoice, 300);
else window.addEventListener("load", () => setTimeout(preloadDuplicateVoice, 300), { once: true });

function playDupBlob(blob, myRun) {
  return new Promise((resolve, reject) => {
    if (myRun !== duplicateSpeechRun) return resolve();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    duplicateAudio = audio;
    const done = (ok) => {
      URL.revokeObjectURL(url);
      if (duplicateAudio === audio) duplicateAudio = null;
      ok ? resolve() : reject(new Error("play"));
    };
    audio.onended = () => done(true);
    audio.onerror = () => done(false);
    audio.play().catch(() => done(false));
  });
}

async function speakDuplicateNotice(reportId) {
  stopDuplicateNotice();
  const myRun = duplicateSpeechRun;
  const spokenId = reportId
    ? String(reportId).split("-").map((part) => part.split("").join(" ")).join(", ")
    : "";
  const line2 = spokenId ? `Its reference number is ${spokenId}.` : "";
  const lines = [DUP_LINE_1, line2, DUP_LINE_3].filter(Boolean);
  // Start all three at once: lines 1 and 3 are normally ready already.
  const clips = [
    fetchDupClip(DUP_LINE_1, true),
    line2 ? fetchDupClip(line2, false) : null,
    fetchDupClip(DUP_LINE_3, true),
  ].filter(Boolean);
  for (let i = 0; i < clips.length; i++) {
    if (myRun !== duplicateSpeechRun) return; // popup closed meanwhile
    try {
      await playDupBlob(await clips[i], myRun);
    } catch {
      if (myRun !== duplicateSpeechRun) return;
      try { speakDuplicateBrowser(lines.slice(i).join(" ")); } catch { /* speech is optional */ }
      return;
    }
  }
}

function hideDuplicateModal() {
  if (!duplicateModal) return;
  stopDuplicateNotice();
  duplicateModal.classList.remove("is-open");
  setTimeout(() => (duplicateModal.hidden = true), 300);
}

document.getElementById("duplicateModalClose")?.addEventListener("click", hideDuplicateModal);
duplicateModal?.addEventListener("click", (e) => { if (e.target === duplicateModal) hideDuplicateModal(); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && duplicateModal?.classList.contains("is-open")) hideDuplicateModal();
});

/* =========================================================
   2 · Create a new complaint — sign-in required.
   The photo-upload form stays hidden (no flash, no options)
   until an authenticated citizen opens it explicitly.
   ========================================================= */

const composePanel = document.getElementById("composePanel");
const startComplaintBtn = document.getElementById("startComplaint");
const closeComposeBtn = document.getElementById("closeCompose");
let composeReady = false;

function revealCompose({ scroll = true } = {}) {
  composePanel.hidden = false;
  if (!composeReady) { composeReady = true; initCompose(); }
  if (scroll) composePanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

function hideCompose() {
  composePanel.hidden = true;
  document.querySelector(".hub-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

startComplaintBtn.addEventListener("click", () => {
  if (!getSession()) { location.href = LOGIN_URL; return; }
  history.replaceState(null, "", "report.html?compose=1");
  revealCompose();
});

closeComposeBtn.addEventListener("click", () => {
  history.replaceState(null, "", "report.html");
  hideCompose();
});

// Deep link ?compose=1 (used after signing in): still verify the session,
// so the form is never reachable without authentication.
if (params.get("compose") === "1") {
  if (!getSession()) {
    location.replace(LOGIN_URL);
  } else {
    revealCompose({ scroll: false });
  }
}

/* ---------------- complaint form wiring ---------------- */

function initCompose() {
  const form = document.getElementById("reportForm");
  const categorySel = document.getElementById("category");
  const prioritySel = document.getElementById("priority");
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("reportImages");
  const imageGrid = document.getElementById("imageGrid");
  const locationInput = document.getElementById("location");
  const hint = document.getElementById("locationHint");
  const errorEl = document.getElementById("formError");
  const resultEl = document.getElementById("reportResult");
  const submitBtn = document.getElementById("submitReport");

  const MAX_IMAGES = 4;
  let images = []; // { dataUrl, name }
  // Google's Map (provider "google") or the OpenStreetMap adapter
  // ("openstreetmap") — the form only ever talks to window.__pickerMap /
  // window.__pickerDrop, so both providers are interchangeable.
  let picker = null;
  const MAP_CENTER = { lat: 12.9716, lng: 77.5946 };

  categorySel.innerHTML = `<option value="">Choose category</option>` + CATEGORIES.map((c) => `<option>${c}</option>`).join("");
  prioritySel.innerHTML = PRIORITIES.map((p, i) => `<option${i === 1 ? " selected" : ""}>${p}</option>`).join("");

  /* ---------------- images ---------------- */
  function renderImages() {
    imageGrid.innerHTML = images
      .map((img, i) => `
        <div class="image-thumb">
          <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
          <button type="button" data-remove="${i}" aria-label="Remove image">×</button>
        </div>`)
      .join("");
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const max = 1000;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.7));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith("image/"));
    for (const file of files) {
      if (images.length >= MAX_IMAGES) { showToast(`Up to ${MAX_IMAGES} images allowed.`, "warning"); break; }
      if (file.size > 10 * 1024 * 1024) { showToast(`${file.name} is over 10 MB.`, "warning"); continue; }
      try {
        const dataUrl = await compressImage(file);
        images.push({ dataUrl, name: file.name });
      } catch { showToast(`Could not read ${file.name}.`, "error"); }
    }
    renderImages();
  }

  fileInput?.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });
  imageGrid?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove]");
    if (!btn) return;
    images.splice(Number(btn.dataset.remove), 1);
    renderImages();
  });
  ["dragover", "dragenter"].forEach((ev) => dropzone?.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add("is-dragover"); }));
  ["dragleave", "dragend"].forEach((ev) => dropzone?.addEventListener(ev, () => dropzone.classList.remove("is-dragover")));
  dropzone?.addEventListener("drop", (e) => { e.preventDefault(); dropzone.classList.remove("is-dragover"); addFiles(e.dataTransfer.files); });

  /* ---------------- maps: autocomplete + picker ---------------- */

  // Writes the chosen coordinates into the form; every path (pin click,
  // drag, suggestion, "Use my location", map search) funnels through here.
  function setCoords(latitude, longitude) {
    form.latitude.value = Number(latitude).toFixed(6);
    form.longitude.value = Number(longitude).toFixed(6);
  }

  function adoptPicker(provider, mapLike, move) {
    picker = { provider, reset: () => { move(MAP_CENTER.lat, MAP_CENTER.lng); mapLike.panTo(MAP_CENTER); mapLike.setZoom?.(13); } };
    window.__pickerMap = mapLike;
    window.__pickerDrop = move;
  }

  async function startGooglePicker() {
    const maps = await loadGoogleMaps();
    if (googleMapsRejected()) throw new Error("Google Maps rejected this API key.");
    const { Map } = await maps.importLibrary("maps");
    const { AdvancedMarkerElement } = await maps.importLibrary("marker");
    const host = document.getElementById("mapPicker");
    host.innerHTML = "";
    const googleMap = new Map(host, {
      center: MAP_CENTER,
      zoom: 13,
      mapId: getMapId(),
      disableDefaultUI: false,
      zoomControl: true,
      clickableIcons: true,
      streetViewControl: false,
      mapTypeControl: false,
      fullscreenControl: false,
    });
    const marker = new AdvancedMarkerElement({ map: googleMap, position: MAP_CENTER, gmpDraggable: true });
    googleMap.addListener("click", (e) => setCoords(e.latLng.lat(), e.latLng.lng()));
    marker.addListener("dragend", () => {
      const position = marker.position;
      if (position && Number.isFinite(Number(position.lat))) setCoords(Number(position.lat), Number(position.lng));
    });
    const move = (latitude, longitude) => {
      marker.position = { lat: Number(latitude), lng: Number(longitude) };
      setCoords(latitude, longitude);
    };
    adoptPicker("google", googleMap, move);
  }

  async function startOsmPicker() {
    const adapter = await createOsmPicker(document.getElementById("mapPicker"), {
      center: MAP_CENTER,
      zoom: 13,
      onPick: (latitude, longitude) => setCoords(latitude, longitude),
    });
    const move = (latitude, longitude) => { adapter.setMarker(latitude, longitude); setCoords(latitude, longitude); };
    adoptPicker("openstreetmap", adapter, move);
  }

  async function swapToOsmPicker(reason) {
    if (picker?.provider === "openstreetmap") return;
    if (reason) console.warn("NIVARA: Google map picker unavailable — using OpenStreetMap.", reason);
    try {
      picker = null;
      window.__pickerMap = null;
      window.__pickerDrop = null;
      await startOsmPicker();
    } catch (err) {
      hint.textContent = "Map could not load — addresses are saved as text.";
      document.getElementById("mapPicker").innerHTML =
        `<div class="map-placeholder"><div class="map-placeholder__icon" aria-hidden="true">⌖</div><strong>Map unavailable</strong><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  async function setupMaps() {
    // Address suggestions: Google Places while the key works, OpenStreetMap
    // Nominatim otherwise — either way typing an address gives suggestions.
    attachAddressAutocomplete(locationInput, async (match) => {
      try {
        const coords = match?.latitude != null ? match : await lookupAddress(locationInput.value);
        if (coords && window.__pickerMap) {
          window.__pickerMap.panTo({ lat: coords.latitude, lng: coords.longitude });
          window.__pickerMap.setZoom?.(16);
          window.__pickerDrop?.(coords.latitude, coords.longitude);
        }
      } catch { /* non-blocking */ }
    }).catch(() => {});

    try {
      await startGooglePicker();
      // Google rejects the key after the script loads (gm_authFailure);
      // rebuild the picker on OpenStreetMap the moment that happens.
      onMapsRejected(() => { if (picker?.provider === "google") swapToOsmPicker(); });
    } catch (err) {
      await swapToOsmPicker(err);
    }

    if (!(await addressLookupAvailable())) {
      hint.textContent = "Address search is powered by OpenStreetMap — type at least 3 characters and pick a suggestion.";
    }
  }
  setupMaps();

  /* ---------------- use my location ---------------- */
  document.getElementById("useLocation")?.addEventListener("click", () => {
    if (!navigator.geolocation) { showToast("Location access is unavailable in this browser.", "warning"); return; }
    showToast("Locating…", "info");
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude, longitude } = pos.coords;
        form.latitude.value = latitude.toFixed(6);
        form.longitude.value = longitude.toFixed(6);
        locationInput.value = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
        if (window.__pickerMap) {
          window.__pickerMap.panTo({ lat: latitude, lng: longitude });
          window.__pickerMap.setZoom(16);
        }
        window.__pickerDrop?.(latitude, longitude);
        try {
          const address = await reverseLookup(latitude, longitude);
          if (address) locationInput.value = address;
        } catch { /* keep coordinates */ }
        showToast("Location added to the report.", "success");
      },
      () => showToast("Location access was denied. Enter a nearby street instead.", "warning"),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  /* ---------------- submit ---------------- */
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.textContent = "";
    if (!getSession()) { location.replace(LOGIN_URL); return; }
    if (!form.reportValidity()) return;
    const data = Object.fromEntries(new FormData(form).entries());

    submitBtn.disabled = true;
    const original = submitBtn.textContent;
    submitBtn.textContent = "Submitting…";

    try {
      if (!data.latitude && !data.longitude && data.location) {
        try {
          const coords = await lookupAddress(data.location);
          if (coords) { data.latitude = coords.latitude; data.longitude = coords.longitude; }
        } catch { /* keep without pin */ }
      }
      // Duplicate civic report detection — BEFORE the report is created.
      // Two layers, both comparing SHA-256 image hashes against a GPS radius:
      //   1) local fallback — the browser's own persistent report store
      //      (js/store.js). Always available; works with no backend at all.
      //   2) cross-device check — the serverless backend (Redis). OPTIONAL:
      //        duplicate    → HTTP 409: block with the duplicate popup
      //        clear/skipped → not a duplicate: submit
      //        unavailable  → fall back to the local result above and submit
      //                      (Redis is not mandatory for this feature)
      const imageHashes = await computeImageHashes(images.map((i) => i.dataUrl));
      const coords = {
        latitude: data.latitude === "" || data.latitude == null ? null : Number(data.latitude),
        longitude: data.longitude === "" || data.longitude == null ? null : Number(data.longitude),
      };
      const localMatch = findLocalDuplicate(readReports(), {
        sha256Hashes: imageHashes.sha256,
        latitude: coords.latitude,
        longitude: coords.longitude,
      });
      if (localMatch) {
        showDuplicateModal(localMatch.report.id);
        showToast(
          `An identical issue was already reported as ${localMatch.report.id}.`,
          "warning",
          "Duplicate Report Detected!"
        );
        return;
      }
      const duplicate = await checkDuplicateReport({
        sha256: imageHashes.sha256,
        pHashes: imageHashes.pHashes,
        latitude: coords.latitude,
        longitude: coords.longitude,
      });
      if (duplicate.status === "duplicate") {
        showDuplicateModal(duplicate.existingReportId);
        showToast(
          duplicate.existingReportId
            ? `An identical issue was already reported as ${duplicate.existingReportId}.`
            : "An identical issue was already reported at this location.",
          "warning",
          "Duplicate Report Detected!"
        );
        return;
      }
      if (duplicate.status === "unavailable") {
        // Redis is optional: the local check above already compared against
        // this device's persistent report store — proceed with the report.
        console.warn(
          "NIVARA: cross-device duplicate check unavailable — relying on the local store check.",
          duplicate.error
        );
      }
      const report = createReport({ ...data, images: images.map((i) => i.dataUrl), isPublic: data.isPublic === "on" });
      // Persist the accepted report's SHA-256 hashes on the local record so
      // the local fallback can match future submissions (any citizen using
      // this browser). Additive field — existing reports are untouched.
      try {
        updateReport(report.id, { imageHashes: imageHashes.sha256 });
      } catch (hashErr) {
        console.warn("NIVARA: report saved, but local hash persistence failed.", hashErr);
      }
      // Best-effort: register with the backend for cross-device coverage.
      // Awaited so a failure is visible; it never undoes the report.
      try {
        await registerReportHashes({
          reportId: report.id,
          sha256: imageHashes.sha256,
          pHashes: imageHashes.pHashes,
          latitude: coords.latitude,
          longitude: coords.longitude,
        });
      } catch (regErr) {
        console.warn("NIVARA: report saved, but hash registration failed.", regErr);
      }
      resultEl.hidden = false;
      resultEl.innerHTML = `
        <strong>Report received · ${report.id}</strong>
        <p>Routed to <b>${escapeHtml(report.department)}</b> · priority ${escapeHtml(report.priority)} · response target ${report.slaHours}h.</p>
        <p><a href="#" data-track="${report.id}">See status &amp; authority history →</a> · <a href="my-reports.html">Track this report →</a> · <a href="map.html">See it on the map →</a></p>`;
      showToast(`Reference ${report.id} is ready to track.`, "success", "Report submitted");
      form.reset();
      images = [];
      renderImages();
      picker?.reset?.();
      resultEl.scrollIntoView({ behavior: "smooth", block: "center" });

      resultEl.querySelector("[data-track]")?.addEventListener("click", (ev) => {
        ev.preventDefault();
        trackIdInput.value = report.id;
        hideCompose();
        lookup(report.id);
        setTimeout(() => document.querySelector(".hub-card")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
      });
    } catch (err) {
      errorEl.textContent = "Could not save the report. Please try again.";
      showToast("Could not save the report.", "error");
      console.error(err);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = original;
    }
  });
}
