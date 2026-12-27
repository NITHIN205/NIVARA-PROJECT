// NIVARA Guide — spoken replies (Web Speech API: speechSynthesis).
//
// Add-on for js/chatbot.js. It does not modify the chatbot: it watches the
// chat's message list (#cbMsgs) and reads each finished bot reply aloud.
// A speaker button in the chat header turns voice on/off (remembered per
// browser). Speech stops when the chat is closed, when the mic is used, or
// when a new message is sent.

(function () {
  "use strict";

  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.SpeechSynthesisUtterance || !window.NivaraVoice) {
    return; // browser has no text-to-speech — chatbot keeps working silently
  }

  const synth = window.speechSynthesis;
  const PREF_KEY = "nivara.cb.voice";
  const SPEAKER_ON =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  const SPEAKER_OFF =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>';

  // The welcome message on the screen (js/chatbot.js), as it is said. Read every
  // time the chat is opened. Reworded there? Change it here and record it again.
  const INTRO =
    "Hi! I'm the Nivara Guide. Ask me anything about this website, what each page and section shows, " +
    "how features and calculations work, what a number or button means, or how to report and track an issue. " +
    "I can answer in your language.";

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
      /Prabhat/i, /Rishi.*(Premium|Enhanced)/i, /Rishi/i, /Ravi/i, // men first
      /Neerja/i, /Google.*(India|IN)/i, /Isha/i, /Veena/i, /Heera/i,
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
  // One line of the message, written the way it is said.
  function speakable(line) {
    const spell = (t) => t.replace(/-/g, "").split("").join(" ");
    let t = String(line || "")
      .replace(/【[^】]*】?/g, " ") // source marks
      .replace(/https?:\/\/\S+/g, " link ")
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2190}-\u{21FF}\u{FF0B}]/gu, " ")
      .replace(/^\s*(\d+)[.)]\s+/, "$1: ")
      .replace(/\b([\w-]+)\.html\b(\s+page\b)?/gi, (_, n) => n.replace(/-/g, " ") + " page")
      .replace(/\bNVR-([A-Z0-9][A-Z0-9-]*)/g, (_, id) => "N V R, " + spell(id))
      .replace(/\bNIVARA\b/g, "Nivara")
      .replace(/\b(SDG|OTP|SLA|AQI)(s?)\b/g, (_, w, s) => spell(w) + (s ? "s" : ""))
      .replace(/\be\.\s?g\.,?/gi, "for example,")
      .replace(/\bi\.\s?e\.,?/gi, "that is,")
      .replace(/\betc\.(?=\s*[a-z,;)])/g, "et cetera").replace(/\betc\b\.?/g, "et cetera.")
      .replace(/₹\s?([\d,]+(?:\.\d+)?)/g, "$1 rupees")
      .replace(/(\d)\s?%/g, "$1 percent")
      .replace(/\b(\d+)\s?h\b/g, "$1 hours")
      .replace(/\s&\s/g, " and ")
      .replace(/([a-z])([A-Z])/g, (_, x, y) => x + " " + y.toLowerCase()) // localStorage
      .replace(/([a-z])\/([a-z])/gi, "$1 or $2")
      .replace(/\s+[—–-]\s+/g, ", ")
      .replace(/[*_#`>|•·+]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,;:!?)])/g, "$1")
      .replace(/\(\s+/g, "(")
      .replace(/\(\)/g, "")
      .replace(/\.(\s*[).,;])/g, "$1")
      .replace(/,\s*([.,;:!?])/g, "$1")
      .trim();
    if (!/[\p{L}\p{N}]/u.test(t)) return "";
    return /[.!?:;।]["”’)]*$/.test(t) ? t : t + ".";
  }

  // The message as it is on the screen, line by line.
  function bubbleToText(bubble) {
    const copy = bubble.cloneNode(true);
    copy.querySelectorAll(".cb-sources, .cb-typing, .cb-status, svg, script, style").forEach((el) => el.remove());
    const lines = copy.querySelectorAll(".cb-line");
    return (lines.length ? [...lines].map((l) => l.textContent) : [copy.textContent]).map(speakable).filter(Boolean).join(" ");
  }

  // Split text into sentence-sized pieces (max ~`limit` characters each; the
  // first piece can be shorter so that speech starts sooner).
  function chunk(text, limit, first) {
    limit = limit || 200;
    const parts = text.split(/(?<=[.!?])\s+/);
    const out = [];
    let cur = "";
    parts.forEach((p) => {
      if ((cur + " " + p).length > (out.length ? limit : first || limit) && cur) {
        out.push(cur.trim());
        cur = p;
      } else cur += " " + p;
    });
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  /* ---------- natural voice (server: /api/tts) ---------- */
  const TTS_URL = "/api/tts";
  let ttsRetryAt = 0; // after a failure, use the browser voice until this time
  let run = 0; // bumps on every stop/speak so stale audio never plays
  let clips = []; // audio being generated for the current reply
  let chain = Promise.resolve(); // plays one piece after another
  let queued = 0;
  let robot = false; // this reply has switched to the browser voice

  // Speak `text` after whatever is already queued. Its audio starts being
  // generated now and plays while it is still arriving (js/voice-player.js).
  function enqueue(text) {
    const myRun = run;
    const isLive = () => myRun === run;
    const clip = Date.now() >= ttsRetryAt ? window.NivaraVoice.open(text) : null;
    if (clip) clips.push(clip);
    queued++;
    chain = chain.then(async () => {
      if (!isLive()) return;
      try {
        if (robot || !clip) throw new Error("browser voice");
        await window.NivaraVoice.play(clip, isLive, () => setSpeaking(true));
      } catch (err) {
        if (!isLive()) return;
        // Not configured / over the limit / blocked: use the browser voice for
        // a minute instead of waiting on the server each time, then try again.
        if (err && err.status >= 400) ttsRetryAt = Date.now() + 60000;
        robot = true;
        speakBrowser(text);
      }
      if (isLive() && --queued === 0 && !robot) setSpeaking(false);
    });
  }

  function speakNatural(text) {
    // Few, long pieces: the voice service allows only a few requests a minute.
    chunk(text, 900).slice(0, 8).forEach(enqueue);
  }

  /* ---------- browser voice (fallback) ---------- */
  const SCRIPTS = [[/[\u0900-\u097F]/, "hi-IN"], [/[\u0C80-\u0CFF]/, "kn-IN"], [/[\u0B80-\u0BFF]/, "ta-IN"], [/[\u0C00-\u0C7F]/, "te-IN"], [/[\u0D00-\u0D7F]/, "ml-IN"], [/[\u0980-\u09FF]/, "bn-IN"], [/[\u0A80-\u0AFF]/, "gu-IN"]];
  const scriptLang = (text) => (SCRIPTS.find(([re]) => re.test(text)) || [])[1];
  function speakBrowser(text) {
    const pieces = chunk(text, 200);
    pieces.forEach((piece, i) => {
      const u = new SpeechSynthesisUtterance(piece);
      const other = scriptLang(piece);
      if (other) u.lang = other; // e.g. a reply in Hindi or Kannada
      else if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      } else u.lang = "en-IN";
      u.rate = 0.95; // calm, conversational pace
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
    clips.forEach((c) => c.abort());
    clips = [];
    chain = Promise.resolve();
    queued = 0;
    robot = false;
    early = null;
    window.NivaraVoice.stop();
    try {
      synth.cancel();
    } catch (_) {}
    setSpeaking(false);
  }

  function speak(text) {
    if (!enabled || !text) return;
    stop();
    speakNatural(text);
  }

  // The welcome is ready-made audio, so it plays at once.
  function speakIntro() {
    if (!enabled) return;
    stop();
    const myRun = run;
    const isLive = () => myRun === run;
    prepareIntro();
    introAudio
      .then((blob) => window.NivaraVoice.playBlob(blob, isLive, () => setSpeaking(true)))
      .then(() => isLive() && setSpeaking(false))
      .catch(() => isLive() && speakBrowser(INTRO));
  }

  /* ---------- start on the first sentence while the reply is typed ---------- */
  let early = null; // { bubble, said }

  function speakEarly(bubble) {
    if (!enabled || (early && early.bubble === bubble)) return;
    // A finished sentence is one that already has more text after it.
    const m = /^(.{24,}?[.!?])\s+\S/.exec(bubbleToText(bubble));
    if (!m || m[1].length > 300) return;
    stop();
    early = { bubble, said: m[1] };
    enqueue(m[1]);
  }

  // The welcome never changes, so fetch its audio early (cached at the edge)
  // and it plays the instant the chat is opened.
  let introAudio = null;
  function prepareIntro() {
    if (introAudio || !enabled) return;
    introAudio = window.NivaraVoice.recorded(INTRO).then((saved) => saved ||
      fetch(TTS_URL + "?v=m2&text=" + encodeURIComponent(INTRO)).then((r) => {
        if (!r.ok || !/audio/.test(r.headers.get("content-type") || "")) throw new Error("tts " + r.status);
        return r.blob();
      }));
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
    if (text === INTRO) return; // the recording is played when the chat opens
    if (early && early.bubble === bubble && text.startsWith(early.said)) {
      const rest = text.slice(early.said.length).trim(); // the beginning is already being spoken
      if (rest) speakNatural(rest);
      return;
    }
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
      // The reply was withdrawn while being typed: stop reading it.
      if (early && !early.bubble.isConnected) stop();
      const typing = msgs.querySelector(".cb-bubble.cb-streaming");
      if (typing) speakEarly(typing);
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
        speakIntro();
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
