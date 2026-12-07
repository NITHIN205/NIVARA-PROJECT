import { delay, readLocalList, writeLocalList } from "./api.js?v=20261020d";
const KEY = "nivara.reports";
// Citizen-facing totals represent reports submitted in this browser. Authority
// demo fixtures remain in reports.json for the operational screens.
export async function listReports() {
  await delay(80);
  return readLocalList(KEY);
}
export async function createReport(report) {
  await delay(450);
  const created = {
    id: `NVR-${String(Date.now()).slice(-5)}`,
    status: "Reported",
    priority: report.priority || "Medium",
    reportedAt: new Date().toLocaleString(),
    updates: ["Report received"],
    ...report,
    department: report.department || ({ Pothole: "Roads & Civil Works", "Road Damage": "Roads & Civil Works", Sidewalk: "Roads & Civil Works", Garbage: "Sanitation", Streetlight: "Electrical Quick Response", Drainage: "Water & Drainage", Water: "Water & Drainage" }[report.category] || "Roads & Civil Works"),
    ward: report.ward || "Ward pending",
    slaHours: report.slaHours ?? ({ Critical: 4, High: 12, Medium: 24, Low: 36 }[report.priority] || 24),
  };
  writeLocalList(KEY, [created, ...readLocalList(KEY)]);
  window.dispatchEvent(
    new CustomEvent("nivara:report-created", { detail: created }),
  );
  return created;
}
export async function updateReport(id, patch) {
  const items = readLocalList(KEY);
  const updated = items.map((item) =>
    item.id === id ? { ...item, ...patch } : item,
  );
  writeLocalList(KEY, updated);
  return updated.find((item) => item.id === id) || null;
}
