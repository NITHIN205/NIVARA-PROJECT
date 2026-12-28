// NIVARA shared database sync.
//
// The pages keep working on this browser's own copy of the reports
// (js/store.js), so they stay fast and work offline. This file keeps that copy
// and the shared database (/api/reports) the same: it sends what changed here
// and brings in what changed elsewhere, every few seconds while a page is open.
//
// Not shared: the NVR-1xxx sample reports, and reports marked private that were
// saved before the shared database existed (people were told those stay here).

import { readReports, applyReports } from "./store.js?v=20261224v";
import { getSession } from "./auth.js?v=20261020d";
import { showToast } from "./ui.js?v=20261020d";
import { readyToSend, reportSent } from "./offline.js?v=20261226y";

const API = "/api/reports";
const STATE_KEY = "nivara.sync"; // { who, cursor, keep:[ids], base:{ id:{ rev, h:{field:hash} } } }
const TOKEN_KEY = "nivara.officerToken";
const POLL_MS = 8000;
const SAMPLE_RE = /^NVR-1\d{3}$/;
const LOCAL_ONLY = new Set(["reporterEmail"]);
const NEVER_PATCH = new Set(["id", "reporterKey", "reporter", "reportedAt", "isPublic"]);
const LOGS = ["updates", "workLog", "proofHistory"];
const VOTES = ["confirmations", "disputes", "driveHits"];

/* ------------------------------------------------------------- small helpers */

function hash(value) { // cyrb53: quick fingerprint to notice changes
  const s = JSON.stringify(value ?? null);
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const emailKeys = new Map(); // email → SHA-256, so addresses never leave the browser
async function learnEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e.includes("@") || emailKeys.has(e)) return;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nivara-reporter:${e}`));
  emailKeys.set(e, [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join(""));
}
const keyOf = (email) => emailKeys.get(String(email || "").trim().toLowerCase()) || "";

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STATE_KEY));
    if (s && s.base) return s;
  } catch { /* first run */ }
  return null;
}
function saveState() {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* storage full or blocked */ }
}

const mapVotes = (v, fn) => {
  if (!v) return v;
  const out = { ...v };
  for (const k of VOTES) if (Array.isArray(v[k])) out[k] = v[k].map(fn);
  return out;
};

/** The report as it is sent: no email addresses. */
function wire(r) {
  const out = {};
  for (const [k, v] of Object.entries(r)) if (!LOCAL_ONLY.has(k)) out[k] = v;
  if (r.reporterEmail) out.reporterKey = keyOf(r.reporterEmail);
  out.verification = mapVotes(r.verification, (x) => (x.key && x.key.includes("@") ? { ...x, key: keyOf(x.key) } : x));
  if (out.verification === undefined) delete out.verification;
  return out;
}

/** A received report as the pages expect it: "me" is my own address again. */
function unwire(doc, me) {
  const out = { ...doc };
  if (me.key && doc.reporterKey === me.key) out.reporterEmail = me.email;
  if (me.key && doc.verification) out.verification = mapVotes(doc.verification, (x) => (x.key === me.key ? { ...x, key: me.email } : x));
  return out;
}

const hashes = (doc) => Object.fromEntries(Object.entries(doc).filter(([k]) => !NEVER_PATCH.has(k)).map(([k, v]) => [k, hash(v)]));

function changedFields(local, base) {
  const sent = wire(local);
  return Object.keys(sent).filter((k) => !NEVER_PATCH.has(k) && sent[k] !== undefined && hash(sent[k]) !== (base.h[k] ?? hash(null)));
}

const entryKey = (e) => e.key || [e.at, e.status || e.action || e.hash || e.driveId || ""].join("|");
function union(theirs = [], mine = []) {
  const seen = new Set((theirs || []).map(entryKey));
  return [...(theirs || []), ...(mine || []).filter((e) => !seen.has(entryKey(e)))]
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}
function joinField(k, theirs, mine) {
  if (LOGS.includes(k)) return union(theirs, mine);
  if (k === "verification" && theirs && mine && (theirs.round || 0) === (mine.round || 0)) {
    const out = { ...theirs, ...mine };
    for (const v of VOTES) out[v] = union(theirs[v], mine[v]);
    return out;
  }
  return mine;
}

/* ---------------------------------------------------------------- the server */

async function call(payload) {
  const headers = { "Content-Type": "application/json" };
  const token = officerToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API, { method: "POST", headers, body: JSON.stringify(payload) });
  let body = null;
  try { body = await r.json(); } catch { /* not JSON: no database on this host */ }
  if (r.status === 401 && token) {
    localStorage.removeItem(TOKEN_KEY);
    throw Object.assign(new Error("sign in again"), { again: true });
  }
  if (!body || r.status === 429 || r.status >= 500) throw new Error(`sync ${r.status}`);
  return body;
}

function officerToken() {
  if (getSession()?.role !== "authority") return "";
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}

/* ------------------------------------------------------------------- syncing */

let state = null;
let applying = false;
let running = false;
let again = false;
let warned = false;

function whoAmI() {
  const s = getSession();
  return { email: String(s?.email || "").trim().toLowerCase(), officer: Boolean(officerToken()), key: keyOf(s?.email) };
}

function write(list) {
  applying = true;
  try { applyReports(list); } finally { applying = false; }
}

/** Put reports from the server into this browser, keeping unsent local edits. */
function receive(items, me, sent = null) {
  if (!items.length) return;
  const list = readReports();
  let dirty = false;
  for (const { id, rev, doc } of items) {
    const i = list.findIndex((r) => r.id === id);
    const base = state.base[id];
    if (!doc) { // deleted, or not visible to this person
      if (i >= 0 && base) { list.splice(i, 1); dirty = true; }
      delete state.base[id];
      state.gone = [...new Set([...(state.gone || []), id])].slice(-300);
      continue;
    }
    if (base && Number(base.rev) > Number(rev)) continue; // older news
    let next = unwire(doc, me);
    if (i >= 0 && base) {
      const mine = wire(list[i]);
      for (const k of changedFields(list[i], base)) {
        if (sent && sent[k] === hash(mine[k])) continue; // the server has just answered this one
        next[k] = joinField(k, next[k], list[i][k]);
      }
      if (list[i].reporterEmail && !next.reporterEmail) next.reporterEmail = list[i].reporterEmail;
    }
    state.base[id] = { rev: String(rev), h: hashes(doc) };
    if (i < 0) { list.push(next); dirty = true; }
    else if (JSON.stringify(list[i]) !== JSON.stringify(next)) { list[i] = next; dirty = true; }
  }
  if (dirty) write(list.sort((a, b) => Date.parse(b.reportedAt) - Date.parse(a.reportedAt)));
  saveState();
}

/** Upload photos still held as data in the report, and use their addresses. */
async function uploadPhotos(report) {
  const found = new Set();
  JSON.stringify(report, (_, v) => { if (typeof v === "string" && v.startsWith("data:image/")) found.add(v); return v; });
  if (!found.size) return;
  const urls = new Map();
  for (const data of found) {
    const r = await call({ mode: "photo", data });
    if (r.ok) urls.set(data, r.url);
  }
  const swap = (v) => (typeof v === "string" ? urls.get(v) || v
    : Array.isArray(v) ? v.map(swap)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v);
  if (urls.size) write(readReports().map((r) => (r.id === report.id ? swap(r) : r)));
}

const hasData = (v) => JSON.stringify(v ?? null).includes('"data:image/');

async function sendChanges(me) {
  for (const id of [...(state.removed || [])]) {
    if (state.base[id]) {
      if (!me.officer) continue;
      await call({ mode: "push", id, remove: true, key: me.key });
      delete state.base[id];
    }
    state.removed = state.removed.filter((x) => x !== id);
    saveState();
  }
  const ids = readReports().map((r) => r.id);
  for (const id of ids) {
    if (SAMPLE_RE.test(id) || !/^NVR-[A-Z0-9]{5,12}$/.test(id) || state.keep.includes(id) || (state.gone || []).includes(id)) continue;
    let report = readReports().find((r) => r.id === id);
    if (!report) continue;
    let base = state.base[id];
    if (base && !changedFields(report, base).length) continue;
    if (base && !me.key && !me.officer) continue; // signed out: a change waits here until its person is back
    if (!base && !(await readyToSend(report))) continue; // already reported by someone else
    if (!base) report = readReports().find((r) => r.id === id) || report;
    await uploadPhotos(report);
    report = readReports().find((r) => r.id === id);
    if (!report) continue;
    base = state.base[id];
    const doc = wire(report);
    let reply, sent;
    if (!base) {
      sent = hashes(doc);
      reply = await call({ mode: "push", id, create: doc, key: me.key });
    } else {
      const patch = {};
      for (const k of changedFields(report, base)) if (!hasData(doc[k])) patch[k] = doc[k] ?? null;
      if (!Object.keys(patch).length) continue;
      sent = hashes(patch);
      reply = await call({ mode: "push", id, patch, key: me.key });
      if (!reply.ok && reply.error === "not_allowed") warnOfficer();
    }
    if (reply.report) {
      if (!base && reply.report.doc) state.base[id] = { rev: "0", h: {} };
      receive([reply.report], me, sent);
      if (!base) reportSent(id).catch(() => {});
    }
  }
}

function warnOfficer() {
  if (warned || getSession()?.role !== "authority" || officerToken()) return;
  warned = true;
  showToast("Sign out and sign in again so your changes reach other devices.", "warning", "Not shared yet");
}

// Bringing in changes redraws the page, so wait while someone is typing.
function typing() {
  const el = document.activeElement;
  return Boolean(el && el.tagName === "TEXTAREA" && el.value);
}

// Tells the page (js/live-city.js) that the shared reports were just looked up.
const looked = (ok) => window.dispatchEvent(new CustomEvent("nivara:synced", { detail: { ok } }));

async function sync() {
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      await learnEmail(getSession()?.email);
      for (const r of readReports()) {
        await learnEmail(r.reporterEmail);
        for (const k of VOTES) for (const v of r.verification?.[k] || []) await learnEmail(v.key);
      }
      const me = whoAmI();
      const who = `${me.officer ? "officer" : "public"}:${me.key}`;
      if (!state) {
        state = loadState() || {
          who, cursor: 0, base: {}, removed: [],
          keep: readReports().filter((r) => !SAMPLE_RE.test(r.id) && r.isPublic === false).map((r) => r.id),
        };
        saveState(); // so a report made offline on the first visit is not mistaken for an old one
      }
      if (state.who !== who) {
        // Someone else is using this browser now: forget what the previous
        // person could see, then fetch what this person may see.
        await sendChanges({ ...me, officer: false }).catch(() => {});
        const list = readReports();
        const left = list.filter((r) => !state.base[r.id] || changedFields(r, state.base[r.id]).length);
        for (const id of Object.keys(state.base)) if (!left.some((r) => r.id === id)) delete state.base[id];
        Object.assign(state, { who, cursor: 0, gone: [] });
        if (left.length !== list.length) write(left);
        saveState();
      }
      if (!typing()) {
        for (let more = true; more;) {
          const r = await call({ mode: "pull", since: state.cursor, key: me.key });
          if (!r.ok) throw new Error(r.error);
          receive(r.reports, me);
          state.cursor = r.cursor;
          more = r.more;
        }
        saveState();
        looked(true);
      }
      if (getSession()?.role === "authority" && !me.officer) warnOfficer();
      await sendChanges(me);
    } while (again);
  } catch (err) {
    if (err?.again) warnOfficer();
    // Offline or busy: everything stays saved here and is sent next time.
    else console.warn("NIVARA: shared database not reached, will retry.", err);
    looked(false);
  } finally {
    running = false;
  }
}

let timer = 0;
const soon = (ms = 300) => { clearTimeout(timer); timer = setTimeout(sync, ms); };

window.addEventListener("nivara:reports-changed", () => { if (!applying) soon(); });
window.addEventListener("nivara:report-deleted", (e) => {
  const saved = state || loadState();
  if (!saved || !e.detail?.id) return;
  state = saved;
  state.removed = [...new Set([...(state.removed || []), e.detail.id])];
  saveState();
  soon();
});
window.addEventListener("nivara:session-changed", () => soon(50));
window.addEventListener("online", () => soon());
document.addEventListener("visibilitychange", () => { if (!document.hidden) soon(50); });
setInterval(() => { if (!document.hidden) sync(); }, POLL_MS);
sync();
