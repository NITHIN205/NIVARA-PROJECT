// Photo → auto-filled complaint, then auto-submit (report.html add-on).
//
// When the citizen adds a photo, it is sent to /api/analyze-photo, which
// returns category, urgency (severity), title, hazards and description. The
// form is filled in, the location is taken from GPS if it is still empty, and
// the report is submitted automatically after a short countdown that the
// citizen can cancel. Submission goes through the page's normal submit
// handler (js/report.js), so sign-in, duplicate detection and everything else
// behave exactly as when the button is pressed by hand.
//
// It does not modify js/report.js: it watches #imageGrid for the photo
// thumbnails report.js renders and reads the compressed image from them.

import { showToast } from "./ui.js?v=20261020d";

const COUNTDOWN_S = 4;
const LOCATION_WAIT_MS = 3 * 60 * 1000;

const form = document.getElementById("reportForm");
const grid = document.getElementById("imageGrid");
const submitBtn = document.getElementById("submitReport");

if (form && grid && submitBtn) init();

function init() {
  const f = {
    title: document.getElementById("title"),
    category: document.getElementById("category"),
    priority: document.getElementById("priority"),
    description: document.getElementById("description"),
    location: document.getElementById("location"),
  };

  const note = document.createElement("p");
  note.className = "form-hint";
  note.id = "autoFillNote";
  note.setAttribute("role", "status");
  note.hidden = true;
  note.style.margin = "4px 0 10px";
  submitBtn.parentNode.insertBefore(note, submitBtn);

  let analysedFor = null;   // first image of the batch already analysed
  let run = 0;              // bumps to cancel any pending wait/countdown
  let aiValues = {};        // what the AI filled, so it can be replaced next time
  let countingDown = false;

  function setNote(html) {
    note.innerHTML = html;
    note.hidden = !html;
  }

  function cancel(message) {
    run++;
    countingDown = false;
    setNote(message || "");
  }

  note.addEventListener("click", (e) => {
    if (e.target.closest("[data-cancel-auto]")) {
      e.preventDefault();
      cancel("Auto-submit cancelled. Review the details and press <b>Submit report for review</b>.");
    }
  });

  // The citizen editing a field during the countdown means they want to review.
  ["title", "category", "priority", "description"].forEach((k) => {
    f[k]?.addEventListener("input", (e) => {
      if (e.isTrusted && countingDown) cancel("Auto-submit paused because you edited the form. Press <b>Submit report for review</b> when ready.");
    });
  });

  function setField(el, key, value) {
    if (!el || value == null || value === "") return;
    const current = el.value.trim();
    // keep anything the citizen typed themselves
    if (key !== "priority" && current && current !== aiValues[key]) return;
    if (el.tagName === "SELECT" && ![...el.options].some((o) => o.value === value)) return;
    el.value = value;
    aiValues[key] = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const coordsNow = () => `${form.latitude?.value || ""},${form.longitude?.value || ""}`;
  // Coordinates left over from an earlier report don't count: when the
  // location box was empty, wait for a fresh pin / GPS fix / suggestion.
  let staleCoords = null;
  const locationReady = () =>
    !!(f.location?.value.trim() && form.latitude?.value && form.longitude?.value) &&
    coordsNow() !== staleCoords;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function analyse(dataUrl) {
    const myRun = ++run;
    setNote("🔎 Reading your photo and filling in the details…");
    showToast("Reading your photo…", "info", "Auto-fill");
    let result;
    try {
      const r = await fetch("/api/analyze-photo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: dataUrl }),
      });
      result = await r.json().catch(() => null);
      if (!r.ok || !result || !result.ok) throw new Error((result && result.error) || "http " + r.status);
    } catch (err) {
      console.warn("NIVARA: photo auto-fill unavailable.", err);
      if (myRun === run) setNote("Could not read the photo automatically — please fill in the details below.");
      return;
    }
    if (myRun !== run) return;

    if (!result.isCivicIssue) {
      setNote("This photo doesn't look like a public civic issue, so nothing was filled in. Please check the photo or describe the issue below.");
      showToast("No civic issue recognised in the photo.", "warning", "Auto-fill");
      return;
    }

    setField(f.title, "title", result.title);
    setField(f.category, "category", result.category);
    setField(f.priority, "priority", result.priority);
    setField(f.description, "description", result.description);
    showToast(`${result.category} · ${result.priority} urgency`, "success", "Details filled from your photo");

    // Location: use GPS if nothing has been chosen yet.
    staleCoords = f.location?.value.trim() ? null : coordsNow();
    if (!locationReady()) {
      if (!f.location?.value.trim()) document.getElementById("useLocation")?.click();
      setNote("📍 Details filled. Waiting for the location — allow location access, or search an address / drop a pin, and the report will submit automatically. <a href=\"#\" data-cancel-auto>Cancel auto-submit</a>");
      const until = Date.now() + LOCATION_WAIT_MS;
      while (!locationReady()) {
        if (myRun !== run) return;
        if (Date.now() > until) {
          setNote("Details filled. Add the location and press <b>Submit report for review</b>.");
          return;
        }
        await sleep(400);
      }
      await sleep(800); // let the address text settle after GPS / pin
    }
    if (myRun !== run) return;

    // Countdown, then submit through the normal handler.
    countingDown = true;
    for (let s = COUNTDOWN_S; s > 0; s--) {
      if (myRun !== run) return;
      setNote(`✅ All details filled. Submitting automatically in <b>${s}</b>… <a href="#" data-cancel-auto>Cancel</a>`);
      await sleep(1000);
    }
    if (myRun !== run) return;
    countingDown = false;
    if (submitBtn.disabled) { setNote(""); return; }
    if (!form.checkValidity()) {
      setNote("Almost there — please complete the highlighted field and press <b>Submit report for review</b>.");
      form.reportValidity();
      return;
    }
    setNote("");
    aiValues = {};
    form.requestSubmit(submitBtn);
  }

  // Watch the thumbnails report.js renders: start when the first photo of a
  // new batch appears; reset when the photos are cleared (e.g. after submit).
  new MutationObserver(() => {
    const first = grid.querySelector(".image-thumb img");
    if (!first) {
      if (analysedFor) cancel("");
      analysedFor = null;
      aiValues = {};
      return;
    }
    const src = first.getAttribute("src") || "";
    if (src && src !== analysedFor && src.startsWith("data:image/")) {
      analysedFor = src;
      analyse(src);
    }
  }).observe(grid, { childList: true });
}
