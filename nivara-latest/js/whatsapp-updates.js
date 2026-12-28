// My reports: shows that WhatsApp messages are on, with a test button. Only the
// account chosen on the server sees it (api/_lib/whatsapp.js); others see nothing.

import { getSession } from "./auth.js?v=20261020d";
import { showToast } from "./ui.js?v=20261020d";

const box = document.getElementById("whatsappUpdates");
const session = getSession();
const email = String(session?.email || "").trim().toLowerCase();

const PROBLEM = {
  190: "The WhatsApp access token has expired. Make a new one in Meta and run add-whatsapp again.",
  131030: "This phone is not on Meta's list of test numbers yet. Add it there first.",
  too_many: "That is enough tests for today.",
};

let key = "";
let phones = 0;
let busy = false;

async function call(mode) {
  const r = await fetch("/api/email-updates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode, key }) });
  return (await r.json().catch(() => null)) || { ok: false };
}

function render() {
  box.innerHTML = `<div role="status"><b>WhatsApp messages are on</b><p>${phones === 1 ? "1 phone gets" : `${phones} phones get`} a WhatsApp message each time one of your reports moves forward.</p></div><button class="btn btn-sm" type="button"${busy ? " disabled" : ""}>${busy ? "Please wait…" : "Send a test"}</button>`;
  box.hidden = false;
}

box?.addEventListener("click", async (e) => {
  if (!e.target.closest("button") || busy) return;
  busy = true; render();
  const r = await call("wa-test").catch(() => ({}));
  busy = false; render();
  if (r.sent && !r.code) showToast(r.plain ? "Sent. Meta is still approving NIVARA's text, so it arrives only if that phone wrote to the test number in the last 24 hours." : "Sent. Check WhatsApp.", "success");
  else showToast(PROBLEM[r.code] || `WhatsApp did not accept it${r.code ? ` (code ${Number(r.code) || "none"})` : ""}. Please try again in a minute.`, "error");
});

async function boot() {
  if (!box || !email || session.role === "authority") return;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nivara-reporter:${email}`));
  key = [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const r = await call("wa-status");
  if (!r.ok || !r.on) return;
  phones = Number(r.phones) || 0;
  render();
}
boot().catch(() => {});
