// NIVARA voice player — plays /api/tts audio while it is still being generated.
//
//   const clip = NivaraVoice.open(text)   starts generating straight away
//   await NivaraVoice.play(clip, isLive)  resolves when it has been spoken,
//                                         rejects if there is no audio for it
//   NivaraVoice.stop()                    silence, now
//
//   NivaraVoice.recorded(text)            Promise<Blob | null>: the ready-made
//                                         recording of a fixed line, if any
//
// Used by js/chatbot-voice.js, js/report.js and js/drive.js. Fixed lines are
// kept as recordings in the same voice (assets/voice, listed in clips.json), so
// they always sound the same, even when the voice service is over its limit.

(function () {
  "use strict";

  const AC = window.AudioContext || window.webkitAudioContext;
  const LEAD = 0.12; // seconds buffered before the first sound
  let ctx = null;
  let playing = new Set();
  let element = null;

  // Browsers only allow sound after a tap, click or key press.
  function unlock() {
    if (!AC) return;
    try {
      if (!ctx) {
        // iPhone: speak even when the ring/silent switch is on silent.
        if (navigator.audioSession) navigator.audioSession.type = "playback";
        ctx = new AC();
      }
      if (ctx.state !== "running") ctx.resume().catch(() => {});
    } catch (_) {}
  }
  ["pointerdown", "touchend", "keydown", "click"].forEach((ev) =>
    document.addEventListener(ev, unlock, { capture: true, passive: true }));

  function open(text) {
    const controller = new AbortController();
    const response = fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, stream: true }),
      signal: controller.signal,
    }).then((r) => {
      if (!r.ok || !/audio/i.test(r.headers.get("content-type") || "")) {
        const err = new Error("tts " + r.status);
        err.status = r.status;
        throw err;
      }
      return r;
    });
    response.catch(() => {}); // reported by play()
    return { response, abort: () => controller.abort() };
  }

  function schedule(buffer, at) {
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.onended = () => playing.delete(node);
    node.start(at);
    playing.add(node);
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function untilSpoken(end, isLive) {
    while (isLive() && ctx.currentTime < end) await wait(Math.min(100, Math.max(10, (end - ctx.currentTime) * 1000)));
  }

  function wavBlob(chunks, rate) {
    const size = chunks.reduce((n, c) => n + c.length, 0);
    const h = new DataView(new ArrayBuffer(44));
    const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
    w(0, "RIFF"); h.setUint32(4, 36 + size, true); w(8, "WAVEfmt ");
    h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
    h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
    w(36, "data"); h.setUint32(40, size, true);
    return new Blob([h.buffer, ...chunks], { type: "audio/wav" });
  }

  function playElement(blob, isLive, onStart) {
    return new Promise((resolve, reject) => {
      if (!isLive()) return resolve();
      const url = URL.createObjectURL(blob);
      const a = (element = new Audio(url));
      const done = (ok) => { URL.revokeObjectURL(url); if (element === a) element = null; ok ? resolve() : reject(new Error("play")); };
      a.onended = () => done(true);
      a.onpause = () => { if (!isLive()) done(true); };
      a.onerror = () => done(false);
      a.play().then(() => onStart && onStart(), () => done(false));
    });
  }

  async function play(clip, isLive = () => true, onStart) {
    const response = await clip.response;
    if (!isLive()) return;
    unlock();
    if (ctx && ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), wait(300)]);
    const canStream = ctx && ctx.state === "running";
    const raw = /L16/i.test(response.headers.get("content-type"));
    if (!raw) { // a finished file from a backup voice
      const blob = await response.blob();
      return playElement(blob, isLive, onStart);
    }
    const rate = Number((/rate=(\d+)/i.exec(response.headers.get("content-type")) || [])[1]) || 24000;
    const reader = response.body.getReader();
    const kept = [];
    let rest = new Uint8Array(0);
    let next = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (!isLive()) { reader.cancel().catch(() => {}); return; }
      if (done) break;
      const bytes = new Uint8Array(rest.length + value.length);
      bytes.set(rest); bytes.set(value, rest.length);
      const even = bytes.length - (bytes.length % 2);
      rest = bytes.slice(even);
      if (!even) continue;
      const pcm = bytes.slice(0, even);
      if (!canStream) { kept.push(pcm); continue; }
      const samples = new DataView(pcm.buffer);
      const buffer = ctx.createBuffer(1, even / 2, rate);
      const out = buffer.getChannelData(0);
      for (let i = 0; i < out.length; i++) out[i] = samples.getInt16(i * 2, true) / 32768;
      if (!next && onStart) onStart();
      if (next < ctx.currentTime + 0.02) next = ctx.currentTime + LEAD;
      schedule(buffer, next);
      next += buffer.duration;
    }
    if (!canStream) {
      if (!kept.length) throw new Error("empty");
      return playElement(wavBlob(kept, rate), isLive, onStart);
    }
    if (!next) throw new Error("empty");
    await untilSpoken(next, isLive);
  }

  function stop() {
    playing.forEach((n) => { try { n.stop(); } catch (_) {} });
    playing = new Set();
    if (element) { try { element.pause(); } catch (_) {} element = null; }
  }

  /* ---------- ready-made recordings ---------- */
  const DIR = "assets/voice/";
  const VERSION = "?v=4";
  let list = null;
  const saved = new Map();
  function recorded(text) {
    if (saved.has(text)) return saved.get(text);
    list = list || fetch(DIR + "clips.json" + VERSION).then((r) => {
      if (!r.ok) throw new Error("clips " + r.status);
      return r.json();
    });
    const clip = list
      .then((names) => (names[text] ? fetch(DIR + names[text] + VERSION) : null))
      .then((r) => {
        if (r && !r.ok) throw new Error("clip " + r.status);
        return r ? r.blob() : null;
      })
      .catch(() => {
        list = null; // bad connection: try again next time
        saved.delete(text);
        return null;
      });
    saved.set(text, clip);
    return clip;
  }

  window.NivaraVoice = { open, play, stop, playBlob: playElement, recorded };
})();
