// Report updates that start by themselves when somebody has an account:
//   email      the address is sent to the server once (api/email-updates.js)
//   pop-ups    this device is connected as soon as the browser allows it
// Browsers show their own "Allow notifications?" question, which a page cannot
// skip and may ask only when something is pressed: "Create my account" and
// "Sign in" do it, or else the first press on a page.

import { getSession } from "./auth.js?v=20261020d";

const API = "/api/email-updates";
const OWNER = "nivara.pushOwner"; // whose reports this device is told about
const ASKED = "nivara.pushAsked"; // when the question was last closed without an answer
const JOINED = "nivara.joined"; // this visit: whose address the server already has
const ASK_AGAIN_MS = 7 * 864e5;
const able = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const get = (box, k) => { try { return box().getItem(k) || ""; } catch { return ""; } };
const put = (box, k, v) => { try { box().setItem(k, v); } catch { /* storage blocked */ } };
const local = () => localStorage, visit = () => sessionStorage;

async function call(payload, keepalive = false) {
  const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), keepalive });
  return (await r.json().catch(() => null)) || { ok: false };
}

function citizen() {
  const s = getSession();
  const email = String(s?.email || "").trim().toLowerCase();
  return s && s.role !== "authority" && email.includes("@") && !email.endsWith("@nivara.demo") ? email : "";
}

async function keyOf(email) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nivara-reporter:${email}`));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------- email */

async function startEmail(email) {
  if (get(visit, JOINED) === email) return;
  // keepalive: the page may be left right after signing up
  if ((await call({ mode: "join", email }, true)).ok) put(visit, JOINED, email);
}

/* ----------------------------------------------------------------- pop-ups */

const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function connectDevice(email) {
  if (!able || Notification.permission !== "granted") return;
  const key = await keyOf(email), before = get(local, OWNER);
  const manager = (await navigator.serviceWorker.ready).pushManager;
  let sub = await manager.getSubscription();
  if (sub && before === key && (await call({ mode: "push-status", key, endpoint: sub.endpoint })).on) return;
  const { ok, publicKey } = await call({ mode: "push-key" });
  if (!ok) return;
  const make = () => manager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
  sub = await make().catch(async (err) => { // made with an older key
    if (!sub) throw err;
    await sub.unsubscribe();
    return make();
  });
  if (before && before !== key) await call({ mode: "push-off", key: before, endpoint: sub.endpoint });
  if ((await call({ mode: "push-on", key, device: sub.toJSON() })).ok) put(local, OWNER, key);
}

function ask() {
  if (!able || Notification.permission !== "default" || window.nivaraAsking) return;
  if (Date.now() - Number(get(local, ASKED) || 0) < ASK_AGAIN_MS) return;
  // js/login.js waits for this before it opens the next page.
  window.nivaraAsking = Notification.requestPermission().then((answer) => {
    put(local, ASKED, String(Date.now()));
    if (answer === "granted") start();
  }).catch(() => {});
}

/* ------------------------------------------------------------------- start */

let running = false;
async function start() {
  const email = citizen();
  if (!email || running) return;
  running = true;
  await Promise.allSettled([startEmail(email), connectDevice(email)]);
  running = false;
}

document.addEventListener("submit", (e) => {
  if (!["citizenSignupForm", "citizenSigninForm"].includes(e.target.id)) return;
  const filled = [...e.target.querySelectorAll("input[required]")].every((i) => i.value.trim() && i.validity.valid);
  const terms = e.target.querySelector("#signupTerms");
  if (filled && (!terms || terms.checked)) ask();
}, true);
document.addEventListener("click", (e) => {
  if (citizen() && !e.target.closest("a[href]")) ask();
}, true);
window.addEventListener("nivara:session-changed", () => start());
start();
