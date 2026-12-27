// "City news" section on the Home page: headlines, weather and air quality from
// /api/news, refreshed every hour (also while the page stays open).
import { escapeHtml } from "./ui.js?v=20261020d";

const TOPICS = { all: "All", civic: "Civic issues", roads: "Roads & construction", weather: "Weather", environment: "Environment" };
const FIRST = 6, HOUR = 36e5;
let data = null, topic = "all", open = false, failed = false, loading = false, loadedAt = 0;

const section = document.getElementById("news");
section.querySelector(".wrap").insertAdjacentHTML("beforeend", `
  <div class="nw-today" data-today hidden></div>
  <div class="nw-bar"><div class="nw-chips" role="group" aria-label="News topic" data-chips></div><small data-updated></small></div>
  <div class="nw-grid" data-grid aria-live="polite"></div>
  <div class="nw-foot"><button class="btn btn-sm" type="button" data-more hidden></button>
    <small>Headlines from the newspapers' own news feeds, sorted into topics automatically and refreshed every hour. Weather and air quality from <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a>.</small></div>`);
const $ = (s) => section.querySelector(s);

const SKY = [[0, "Clear sky", "☀️"], [2, "Partly cloudy", "⛅"], [3, "Cloudy", "☁️"], [48, "Fog", "🌫️"], [57, "Drizzle", "🌦️"], [67, "Rain", "🌧️"], [77, "Snow", "🌨️"], [82, "Showers", "🌧️"], [99, "Thunderstorm", "⛈️"]];
const sky = (code) => SKY.find(([max]) => code <= max) || SKY[3];
const AIR = [[50, "Good", "ok"], [100, "Moderate", "mid"], [150, "Unhealthy for sensitive people", "mid"], [200, "Unhealthy", "bad"], [300, "Very unhealthy", "bad"], [Infinity, "Hazardous", "bad"]];

function ago(t) {
  const m = Math.max(1, Math.round((Date.now() - t) / 6e4));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} day${m >= 2160 ? "s" : ""} ago`;
}

function renderToday() {
  const w = data?.weather, a = data?.air, box = $("[data-today]");
  box.hidden = !w && a?.aqi == null;
  const [, name, icon] = w ? sky(w.code) : [];
  const level = a?.aqi != null && AIR.find(([max]) => a.aqi <= max);
  box.innerHTML = (w ? `<div class="glass nw-now"><span class="nw-icon" aria-hidden="true">${icon}</span><div><small>Bengaluru now</small><strong>${Math.round(w.temp)}°C</strong><span>${name} · humidity ${Math.round(w.humidity)}% · wind ${Math.round(w.wind)} km/h</span></div></div>
    ${w.days.map((d, i) => `<div class="glass nw-day"><small>${i ? new Date(`${d.date}T12:00:00`).toLocaleDateString([], { weekday: "long" }) : "Today"}</small><b><span aria-hidden="true">${sky(d.code)[2]}</span> ${Math.round(d.max)}° / ${Math.round(d.min)}°</b><span>${d.rain == null ? sky(d.code)[1] : `${d.rain}% chance of rain`}</span></div>`).join("")}` : "")
    + (level ? `<div class="glass nw-day"><small>Air quality (US AQI)</small><b class="nw-${level[2]}">${Math.round(a.aqi)}</b><span>${level[1]}</span></div>` : "");
}

function render() {
  const all = data?.news || [];
  const rows = topic === "all" ? all : all.filter((n) => n.topic === topic);
  $("[data-chips]").innerHTML = Object.entries(TOPICS).map(([k, label]) => `<button type="button" class="nw-chip${k === topic ? " is-on" : ""}" aria-pressed="${k === topic}" data-topic="${k}">${label}${all.length ? `<i>${k === "all" ? all.length : all.filter((n) => n.topic === k).length}</i>` : ""}</button>`).join("");
  $("[data-updated]").textContent = data?.updatedAt ? `Updated ${ago(data.updatedAt)}` : "";
  $("[data-grid]").innerHTML = rows.length
    ? rows.slice(0, open ? rows.length : FIRST).map((n) => `<a class="glass nw-card" href="${escapeHtml(n.url)}" target="_blank" rel="noopener noreferrer"><span class="nw-tag is-${n.topic}">${TOPICS[n.topic]}</span><strong>${escapeHtml(n.title)}</strong><small>${escapeHtml(n.source)} · ${ago(n.at)} <span aria-hidden="true">↗</span></small></a>`).join("")
    : loading ? `<div class="glass nw-card nw-wait"></div>`.repeat(3)
    : `<div class="glass nw-empty">${failed || !all.length ? `The news could not be loaded just now. <button class="btn btn-sm" type="button" data-retry>Try again</button>` : "No recent headlines on this topic."}</div>`;
  const more = $("[data-more]");
  more.hidden = rows.length <= FIRST;
  more.textContent = open ? "Show fewer" : `Show all ${rows.length}`;
}

async function load() {
  if (loading) return;
  loading = true; render();
  try {
    const r = await fetch("/api/news");
    if (!r.ok) throw new Error(r.status);
    const next = await r.json();
    data = next.news.length || !data ? next : { ...data, weather: next.weather, air: next.air };
    failed = false;
  } catch { failed = true; }
  loading = false; loadedAt = Date.now();
  renderToday(); render();
}

section.addEventListener("click", (e) => {
  const chip = e.target.closest("[data-topic]");
  if (chip) { topic = chip.dataset.topic; open = false; render(); $(`[data-topic="${topic}"]`).focus(); }
  else if (e.target.closest("[data-more]")) { open = !open; render(); }
  else if (e.target.closest("[data-retry]")) load();
});
function tick() {
  if (document.hidden) return;
  if (Date.now() - (data?.updatedAt || 0) > HOUR && Date.now() - loadedAt > 2 * 6e4) load();
  else if (data?.updatedAt) $("[data-updated]").textContent = `Updated ${ago(data.updatedAt)}`;
}
setInterval(tick, 6e4);
document.addEventListener("visibilitychange", tick);
load();
if (location.hash === "#news") setTimeout(() => section.scrollIntoView(), 900);
