// Camera pothole detection for Drive mode.
//
// Looks at the road through the phone's camera (or a test video / photo) and
// draws a box around every pothole the AI sees. Everything runs on the phone:
// no picture is sent anywhere unless Drive mode logs a report with it.
//
// One glance is never enough: a pothole counts only after it has been seen in
// CONFIRM_SEEN frames with a best score of at least CONFIRM_SCORE.
//
// Model: YOLO26n fine-tuned on Indian road photos (RDD2022 India and others)
// by github.com/sushant758/Pothole-Detection-Project, AGPL-3.0 (Ultralytics).

const SIZE = 640;
const MODEL_URL = "assets/models/pothole.onnx";
const SHOW_SCORE = 0.4;
const CONFIRM_SCORE = 0.65;
const CONFIRM_SEEN = 3;
const FORGET_MS = 2500;
// Rough size and distance from one camera: phone about 1.2 m above the road,
// roughly level, horizon a little above the middle of the picture.
const CAMERA_HEIGHT_M = 1.2;
const HORIZON = 0.45;

/** Estimated width and distance (metres), or null above the horizon. */
export function estimate(box, frameW, frameH) {
  const below = box.y + box.h - HORIZON * frameH;
  if (below < frameH * 0.03) return null;
  return { width: (box.w * CAMERA_HEIGHT_M) / below, distance: (CAMERA_HEIGHT_M * Math.max(frameW, frameH) * 0.8) / below };
}

/**
 * Size grade. The estimate runs high for potholes far away or when the phone
 * is tilted, and the grade sets a charge, so the pothole must also take up
 * enough of the picture (share) and be near enough (low: how far down the
 * picture it reaches). When in doubt the smaller grade is used.
 */
export function severityFrom(width, share, low) {
  return width >= 0.9 && share >= 0.22 && low >= 0.65 ? "big" : width >= 0.45 && share >= 0.1 && low >= 0.52 ? "moderate" : "small";
}

const overlap = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / (a.w * a.h + b.w * b.h - w * h) : 0;
};
const near = (a, b) => Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2) < 0.9 * Math.max(a.w, b.w, a.h, b.h);

/** Follows each pothole from frame to frame. */
export function createTracker() {
  let tracks = [], nextId = 1;
  return {
    update(boxes, now) {
      tracks = tracks.filter((t) => now - t.at < FORGET_MS);
      const free = new Set(tracks);
      for (const b of [...boxes].sort((a, c) => c.score - a.score)) {
        let best = null, bestBy = 0;
        for (const t of free) {
          const by = overlap(t.box, b) + (near(t.box, b) ? 0.2 : 0);
          if (by > 0.15 && by > bestBy) { best = t; bestBy = by; }
        }
        if (!best) { best = { id: nextId++, seen: 0, top: 0, confirmed: false }; tracks.push(best); } else free.delete(best);
        Object.assign(best, { box: b, at: now, seen: best.seen + 1, top: Math.max(best.top, b.score) });
      }
      const fresh = tracks.filter((t) => t.at === now);
      const confirmed = fresh.filter((t) => !t.confirmed && t.seen >= CONFIRM_SEEN && t.top >= CONFIRM_SCORE);
      confirmed.forEach((t) => { t.confirmed = true; });
      return { tracks: fresh, confirmed };
    },
    reset() { tracks = []; },
  };
}

/**
 * els: { box, video, canvas, status }.
 * onPothole({ score, severity, distance, photo() }) runs once per confirmed pothole.
 */
export function createPotholeCamera(els, { onPothole, onStop } = {}) {
  const ctx = els.canvas.getContext("2d");
  const small = document.createElement("canvas");
  small.width = small.height = SIZE;
  const sctx = small.getContext("2d", { willReadFrequently: true });
  const tracker = createTracker();
  let worker = null, ready = null, stream = null, image = null, running = false, waiting = null;
  let frame = 0, count = 0, fps = 0, kind = "", session = 0;

  const say = (t) => { els.status.textContent = t; };

  function loadModel() {
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      worker = new Worker(new URL("./pothole-worker.js?v=20261226o", import.meta.url), { type: "module" });
      worker.onerror = () => reject(new Error("worker"));
      worker.onmessage = ({ data }) => {
        if (data.type === "progress") say(`Loading the AI model… ${Math.round(data.part * 100)}%${data.part >= 1 ? " · starting it" : ""}`);
        else if (data.type === "ready") { kind = data.kind; resolve(); }
        else if (data.type === "boxes") { waiting?.resolve(data); waiting = null; }
        else if (data.type === "error") { if (waiting) { waiting.reject(new Error(data.message)); waiting = null; } else reject(new Error(data.message)); }
      };
      worker.postMessage({ type: "load", model: new URL(`../${MODEL_URL}`, import.meta.url).href });
    });
    ready.catch(() => { worker?.terminate(); worker = null; ready = null; });
    return ready;
  }

  const source = () => (image ? { el: image, w: image.naturalWidth, h: image.naturalHeight } : { el: els.video, w: els.video.videoWidth, h: els.video.videoHeight });

  async function look() {
    const { el, w, h } = source();
    const k = SIZE / Math.max(w, h), dx = (SIZE - w * k) / 2, dy = (SIZE - h * k) / 2;
    sctx.fillStyle = "rgb(114,114,114)";
    sctx.fillRect(0, 0, SIZE, SIZE);
    sctx.drawImage(el, dx, dy, w * k, h * k);
    const { data } = sctx.getImageData(0, 0, SIZE, SIZE);
    const reply = await new Promise((resolve, reject) => {
      waiting = { resolve, reject };
      worker.postMessage({ type: "frame", id: ++frame, rgba: data.buffer }, [data.buffer]);
    });
    return { w, h, boxes: reply.boxes.map((b) => ({ x: (b.x - dx) / k, y: (b.y - dy) / k, w: b.w / k, h: b.h / k, score: b.score })) };
  }

  const COLOR = { small: "#00ffc6", moderate: "#ffb020", big: "#ff5d73" };
  function draw(w, h, tracks) {
    if (els.canvas.width !== w || els.canvas.height !== h) { els.canvas.width = w; els.canvas.height = h; }
    ctx.clearRect(0, 0, w, h);
    const u = Math.max(w, h) / 100;
    for (const t of tracks) {
      const { x, y, w: bw, h: bh, score } = t.box;
      if (score < SHOW_SCORE) continue;
      const sure = t.confirmed || t.still;
      const color = sure ? COLOR[t.severity] : "#eaf6ff";
      ctx.strokeStyle = color; ctx.lineWidth = u * (sure ? 0.55 : 0.3);
      ctx.setLineDash(sure ? [] : [u * 1.4, u]);
      ctx.strokeRect(x, y, bw, bh);
      ctx.setLineDash([]);
      const label = `Pothole ${Math.round(score * 100)}%${t.distance && !t.still ? ` · ~${Math.max(1, Math.round(t.distance))} m` : ""}`;
      ctx.font = `700 ${u * 2.6}px Manrope, sans-serif`;
      const tw = ctx.measureText(label).width + u * 1.6, ty = Math.max(0, y - u * 3.8), tx = Math.min(Math.max(0, x), Math.max(0, w - tw));
      ctx.fillStyle = color; ctx.fillRect(tx, ty, tw, u * 3.6);
      ctx.fillStyle = "#02060a"; ctx.fillText(label, tx + u * 0.8, ty + u * 2.65);
    }
  }

  function grade(t, w, h) {
    const e = estimate(t.box, w, h);
    t.severity = severityFrom(e ? e.width : 0, t.box.w / w, (t.box.y + t.box.h) / h);
    t.distance = e ? e.distance : null;
  }

  // Only the pothole and a little road around it, so faces and number plates
  // elsewhere in the picture are not kept.
  function crop(box) {
    const { el, w, h } = source();
    const pad = Math.max(box.w, box.h) * 0.6;
    const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
    const cw = Math.min(w - x, box.w + 2 * pad), ch = Math.min(h - y, box.h + 2 * pad);
    const k = Math.min(1, 720 / Math.max(cw, ch));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(cw * k)); c.height = Math.max(1, Math.round(ch * k));
    const g = c.getContext("2d");
    g.drawImage(el, x, y, cw, ch, 0, 0, c.width, c.height);
    g.strokeStyle = "#ff5d73"; g.lineWidth = Math.max(2, c.width / 160);
    g.strokeRect((box.x - x) * k, (box.y - y) * k, box.w * k, box.h * k);
    return c.toDataURL("image/jpeg", 0.75);
  }

  async function loop(mine) {
    let last = performance.now(), errors = 0;
    while (running && mine === session) {
      const v = els.video;
      if (document.hidden || v.readyState < 2 || v.paused && !v.ended) { await new Promise((r) => setTimeout(r, 150)); continue; }
      if (v.ended) { say(`Test finished · ${count} pothole${count === 1 ? "" : "s"} found`); running = false; onStop?.("ended"); return; }
      try {
        const { w, h, boxes } = await look();
        if (!running || mine !== session) return;
        const now = performance.now();
        // The top of the picture is sky and buildings, however the phone is tilted.
        const { tracks, confirmed } = tracker.update(boxes.filter((b) => b.y + b.h > h * 0.3), now);
        tracks.forEach((t) => grade(t, w, h));
        draw(w, h, tracks);
        for (const t of confirmed) {
          count++;
          onPothole?.({ score: t.top, severity: t.severity, distance: t.distance, test: !stream, photo: () => crop(t.box) });
        }
        fps = fps * 0.8 + (1000 / (now - last)) * 0.2; last = now; errors = 0;
        say(`${stream ? "Watching the road" : "Test video"} · ${count} found · ${fps.toFixed(fps < 3 ? 1 : 0)} looks a second${kind === "wasm" && fps < 2 ? " (slow on this device)" : ""}`);
      } catch (err) {
        if (++errors > 3) { stop(); say("The camera AI stopped working on this device."); onStop?.("error"); return; }
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  function stop() {
    running = false; session++;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null; image = null;
    els.video.pause(); els.video.srcObject = null;
    if (els.video.src) { if (els.video.src.startsWith("blob:")) URL.revokeObjectURL(els.video.src); els.video.removeAttribute("src"); els.video.load(); }
    ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
    els.box.style.backgroundImage = "";
    els.box.hidden = true;
  }

  async function begin(prepare) {
    stop();
    const mine = session;
    count = 0; fps = 0; tracker.reset();
    els.box.hidden = false;
    say("Starting…");
    try {
      await prepare();
      if (mine !== session) return false;
      await loadModel();
    } catch (err) {
      if (mine !== session) return false;
      const why = err?.name === "NotAllowedError" ? "Camera access is blocked. Allow the camera for this site and try again."
        : err?.name === "NotFoundError" ? "No camera was found on this device."
        : err?.name === "VideoError" || err?.name === "EncodingError" ? "This browser can't open that file. Try an MP4 video or a JPG photo."
        : "The camera AI could not start. Check the internet connection and try again.";
      stop(); els.box.hidden = false; say(why);
      return false;
    }
    return mine === session;
  }

  return {
    get live() { return Boolean(stream && running); },
    stop,
    async startCamera() {
      const mine = await begin(async () => {
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(), { name: "NotFoundError" });
        const got = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
        if (els.box.hidden) { got.getTracks().forEach((t) => t.stop()); return; } // turned off meanwhile
        stream = got;
        els.video.srcObject = stream;
        await els.video.play();
      });
      if (!mine) return false;
      running = true; loop(session);
      return true;
    },
    /** A video or photo, to try the AI without driving. Nothing is reported. */
    async startTest(file) {
      const url = typeof file === "string" ? file : URL.createObjectURL(file);
      const photo = typeof file !== "string" && file.type.startsWith("image/");
      if (photo) {
        const ok = await begin(async () => {
          const img = new Image(); img.src = url; await img.decode(); image = img;
          els.box.style.backgroundImage = `url("${url}")`;
        });
        if (!ok) return;
        try {
          say("Looking at the photo…");
          const { w, h, boxes } = await look();
          const found = boxes.filter((b) => b.score >= SHOW_SCORE).map((box) => { const t = { box, still: true }; grade(t, w, h); return t; });
          draw(w, h, found);
          say(found.length ? `${found.length} pothole${found.length === 1 ? "" : "s"} found in this photo` : "No pothole found in this photo");
        } catch { say("That photo could not be checked."); }
        return;
      }
      const ok = await begin(async () => {
        els.video.src = url;
        await new Promise((res, rej) => { els.video.onloadeddata = res; els.video.onerror = () => rej(Object.assign(new Error(), { name: "VideoError" })); els.video.load(); });
      });
      if (!ok) return;
      els.video.playbackRate = 1;
      await els.video.play().catch(() => {});
      running = true; loop(session);
    },
  };
}
