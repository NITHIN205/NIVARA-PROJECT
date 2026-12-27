import { initBackground } from "./background.js?v=20261020d";
import { mountNav, initPageChrome, initReveals, showToast, escapeHtml, formatDate } from "./ui.js?v=20261020d";
import {
  CATEGORIES, PRIORITIES, STATUSES,
  createReport, updateReport, readReports, seedDemoReports, DEMO_REPORTS,
} from "./store.js?v=20261224v";
import { getSession } from "./auth.js?v=20261020d";
import { holdForInternet, savedOnPhone } from "./offline.js?v=20261226y";
import {
  loadGoogleMaps, getMapId, attachAddressAutocomplete,
  lookupAddress, reverseLookup, addressLookupAvailable,
  googleMapsRejected, onMapsRejected,
} from "./maps.js?v=20261020d";
import { createOsmPicker } from "./osm-map.js?v=20261224g3";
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

const STATUS_BADGE = { Reported: "badge-warning", Acknowledged: "badge", "In Progress": "badge-success", Verifying: "badge-warning", Resolved: "badge-success" };
const ACTION_LABEL = {
  assign: "Officer assigned",
  start: "Repair initiated",
  resolve: "Marked resolved",
  status: "Status changed",
  note: "Update note",
  reopen: "Reopened for inspection",
  claim: "Fix claimed with live photo",
  confirm: "Fix confirmed by citizen",
  vote: "Citizen confirmation",
  dispute: "Citizen says not fixed — reopened",
  "drive-hit": "Drive mode hit after fix",
  "drive-reopen": "Reopened by Drive mode sensors",
  audit: "Supervisor audit",
  "audit-fail": "Failed audit — reopened",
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
    trackResult.innerHTML = `<div class="empty-state">No report found for “${escapeHtml(query)}” Check the reference number and try again. Private reports only show for the person who made them.</div>`;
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

const duplicateModalMessage = document.getElementById("duplicateModalMessage");
const duplicateModalNext = document.getElementById("duplicateModalNext");

/* What the popup and the voice say, matched to the category of the issue:
   [what was reported, what else the citizen could report]. */
const DUPLICATE_WORDS = {
  Pothole: ["This pothole", "like another pothole on a different road"],
  "Road damage": ["This road damage", "like a damaged stretch on a different road"],
  Streetlight: ["This streetlight problem", "like another streetlight that isn't working"],
  Garbage: ["This garbage problem", "like an overflowing bin in a different spot"],
  Drainage: ["This drainage problem", "like a blocked drain in a different spot"],
  "Water leak": ["This water leak", "like a leaking pipe in a different spot"],
  Sidewalk: ["This sidewalk problem", "like a broken footpath in a different spot"],
  "Traffic signal": ["This traffic signal problem", "like a faulty signal at a different junction"],
  "Public toilet": ["This public toilet problem", "like a problem at a different public toilet"],
  "Park / green space": ["This park problem", "like something that needs fixing in a different park"],
  Accessibility: ["This accessibility problem", "like a missing ramp in a different place"],
};

function duplicateWords(category) {
  const [subject, example] = DUPLICATE_WORDS[category] || ["This issue", ""];
  return {
    subject,
    withId: `${subject} has already been reported with this reference number.`,
    withoutId: `${subject} has already been reported at this location.`,
    next: `Please try reporting a new issue${example ? `, ${example}` : ""}.`,
  };
}

/* Read out around those sentences, so the voice says everything in the popup. */
const DUPLICATE_TITLE = "Duplicate report detected."; // a full stop: "!" makes the voice jump to a higher pitch
const DUPLICATE_REFERENCE = "The reference number is N V R,"; // the rest of the code follows

function showDuplicateModal(reportId, category) {
  if (!duplicateModal) return;
  const words = duplicateWords(category);
  if (duplicateModalMessage) duplicateModalMessage.textContent = reportId ? words.withId : words.withoutId;
  if (duplicateModalReport) {
    duplicateModalReport.textContent = reportId ? `Reference number: ${reportId}` : "";
    duplicateModalReport.hidden = !reportId;
  }
  if (duplicateModalNext) duplicateModalNext.textContent = words.next;
  duplicateModal.hidden = false;
  requestAnimationFrame(() => duplicateModal.classList.add("is-open"));
  speakDuplicateNotice(reportId, words);
}

/* Spoken notice for duplicate reports, in the same voice as the NIVARA Guide
   chatbot. Every sentence, and every letter and digit of the reference number,
   is a ready-made recording in that voice (js/voice-player.js). Anything without
   a recording is generated by /api/tts; the browser's own voice is only the last
   resort. The reference number is read character by character. Never blocks the
   popup. */
let duplicateAudio = null;
let duplicateSpeechRun = 0;

function stopDuplicateNotice() {
  duplicateSpeechRun++;
  if (duplicateAudio) {
    try { duplicateAudio.pause(); } catch { /* ignore */ }
    duplicateAudio = null;
  }
  window.NivaraVoice?.stop();
  try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
}

function pickBrowserVoice() {
  const voices = window.speechSynthesis?.getVoices() || [];
  const isIN = (v) => /^en[-_]IN$/i.test(v.lang) || /india/i.test(v.name);
  const PREFERRED = [
    /Prabhat/i, /Rishi.*(Premium|Enhanced)/i, /Rishi/i, /Ravi/i, // men first
    /Neerja/i, /Google.*(India|IN)/i, /Isha/i, /Veena/i, /Heera/i,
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
  u.rate = 1;
  u.volume = 1;
  synth.speak(u);
}

/* Quick start: the recordings are loaded as soon as a category is picked, so
   the notice starts the moment a duplicate is found. */
const dupClipCache = new Map(); // text -> Promise<Blob>

function fetchDupClip(text) {
  if (dupClipCache.has(text)) return dupClipCache.get(text);
  const req = Promise.resolve(window.NivaraVoice?.recorded(text)).then((saved) => saved ||
    fetch("/api/tts?v=m2&text=" + encodeURIComponent(text)).then((r) => {
      if (!r.ok || !/audio/.test(r.headers.get("content-type") || "")) throw new Error("tts " + r.status);
      return r.blob();
    }));
  dupClipCache.set(text, req);
  req.catch(() => dupClipCache.delete(text)); // retry next time
  return req;
}

/* The reference number as one clip, joined from the recorded letters and
   digits (WAV, 16-bit mono 24 kHz). Null if any of them is missing. */
const WAV_HEAD = 44, WAV_RATE = 24000;
const codeOf = (reportId) => String(reportId).toUpperCase().replace(/^NVR-/, "").replace(/[^A-Z0-9]/g, "");
async function idClip(reportId) {
  const groups = [codeOf(reportId)];
  const marks = await Promise.all([...groups.join("")].map((c) => window.NivaraVoice?.recorded(c)));
  if (!marks.length || marks.some((m) => !m)) return null;
  const gap = (seconds) => new Uint8Array(Math.round(seconds * WAV_RATE) * 2);
  const parts = [gap(0.05)];
  let i = 0;
  for (const group of groups) {
    for (const _ of group) parts.push(marks[i++].slice(WAV_HEAD), gap(0.08));
    parts.push(gap(0.22));
  }
  const size = parts.reduce((n, p) => n + (p.size ?? p.length), 0);
  const head = new DataView(await marks[0].slice(0, WAV_HEAD).arrayBuffer());
  head.setUint32(4, 36 + size, true);
  head.setUint32(40, size, true);
  return new Blob([head.buffer, ...parts], { type: "audio/wav" });
}

function idLine(reportId) {
  return `${codeOf(reportId).split("").join(" ")}.`;
}

function preloadDuplicateVoice(category) {
  const words = duplicateWords(category);
  [DUPLICATE_TITLE, DUPLICATE_REFERENCE, words.withId].forEach((line) => fetchDupClip(line).catch(() => {}));
  fetchDupClip(words.next).catch(() => {});
  idClip("NVR-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789").catch(() => {});
}

/* Safari (and iOS) only let a page play audio that starts during a tap or
   click. The duplicate notice plays a few seconds after "Submit", once the
   duplicate check has finished — too late, so Safari used to block the
   natural voice and the browser's own voice was heard instead. Fix: one audio
   player is unlocked on the visitor's first tap/click/key press (by playing
   a tiny silent clip), and the recorded clips are played through that same
   unlocked player, so the chatbot's voice is always used. */
let dupPlayer = null;
let dupPlayerUnlocked = false;
const SILENT_WAV = (() => {
  // 0.05 s of 8 kHz mono silence
  const n = 400, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true);
  v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
})();

function unlockDupPlayer() {
  if (dupPlayerUnlocked) return;
  if (!dupPlayer) dupPlayer = new Audio();
  if (duplicateAudio === dupPlayer) return; // already speaking
  try {
    dupPlayer.src = SILENT_WAV;
    const p = dupPlayer.play();
    if (p && p.then) p.then(() => { dupPlayerUnlocked = true; }, () => {});
    else dupPlayerUnlocked = true;
  } catch { /* try again on the next tap */ }
}
["pointerdown", "touchend", "keydown", "click"].forEach((ev) =>
  document.addEventListener(ev, unlockDupPlayer, { capture: true, passive: true }));

function playDupBlob(blob, myRun) {
  return new Promise((resolve, reject) => {
    if (myRun !== duplicateSpeechRun) return resolve();
    const url = URL.createObjectURL(blob);
    const audio = dupPlayer || new Audio();
    dupPlayer = audio;
    audio.onended = audio.onerror = null;
    audio.src = url;
    duplicateAudio = audio;
    const done = (ok) => {
      URL.revokeObjectURL(url);
      if (duplicateAudio === audio) duplicateAudio = null;
      ok ? resolve() : reject(new Error("play"));
    };
    audio.onended = () => done(true);
    audio.onerror = () => done(false);
    audio.play().then(() => { dupPlayerUnlocked = true; }, () => done(false));
  });
}

// The whole popup, top to bottom.
const duplicateLines = (reportId, words) => (reportId
  ? [DUPLICATE_TITLE, words.withId, DUPLICATE_REFERENCE, idLine(reportId), words.next]
  : [DUPLICATE_TITLE, words.withoutId, words.next]);
function speakDuplicateNotice(reportId, words) {
  return speakPopup(reportId, duplicateLines(reportId, words));
}

/* Most natural: the whole popup spoken in one go, reference number included, by
   the voice service. It needs the internet and has a free limit, so if it has not
   started within a few seconds the recordings in the same voice are used. */
const START_WITHIN = 2800;
const spokenAhead = new Map(); // text -> Promise<Blob | null>
const sameVoice = (r) => r.ok && r.headers.get("x-nivara-voice") === "gemini" && /audio/.test(r.headers.get("content-type") || "");
function speakAhead(text) {
  if (spokenAhead.has(text)) return;
  spokenAhead.set(text, fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })
    .then((r) => (sameVoice(r) ? r.blob() : null)).catch(() => null));
}
async function speakWhole(text, myRun) {
  const isLive = () => myRun === duplicateSpeechRun;
  const soon = (ms) => new Promise((r) => setTimeout(r, ms, null));
  if (spokenAhead.has(text)) {
    const blob = await Promise.race([spokenAhead.get(text), soon(START_WITHIN)]);
    if (!blob || !isLive()) return !isLive();
    await playDupBlob(blob, myRun);
    return true;
  }
  if (navigator.onLine === false || !window.NivaraVoice) return false;
  const clip = window.NivaraVoice.open(text);
  let started = false, dropped = false;
  const playing = clip.response.then((r) => {
    if (!sameVoice(r)) throw new Error("other voice");
    return window.NivaraVoice.play(clip, () => isLive() && !dropped, () => { started = true; });
  }).then(() => started, () => started);
  const first = await Promise.race([playing, soon(START_WITHIN)]);
  if (!started && first === null) { dropped = true; clip.abort(); return false; }
  return playing;
}

/* Reads a popup's lines one after the other (duplicate and submitted popups). */
async function speakPopup(reportId, lines) {
  stopDuplicateNotice();
  const myRun = duplicateSpeechRun;
  const id = reportId ? idLine(reportId) : "";
  try { if (await speakWhole(lines.join(" "), myRun)) return; } catch { /* use the recordings */ }
  if (myRun !== duplicateSpeechRun) return; // popup closed meanwhile
  // A sentence whose voice cannot be fetched is skipped (the popup shows it), so
  // the notice never switches voice halfway through.
  const clips = lines.map((line) => (line === id ? idClip(reportId) : fetchDupClip(line)).catch(() => null));
  let spoken = false;
  for (const [i, clip] of clips.entries()) {
    const blob = await clip;
    if (myRun !== duplicateSpeechRun) return; // popup closed meanwhile
    if (!blob) continue;
    try {
      if (spoken && lines[i] !== id) await new Promise((r) => setTimeout(r, 220)); // a breath between sentences
      await playDupBlob(blob, myRun);
      spoken = true;
    } catch { /* try the next sentence */ }
  }
  if (spoken || myRun !== duplicateSpeechRun) return;
  try { speakDuplicateBrowser(lines.join(" ")); } catch { /* speech is optional */ }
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

/* ------------------------------------------------- report submitted modal
   Confirms a new report and gives its reference number. */
const submittedModal = document.getElementById("submittedModal");
const submittedModalClose = document.getElementById("submittedModalClose");

/* What the voice says, the same words as the popup: [title, message]. */
const SUBMITTED_WORDS = {
  sent: ["Report submitted successfully!", "This civic issue report has been successfully submitted with this reference number."],
  waiting: ["Report saved on this phone.", "There is no internet right now. This civic issue report will be sent by itself when the internet is back and NIVARA is open. Please keep this reference number."],
};
const SUBMITTED_THANKS = "Thank you.";

/* Loaded with the form, so they also play when there is no internet later. */
function preloadSubmittedVoice() {
  [...SUBMITTED_WORDS.sent, ...SUBMITTED_WORDS.waiting, SUBMITTED_THANKS, DUPLICATE_REFERENCE].forEach((line) => fetchDupClip(line).catch(() => {}));
  idClip("NVR-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789").catch(() => {});
}

function showSubmittedModal(reportId, { waiting = false } = {}) {
  if (!submittedModal) return;
  speakPopup(reportId, [...SUBMITTED_WORDS[waiting ? "waiting" : "sent"], DUPLICATE_REFERENCE, idLine(reportId), SUBMITTED_THANKS]);
  document.getElementById("submittedModalTitle").textContent = waiting ? "Report Saved on This Phone" : "Report Submitted Successfully!";
  document.getElementById("submittedModalMessage").textContent = waiting
    ? "There is no internet right now. This civic issue report will be sent by itself when the internet is back and NIVARA is open. Please keep this reference number."
    : "This civic issue report has been successfully submitted with this reference number.";
  document.getElementById("submittedModalReport").innerHTML = `Reference number: <strong>${escapeHtml(reportId)}</strong>`;
  submittedModal.hidden = false;
  requestAnimationFrame(() => submittedModal.classList.add("is-open"));
  setTimeout(() => submittedModalClose?.focus({ preventScroll: true }), 400); // once it is visible
}

// A report made offline turned out to be reported already.
window.addEventListener("nivara:report-held", (e) => {
  if (submittedModal?.classList.contains("is-open")) hideSubmittedModal();
  showDuplicateModal(e.detail.of, e.detail.category);
});

function hideSubmittedModal() {
  stopDuplicateNotice();
  submittedModal.classList.remove("is-open");
  setTimeout(() => (submittedModal.hidden = true), 300);
}

submittedModalClose?.addEventListener("click", hideSubmittedModal);
submittedModal?.addEventListener("click", (e) => { if (e.target === submittedModal) hideSubmittedModal(); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && submittedModal?.classList.contains("is-open")) hideSubmittedModal();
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
  if (!composeReady) { composeReady = true; initCompose(); preloadSubmittedVoice(); }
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
  categorySel.addEventListener("change", () => { if (categorySel.value) preloadDuplicateVoice(categorySel.value); });
  prioritySel.innerHTML = PRIORITIES.map((p, i) => `<option${i === 1 ? " selected" : ""}>${p}</option>`).join("");

  /* ---------------- early duplicate check ----------------
     Once there is a photo and a pin, the duplicate check runs quietly while
     the citizen fills in the rest, so the answer (and the spoken reference
     number) is ready when they press Submit. Only a "duplicate" answer is
     reused; anything else is checked again on submit. */
  let hashCache = { key: "", value: null };
  function hashImages() {
    const urls = images.map((i) => i.dataUrl);
    const key = urls.map((u) => `${u.length}:${u.slice(-48)}`).join("|");
    if (hashCache.key !== key) hashCache = { key, value: computeImageHashes(urls) };
    return hashCache.value;
  }
  let early = { key: "", result: null }; // result: Promise<{ id, category } | null>
  const earlyKey = (lat, lng) => `${hashCache.key}@${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`;
  async function earlyCheck() {
    const latitude = form.latitude.value, longitude = form.longitude.value;
    if (!images.length || !latitude || !longitude) return;
    const hashes = hashImages();
    const key = earlyKey(latitude, longitude);
    if (early.key === key) return;
    early = { key, result: hashes.then(async ({ sha256, pHashes }) => {
      const at = { latitude: Number(latitude), longitude: Number(longitude) };
      const local = findLocalDuplicate(readReports(), { sha256Hashes: sha256, ...at });
      if (local) return { id: local.report.id, category: local.report.category };
      const remote = await checkDuplicateReport({ sha256, pHashes, ...at });
      return remote.status === "duplicate" ? { id: remote.existingReportId, category: "" } : null;
    }).catch(() => null) };
    const found = await early.result;
    if (found?.id) speakAhead(duplicateLines(found.id, duplicateWords(found.category || categorySel.value)).join(" "));
    if (found?.category) preloadDuplicateVoice(found.category);
  }
  let earlyTimer = 0;
  function queueEarlyCheck() {
    clearTimeout(earlyTimer);
    earlyTimer = setTimeout(earlyCheck, 500);
  }
  form.addEventListener("input", queueEarlyCheck);
  form.addEventListener("change", queueEarlyCheck);

  /* ---------------- images ---------------- */
  function renderImages() {
    queueEarlyCheck();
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
    queueEarlyCheck();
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
        queueEarlyCheck();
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
      const offline = navigator.onLine === false;
      if (!offline && !data.latitude && !data.longitude && data.location) {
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
      const imageHashes = await hashImages();
      const coords = {
        latitude: data.latitude === "" || data.latitude == null ? null : Number(data.latitude),
        longitude: data.longitude === "" || data.longitude == null ? null : Number(data.longitude),
      };
      const known = early.key && early.key === earlyKey(coords.latitude, coords.longitude) ? await early.result : null;
      if (known) {
        const category = known.category || data.category;
        showDuplicateModal(known.id, category);
        showToast(
          known.id ? `${duplicateWords(category).subject} was already reported as ${known.id}.` : duplicateWords(category).withoutId,
          "warning",
          "Duplicate Report Detected!"
        );
        return;
      }
      const localMatch = findLocalDuplicate(readReports(), {
        sha256Hashes: imageHashes.sha256,
        latitude: coords.latitude,
        longitude: coords.longitude,
      });
      if (localMatch) {
        const category = localMatch.report.category || data.category;
        showDuplicateModal(localMatch.report.id, category);
        showToast(
          `${duplicateWords(category).subject} was already reported as ${localMatch.report.id}.`,
          "warning",
          "Duplicate Report Detected!"
        );
        return;
      }
      const duplicate = offline ? { status: "unavailable", error: "offline" } : await checkDuplicateReport({
        sha256: imageHashes.sha256,
        pHashes: imageHashes.pHashes,
        latitude: coords.latitude,
        longitude: coords.longitude,
      });
      if (duplicate.status === "duplicate") {
        showDuplicateModal(duplicate.existingReportId, data.category);
        showToast(
          duplicate.existingReportId
            ? `${duplicateWords(data.category).subject} was already reported as ${duplicate.existingReportId}.`
            : duplicateWords(data.category).withoutId,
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
      const me = getSession();
      const report = createReport({
        ...data, images: images.map((i) => i.dataUrl), isPublic: data.isPublic === "on",
        // Who reported it, so they can confirm (or reject) the fix later.
        reporter: me?.name || "Anonymous", reporterEmail: me?.email || "",
      });
      // Not checked against the shared database: js/offline.js does that before
      // the report is sent, once the internet is back.
      const waiting = duplicate.status === "unavailable";
      if (waiting) {
        holdForInternet(report.id, imageHashes);
        if (!savedOnPhone(report.id)) {
          showToast("This phone's storage is full, so the report is not saved yet. Keep this page open until the internet is back.", "warning", "Do not close this page");
        }
      }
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
      if (!waiting) try {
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
        <strong>${waiting ? "Saved on this phone" : "Report received"} · ${report.id}</strong>
        <p>Routed to <b>${escapeHtml(report.department)}</b> · priority ${escapeHtml(report.priority)} · response target ${report.slaHours}h.</p>
        <p><a href="#" data-track="${report.id}">See status &amp; authority history →</a> · <a href="my-reports.html">Track this report →</a> · <a href="map.html">See it on the map →</a></p>`;
      if (waiting) showToast(`${report.id} will be sent when the internet is back.`, "info", "Saved on this phone");
      else showToast(`Reference ${report.id} is ready to track.`, "success", "Report submitted");
      form.reset();
      images = [];
      early = { key: "", result: null };
      renderImages();
      picker?.reset?.();
      resultEl.scrollIntoView({ behavior: "smooth", block: "center" });
      showSubmittedModal(report.id, { waiting });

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
