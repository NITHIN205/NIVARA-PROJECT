// AI city officer card in the authority console: today's repair plan with the
// order of work, the team for each job and a route per officer.
// The plan is made each morning by /api/city-officer. If there is none yet
// when the console opens, it is made then, from the reports shown here.

import { escapeHtml, showToast } from "./ui.js?v=20261020d";
import { showRouteMap, onRouteMapLost, legInfo, focusStep, START, STEP_COLORS } from "./route-map.js?v=20261227r";

const KEY = "nivara.cityPlan";
const day = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);

let plan = null, busy = false, failed = false, asked = false, open = false, checked = false;
let deps = null; // { card, getReports, assign, review }

const cached = () => { try { const p = JSON.parse(localStorage.getItem(KEY)); return p && p.day === day() ? p : null; } catch { return null; } };
const keep = (p) => { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* shown, not kept */ } };

async function call(body) {
  const token = localStorage.getItem("nivara.officerToken");
  const r = await fetch("/api/city-officer", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok || !j.ok) throw Object.assign(new Error(j.error || r.status), { status: r.status });
  return j.plan;
}

// Only what planning needs: no photos, names or email addresses.
const slim = (r) => ({
  id: r.id, title: r.title, category: r.category, priority: r.priority, status: r.status, ward: r.ward, location: r.location,
  department: r.department, severity: r.severity, reportedAt: r.reportedAt, slaHours: r.slaHours, reopenCount: r.reopenCount,
  officer: r.officer ? { name: r.officer.name, employeeId: r.officer.employeeId } : null, latitude: r.latitude, longitude: r.longitude,
});

const OPEN = (r) => !["Resolved", "Verifying"].includes(r.status);

/** The plan without the reports that have been deleted since it was made. */
function current(p, live) {
  const jobs = p.jobs.filter((j) => live.has(j.id));
  if (jobs.length === p.jobs.length) return p;
  const routes = p.routes.map((r) => ({ ...r, stops: r.stops.filter((s) => live.has(s.id)) })).filter((r) => r.stops.length);
  return { ...p, jobs, routes };
}

/** Deleted reports in the plan, or nothing to put on the map although there are open reports with a place. */
function outdated(p) {
  const reports = deps.getReports();
  const ids = new Set(reports.map((r) => r.id));
  return p.jobs.some((j) => !ids.has(j.id)) || (!p.routes.length && reports.some((r) => OPEN(r) && r.latitude != null && r.longitude != null));
}

async function load(fresh) {
  if (busy) return;
  busy = true; failed = false; render();
  try {
    let next = fresh ? null : cached() || await call({ mode: "today" });
    if (!next) next = await call({ mode: "plan", reports: deps.getReports().filter(OPEN).map(slim) });
    plan = next; step = null; keep(plan);
  } catch (err) {
    failed = true;
    if (fresh) showToast(err.status === 429 ? "That's a lot of new plans. Try again in an hour." : "The plan could not be made. Try again in a moment.", "error");
  }
  busy = false; render();
}

function mapsLink(route) {
  const p = route.stops.slice(0, 10).map((s) => `${s.lat},${s.lng}`);
  const q = new URLSearchParams({ api: "1", travelmode: "driving", origin: `${START.lat},${START.lng}`, destination: p[p.length - 1] });
  if (p.length > 1) q.set("waypoints", p.slice(0, -1).join("|"));
  return `https://www.google.com/maps/dir/?${q}`;
}

function routeSketch(routes) {
  const W = 420, H = 250, pad = 26;
  const pts = routes.flatMap((r) => r.stops);
  if (!pts.length) return "";
  const xs = pts.map((p) => p.lng), ys = pts.map((p) => p.lat);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  const span = Math.max((Math.max(...xs) - minX) / W, (Math.max(...ys) - minY) / H, 1e-5);
  const offX = (W - (Math.max(...xs) - minX) / span * ((W - 2 * pad) / W)) / 2, offY = (H - (Math.max(...ys) - minY) / span * ((H - 2 * pad) / H)) / 2;
  const at = (p) => [offX + ((p.lng - minX) / span) * ((W - 2 * pad) / W), H - offY - ((p.lat - minY) / span) * ((H - 2 * pad) / H)];
  return `<svg class="co-map" viewBox="0 0 ${W} ${H}" role="img" aria-label="Sketch of today's routes">
    ${routes.map((r, i) => `<polyline points="${r.stops.map((s) => at(s).map((n) => n.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="${STEP_COLORS[i % STEP_COLORS.length]}" stroke-width="2.5" stroke-linejoin="round" stroke-dasharray="6 5" opacity=".75"/>`).join("")}
    ${routes.map((r, i) => r.stops.map((s, n) => { const [x, y] = at(s); return `<g><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10" fill="#02060a" stroke="${STEP_COLORS[i % STEP_COLORS.length]}" stroke-width="2.5"/><text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="700" fill="#eaf6ff">${n + 1}</text><title>${escapeHtml(r.officer.name)}: ${escapeHtml(s.title)}</title></g>`; }).join("")).join("")}
  </svg>`;
}

function jobHtml(j, i, live) {
  const done = live && ["Resolved", "Verifying"].includes(live.status);
  const officer = live?.officer || (j.alreadyAssigned ? j.officer : null);
  return `<li class="co-job${done ? " is-done" : ""}">
    <span class="co-rank">${i + 1}</span>
    <div class="co-main">
      <strong>${escapeHtml(j.title)}</strong>
      <span class="co-tags"><i class="co-tag is-${escapeHtml(j.priority.toLowerCase())}">${escapeHtml(j.priority)}</i>${j.overdue ? `<i class="co-tag is-critical">Overdue</i>` : ""}<small>${escapeHtml(j.id)} · ${escapeHtml(j.location)}</small></span>
      <p>${escapeHtml(j.why)}</p>
      ${j.step ? `<p class="co-step"><b>First step:</b> ${escapeHtml(j.step)}</p>` : ""}
    </div>
    <div class="co-side">
      <small>${escapeHtml(j.team)}</small>
      <b>${escapeHtml((officer || j.officer)?.name || "—")}</b>
      ${done ? `<span class="co-ok">✓ ${live.status === "Resolved" ? "Fixed" : "Fix claimed"}</span>`
        : !live ? `<span class="co-ok">Removed</span>`
        : officer ? `<span class="co-ok">✓ Assigned</span>`
        : j.officer ? `<button class="btn btn-sm btn-primary" type="button" data-co-assign="${escapeHtml(j.id)}">Send team</button>` : ""}
      ${live ? `<button class="btn btn-sm" type="button" data-co-review="${escapeHtml(j.id)}">Review</button>` : ""}
    </div>
  </li>`;
}

function render() {
  if (!deps) return;
  const live = new Map(deps.getReports().map((r) => [r.id, r]));
  const head = `<div class="hs-head">
      <div><p class="kicker">AI city officer · ${new Date().toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}</p><h3>Today's repair plan</h3></div>
      <button class="btn btn-sm" type="button" data-co-refresh ${busy ? "disabled" : ""}>${busy ? "Planning…" : plan ? "↻ New plan" : "Make today's plan"}</button>
    </div>`;
  if (!plan) {
    deps.card.innerHTML = head + `<p class="side-card__sub">${busy ? "Reading every open report and planning the day…" : failed ? "The plan could not be made just now. Everything else in the console works as usual." : ""}</p>`;
    return;
  }
  const shownPlan = current(plan, live);
  const waiting = shownPlan.jobs.filter((j) => j.officer && live.get(j.id) && !live.get(j.id).officer && !["Resolved", "Verifying"].includes(live.get(j.id).status));
  const shown = open ? shownPlan.jobs : shownPlan.jobs.slice(0, 5);
  deps.card.innerHTML = head + `
    <p class="co-brief">${escapeHtml(plan.briefing)}</p>
    ${plan.watch ? `<p class="co-watch"><b>Watch:</b> ${escapeHtml(plan.watch)}</p>` : ""}
    ${shownPlan.jobs.length ? `
    <div class="co-body">
      <div>
        <ol class="co-list">${shown.map((j, i) => jobHtml(j, i, live.get(j.id))).join("")}</ol>
        <div class="co-foot">
          ${shownPlan.jobs.length > 5 ? `<button class="btn btn-sm" type="button" data-co-more>${open ? "Show fewer" : `Show all ${shownPlan.jobs.length}`}</button>` : ""}
          ${waiting.length > 1 ? `<button class="btn btn-sm btn-primary" type="button" data-co-all>Assign all ${waiting.length} jobs</button>` : ""}
        </div>
      </div>
      <aside class="co-routes">
        ${routesHtml(shownPlan)}
      </aside>
    </div>` : ""}
    <p class="co-note">${plan.ai ? `Written by AI (${escapeHtml(plan.ai)})` : "Made from NIVARA's rules, because no AI answered"} at ${new Date(plan.madeAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} from ${plan.open} open reports. Check before sending crews; distances are estimates.</p>`;
  if (shownPlan.routes.length) showRouteMap(deps.card.querySelector("[data-co-map]"), withPlaces(pickedRoute(shownPlan.routes), shownPlan.jobs), renderRoutes);
}

/* ---------- repair routes: one officer at a time ---------- */
let picked = null; // employeeId of the officer whose route is on the map
let step = null; // number of the step picked in the list
const pickedRoute = (routes) => routes.find((r) => r.officer.employeeId === picked) || routes[0];
const kmText = (metres) => `${(metres / 1000).toFixed(1)} km`;

/** The route with a short place name for each stop. */
function withPlaces(route, jobs) {
  return { ...route, stops: route.stops.map((s) => {
    const place = String(jobs.find((j) => j.id === s.id)?.location || "").split(",")[0].trim();
    return { ...s, place: /[a-z]/i.test(place) ? place.slice(0, 32) : "" };
  }) };
}

function routesHtml(p) {
  if (!p.routes.length) return `<h4>Repair routes</h4><p class="side-card__sub">No jobs with a map location.</p>`;
  const on = pickedRoute(p.routes);
  return `<h4>Repair routes</h4>
    <p class="co-hint">Pick an officer to see the route. Pick a step to see only that part.</p>
    <div data-co-map>${routeSketch([on])}</div>
    <div data-co-list>${routeListHtml(p)}</div>`;
}

function routeListHtml(p) {
  const on = pickedRoute(p.routes);
  return p.routes.map((r) => {
      const legs = legInfo(r), open = r === on, places = withPlaces(r, p.jobs).stops;
      const total = legs ? `${kmText(legs.reduce((n, l) => n + l.metres, 0))} · about ${legs.reduce((n, l) => n + l.minutes, 0)} min` : `about ${r.km} km`;
      return `<div class="co-route${open ? " is-on" : ""}">
        <button type="button" data-co-officer="${escapeHtml(r.officer.employeeId)}" aria-pressed="${open}"><b>${escapeHtml(r.officer.name)}</b><small>${escapeHtml(r.team)} · ${r.stops.length} stop${r.stops.length > 1 ? "s" : ""} · ${total}</small></button>
        <a class="btn btn-sm" href="${escapeHtml(mapsLink(r))}" target="_blank" rel="noopener">Google Maps ↗</a>
        ${open ? `<ol class="co-steps">
          <li><i>S</i><div><b>Start</b><small>City centre</small></div></li>
          ${places.map((s, i) => `<li><button type="button" data-co-step="${i}" aria-pressed="${step === i}" class="${step === i ? "is-on" : ""}"><i style="border-color:${STEP_COLORS[i % STEP_COLORS.length]}">${i + 1}</i><div><b>${escapeHtml(s.place || s.title)}</b><small>${s.place ? escapeHtml(s.title) : ""}</small></div>${legs ? `<em>${kmText(legs[i].metres)}<br>${legs[i].minutes} min</em>` : ""}</button></li>`).join("")}
        </ol>` : ""}
      </div>`;
  }).join("");
}

/** Redraws the list and the route only, so the map stays where it is. */
function renderRoutes() {
  const list = deps.card.querySelector("[data-co-list]");
  if (!plan || !list) return render();
  const p = current(plan, new Map(deps.getReports().map((r) => [r.id, r])));
  if (!p.routes.length) return render();
  const focus = document.activeElement?.closest?.("[data-co-officer], [data-co-step]");
  const again = focus && list.contains(focus) ? (focus.dataset.coOfficer ? `[data-co-officer="${focus.dataset.coOfficer}"]` : `[data-co-step="${focus.dataset.coStep}"]`) : "";
  list.innerHTML = routeListHtml(p);
  if (again) list.querySelector(again)?.focus({ preventScroll: true });
  showRouteMap(deps.card.querySelector("[data-co-map]"), withPlaces(pickedRoute(p.routes), p.jobs), renderRoutes);
}

/** Called whenever the console redraws. */
export function renderCityOfficer(options) {
  if (!deps) {
    deps = options;
    plan = cached();
    onRouteMapLost(render);
    deps.card.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.matches("[data-co-refresh]")) load(true);
      else if (b.matches("[data-co-more]")) { open = !open; render(); }
      else if (b.dataset.coReview) deps.review(b.dataset.coReview);
      else if (b.dataset.coAssign) send([b.dataset.coAssign]);
      else if (b.dataset.coOfficer) { picked = b.dataset.coOfficer; step = null; renderRoutes(); }
      else if (b.dataset.coStep) { const n = Number(b.dataset.coStep); step = step === n ? null : n; focusStep(step); renderRoutes(); }
      else if (b.matches("[data-co-all]")) send(plan.jobs.map((j) => j.id));
    });
  }
  render();
  // Give the shared database a moment, so the plan covers other devices too.
  if (!plan && !asked) { asked = true; setTimeout(() => load(false), 2500); }
  // Once the shared reports have arrived, replace a plan that no longer fits.
  if (!checked) { checked = true; setTimeout(async function check() { if (busy) return setTimeout(check, 3000); if (plan && outdated(plan)) load(true); }, 12000); }
}

function send(ids) {
  const live = new Map(deps.getReports().map((r) => [r.id, r]));
  const jobs = plan.jobs.filter((j) => ids.includes(j.id) && j.officer && live.get(j.id) && !live.get(j.id).officer && !["Resolved", "Verifying"].includes(live.get(j.id).status));
  jobs.forEach((j) => deps.assign(j.id, j.officer));
  if (jobs.length) showToast(jobs.length === 1 ? `${jobs[0].officer.name} is on ${jobs[0].id}.` : `${jobs.length} jobs assigned.`, "success", "Team sent");
}
