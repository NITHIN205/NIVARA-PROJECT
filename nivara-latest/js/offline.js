// NIVARA without internet.
//
// A report made with no signal is saved on this phone (js/store.js) and sent by
// js/sync.js when the internet is back and a NIVARA page is open. This file
//   - keeps the pages available offline (sw.js),
//   - shows what is waiting to be sent,
//   - runs the duplicate check that could not be done offline, before sending.

import { readReports, updateReport } from "./store.js?v=20261224v";
import { showToast } from "./ui.js?v=20261020d";
import { checkDuplicateReport, registerReportHashes } from "./api/duplicate-api.js?v=20261101c";

const WAIT_KEY = "nivara.outbox"; // { reportId: { sha256, pHashes, of? } }
const SYNC_KEY = "nivara.sync";

const read = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
function writeWaiting(all) {
  try { localStorage.setItem(WAIT_KEY, JSON.stringify(all)); } catch { /* storage full */ }
  showStatus();
}

/** Remember a report that could not be checked for duplicates yet. */
export function holdForInternet(id, hashes) {
  writeWaiting({ ...read(WAIT_KEY), [id]: { sha256: hashes?.sha256 || [], pHashes: hashes?.pHashes || [] } });
}

/** False when the phone's storage is full, so the report would be lost on closing. */
export function savedOnPhone(id) {
  try { return (localStorage.getItem("nivara.reports") || "").includes(`"${id}"`); } catch { return false; }
}

/** "waiting", "duplicate" (not sent, `of` is the earlier report) or "". */
export function sendState(id) {
  const held = read(WAIT_KEY)[id];
  if (held?.of) return { state: "duplicate", of: held.of };
  const sync = read(SYNC_KEY);
  if (!sync.base || /^NVR-1\d{3}$/.test(id) || !/^NVR-[A-Z0-9]{5,12}$/.test(id)) return { state: "" };
  if (sync.base[id] || sync.keep?.includes(id) || sync.gone?.includes(id)) return { state: "" };
  return { state: "waiting" };
}

export function forget(id) {
  const all = read(WAIT_KEY);
  if (!(id in all)) return;
  delete all[id];
  writeWaiting(all);
}

/** js/sync.js asks this before sending a new report. False means: do not send. */
export async function readyToSend(report) {
  const held = read(WAIT_KEY)[report.id];
  if (!held) return true;
  if (held.of) return false;
  await fillPlace(report);
  const now = readReports().find((r) => r.id === report.id) || report;
  const found = await checkDuplicateReport({ sha256: held.sha256, pHashes: held.pHashes, latitude: now.latitude, longitude: now.longitude });
  if (found.status !== "duplicate" || !found.existingReportId || found.existingReportId === report.id) return true;
  writeWaiting({ ...read(WAIT_KEY), [report.id]: { ...held, of: found.existingReportId } });
  window.dispatchEvent(new CustomEvent("nivara:report-held", { detail: { id: report.id, of: found.existingReportId, category: report.category } }));
  window.dispatchEvent(new CustomEvent("nivara:reports-changed"));
  showToast(`${report.id} was not sent, because this issue was already reported as ${found.existingReportId}.`, "warning", "Already reported");
  return false;
}

/** js/sync.js calls this once a new report has reached the database. */
export async function reportSent(id) {
  const held = read(WAIT_KEY)[id];
  if (!held) return showStatus();
  const report = readReports().find((r) => r.id === id);
  forget(id);
  showToast(`Report ${id} has been sent. Thank you!`, "success", "Back online");
  window.dispatchEvent(new CustomEvent("nivara:report-sent", { detail: { id } }));
  if (report) await registerReportHashes({ reportId: id, sha256: held.sha256, pHashes: held.pHashes, latitude: report.latitude, longitude: report.longitude });
}

// Offline there is no address search: find the pin for a typed address, or the
// address for a GPS position, before sending. Sent without it if that fails.
async function fillPlace(report) {
  const pinned = report.latitude != null && report.longitude != null;
  const numbersOnly = /^\s*-?\d+\.\d+\s*,\s*-?\d+\.\d+\s*$/.test(report.location || "");
  if (pinned && !numbersOnly) return;
  try {
    const maps = await import("./maps.js?v=20261020d");
    const limit = new Promise((_, no) => setTimeout(no, 8000, new Error("slow")));
    if (pinned) {
      const location = await Promise.race([maps.reverseLookup(report.latitude, report.longitude), limit]);
      if (location) updateReport(report.id, { location });
    } else if (report.location) {
      const at = await Promise.race([maps.lookupAddress(report.location), limit]);
      if (at) updateReport(report.id, { latitude: at.latitude, longitude: at.longitude });
    }
  } catch { /* sent as it is */ }
}

/* ----------------------------------------------------------- status message */

let pill = null;
function showStatus() {
  const offline = navigator.onLine === false;
  const waiting = readReports().filter((r) => sendState(r.id).state === "waiting" && (offline || Date.now() - Date.parse(r.reportedAt) > 20000)).length;
  if (!offline && !waiting) { if (pill) pill.hidden = true; return; }
  if (!pill) {
    const style = document.createElement("style");
    style.textContent = `.offline-pill{position:fixed;left:16px;bottom:16px;z-index:150;max-width:min(360px,calc(100vw - 110px));padding:12px 16px;border-radius:14px;
      background:var(--surface-solid,#0b1620);color:var(--text,#eaf6ff);border:1px solid var(--amber,#ffb020);font-size:.88rem;line-height:1.45;box-shadow:0 12px 32px rgba(0,0,0,.45)}
      .offline-pill b{display:block}.offline-pill[hidden]{display:none}`;
    document.head.append(style);
    pill = document.createElement("div");
    pill.className = "offline-pill";
    pill.setAttribute("role", "status");
    document.body.append(pill);
  }
  const count = `${waiting} report${waiting === 1 ? "" : "s"}`;
  const [title, text] = offline
    ? ["No internet", waiting ? `${count} saved on this phone. They will be sent when the internet is back.` : "You can still report an issue. It will be saved on this phone and sent later."]
    : ["Sending", `${count} waiting to be sent. Keep NIVARA open.`];
  const html = `<b>${title}</b>${waiting === 1 ? text.replace("They will", "It will") : text}`;
  if (pill.innerHTML !== html) pill.innerHTML = html;
  pill.hidden = false;
}

for (const name of ["online", "offline", "nivara:reports-changed"]) window.addEventListener(name, () => setTimeout(showStatus, 0));
setInterval(showStatus, 5000);
showStatus();

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js").catch((err) => console.warn("NIVARA: offline pages not available.", err));
}
