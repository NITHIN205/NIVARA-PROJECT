// NIVARA authority console — issue resolution analytics dashboard.
// Triage queue, officer assignment, repair workflow, and live analytics.
// Real-time: same-tab via nivara:reports-changed, cross-tab via storage.

import { initBackground } from "./background.js?v=20261020d";
import { mountNav, initPageChrome, showToast, escapeHtml, formatDate } from "./ui.js?v=20261020d";
import { getSession, seedOfficers, listOfficers } from "./auth.js?v=20261020d";
import {
  readReports, seedDemoReports, DEMO_REPORTS, applyReports, deleteReport,
  assignOfficer, startRepair, setReportStatus, addWorkNote, reopenReport,
  slaState, CATEGORY_COLORS, STATUSES,
  submitFixProof, officerTrust, drawAuditSample, recordAudit, communityOpen,
  COMMUNITY_CONFIRMS_NEEDED, DRIVE_REOPEN_RIDES,
} from "./store.js?v=20261224v";
import { captureFixProof } from "./proof-camera.js?v=20261224ai";
import { renderCityOfficer } from "./city-officer.js?v=20261227r";
import { predictHotspots } from "./hotspots.js?v=20261224hm";
import { createHotspotMap, updateHotspotMap, focusHotspot } from "./hotspot-map.js?v=20261224hm";
import { googleMapsRejected, onMapsRejected } from "./maps.js?v=20261020d";
import { nominatimReverse } from "./osm-map.js?v=20261224g3";
import {
  computeMetrics, throughput, statusDistribution, departmentBreakdown,
  categoryBreakdown, wardBreakdown, officerWorkload, recentActivity,
  slaLabel, formatHours,
} from "./analytics.js?v=20261224v";
import { drawAreaLine, drawDonut, drawHBars, STATUS_COLORS } from "./charts.js?v=20261224v";

initBackground();
mountNav("console");
initPageChrome();

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const gate = $("#consoleGate");
const app = $("#consoleApp");
const session = getSession();

const PRIORITY_WEIGHT = { Critical: 0, High: 1, Medium: 2, Low: 3 };
const SLA_RANK = { breached: 0, "at-risk": 1, "on-track": 2, met: 3, missed: 3 };

let reports = [];
let activeStatus = "All";
let query = "";
let sortBy = "sla";
let selectedId = null;

function isAuthority(s) {
  return Boolean(s && s.role === "authority");
}

function actor() {
  return { name: session.name, employeeId: session.employeeId, designation: session.designation };
}

/* ---------------------------------------------------------- demo enrichment
   Records seeded before the resolution workflow existed get synthetic
   officers/timestamps so the analytics view is meaningful. Only touches
   the NVR-1xxx demonstration ids, never citizen-submitted reports.     */

function enrichSeededReports() {
  if (localStorage.getItem("nivara.consoleEnriched")) return;
  const roster = listOfficers();
  let touched = false;
  const next = readReports().map((r, idx) => {
    if (!/^NVR-1\d{3}$/.test(r.id) || Array.isArray(r.workLog)) return r;
    touched = true;
    const officer = roster.find((o) => o.department === r.department) || roster[idx % roster.length];
    const reported = Date.parse(r.reportedAt);
    const ack = new Date(reported + 25 * 6e4).toISOString();
    const start = r.status === "Reported" ? null : new Date(reported + 2 * 36e5).toISOString();
    const resolved = r.status === "Resolved" ? new Date(reported + (r.slaHours || 24) * 0.7 * 36e5).toISOString() : null;
    const assigned = r.status !== "Reported";
    return {
      ...r,
      officer: assigned && officer ? { name: officer.name, employeeId: officer.employeeId, designation: officer.designation } : null,
      acknowledgedAt: assigned ? ack : null,
      startedAt: start,
      resolvedAt: resolved,
      workLog: assigned && officer
        ? [
            { at: ack, by: { name: "Duty Officer", employeeId: "NVR-OFF-2291" }, action: "assign", note: `Assigned to ${officer.name} (${officer.employeeId}).` },
            ...(start ? [{ at: start, by: { name: officer.name, employeeId: officer.employeeId }, action: "start", note: "Repair crew dispatched to site." }] : []),
            ...(resolved ? [{ at: resolved, by: { name: officer.name, employeeId: officer.employeeId }, action: "resolve", note: "Work completed and verified on site." }] : []),
          ]
        : [],
    };
  });
  if (touched) applyReports(next);
  localStorage.setItem("nivara.consoleEnriched", "1");
}

/* --------------------------------------------------------------- utilities */

function timeAgo(iso) {
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return "";
  const m = Math.round(diff / 6e4);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function officerChip(officer) {
  if (!officer) {
    return `<span class="officer-chip officer-chip--none"><i>?</i> Unassigned</span>`;
  }
  const initials = escapeHtml(officer.name.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase());
  return `<span class="officer-chip" title="${escapeHtml(officer.designation || "")}"><i>${initials}</i>${escapeHtml(officer.name)} · ${escapeHtml(officer.employeeId)}</span>`;
}

function slaChip(report) {
  const state = slaState(report);
  const cls = { breached: "is-breached", "at-risk": "is-at-risk", met: "is-met", missed: "is-missed" }[state.kind] || "";
  return `<span class="sla-chip ${cls}" data-sla="${escapeHtml(report.id)}">${escapeHtml(slaLabel(state))}</span>`;
}

function statusBadge(status) {
  const cls = { Reported: "badge-warning", Acknowledged: "badge", "In Progress": "badge", Verifying: "badge-warning", Resolved: "badge-success" }[status] || "badge-muted";
  return `<span class="badge ${cls}">${escapeHtml(status)}</span>`;
}

/* ------------------------------------------------------------------ KPIs */

function renderKpis() {
  const m = computeMetrics(reports);
  const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);
  const compliance = m.slaCompliance;
  const cards = [
    {
      label: "Open queue", value: m.open,
      sub: `${m.unassigned} unassigned · ${m.atRisk} at risk`,
      meter: pct(m.open, m.total),
    },
    {
      label: "Critical open", value: m.criticalOpen,
      sub: "priority Critical, unresolved",
      tone: m.criticalOpen > 0 ? "is-danger" : "is-good",
      meter: pct(m.criticalOpen, Math.max(1, m.open)),
    },
    {
      label: "Avg. resolution", value: m.avgResolutionHours == null ? "—" : formatHours(m.avgResolutionHours),
      sub: `median ${m.medianResolutionHours == null ? "—" : formatHours(m.medianResolutionHours)} · across ${m.resolved} resolved`,
    },
    {
      label: "SLA compliance", value: compliance == null ? "—" : `${compliance}%`,
      sub: `${m.slaMet} met · ${m.slaMissed} missed`,
      tone: compliance == null ? "" : compliance >= 85 ? "is-good" : compliance >= 60 ? "is-warn" : "is-danger",
      meter: compliance ?? 0,
    },
    {
      label: "SLA breached", value: m.breached,
      sub: `${m.atRisk} more at risk right now`,
      tone: m.breached > 0 ? "is-danger" : "is-good",
      meter: pct(m.breached, Math.max(1, m.open)),
    },
    {
      label: "First response", value: m.avgFirstResponseHours == null ? "—" : formatHours(m.avgFirstResponseHours),
      sub: "avg. time to acknowledge",
    },
  ];
  $("#kpiGrid").innerHTML = cards.map((c) => `
    <article class="glass kpi ${c.tone || ""}">
      <div class="label">${escapeHtml(c.label)}</div>
      <div class="value">${escapeHtml(String(c.value))}</div>
      ${c.meter != null ? `<div class="meter"><span style="width:${Math.min(100, c.meter)}%"></span></div>` : ""}
      <span class="sub">${escapeHtml(c.sub)}</span>
    </article>`).join("");
}

/* ----------------------------------------------------------------- charts */

function renderCharts() {
  const days = throughput(reports, 14);
  drawAreaLine($("#trendChart"), {
    series: [
      { values: days.map((d) => d.reported), color: "#ffb020" },
      { values: days.map((d) => d.resolved), color: "#00ffc6" },
    ],
    labels: days.map((d) => d.label),
    yMax: Math.max(4, ...days.flatMap((d) => [d.reported, d.resolved])),
  });
  const sum = (k) => days.reduce((a, d) => a + d[k], 0);
  $("#trendLegend").innerHTML = `
    <span><i style="background:#ffb020"></i>Reported <b>${sum("reported")}</b></span>
    <span><i style="background:#00ffc6"></i>Resolved <b>${sum("resolved")}</b></span>`;

  const dist = statusDistribution(reports);
  drawDonut($("#statusChart"), dist.map((d) => ({ value: d.count, color: STATUS_COLORS[d.status] })), {
    centerTop: reports.length,
    centerBottom: "reports",
  });
  $("#statusLegend").innerHTML = dist.map((d) => `
    <span><i style="background:${STATUS_COLORS[d.status]}"></i>${escapeHtml(d.status)} <b>${d.count}</b></span>`).join("");

  const depts = departmentBreakdown(reports).slice(0, 8);
  drawHBars($("#deptChart"), depts.map((d) => ({
    label: d.department, value: d.open, color: d.breached ? "#ff5d73" : "#00e5ff",
    valueLabel: `${d.open}/${d.total}`,
  })));

  const cats = categoryBreakdown(reports).slice(0, 6);
  drawHBars($("#catChart"), cats.map((c) => ({
    label: c.category, value: c.open, color: CATEGORY_COLORS[c.category] || "#94a3b8",
    valueLabel: `${c.open}/${c.total}`,
  })));
}

/* ------------------------------------------------------------------ queue */

function filteredQueue() {
  const q = query.trim().toLowerCase();
  const rows = reports.filter((r) => {
    const statusOk =
      activeStatus === "All" ||
      (activeStatus === "Unassigned" ? !r.officer && r.status !== "Resolved" : r.status === activeStatus);
    if (!statusOk) return false;
    if (!q) return true;
    return `${r.title} ${r.location} ${r.id} ${r.category} ${r.ward} ${r.officer?.name || ""} ${r.officer?.employeeId || ""}`
      .toLowerCase().includes(q);
  });
  return rows.sort((a, b) => {
    if (sortBy === "newest") return Date.parse(b.reportedAt) - Date.parse(a.reportedAt);
    if (sortBy === "priority") return (PRIORITY_WEIGHT[a.priority] ?? 9) - (PRIORITY_WEIGHT[b.priority] ?? 9);
    if (sortBy === "ward") return String(a.ward).localeCompare(String(b.ward));
    const rank = (r) => SLA_RANK[slaState(r).kind] ?? 4;
    return rank(a) - rank(b) || (PRIORITY_WEIGHT[a.priority] ?? 9) - (PRIORITY_WEIGHT[b.priority] ?? 9);
  });
}

function renderQueueFilters() {
  const items = [
    ["All", "All", reports.length],
    ["Reported", "Reported", reports.filter((r) => r.status === "Reported").length],
    ["Acknowledged", "Acknowledged", reports.filter((r) => r.status === "Acknowledged").length],
    ["In Progress", "In progress", reports.filter((r) => r.status === "In Progress").length],
    ["Verifying", "Verifying", reports.filter((r) => r.status === "Verifying").length],
    ["Resolved", "Resolved", reports.filter((r) => r.status === "Resolved").length],
    ["Unassigned", "Unassigned", reports.filter((r) => !r.officer && r.status !== "Resolved").length],
  ];
  $("#queueFilters").innerHTML = items.map(([value, label, count]) => `
    <button class="chip${activeStatus === value ? " is-on" : ""}" data-status="${value}" aria-pressed="${activeStatus === value}">
      ${label}<span class="count">${count}</span>
    </button>`).join("");
}

function rowActions(r) {
  const btn = (act, label, primary = false) =>
    `<button class="btn btn-sm${primary ? " btn-primary" : ""}" data-${act}="${escapeHtml(r.id)}">${label}</button>`;
  let html = btn("review", "Review", true);
  if (r.status === "Reported") html += btn("assign", "Assign officer") + btn("start", "Start work");
  else if (r.status === "Acknowledged") html += btn("start", "Start work") + btn("assign", "Reassign");
  else if (r.status === "In Progress") html += btn("resolve", "Submit fix proof") + btn("assign", "Reassign");
  else if (r.status === "Verifying") html += "";
  else html += btn("reopen", "Reopen");
  return html;
}

function renderQueue() {
  const rows = filteredQueue();
  const list = $("#queueList");
  if (!rows.length) {
    list.innerHTML = `<div class="empty-state">${reports.length ? "No reports match these filters." : "No reports yet. Citizen submissions will land here instantly."}</div>`;
    return;
  }
  list.innerHTML = rows.map((r) => `
    <article class="q-row" data-id="${escapeHtml(r.id)}">
      <span class="q-row__dot" style="background:${CATEGORY_COLORS[r.category] || "#00e5ff"}" aria-hidden="true"></span>
      <div class="q-row__main">
        <div class="q-row__title">
          <h3>${escapeHtml(r.title)}</h3>
          ${statusBadge(r.status)}
          <span class="badge badge-muted prio-chip prio-${escapeHtml(r.priority)}">${escapeHtml(r.priority)}</span>
        </div>
        <div class="q-row__meta">${escapeHtml(r.id)} · ${escapeHtml(r.category)} · ${escapeHtml(r.ward)} · ${escapeHtml(r.location)} · reported ${escapeHtml(timeAgo(r.reportedAt))}</div>
        <div class="q-row__officer">${officerChip(r.officer)}${verifyFlags(r)}</div>
      </div>
      <div class="q-row__side">${slaChip(r)}</div>
      <div class="q-row__actions">${rowActions(r)}</div>
    </article>`).join("");
}

/* -------------------------------------------------------- side: roster etc */

function renderRoster() {
  const rows = officerWorkload(reports, listOfficers());
  const max = Math.max(1, ...rows.map((r) => r.open));
  $("#rosterList").innerHTML = rows.map((o) => `
    <button class="roster-row" type="button" data-officer="${escapeHtml(o.name)}" title="Filter queue by this officer">
      <div><strong>${escapeHtml(o.name)}</strong><small>${escapeHtml(o.employeeId)} · ${escapeHtml(o.department)}</small></div>
      <span class="load">${o.open}<small> open</small></span>
      <div class="meter"><span style="width:${Math.round((o.open / max) * 100)}%"></span></div>
    </button>`).join("") || `<p class="side-card__sub">No officers seeded.</p>`;
}

function renderWards() {
  const rows = wardBreakdown(reports).slice(0, 6);
  $("#wardTable").innerHTML = rows.map((w) => {
    const cls = w.slaCompliance == null ? "" : w.slaCompliance >= 85 ? "ok" : w.slaCompliance >= 60 ? "warn" : "bad";
    return `<div class="ward-row">
      <span>${escapeHtml(w.ward)} <small>· ${w.resolved}/${w.total} resolved</small></span>
      <small>${w.breached ? `${w.breached} breached` : "no breaches"}</small>
      <b class="${cls}">${w.slaCompliance == null ? "—" : w.slaCompliance + "%"}</b>
    </div>`;
  }).join("") || `<p class="side-card__sub">No ward data yet.</p>`;
}

function renderFeed() {
  const entries = recentActivity(reports, 9);
  $("#activityFeed").innerHTML = entries.map((e) => `
    <div class="feed-item is-${escapeHtml(e.action)}">
      <b>${escapeHtml(e.by?.name || "System")} · ${escapeHtml(e.action)}</b>
      <p>${escapeHtml(e.note || "")}</p>
      <small>${escapeHtml(e.reportId)} · ${escapeHtml(timeAgo(e.at))}</small>
    </div>`).join("") || `<p class="side-card__sub">Actions you take will appear here.</p>`;
}

/* ------------------------------------------------------------------ modal */

const modal = $("#reportModal");
const modalBody = $("#modalBody");

function closeModal() {
  selectedId = null;
  modal.classList.remove("is-open");
  modal.hidden = true;
  modalBody.innerHTML = "";
}

function renderModal(id) {
  const r = reports.find((x) => x.id === id);
  if (!r) return closeModal();
  const officerOptions = listOfficers()
    .sort((a, b) => (a.department === r.department ? -1 : 0) - (b.department === r.department ? -1 : 0) || a.name.localeCompare(b.name))
    .map((o) => `<option value="${escapeHtml(o.employeeId)}">${escapeHtml(o.name)} · ${escapeHtml(o.employeeId)} · ${escapeHtml(o.department)}${o.department === r.department ? " ★" : ""}</option>`)
    .join("");
  const from = STATUSES.indexOf(r.status);
  const statusOptions = (r.status === "Verifying" ? [] : r.status === "Resolved" ? ["In Progress"] : STATUSES.slice(from + 1))
    .filter((s) => s !== "Verifying" && s !== "Resolved")
    .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
  const state = slaState(r);

  modalBody.innerHTML = `
    <div class="console-modal__head">
      <div>
        <h3>${escapeHtml(r.title)}</h3>
        <div class="console-modal__badges">
          <span class="badge badge-muted">${escapeHtml(r.id)}</span>
          ${statusBadge(r.status)}
          <span class="badge badge-muted prio-chip prio-${escapeHtml(r.priority)}">${escapeHtml(r.priority)} priority</span>
          ${slaChip(r)}
        </div>
      </div>
      <button class="modal-close" type="button" data-close aria-label="Close">×</button>
    </div>

    <div class="meta-grid">
      <div><small>Department</small><b>${escapeHtml(r.department)}</b></div>
      <div><small>Ward</small><b>${escapeHtml(r.ward)}</b></div>
      <div><small>Category</small><b>${escapeHtml(r.category)}</b></div>
      <div><small>Location</small><b>${escapeHtml(r.location)}</b></div>
      <div><small>Reporter</small><b>${escapeHtml(r.reporter || "Anonymous")}</b></div>
      <div><small>Reported</small><b>${escapeHtml(formatDate(r.reportedAt))}</b></div>
      <div><small>SLA target</small><b>${r.slaHours}h · ${escapeHtml(slaLabel(state))}</b></div>
      <div><small>Assigned officer</small><b>${r.officer ? escapeHtml(r.officer.name) : "Unassigned"}</b></div>
      <div><small>Response so far</small><b>${r.acknowledgedAt ? escapeHtml(timeAgo(r.acknowledgedAt)) : "not acknowledged"}</b></div>
    </div>

    <p class="console-modal__desc">${escapeHtml(r.description || "No description provided.")}</p>
    ${r.images?.length ? `<div class="console-modal__images">${r.images.slice(0, 4).map((src) => `<img src="${src}" alt="Report photo" />`).join("")}</div>` : ""}

    <div class="modal-section">
      <h4>Assign officer</h4>
      <div class="action-grid">
        <div class="action-row">
          <select class="form-control" id="assignSelect" aria-label="Choose officer">${officerOptions}</select>
          <button class="btn btn-primary btn-sm" type="button" data-act="assign">${r.officer ? "Reassign" : "Assign"} →</button>
        </div>
        <p class="action-hint">★ marks an officer from the report's own department. Assignment acknowledges the report and is attributed to your ID.</p>
      </div>
    </div>

    <div class="modal-section">
      <h4>Update status</h4>
      <div class="action-grid">
        <div class="action-row">
          <select class="form-control" id="statusSelect" aria-label="New status">${statusOptions || '<option value="">No further transitions</option>'}</select>
          <button class="btn btn-sm" type="button" data-act="status" ${statusOptions ? "" : "disabled"}>Apply status</button>
        </div>
        <div class="action-row">
          <textarea class="form-control" id="statusNote" placeholder="Optional note shown to the citizen (e.g. crew scheduled for tomorrow morning)"></textarea>
        </div>
        <div class="action-row">
          ${r.status !== "Resolved" && r.status !== "In Progress" ? '<button class="btn btn-sm" type="button" data-act="start">Start repair work</button>' : ""}
          ${r.status === "Resolved" ? '<button class="btn btn-sm" type="button" data-act="reopen">Reopen report</button>'
            : r.status === "Verifying" ? '<span class="action-hint">Waiting for citizen confirmation — the officer cannot close this.</span>'
            : '<button class="btn btn-sm btn-primary" type="button" data-act="resolve">◉ Submit fix proof (live photo)</button>'}
        </div>
        ${r.status !== "Resolved" && r.status !== "Verifying" ? '<p class="action-hint">Issues close only after a live on-site photo <b>and</b> a citizen confirmation. Gallery uploads are not accepted.</p>' : ""}
      </div>
    </div>

    <div class="modal-section">
      <h4>Add progress note</h4>
      <div class="action-grid">
        <div class="action-row">
          <textarea class="form-control" id="noteInput" placeholder="e.g. Materials ordered, site visit booked for 10:00."></textarea>
        </div>
        <div class="action-row">
          <button class="btn btn-sm" type="button" data-act="note">Post note</button>
        </div>
      </div>
    </div>

    ${verificationSection(r)}

    <div class="modal-section">
      <h4>Citizen-visible timeline</h4>
      <div class="modal-timeline">
        ${(r.updates || []).map((u) => `
          <div class="tl-item is-done">
            <span class="tl-item__dot"></span>
            <b>${escapeHtml(u.status)}</b>
            <p>${escapeHtml(u.note || "")}</p>
            <small>${escapeHtml(formatDate(u.at))}</small>
          </div>`).join("")}
      </div>
    </div>

    <div class="modal-section">
      <h4>Officer activity log</h4>
      <div class="log-list">
        ${(r.workLog || []).length
          ? (r.workLog || []).map((e) => `
            <div class="log-item">
              <b>${escapeHtml(e.action)}</b>
              <span>${escapeHtml(e.note || "")}</span>
              <small>${escapeHtml(e.by?.name || "System")}${e.by?.employeeId ? " · " + escapeHtml(e.by.employeeId) : ""} · ${escapeHtml(formatDate(e.at))}</small>
            </div>`).join("")
          : '<p class="side-card__sub">No attributed officer actions yet.</p>'}
      </div>
    </div>

    <div class="modal-section">
      <h4>Danger zone</h4>
      <div class="action-grid">
        <div class="action-row">
          <button class="btn btn-sm" type="button" data-act="delete" style="border-color:rgba(255,93,115,0.5);color:var(--danger)">Delete report</button>
        </div>
        <p class="action-hint">Removes this report and its full history for everyone.</p>
      </div>
    </div>`;
}

function openModal(id, { focusAssign = false } = {}) {
  selectedId = id;
  renderModal(id);
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add("is-open"));
  if (focusAssign) setTimeout(() => $("#assignSelect")?.focus(), 150);
  else setTimeout(() => $("[data-close]")?.focus(), 120);
}

/* ---------------------------------------------------------------- actions */

function withReport(id, fn, successMsg) {
  const result = fn();
  if (!result) {
    showToast("That action could not be applied. Check the report state and try again.", "error", "Action blocked");
    return;
  }
  if (successMsg) showToast(successMsg, "success");
  // store.js already dispatched nivara:reports-changed → renderAll() follows.
}

const ACTIONS = {
  assign(id) {
    const r = reports.find((x) => x.id === id);
    const select = $("#assignSelect");
    const officer = listOfficers().find((o) => o.employeeId === select?.value);
    if (!r || !officer) return showToast("Choose an officer to assign.", "warning");
    withReport(id, () => assignOfficer(id, officer, actor()), `Assigned ${id} to ${officer.name}.`);
  },
  start(id) {
    withReport(id, () => startRepair(id, actor()), `Repair work initiated on ${id}.`);
  },
  async resolve(id) {
    const r = reports.find((x) => x.id === id);
    if (!r || r.status === "Verifying" || r.status === "Resolved") return;
    const proof = await captureFixProof(r);
    if (!proof) return;
    const { note, ...rest } = proof;
    const extra = [$("#statusNote")?.value?.trim(), note].filter(Boolean).join(" ");
    withReport(id, () => submitFixProof(id, actor(), rest, extra),
      `${id}: proof submitted. It closes once the citizen confirms the fix.`);
  },
  auditPass(id) {
    withReport(id, () => recordAudit(id, actor(), true, $("#auditNote")?.value?.trim() || ""), `${id} passed the site audit.`);
  },
  auditFail(id) {
    withReport(id, () => recordAudit(id, actor(), false, $("#auditNote")?.value?.trim() || ""), `${id} failed the audit and was reopened.`);
  },
  reopen(id) {
    withReport(id, () => reopenReport(id, actor(), "Reopened for re-inspection."), `${id} reopened.`);
  },
  status(id) {
    const status = $("#statusSelect")?.value;
    const note = $("#statusNote")?.value?.trim() || "";
    if (!status) return;
    withReport(id, () => setReportStatus(id, status, actor(), note), `${id} moved to ${status}.`);
  },
  note(id) {
    const note = $("#noteInput")?.value?.trim() || "";
    if (!note) return showToast("Write a note first.", "warning");
    withReport(id, () => addWorkNote(id, actor(), note), "Note posted.");
  },
  delete(id) {
    const report = reports.find((x) => x.id === id);
    if (!report) return;
    deleteReport(id);
    closeModal();
    showToast(`${id} — “${report.title}” was removed.`, "success", "Report deleted");
  },
};

/* ------------------------------------------------------------------ render */

function markUpdated() {
  const el = $("#lastUpdated");
  if (el) el.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function renderAll() {
  renderKpis();
  renderCityOfficer({
    card: $("#cityOfficer"),
    getReports: () => reports,
    assign: (id, officer) => assignOfficer(id, officer, actor(), "Suggested by the AI city officer."),
    review: (id) => openModal(id),
  });
  renderCharts();
  renderQueueFilters();
  renderQueue();
  renderRoster();
  renderWards();
  renderFeed();
  renderTrust();
  renderHotspots();
  if (selectedId) renderModal(selectedId);
  markUpdated();
}

function tickSla() {
  $$("[data-sla]").forEach((el) => {
    const r = reports.find((x) => x.id === el.dataset.sla);
    if (!r) return;
    const state = slaState(r);
    el.textContent = slaLabel(state);
    el.className = `sla-chip ${{ breached: "is-breached", "at-risk": "is-at-risk", met: "is-met", missed: "is-missed" }[state.kind] || ""}`;
  });
}

/* ------------------------------------------------------- fix verification */

const PAYMENT_LABEL = { held: "Payment held until confirmed", released: "Payment released", withheld: "Payment withheld" };

function verifyFlags(r) {
  const out = [];
  if (r.status === "Verifying") out.push(`<span class="vflag is-wait">Awaiting citizen confirmation</span>`);
  if (r.status === "Verifying" && r.verification?.aiFlag) out.push(`<span class="vflag is-bad"><span class="ai-badge">AI</span> doubts this fix</span>`);
  if (r.escalation && r.status !== "Resolved") out.push(`<span class="vflag is-bad">Escalated · reopened ×${r.reopenCount || 1}</span>`);
  if (r.audit?.state === "pending") out.push(`<span class="vflag is-audit">Audit due</span>`);
  const hits = r.verification?.driveHits?.length || 0;
  if (hits && r.status !== "In Progress") out.push(`<span class="vflag is-bad">Drive mode: ${hits} hit${hits > 1 ? "s" : ""} after fix</span>`);
  return out.length ? `<span class="vflags">${out.join("")}</span>` : "";
}


function aiLine(p) {
  const ai = p?.aiCheck;
  if (!ai || !ai.verdict) return "";
  if (ai.verdict === "unavailable") return `<div class="ai-verdict is-unavailable"><b><span class="ai-badge">AI</span> Repair check</b><span>Not available for this claim — the citizen verifies.</span></div>`;
  const label = { fixed: "Repair looks done", not_fixed: "Problem still visible", unclear: "Can't tell from the photos" }[ai.verdict];
  const pct = ai.confidence != null ? `${Math.round(ai.confidence * 100)}% sure` : "";
  const place = ai.sameLocation === false ? " · looks like a different place" : ai.sameLocation === true ? " · same spot" : "";
  return `<div class="ai-verdict is-${escapeHtml(ai.verdict)}">
      <b><span class="ai-badge">AI</span> Repair check: ${escapeHtml(label)}</b><span>${escapeHtml(pct + place)}</span>
      ${ai.summary ? `<p>${escapeHtml(ai.summary)}</p>` : ""}
      ${ai.observations?.length ? `<ul>${ai.observations.map((o) => `<li>${escapeHtml(o)}</li>`).join("")}</ul>` : ""}
    </div>`;
}

function verificationSection(r) {
  const v = r.verification;
  if (!v && !r.audit && !r.proofHistory?.length) return "";
  const p = v?.proof;
  const before = (r.images || [])[0];
  const stateLabel = {
    pending: communityOpen(r) ? "Open to community check" : `Waiting for the reporter · community check opens ${formatDate(v?.deadline)}`,
    confirmed: `Confirmed ${formatDate(v?.confirmedAt)}`,
    reopened: `Reopened ${formatDate(v?.reopenedAt)} — ${v?.reopenReason || ""}`,
    legacy: "Closed before proof checks existed",
  }[v?.state] || "";
  const people = [...(v?.confirmations || []).map((c) => `<li class="is-ok">✓ ${escapeHtml(c.name)} <small>${escapeHtml(c.role)} · ${escapeHtml(formatDate(c.at))}</small></li>`),
    ...(v?.disputes || []).map((c) => `<li class="is-bad">✗ ${escapeHtml(c.name)} <small>${escapeHtml(c.role)} · ${escapeHtml(formatDate(c.at))}</small>${c.note ? `<p>“${escapeHtml(c.note)}”</p>` : ""}${c.image ? `<img src="${c.image}" alt="Citizen photo" />` : ""}</li>`)].join("");
  const hits = (v?.driveHits || []).map((h) => `<li class="is-bad">⚠ Drive mode hit · ${escapeHtml(h.severity || "")} · ${h.distanceM} m away <small>${escapeHtml(formatDate(h.at))}</small></li>`).join("");
  const audit = r.audit ? `
      <div class="verify-audit is-${escapeHtml(r.audit.state)}">
        <b>Supervisor audit: ${escapeHtml(r.audit.state)}</b>
        ${r.audit.state === "pending" ? `
          <textarea class="form-control" id="auditNote" placeholder="What did you find on site?"></textarea>
          <div class="action-row">
            <button class="btn btn-sm btn-primary" type="button" data-act="auditPass">Work verified on site</button>
            <button class="btn btn-sm" type="button" data-act="auditFail" style="border-color:rgba(255,93,115,.5);color:var(--danger)">Not done — reopen</button>
          </div>` : r.audit.note ? `<p>${escapeHtml(r.audit.note)}</p>` : ""}
      </div>` : "";
  return `
    <div class="modal-section verify-section">
      <h4>Fix verification ${v?.round ? `<small>· claim #${v.round}</small>` : ""}</h4>
      ${v?.state ? `<p class="verify-state is-${escapeHtml(v.state)}">${escapeHtml(stateLabel)}</p>` : ""}
      ${p ? `<div class="verify-pair">
          <figure>${before ? `<img src="${before}" alt="Reported problem" />` : `<div class="verify-none">No citizen photo</div>`}<figcaption>Reported</figcaption></figure>
          <figure><img src="${p.image}" alt="Officer's proof photo" /><figcaption>Proof · live camera</figcaption></figure>
        </div>
        <ul class="verify-facts">
          <li>📍 ${p.distanceM != null ? `${p.distanceM} m from the reported spot` : "location recorded"}${p.accuracy != null ? ` · GPS ±${p.accuracy} m` : ""}</li>
          <li>🕒 ${escapeHtml(formatDate(p.takenAt))}</li>
          ${p.checks?.changed?.warn ? `<li class="pay is-held">⚠ Proof looks similar to the reported photo</li>` : ""}
          <li>👤 ${escapeHtml(v.claimBy?.name || "")} ${v.claimBy?.employeeId ? `· ${escapeHtml(v.claimBy.employeeId)}` : ""}</li>
          ${r.payment ? `<li class="pay is-${escapeHtml(r.payment)}">₹ ${escapeHtml(PAYMENT_LABEL[r.payment] || r.payment)}</li>` : ""}
        </ul>
        ${aiLine(p)}` : ""}
      ${people || hits ? `<ul class="verify-people">${people}${hits}</ul>` : ""}
      ${v?.state === "pending" ? `<p class="action-hint">Closes when the reporter confirms, or ${COMMUNITY_CONFIRMS_NEEDED} citizens confirm once the community check opens. One “still not fixed”, or Drive mode hits from ${DRIVE_REOPEN_RIDES} rides, reopens it and escalates.</p>` : ""}
      ${audit}
    </div>`;
}

function renderTrust() {
  const card = $("#trustCard");
  if (!card) return;
  const rows = officerTrust(reports);
  const escalated = reports.filter((r) => r.escalation && r.status !== "Resolved");
  const waiting = reports.filter((r) => r.status === "Verifying");
  const audits = reports.filter((r) => r.audit?.state === "pending");
  const tone = (t) => (t == null ? "" : t >= 85 ? "ok" : t >= 60 ? "warn" : "bad");
  card.innerHTML = `
    <h3>Fix verification</h3>
    <p class="side-card__sub">Trust = share of fix claims citizens confirmed</p>
    <div class="trust-stats">
      <div><b>${waiting.length}</b><small>awaiting citizens</small></div>
      <div class="${escalated.length ? "is-bad" : ""}"><b>${escalated.length}</b><small>escalated</small></div>
      <div><b>${audits.length}</b><small>audits due</small></div>
    </div>
    <div class="trust-list">
      ${rows.map((o) => `
        <div class="trust-row${o.underReview ? " is-review" : ""}">
          <div><strong>${escapeHtml(o.name)}</strong><small>${escapeHtml(o.employeeId)} · ${o.confirmed} confirmed · ${o.reopened} reopened${o.pending ? ` · ${o.pending} pending` : ""}</small>
            ${o.underReview ? `<em>Under review — ${o.reopened} false claims</em>` : ""}</div>
          <b class="${tone(o.trust)}">${o.trust == null ? "—" : o.trust + "%"}</b>
        </div>`).join("") || `<p class="side-card__sub">No fix claims yet. Trust scores appear after officers submit proof.</p>`}
    </div>
    ${escalated.length ? `<h4 class="trust-h">Escalations</h4><div class="trust-esc">${escalated.slice(0, 5).map((r) => `
      <button type="button" data-open="${escapeHtml(r.id)}"><b>${escapeHtml(r.id)}</b> ${escapeHtml(r.officer?.name || "")}<small>${escapeHtml(r.escalation.reason)}</small></button>`).join("")}</div>` : ""}
    ${audits.length ? `<h4 class="trust-h">Audits due</h4><div class="trust-esc">${audits.map((r) => `
      <button type="button" data-open="${escapeHtml(r.id)}"><b>${escapeHtml(r.id)}</b> ${escapeHtml(r.title)}<small>Visit the site and record the result</small></button>`).join("")}</div>` : ""}
    <button class="btn btn-sm" type="button" data-draw-audit style="margin-top:12px;width:100%">🎲 Draw random audit sample</button>`;
}

/* ------------------------------------------------------- hotspot forecast */

// The card is built once (so the Google map survives live re-renders); after
// that only the subtitle, the list and the map overlays are refreshed.
let hsBuilt = false;
let hsMode = "plot"; // "plot" (built-in chart) until the Google map is ready
let hsLast = null;
const PLACE_CACHE_KEY = "nivara.placeNames";

function placeCache() {
  try { return JSON.parse(localStorage.getItem(PLACE_CACHE_KEY) || "{}"); } catch { return {}; }
}
const placeKey = (h) => `${h.lat.toFixed(3)},${h.lng.toFixed(3)}`;
let placeQueue = Promise.resolve();
const placePending = new Set();

// Areas whose reports only have GPS numbers get a street name from
// OpenStreetMap (free; one lookup a second, cached on this device).
function nameFor(h) {
  if (h.name) return h.name;
  const k = placeKey(h);
  const cached = placeCache()[k];
  if (cached) return cached;
  if (!placePending.has(k)) {
    placePending.add(k);
    placeQueue = placeQueue.then(async () => {
      try {
        const full = await nominatimReverse(h.lat, h.lng);
        const short = String(full || "").split(",").map((x) => x.trim()).filter((x) => x && !/^\d+$/.test(x)).slice(0, 2).join(", ");
        if (short && !/^-?\d+\.\d+/.test(short)) {
          const c = placeCache(); c[k] = short.slice(0, 48);
          try { localStorage.setItem(PLACE_CACHE_KEY, JSON.stringify(c)); } catch { /* full */ }
          renderHotspots();
        }
      } catch { /* keep the coordinates */ }
      await new Promise((r) => setTimeout(r, 1100));
    });
  }
  return `Near ${h.lat.toFixed(4)}, ${h.lng.toFixed(4)}`;
}

async function startHotspotMap() {
  const el = $("#hotspotMap");
  if (!el || googleMapsRejected()) return;
  try {
    await createHotspotMap(el, { onSelect: (h) => filterQueueTo(nameFor(h)) });
    if (googleMapsRejected()) return;
    hsMode = "google";
    $("#hotspotPlot").hidden = true;
    el.hidden = false;
    $("#hsMapTag").textContent = "Google Maps";
    if (hsLast) updateHotspotMap(hsLast.all, hsLast.hotspots);
  } catch { /* keep the chart */ }
}

function filterQueueTo(name) {
  query = String(name || "").split(",")[0];
  $("#queueSearch").value = query;
  activeStatus = "All";
  renderQueueFilters();
  renderQueue();
  $("#queueSearch").scrollIntoView({ behavior: "smooth", block: "center" });
  showToast(`Queue filtered to ${query}.`, "info");
}

function renderHotspots() {
  const card = $("#hotspotCard");
  if (!card) return;
  const data = predictHotspots(reports);
  const { hotspots, all, reportsUsed, withoutGps } = data;
  hsLast = data;
  const tone = (r) => (r >= 70 ? "high" : r >= 40 ? "mid" : "low");
  const trendIcon = { rising: "▲ rising", falling: "▼ falling", steady: "■ steady", new: "● new" };

  if (!hsBuilt) {
    hsBuilt = true;
    card.innerHTML = `
      <div class="hs-head">
        <div>
          <p class="kicker">AI forecast · next 30 days</p>
          <h3>Pothole hotspot prediction</h3>
          <p class="side-card__sub" id="hsSub"></p>
        </div>
        <div class="hs-legend"><span class="high">High</span><span class="mid">Medium</span><span class="low">Low</span></div>
      </div>
      <div class="hs-body" id="hsBody">
        <div class="hs-mapwrap">
          <div id="hotspotMap" class="hs-map" hidden></div>
          <canvas id="hotspotPlot" aria-label="Predicted pothole risk by area"></canvas>
          <span class="hs-maptag" id="hsMapTag">Risk chart</span>
        </div>
        <ol class="hs-list" id="hsList"></ol>
      </div>
      <p class="side-card__sub hs-empty" id="hsEmpty" hidden>Not enough road reports with GPS yet. The forecast appears as soon as potholes are reported with a location.</p>`;
    startHotspotMap();
    onMapsRejected(() => {
      hsMode = "plot";
      const m = $("#hotspotMap"); if (m) m.hidden = true;
      const c = $("#hotspotPlot"); if (c) c.hidden = false;
      const t = $("#hsMapTag"); if (t) t.textContent = "Risk chart";
      if (hsLast) drawHotspotPlot($("#hotspotPlot"), hsLast.all, hsLast.hotspots);
    });
  }

  $("#hsSub").textContent = `Risk model over ${reportsUsed} road reports — severity, recency, failed repairs, Drive mode sensor hits and nearby damage${withoutGps ? ` · ${withoutGps} without GPS not mapped` : ""}`;
  $("#hsBody").hidden = !hotspots.length;
  $("#hsEmpty").hidden = Boolean(hotspots.length);
  $("#hsList").innerHTML = hotspots.map((h, i) => `
    <li class="hs-row is-${tone(h.risk)}">
      <button type="button" data-hotspot-index="${i}" title="Show on the map and filter the queue">
        <span class="hs-rank">${i + 1}</span>
        <span class="hs-main">
          <strong>${escapeHtml(nameFor(h))}</strong>
          <small>${escapeHtml(h.reasons.join(" · ") || "Recent road reports")}</small>
          <em>${escapeHtml(h.action)}${h.expected ? ` · ~${h.expected} new pothole${h.expected > 1 ? "s" : ""} expected` : ""}</em>
        </span>
        <span class="hs-risk"><b>${h.risk}%</b><small class="trend-${h.trend}">${trendIcon[h.trend]}</small></span>
        <span class="hs-bar"><i style="width:${h.risk}%"></i></span>
      </button>
    </li>`).join("");

  if (hsMode === "google") updateHotspotMap(all, hotspots);
  else drawHotspotPlot($("#hotspotPlot"), all, hotspots);
}

function drawHotspotPlot(canvas, cells, top) {
  if (!canvas || !cells.length) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 360, h = canvas.clientHeight || 260;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext("2d");
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  // faint grid
  g.strokeStyle = "rgba(0,229,255,0.07)"; g.lineWidth = 1;
  for (let x = 0; x <= w; x += 28) { g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); g.stroke(); }
  for (let y = 0; y <= h; y += 28) { g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(w, y + 0.5); g.stroke(); }
  const lats = cells.map((c) => c.lat), lngs = cells.map((c) => c.lng);
  let [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const padLat = Math.max(0.01, (maxLat - minLat) * 0.15), padLng = Math.max(0.01, (maxLng - minLng) * 0.15);
  minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;
  const px = (c) => [((c.lng - minLng) / (maxLng - minLng)) * w, h - ((c.lat - minLat) / (maxLat - minLat)) * h];
  const color = (r) => (r >= 70 ? "255,93,115" : r >= 40 ? "255,176,32" : "0,255,198");
  [...cells].sort((a, b) => a.risk - b.risk).forEach((c) => {
    const [x, y] = px(c);
    const rad = 8 + (c.risk / 100) * 26;
    const grad = g.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, `rgba(${color(c.risk)},0.85)`);
    grad.addColorStop(1, `rgba(${color(c.risk)},0)`);
    g.fillStyle = grad;
    g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
  });
  g.font = "600 11px Manrope, sans-serif";
  g.textAlign = "center";
  top.forEach((c, i) => {
    const [x, y] = px(c);
    g.fillStyle = "#02060a"; g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.fill();
    g.strokeStyle = `rgb(${color(c.risk)})`; g.lineWidth = 2; g.stroke();
    g.fillStyle = "#eaf6ff"; g.fillText(String(i + 1), x, y + 4);
  });
}

/* ------------------------------------------------------------------- boot */

function bootConsole() {
  seedDemoReports(DEMO_REPORTS);
  seedOfficers();
  enrichSeededReports();
  reports = readReports();

  const chip = $("#officerChip");
  chip.hidden = false;
  chip.innerHTML = `<span class="nav-avatar">${escapeHtml((session.name || "N").split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase())}</span>
    ${escapeHtml(session.name)} <small>· ${escapeHtml(session.employeeId)} · ${escapeHtml(session.department)}</small>`;

  $("#queueFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-status]");
    if (!btn) return;
    activeStatus = btn.dataset.status;
    renderQueueFilters();
    renderQueue();
  });
  $("#queueSearch").addEventListener("input", (e) => { query = e.target.value; renderQueue(); });
  $("#queueSort").addEventListener("change", (e) => { sortBy = e.target.value; renderQueue(); });

  $("#queueList").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-review], button[data-assign], button[data-start], button[data-resolve], button[data-reopen]");
    if (!btn) return;
    const id = btn.dataset.review || btn.dataset.assign || btn.dataset.start || btn.dataset.resolve || btn.dataset.reopen;
    if (btn.dataset.review) return openModal(id);
    if (btn.dataset.assign) return openModal(id, { focusAssign: true });
    if (btn.dataset.start) return ACTIONS.start(id);
    if (btn.dataset.resolve) return ACTIONS.resolve(id);
    if (btn.dataset.reopen) return ACTIONS.reopen(id);
  });

  $("#rosterList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-officer]");
    if (!btn) return;
    query = btn.dataset.officer;
    $("#queueSearch").value = query;
    activeStatus = "All";
    renderQueueFilters();
    renderQueue();
    showToast(`Queue filtered to ${btn.dataset.officer}.`, "info");
  });

  $("#hotspotCard").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-hotspot-index]");
    if (!btn || !hsLast) return;
    const h = hsLast.hotspots[Number(btn.dataset.hotspotIndex)];
    if (!h) return;
    if (hsMode === "google") focusHotspot(h);
    filterQueueTo(nameFor(h));
  });

  $("#trustCard").addEventListener("click", (e) => {
    const open = e.target.closest("[data-open]");
    if (open) return openModal(open.dataset.open);
    if (e.target.closest("[data-draw-audit]")) {
      const ids = drawAuditSample(actor(), 2);
      showToast(ids.length ? `Audit sample: ${ids.join(", ")}. Visit the sites and record the result.` : "No closed issues left to audit.", ids.length ? "info" : "warning", "Random audit");
    }
  });

  $("#activityFeed").addEventListener("click", (e) => {
    const item = e.target.closest(".feed-item");
    if (!item) return;
    const id = (item.querySelector("small")?.textContent || "").split(" · ")[0];
    if (reports.some((r) => r.id === id)) openModal(id);
  });

  modalBody.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) return closeModal();
    const btn = e.target.closest("[data-act]");
    if (!btn || !selectedId) return;
    ACTIONS[btn.dataset.act]?.(selectedId);
  });
  modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && selectedId) closeModal(); });

  window.addEventListener("nivara:reports-changed", () => { reports = readReports(); renderAll(); });
  window.addEventListener("storage", (e) => { if (e.key === "nivara.reports") { reports = readReports(); renderAll(); } });
  window.addEventListener("resize", () => { clearTimeout(window.__consoleT); window.__consoleT = setTimeout(() => { renderCharts(); if (hsMode === "plot") renderHotspots(); }, 160); });
  setInterval(tickSla, 1000);

  renderAll();
  tickSla();
}

if (isAuthority(session)) {
  app.hidden = false;
  gate.hidden = true;
  bootConsole();
} else {
  gate.hidden = false;
  app.hidden = true;
}

window.addEventListener("nivara:session-changed", (e) => {
  if (isAuthority(e.detail)) location.reload();
});
