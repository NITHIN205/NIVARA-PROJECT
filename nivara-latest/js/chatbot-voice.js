// NIVARA Guide — spoken replies (Web Speech API: speechSynthesis).
//
// Add-on for js/chatbot.js. It does not modify the chatbot: it watches the
// chat's message list (#cbMsgs) and reads each finished bot reply aloud.
// A speaker button in the chat header turns voice on/off (remembered per
// browser). Speech stops when the chat is closed, when the mic is used, or
// when a new message is sent.

(function () {
  "use strict";

  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.SpeechSynthesisUtterance) {
    return; // browser has no text-to-speech — chatbot keeps working silently
  }

  const synth = window.speechSynthesis;
  const PREF_KEY = "nivara.cb.voice";
  const SPEAKER_ON =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  const SPEAKER_OFF =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>';

  // Spoken welcome, read in the Indian-English voice every time the chat is
  // opened.
  const INTRO =
    "Namaste! Welcome to NIVARA. I am your NIVARA Guide. " +
    "Our website helps make cities cleaner, safer, and greener, for everyone. " +
    "You can explore ideas for better cities, see live city data, and report problems like potholes or broken street lights. " +
    "So, how may I help you today?";

  let enabled = true;
  try {
    enabled = localStorage.getItem(PREF_KEY) !== "off";
  } catch (_) {}

  /* ---------- voice selection ---------- */
  let voice = null;
  function pickVoice() {
    const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Ralph|Kathy|Grandma|Grandpa|Rocko)\b/i;
    const voices = (synth.getVoices() || []).filter((v) => !NOVELTY.test(v.name));
    const isIN = (v) => /^en[-_]IN$/i.test(v.lang) || /india/i.test(v.name);
    // Indian-English voices, best first:
    //   Edge: Neerja / Prabhat (Natural, online) · Windows: Heera / Ravi
    //   Chrome/Android: Google English (India) · macOS/iOS: Veena / Rishi / Isha
    // Most human-sounding first: Edge's neural voices, then Apple's Premium /
    // Enhanced Siri voices, then the standard ones.
    const PREFERRED = [
      /Neerja/i, /Prabhat/i,
      /(Isha|Veena|Rishi).*(Premium|Enhanced)/i,
      /Google.*(India|IN)/i,
      /Isha/i, /Veena/i, /Rishi/i, /Heera/i, /Ravi/i,
    ];
    const indian = voices.filter(isIN);
    voice =
      PREFERRED.map((re) => indian.find((v) => re.test(v.name))).find(Boolean) ||
      indian.find((v) => /natural|online|premium|enhanced/i.test(v.name)) ||
      indian[0] ||
      // No English (India) voice installed: a Hindi (India) voice reads
      // English text with an Indian accent (e.g. "Google हिन्दी" in Chrome).
      voices.find((v) => /^hi[-_]IN$/i.test(v.lang) && /google|natural|online/i.test(v.name)) ||
      voices.find((v) => /^hi[-_]IN$/i.test(v.lang)) ||
      null; // fall back to the browser's own en-IN choice (lang is set below)
  }
  pickVoice();
  if (typeof synth.addEventListener === "function") synth.addEventListener("voiceschanged", pickVoice);
  else synth.onvoiceschanged = pickVoice;

  /* ---------- text cleanup ---------- */
  function bubbleToText(bubble) {
    const copy = bubble.cloneNode(true);
    copy.querySelectorAll(".cb-sources, .cb-typing, .cb-status, svg, script, style").forEach((el) => el.remove());
    // keep list items / paragraphs as separate sentences
    copy.querySelectorAll("li, p, br, div").forEach((el) => el.insertAdjacentText("afterend", ". "));
    let text = copy.textContent || "";
    text = text
      // drop technical asides such as "(link login.html?next=…)" or "(#report)"
      .replace(/\((?:\s*link)?[^()]*?(?:\.html|\.js|\.css|[#?=&\/])[^()]*\)/gi, " ")
      .replace(/https?:\/\/\S+/g, " link ")
      .replace(/\b([\w-]+)\.html(?:\s+page)?\b/gi, (_, n) => n.replace(/-/g, " ") + " page")
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2190}-\u{21FF}\u{FF0B}]/gu, " ")
      .replace(/[*_#`>|•·]+/g, " ")
      .replace(/\s*\.\s*(\.\s*)+/g, ". ")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,;:!?])/g, "$1")
      .trim();
    return text;
  }

  // Split text into sentence-sized pieces (max ~`limit` characters each).
  function chunk(text, limit) {
    limit = limit || 200;
    const parts = text.split(/(?<=[.!?])\s+/);
    const out = [];
    let cur = "";
    parts.forEach((p) => {
      if ((cur + " " + p).length > limit && cur) {
        out.push(cur.trim());
        cur = p;
      } else cur += " " + p;
    });
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  /* ---------- natural voice (server: /api/tts) ---------- */
  const TTS_URL = "/api/tts";
  let ttsOk = true; // switched off for this page if the endpoint isn't available
  let run = 0; // bumps on every stop/speak so stale audio never plays
  let controller = null;
  let audioEl = null;

  function fetchTts(text, signal, cacheable) {
    const req = cacheable
      ? fetch(TTS_URL + "?text=" + encodeURIComponent(text), { signal })
      : fetch(TTS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
          signal,
        });
    return req.then((r) => {
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !/audio/.test(type)) {
        // Not configured / no credit / blocked: use the browser voice for the
        // rest of this visit instead of waiting on the server each time.
        if (r.status >= 400) ttsOk = false;
        throw new Error("tts " + r.status);
      }
      return r.blob();
    });
  }

  function playBlob(blob, myRun) {
    return new Promise((resolve, reject) => {
      if (myRun !== run) return resolve();
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      audioEl = a;
      const done = (ok) => {
        URL.revokeObjectURL(url);
        if (audioEl === a) audioEl = null;
        ok ? resolve() : reject(new Error("play"));
      };
      a.onended = () => done(true);
      a.onerror = () => done(false);
      a.play().then(() => setSpeaking(true), () => done(false));
    });
  }

  // Natural voice for `text`; pieces are generated in parallel and played in
  // order. Falls back to the browser voice for whatever could not be played.
  async function speakNatural(text, firstBlobPromise) {
    const myRun = run;
    controller = new AbortController();
    const signal = controller.signal;
    const pieces = firstBlobPromise ? [text] : chunk(text, 320).slice(0, 10);
    const blobs = firstBlobPromise ? [firstBlobPromise] : pieces.map((p) => fetchTts(p, signal, false));
    blobs.forEach((b) => b.catch(() => {})); // avoid unhandled rejections
    for (let i = 0; i < pieces.length; i++) {
      if (myRun !== run) return;
      try {
        const blob = await blobs[i];
        await playBlob(blob, myRun);
      } catch (_) {
        if (myRun !== run) return;
        speakBrowser(pieces.slice(i).join(" "));
        return;
      }
    }
    if (myRun === run) setSpeaking(false);
  }

  /* ---------- browser voice (fallback) ---------- */
  function speakBrowser(text) {
    const pieces = chunk(text, 200);
    pieces.forEach((piece, i) => {
      const u = new SpeechSynthesisUtterance(piece);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      } else u.lang = "en-IN";
      u.rate = 0.85; // slow, calm, conversational pace
      u.pitch = 1;
      if (i === 0) u.onstart = () => setSpeaking(true);
      if (i === pieces.length - 1) {
        u.onend = () => setSpeaking(false);
        u.onerror = () => setSpeaking(false);
      }
      synth.speak(u);
    });
  }

  function stop() {
    run++;
    if (controller) {
      try {
        controller.abort();
      } catch (_) {}
      controller = null;
    }
    if (audioEl) {
      try {
        audioEl.pause();
      } catch (_) {}
      audioEl = null;
    }
    try {
      synth.cancel();
    } catch (_) {}
    setSpeaking(false);
  }

  function speak(text, preparedBlob) {
    if (!enabled || !text) return;
    stop();
    if (ttsOk) speakNatural(text, preparedBlob);
    else speakBrowser(text);
  }

  // The welcome never changes, so fetch its audio early (cached at the edge)
  // and it plays the instant the chat is opened.
  let introAudio = null;
  function prepareIntro() {
    if (introAudio || !enabled) return;
    introAudio = fetchTts(INTRO, undefined, true);
    introAudio.catch(() => {
      introAudio = null; // try again next time the chat opens
    });
  }

  /* ---------- UI: speaker toggle in the chat header ---------- */
  let btn = null;
  function setSpeaking(on) {
    if (btn) btn.classList.toggle("is-speaking", !!on && enabled);
  }
  function renderBtn() {
    if (!btn) return;
    btn.innerHTML = enabled ? SPEAKER_ON : SPEAKER_OFF;
    btn.setAttribute("aria-pressed", String(enabled));
    const label = enabled ? "Mute spoken replies" : "Read replies aloud";
    btn.setAttribute("aria-label", label);
    btn.title = label;
  }

  function injectStyles() {
    if (document.getElementById("cbVoiceStyles")) return;
    const s = document.createElement("style");
    s.id = "cbVoiceStyles";
    s.textContent =
      ".cb-voice-toggle + .cb-iconbtn{margin-left:2px}" +
      ".cb-voice-toggle[aria-pressed='true']{color:var(--accent,#00ffc6)}" +
      ".cb-voice-toggle.is-speaking{animation:cbVoicePulse 1.2s ease-in-out infinite}" +
      "@keyframes cbVoicePulse{0%,100%{box-shadow:0 0 0 0 rgba(0,255,198,.35)}50%{box-shadow:0 0 0 6px rgba(0,255,198,0)}}" +
      "@media (prefers-reduced-motion:reduce){.cb-voice-toggle.is-speaking{animation:none}}";
    document.head.appendChild(s);
  }

  /* ---------- hook into the existing chatbot ---------- */
  const spoken = new WeakSet();

  function maybeSpeak(bubble) {
    if (!bubble || spoken.has(bubble)) return;
    const row = bubble.closest(".cb-row");
    if (!row || !row.classList.contains("bot") || row.id === "cbTyping") return;
    if (bubble.classList.contains("cb-streaming")) return; // wait until the answer is complete
    const text = bubbleToText(bubble);
    if (!text) return;
    spoken.add(bubble);
    speak(text);
  }

  function attach(root) {
    const msgs = root.querySelector("#cbMsgs");
    const head = root.querySelector(".cb-head");
    const closeBtn = root.querySelector("#cbClose");
    if (!msgs || !head || root.dataset.voiceReady) return false;
    root.dataset.voiceReady = "1";

    injectStyles();
    btn = document.createElement("button");
    btn.type = "button";
    btn.id = "cbVoice";
    btn.className = "cb-iconbtn cb-voice-toggle";
    renderBtn();
    head.insertBefore(btn, closeBtn || null);
    btn.addEventListener("click", () => {
      enabled = !enabled;
      try {
        localStorage.setItem(PREF_KEY, enabled ? "on" : "off");
      } catch (_) {}
      if (!enabled) stop();
      renderBtn();
    });

    // Bot replies already on screen are not read out retroactively.
    msgs.querySelectorAll(".cb-row.bot .cb-bubble").forEach((b) => {
      if (!b.classList.contains("cb-streaming")) spoken.add(b);
    });

    new MutationObserver((records) => {
      records.forEach((r) => {
        if (r.type === "attributes") {
          if (r.target.classList && r.target.classList.contains("cb-bubble")) maybeSpeak(r.target);
          return;
        }
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== 1) return;
          if (n.classList.contains("cb-row") && n.classList.contains("user")) stop();
          const bubble = n.classList.contains("cb-bubble") ? n : n.querySelector && n.querySelector(".cb-bubble");
          if (bubble) maybeSpeak(bubble);
        });
      });
    }).observe(msgs, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });

    // Silence while dictating, when closing the chat, or when sending.
    const mic = root.querySelector("#cbMic");
    if (mic) mic.addEventListener("click", stop);
    if (closeBtn) closeBtn.addEventListener("click", stop);
    // Opening the chat speaks the welcome (every time); closing it stops speech.
    // chatbot.js opens the panel synchronously in its own click handler, which
    // runs before this one, so the panel state here is already up to date.
    const launcher = root.querySelector("#cbLauncher");
    const panel = root.querySelector("#cbPanel");
    if (launcher) launcher.addEventListener("click", () => {
      if (!panel || panel.hidden) {
        stop();
        return;
      }
      // Greeting / restored messages are covered by the spoken welcome.
      msgs.querySelectorAll(".cb-row.bot .cb-bubble").forEach((b) => spoken.add(b));
      // Every time the chat is opened, greet with the spoken welcome.
      if (enabled) {
        prepareIntro();
        speak(INTRO, introAudio);
      }
    });
    const form = root.querySelector("#cbForm");
    if (form) form.addEventListener("submit", stop);
    window.addEventListener("pagehide", stop);
    setTimeout(prepareIntro, 1200);
    return true;
  }

  function init() {
    const root = document.getElementById("cbRoot");
    if (root && attach(root)) return;
    const obs = new MutationObserver(() => {
      const r = document.getElementById("cbRoot");
      if (r && attach(r)) obs.disconnect();
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
