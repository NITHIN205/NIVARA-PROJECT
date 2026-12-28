// My reports: shows the SMS demo and how many messages are left. Only the
// account chosen on the server sees it (api/_lib/sms.js); others see nothing.

import { getSession } from "./auth.js?v=20261020d";

const box = document.getElementById("smsUpdates");
const session = getSession();
const email = String(session?.email || "").trim().toLowerCase();

async function boot() {
  if (!box || !email || session.role === "authority") return;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nivara-reporter:${email}`));
  const key = [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const show = async () => {
    const r = await fetch("/api/email-updates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "sms-status", key }) }).then((x) => x.json());
    if (!r.ok || !r.on) return;
    const left = Number(r.left) || 0;
    box.innerHTML = left
      ? `<div role="status"><b>SMS updates are on</b><p>We text you when a report is received and when it needs your check. ${left} SMS left.</p></div>`
      : `<div role="status"><b>SMS updates have ended</b><p>All SMS are used. Email and notifications still work.</p></div>`;
    box.hidden = false;
  };
  await show();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) show().catch(() => {}); });
}
boot().catch(() => {});
