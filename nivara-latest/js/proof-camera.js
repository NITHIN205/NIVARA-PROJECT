// Fix-proof camera for officers.
// Proof can only come from the live camera (no gallery or file uploads) and is
// checked before it can be submitted:
//   • taken on site: GPS within PROOF_MAX_DISTANCE_M of the reported spot
//   • taken now: after repair work started, with a fresh GPS fix
//   • not a reused photo: compared with every earlier proof on this device
//   • not the problem photo again: compared with the citizen's own photo
// The citizen's photo is shown as a faint overlay so the "after" shot is taken
// from the same angle, which makes before/after easy to compare.

import { escapeHtml } from "./ui.js?v=20261020d";
import { aiCheckRepair, AI_VERDICT_TEXT } from "./ai-verify.js?v=20261224ai";
import {
  readReports, distanceMeters, imageDHash, hashDistance, PROOF_MAX_DISTANCE_M,
} from "./store.js?v=20261224v";

// Hamming distance (of 64 bits). Photo hashes can't reliably tell "the same
// photo" from "the same spot after repair", so only near-copies are blocked;
// a merely similar shot is flagged for the citizen to look at closely.
const REUSE_LIMIT = 3;       // near-copy of a photo already used as proof → blocked
const UNCHANGED_LIMIT = 3;   // near-copy of the citizen's problem photo → blocked
const SIMILAR_LIMIT = 8;     // similar to the problem photo → allowed, but flagged
const FIX_MAX_AGE_MS = 60_000;

function compress(source, w, h, max = 960, quality = 0.72) {
  const scale = Math.min(1, max / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}

function knownProofHashes(exceptId) {
  const out = [];
  readReports().forEach((r) => {
    (r.proofHistory || []).forEach((h) => h.hash && out.push({ id: r.id, hash: h.hash, own: r.id === exceptId }));
  });
  return out;
}

/**
 * Opens the proof camera for a report. Resolves with a proof object
 * ({ source:"live-camera", image, hash, takenAt, lat, lng, accuracy, distanceM, checks })
 * or null if the officer closes it.
 */
export function captureFixProof(report) {
  return new Promise((resolve) => {
    const before = (report.images || [])[0] || null;
    const hasSpot = Number.isFinite(report.latitude) && Number.isFinite(report.longitude);
    const wrap = document.createElement("div");
    wrap.className = "proofcam";
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.setAttribute("aria-label", "Fix proof camera");
    wrap.innerHTML = `
      <div class="proofcam__card">
        <div class="proofcam__head">
          <div>
            <p class="kicker">Fix proof · ${escapeHtml(report.id)}</p>
            <h3>${escapeHtml(report.title)}</h3>
          </div>
          <button class="modal-close" type="button" data-pc-close aria-label="Close">×</button>
        </div>
        <div class="proofcam__stage">
          <video playsinline muted autoplay></video>
          ${before ? `<img class="proofcam__ghost" src="${before}" alt="" />` : ""}
          <img class="proofcam__shot" alt="Captured proof" hidden />
          <div class="proofcam__msg">Starting camera…</div>
          <span class="proofcam__live"><i></i> LIVE CAMERA</span>
        </div>
        ${before ? `<label class="proofcam__ghostctl"><span>Reported photo overlay</span><input type="range" min="0" max="80" value="35" data-pc-ghost /><small>line it up, then shoot from the same angle</small></label>` : ""}
        <ul class="proofcam__checks" data-pc-checks>
          <li data-k="live"><b>Live camera</b><span>Starting camera…</span></li>
          <li data-k="site"><b>On site</b><span>${hasSpot ? `Must be within ${PROOF_MAX_DISTANCE_M} m of the reported spot` : "Report has no GPS spot — your location is recorded"}</span></li>
          <li data-k="time"><b>Taken now</b><span>After repair work started</span></li>
          <li data-k="reuse"><b>New photo</b><span>Not a photo already used as proof</span></li>
          <li data-k="changed"><b>Shows a change</b><span>${before ? "Not the same as the reported problem photo" : "No reported photo to compare"}</span></li>
          <li data-k="ai"><b>AI repair check</b><span>${before ? "AI compares the before and after photos" : "AI checks the proof photo"}</span></li>
        </ul>
        <textarea class="form-control proofcam__note" data-pc-note placeholder="What was done? e.g. Patched with hot-mix, compacted and levelled."></textarea>
        <div class="proofcam__actions">
          <span class="proofcam__gps" data-pc-gps>Getting GPS…</span>
          <button class="btn btn-sm" type="button" data-pc-retake hidden>Retake</button>
          <button class="btn btn-sm btn-primary" type="button" data-pc-shoot disabled>◉ Capture</button>
          <button class="btn btn-sm btn-primary" type="button" data-pc-submit hidden disabled>Submit proof →</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add("is-open"));

    const $ = (s) => wrap.querySelector(s);
    const video = $("video"), shotImg = $(".proofcam__shot"), msg = $(".proofcam__msg");
    const ghost = $(".proofcam__ghost"), gpsEl = $("[data-pc-gps]");
    const shootBtn = $("[data-pc-shoot]"), retakeBtn = $("[data-pc-retake]"), submitBtn = $("[data-pc-submit]");
    let stream = null, watchId = null, fix = null, proof = null, beforeHash = null, closed = false;
    let aiRun = 0;

    if (before) imageDHash(before).then((h) => { beforeHash = h; }).catch(() => {});
    $("[data-pc-ghost]")?.addEventListener("input", (e) => { if (ghost) ghost.style.opacity = e.target.value / 100; });
    if (ghost) ghost.style.opacity = 0.35;

    function setCheck(k, ok, text) {
      const li = wrap.querySelector(`[data-k="${k}"]`);
      li.classList.toggle("is-ok", ok === true);
      li.classList.toggle("is-bad", ok === false);
      if (text) li.querySelector("span").textContent = text;
    }

    function close(result) {
      if (closed) return;
      closed = true;
      stream?.getTracks().forEach((t) => t.stop());
      if (watchId != null) navigator.geolocation?.clearWatch(watchId);
      wrap.classList.remove("is-open");
      setTimeout(() => wrap.remove(), 200);
      document.removeEventListener("keydown", onKey);
      resolve(result);
    }
    const onKey = (e) => { if (e.key === "Escape") close(null); };
    document.addEventListener("keydown", onKey);
    $("[data-pc-close]").addEventListener("click", () => close(null));

    // Camera — live only. Opens the device's main photo camera: the back
    // camera on phones and tablets, the normal camera anywhere else.
    const stopStream = () => stream?.getTracks().forEach((t) => t.stop());
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera API");
        const size = { width: { ideal: 1280 }, height: { ideal: 960 } };
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, ...size }, audio: false })
          .catch(() => navigator.mediaDevices.getUserMedia({ video: true, audio: false }));
        if (closed) { stopStream(); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});
        msg.hidden = true;
        setCheck("live", true, "Gallery uploads are not accepted");
        shootBtn.disabled = false;
      } catch {
        msg.textContent = "Camera needed. Proof has to be taken live on site with this device's camera — gallery photos and uploads are not accepted. Allow camera access and try again.";
        msg.classList.add("is-error");
        setCheck("live", false, "Camera unavailable or blocked");
      }
    })();

    // GPS — keep a fresh fix while the camera is open.
    if (navigator.geolocation) {
      watchId = navigator.geolocation.watchPosition(
        (p) => {
          fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy || 0, at: Date.now() };
          const d = hasSpot ? distanceMeters(fix, { lat: report.latitude, lng: report.longitude }) : null;
          gpsEl.textContent = d == null ? `GPS ±${Math.round(fix.accuracy)} m` : `${Math.round(d)} m from the reported spot · GPS ±${Math.round(fix.accuracy)} m`;
          gpsEl.classList.toggle("is-bad", d != null && d - Math.min(fix.accuracy, PROOF_MAX_DISTANCE_M) > PROOF_MAX_DISTANCE_M);
        },
        () => { gpsEl.textContent = "Location blocked — turn on location to submit proof"; gpsEl.classList.add("is-bad"); },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
      );
    } else {
      gpsEl.textContent = "This device has no GPS";
      gpsEl.classList.add("is-bad");
    }

    shootBtn.addEventListener("click", async () => {
      const w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) return;
      const image = compress(video, w, h);
      const takenAt = Date.now();
      shotImg.src = image; shotImg.hidden = false; video.hidden = true; if (ghost) ghost.hidden = true;
      shootBtn.hidden = true; retakeBtn.hidden = false; submitBtn.hidden = false; submitBtn.disabled = true;

      const hash = await imageDHash(image);
      const checks = { live: { ok: true, text: "Gallery uploads are not accepted" } };

      // On site
      const freshFix = fix && takenAt - fix.at < FIX_MAX_AGE_MS ? fix : null;
      let distanceM = null;
      if (!freshFix) {
        checks.site = { ok: false, text: "No fresh GPS fix — wait for GPS and retake" };
      } else if (hasSpot) {
        distanceM = distanceMeters(freshFix, { lat: report.latitude, lng: report.longitude });
        const slack = Math.min(freshFix.accuracy, PROOF_MAX_DISTANCE_M);
        const ok = distanceM - slack <= PROOF_MAX_DISTANCE_M;
        checks.site = { ok, text: ok ? `${Math.round(distanceM)} m from the reported spot` : `${Math.round(distanceM)} m away — go to the reported spot (max ${PROOF_MAX_DISTANCE_M} m)` };
      } else {
        checks.site = { ok: true, text: `Location recorded (±${Math.round(freshFix.accuracy)} m)` };
      }

      // Taken now, after work started
      const startedAt = Date.parse(report.startedAt || report.acknowledgedAt || report.reportedAt);
      const timeOk = !Number.isFinite(startedAt) || takenAt >= startedAt;
      checks.time = { ok: timeOk, text: timeOk ? new Date(takenAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Device clock is earlier than the work start — fix the clock" };

      // Reused photo
      const match = knownProofHashes(report.id).map((p) => ({ ...p, d: hashDistance(hash, p.hash) })).sort((a, b) => a.d - b.d)[0];
      const reused = match && match.d <= REUSE_LIMIT;
      checks.reuse = { ok: !reused, text: reused ? `Matches a photo already used as proof on ${match.id}` : "No match with earlier proof photos" };

      // Unchanged from the reported photo
      if (beforeHash) {
        const d = hashDistance(hash, beforeHash);
        const same = d <= UNCHANGED_LIMIT;
        const similar = !same && d <= SIMILAR_LIMIT;
        checks.changed = {
          ok: !same, warn: similar,
          text: same ? "This is the reported problem photo again" : similar ? "Similar to the reported photo — the citizen will be asked to check closely" : "Different from the reported problem photo",
        };
      } else {
        checks.changed = { ok: true, text: "No reported photo to compare" };
      }

      Object.entries(checks).forEach(([k, c]) => { setCheck(k, c.ok, c.text); wrap.querySelector(`[data-k="${k}"]`).classList.toggle("is-warn", !!c.warn); });
      const allOk = Object.values(checks).every((c) => c.ok);
      proof = allOk ? {
        source: "live-camera",
        image, hash, takenAt: new Date(takenAt).toISOString(),
        lat: freshFix?.lat ?? null, lng: freshFix?.lng ?? null, accuracy: freshFix ? Math.round(freshFix.accuracy) : null,
        distanceM: distanceM == null ? null : Math.round(distanceM),
        checks,
      } : null;
      submitBtn.disabled = true;
      if (!allOk) { setCheck("ai", null, "Runs once the checks above pass"); return; }

      // AI repair verification: advisory — shown to the citizen and the console.
      const token = ++aiRun;
      setCheck("ai", null, "AI is comparing the photos…");
      wrap.querySelector('[data-k="ai"]').classList.add("is-busy");
      const ai = await aiCheckRepair({ before, after: image, category: report.category });
      if (token !== aiRun || closed) return;
      const aiLi = wrap.querySelector('[data-k="ai"]');
      aiLi.classList.remove("is-busy");
      const pct = ai.confidence != null ? ` (${Math.round(ai.confidence * 100)}% sure)` : "";
      const text = ai.verdict === "unavailable" ? AI_VERDICT_TEXT.unavailable
        : `${AI_VERDICT_TEXT[ai.verdict]}${pct}${ai.summary ? " — " + ai.summary : ""}`;
      setCheck("ai", ai.verdict === "fixed" ? true : ai.verdict === "not_fixed" ? false : null, text);
      aiLi.classList.toggle("is-warn", ai.verdict === "unclear" || ai.verdict === "unavailable");
      if (ai.verdict === "not_fixed") aiLi.classList.add("is-advisory");
      if (proof) proof.aiCheck = ai;
      submitBtn.disabled = !proof;
    });

    retakeBtn.addEventListener("click", () => {
      proof = null;
      aiRun++;
      shotImg.hidden = true; video.hidden = false; if (ghost) ghost.hidden = false;
      shootBtn.hidden = false; retakeBtn.hidden = true; submitBtn.hidden = true;
      shootBtn.disabled = false;
      ["site", "time", "reuse", "changed", "ai"].forEach((k) => setCheck(k, null));
      wrap.querySelector('[data-k="ai"]').classList.remove("is-warn", "is-busy", "is-advisory");
    });

    submitBtn.addEventListener("click", () => {
      if (!proof) return;
      close({ ...proof, note: $("[data-pc-note]").value.trim() });
    });
  });
}
