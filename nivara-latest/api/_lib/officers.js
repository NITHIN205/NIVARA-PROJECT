// Officer sign-in, checked on the server. These are the two DEMONSTRATION
// officers from js/auth.js, whose codes are shown on the sign-in page, so this
// is a demonstration of access control and not real protection. Before real
// use, give each officer a private code and remove the demo box.
const crypto = require("node:crypto");

const OFFICERS = [
  { employeeId: "NVR-OFF-2291", code: "secure@123" },
  { employeeId: "NVR-OFF-1180", code: "secure@123" },
];

const digest = (s) => crypto.createHash("sha256").update(String(s ?? "")).digest();

function checkOfficer(employeeId, code) {
  const found = OFFICERS.find((o) => o.employeeId === String(employeeId || "").trim().toUpperCase());
  return found && crypto.timingSafeEqual(digest(found.code), digest(code)) ? found : null;
}

module.exports = { checkOfficer };
