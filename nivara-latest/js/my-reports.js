import { initBackground } from "./background.js?v=20261020d";
import { mountNav, initPageChrome, showToast, formatDate, escapeHtml, LOGIN_URL } from "./ui.js?v=20261020d";
import {
  readReports, deleteReport, advanceReport, CATEGORY_COLORS,
  citizenVerify, isReporter, communityOpen, officerTrust, COMMUNITY_CONFIRMS_NEEDED,
} from "./store.js?v=20261224v";
import { getSession } from "./auth.js?v=20261020d";
import { sendState, forget } from "./offline.js?v=20261226y";

const STATUSES = ["Reported", "Acknowledged", "In Progress", "Verifying", "Resolved"];

// My Reports is a signed-in citizen page. A logged-out visitor — whether they
// clicked the nav link or typed the URL — is sent to the existing Sign In
// page before any page chrome or report data is rendered. Signing in as a
// citizen returns here automatically (login.html redirects to my-reports).
if (!getSession()) {
  location.replace(LOGIN_URL);
} else {
  bootMyReports();
}

function bootMyReports() {
  initBackground();
  mountNav("my-reports");
  initPageChrome();

  const grid = document.getElementById("reportsGrid");
  const statsEl = document.getElementById("reportStats");
  const filtersEl = document.getElementById("statusFilters");
  const searchEl = document.getElementById("reportSearch");

  let activeStatus = "All";
  let query = "";

  const statusClasses = { Reported: "badge-warning", Acknowledged: "badge", "In Progress": "badge-success", Verifying: "badge-warning", Resolved: "badge-success" };
  let disputeOpen = null; // report id whose "Still not fixed" form is open

  // Officers manage every report. Citizens see their own, plus claimed fixes
  // that are open for a community check (and any they have already answered).
  function visibleReports() {
    const session = getSession();
    if (session?.role === "authority") return readReports();
    const key = (session?.email || session?.name || "").toLowerCase();
    return readReports().filter((r) => isReporter(r, session) || communityOpen(r) ||
      [...(r.verification?.confirmations || []), ...(r.verification?.disputes || [])].some((x) => x.key === key));
  }

  function renderFilters() {
    const items = [["All", "All"], ...STATUSES.map((s) => [s, s])];
    filtersEl.innerHTML = items.map(([value, label]) => {
      const count = value === "All" ? visibleReports().length : visibleReports().filter((r) => r.status === value).length;
      return `<button class="chip${activeStatus === value ? " is-on" : ""}" data-status="${value}" aria-pressed="${activeStatus === value}">${label}<span class="count">${count}</span></button>`;
    }).join("");
  }

  function renderStats(reports) {
    const open = reports.filter((r) => r.status !== "Resolved").length;
    const resolved = reports.filter((r) => r.status === "Resolved").length;
    const critical = reports.filter((r) => r.priority === "Critical" && r.status !== "Resolved").length;
    const card = (label, value, tone) => `<div class="glass" style="padding:16px 20px;min-width:150px"><div style="color:var(--muted);font-size:0.82rem">${label}</div><div style="font-family:var(--font-head);font-size:1.8rem;font-weight:800;${tone ? `color:${tone}` : ""}">${value}</div></div>`;
    statsEl.innerHTML = card("Total reports", reports.length) + card("Open", open) + card("Resolved", resolved, "var(--accent)") + card("Critical open", critical, "var(--danger)");
  }

  function timeline(report) {
    const done = STATUSES.indexOf(report.status);
    return `<div class="timeline-track">${STATUSES.map((s, i) => {
      const update = (report.updates || []).find((u) => u.status === s);
      return `<div class="timeline-step${i <= done ? " is-done" : ""}">
        <div class="timeline-step__marker"><span class="timeline-step__dot"></span></div>
        <div class="timeline-step__body"><b>${s}</b><small>${update ? formatDate(update.at) : (i <= done ? "Completed" : "Pending")}</small></div>
      </div>`;
    }).join("")}</div>`;
  }

  function trustLine(r) {
    if (!r.officer) return "";
    const t = officerTrust(readReports()).find((o) => o.employeeId === r.officer.employeeId);
    if (!t || t.trust == null) return `<span class="vtrust">Officer ${escapeHtml(r.officer.name)} · no settled fix claims yet</span>`;
    const tone = t.trust >= 85 ? "ok" : t.trust >= 60 ? "warn" : "bad";
    return `<span class="vtrust">Officer ${escapeHtml(r.officer.name)} · trust <b class="${tone}">${t.trust}%</b> <small>(${t.confirmed} of ${t.confirmed + t.reopened} fixes confirmed by citizens)</small></span>`;
  }

  function aiNote(ai) {
    if (!ai || !ai.verdict || ai.verdict === "unavailable") return "";
    const label = { fixed: "the repair looks done", not_fixed: "the problem still looks visible", unclear: "it can't tell from the photos" }[ai.verdict];
    const pct = ai.confidence != null ? ` (${Math.round(ai.confidence * 100)}% sure)` : "";
    return `<p class="ai-note is-${escapeHtml(ai.verdict)}"><span class="ai-badge">AI</span> Check: ${escapeHtml(label)}${pct}.${ai.summary ? " " + escapeHtml(ai.summary) : ""} You make the final call.</p>`;
  }

  function verifyBlock(r) {
    const v = r.verification;
    if (!v || !v.proof || v.state === "legacy") return r.officer ? `<div class="vblock vblock--slim">${trustLine(r)}</div>` : "";
    const session = getSession();
    const citizen = session && session.role !== "authority";
    const owner = citizen && isReporter(r, session);
    const community = citizen && !owner && communityOpen(r);
    const key = session ? (session.email || session.name || "").toLowerCase() : "";
    const voted = [...v.confirmations, ...v.disputes].some((x) => x.key === key);
    const before = (r.images || [])[0];
    const communityCount = v.confirmations.filter((c) => c.role === "community").length;
    let ask = "";
    if (v.state === "pending") {
      if (voted) ask = `<p class="vnote">Thanks — your answer is recorded${communityCount ? ` (${communityCount}/${COMMUNITY_CONFIRMS_NEEDED} community confirmations)` : ""}.</p>`;
      else if (owner || community) {
        ask = `
          <p class="vask">${owner ? "You reported this. The officer says it's fixed — is it?" : `Community check: is this fixed? (${communityCount}/${COMMUNITY_CONFIRMS_NEEDED} confirmations)`}</p>
          <div class="vbtns">
            <button class="btn btn-sm btn-primary" data-vfix="${r.id}">✓ Confirm fixed</button>
            <button class="btn btn-sm vbtn-bad" data-vnot="${r.id}">✗ Still not fixed</button>
          </div>
          ${disputeOpen === r.id ? `
            <div class="vdispute">
              <textarea class="form-control" data-vnote placeholder="What's still wrong? e.g. Pothole only covered with loose gravel."></textarea>
              <label class="vphoto">📷 Add a photo (optional)<input type="file" accept="image/*" capture="environment" data-vimg /></label>
              <button class="btn btn-sm vbtn-bad" data-vsend="${r.id}">Send — reopen this issue</button>
            </div>` : ""}`;
      } else if (citizen) {
        ask = `<p class="vnote">Waiting for the person who reported it. If they don't answer by ${formatDate(v.deadline)}, citizens nearby can verify.</p>`;
      } else {
        ask = `<p class="vnote">Waiting for citizen confirmation.</p>`;
      }
    }
    const state = {
      pending: `<span class="vstate is-wait">Officer says fixed · awaiting confirmation</span>`,
      confirmed: `<span class="vstate is-ok">✓ Fix confirmed by ${v.confirmations.some((c) => c.role === "reporter") ? "the reporter" : "citizens"}</span>`,
      reopened: `<span class="vstate is-bad">Reopened — ${escapeHtml(v.reopenReason || "")}</span>`,
    }[v.state] || "";
    return `
      <div class="vblock">
        <div class="vhead"><b>Fix proof</b>${state}</div>
        <div class="vpair">
          <figure>${before ? `<img src="${before}" alt="Reported problem" />` : `<div class="vnone">No photo</div>`}<figcaption>Reported</figcaption></figure>
          <figure><img src="${v.proof.image}" alt="Officer's proof photo" /><figcaption>After · live photo</figcaption></figure>
        </div>
        <p class="vfacts">📍 ${v.proof.distanceM != null ? `${v.proof.distanceM} m from the reported spot` : "location recorded"} · 🕒 ${formatDate(v.proof.takenAt)} · taken with the live camera</p>
        ${aiNote(v.proof.aiCheck)}
        ${v.proof.checks?.changed?.warn ? `<p class="vfacts is-bad">⚠ This photo looks similar to the one you reported — please check the spot closely before confirming.</p>` : ""}
        ${v.driveHits?.length ? `<p class="vfacts is-bad">⚠ Drive mode riders still hit a pothole here ${v.driveHits.length}×</p>` : ""}
        ${ask}
        ${trustLine(r)}
      </div>`;
  }

  // A report that has not reached the city yet.
  function sendNote(r) {
    const { state, of } = sendState(r.id);
    if (state === "duplicate") return `<p class="vfacts is-bad">Not sent: this issue was already reported as ${escapeHtml(of)}. <button class="btn btn-sm" data-forget="${r.id}">Remove from this phone</button></p>`;
    if (state === "waiting" && (navigator.onLine === false || Date.now() - Date.parse(r.reportedAt) > 20000)) return `<p class="vfacts">⏳ Saved on this phone. It will be sent when the internet is back.</p>`;
    return "";
  }

  function render() {
    const reports = visibleReports();
    // Advance status and Delete are authority-only controls; citizens get a
    // read-only card (the authority console is where reports are managed).
    const canManage = getSession()?.role === "authority";
    renderFilters();
    renderStats(reports);
    const q = query.trim().toLowerCase();
    const rows = reports.filter((r) =>
      (activeStatus === "All" || r.status === activeStatus) &&
      `${r.title} ${r.location} ${r.id} ${r.category}`.toLowerCase().includes(q)
    );
    if (!rows.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
        ${reports.length ? "No reports match these filters." : "No reports yet. <a href='login.html?next=report.html&amp;msg=report' style='color:var(--primary)'>Sign in to submit your first report →</a>"}
      </div>`;
      return;
    }
    grid.innerHTML = rows.map((r) => `
      <article class="glass report-card">
        <div class="report-card__head">
          <div>
            <div class="row-top" style="display:flex;align-items:center;gap:8px">
              <span class="dot" style="width:10px;height:10px;border-radius:50%;background:${CATEGORY_COLORS[r.category] || "#00e5ff"}"></span>
              <h3>${escapeHtml(r.title)}</h3>
            </div>
            <div class="report-card__meta">${escapeHtml(r.id)} · ${escapeHtml(r.category)} · ${escapeHtml(r.ward)} · ${formatDate(r.reportedAt)}</div>
          </div>
          <span class="badge ${statusClasses[r.status] || "badge-muted"}">${escapeHtml(r.status)}</span>
        </div>
        <p class="report-card__desc">${escapeHtml(r.description)}</p>
        <div class="report-card__meta">📍 ${escapeHtml(r.location)} · <b style="color:var(--text)">${escapeHtml(r.department)}</b> · SLA ${r.slaHours}h · priority ${escapeHtml(r.priority)}</div>
        ${r.images?.length ? `<div class="report-card__images">${r.images.slice(0, 3).map((src) => `<img src="${src}" alt="Report photo" />`).join("")}</div>` : ""}
        ${sendNote(r)}
        ${verifyBlock(r)}
        ${timeline(r)}
        <div class="report-card__actions">
          ${canManage && ["Reported", "Acknowledged"].includes(r.status) ? `<button class="btn btn-sm btn-primary" data-advance="${r.id}">Advance status</button>` : ""}
          <a class="btn btn-sm" href="map.html">View on map</a>
          <button class="btn btn-sm" data-copy="${r.id}">Copy ID</button>
          ${canManage ? `<button class="btn btn-sm" data-delete="${r.id}" style="border-color:rgba(255,93,115,0.5);color:var(--danger)">Delete</button>` : ""}
        </div>
      </article>`).join("");
  }

  filtersEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-status]");
    if (!btn) return;
    activeStatus = btn.dataset.status;
    render();
  });
  searchEl.addEventListener("input", () => { query = searchEl.value; render(); });
  grid.addEventListener("click", (e) => {
    const adv = e.target.closest("[data-advance]");
    const del = e.target.closest("[data-delete]");
    const cp = e.target.closest("[data-copy]");
    if (adv) { advanceReport(adv.dataset.advance); showToast("Status updated.", "success"); render(); }
    if (del) { deleteReport(del.dataset.delete); showToast("Report removed.", "info"); render(); }
    const gone = e.target.closest("[data-forget]");
    if (gone) { deleteReport(gone.dataset.forget); forget(gone.dataset.forget); showToast("Report removed from this phone.", "info"); render(); }
    if (cp) { navigator.clipboard?.writeText(cp.dataset.copy); showToast(`Copied ${cp.dataset.copy}.`, "success"); }
    const fixBtn = e.target.closest("[data-vfix]");
    const notBtn = e.target.closest("[data-vnot]");
    const sendBtn = e.target.closest("[data-vsend]");
    if (fixBtn) {
      const res = citizenVerify(fixBtn.dataset.vfix, getSession(), "fixed");
      if (!res) showToast("Your answer could not be recorded.", "error");
      else if (res.outcome === "confirmed") showToast("Thanks! The issue is now closed and the contractor gets paid.", "success", "Fix confirmed");
      else showToast("Thanks — your confirmation is counted.", "success");
      render();
    }
    if (notBtn) { disputeOpen = disputeOpen === notBtn.dataset.vnot ? null : notBtn.dataset.vnot; render(); }
    if (sendBtn) {
      const box = sendBtn.closest(".vdispute");
      const note = box.querySelector("[data-vnote]").value.trim();
      const file = box.querySelector("[data-vimg]").files?.[0];
      sendBtn.disabled = true;
      (file ? shrink(file) : Promise.resolve(null)).then((image) => {
        const res = citizenVerify(sendBtn.dataset.vsend, getSession(), "not-fixed", { note, image });
        disputeOpen = null;
        if (res) showToast("The issue is reopened and escalated to a senior engineer. The contractor payment is on hold.", "warning", "Reopened");
        else showToast("Your answer could not be recorded.", "error");
        render();
      });
    }
  });

  function shrink(file) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 720 / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL("image/jpeg", 0.7));
      };
      img.onerror = () => resolve(null);
      img.src = URL.createObjectURL(file);
    });
  }

  window.addEventListener("nivara:reports-changed", () => render());
  window.addEventListener("nivara:report-sent", () => render());
  window.addEventListener("online", () => render());
  window.addEventListener("offline", () => render());
  window.addEventListener("storage", (e) => { if (e.key === "nivara.reports") render(); });

  render();
}
