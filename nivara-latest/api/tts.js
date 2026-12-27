// /api/tts — natural Indian-English voice for the NIVARA Guide chatbot.
//
// Turns a short piece of text into speech in a warm, natural Indian-English
// voice. Used by js/chatbot-voice.js, js/report.js and js/drive.js; if this endpoint fails for any reason the chatbot falls
// back to the browser's own voice, so nothing breaks.
//
//   GET  /api/tts?text=...      → audio (cacheable — used for the fixed welcome)
//   POST /api/tts {text}        → audio (chat replies)
//   POST /api/tts {text, stream:true} → raw audio sent while it is generated
//                                 (js/voice-player.js), so it starts sooner
//
// Voices are tried in this order; the first that is configured and works wins:
//   1. Google Gemini 3.8 Flash TTS with an Indian-English library voice
//   2. Sarvam AI "Bulbul" (Indian company, voices made for Indian accents)
//   3. OpenAI gpt-4o-mini-tts, steered to an Indian-English accent
//
// Env:
//   NIVARA_GEMINI_TTS_KEY    Google AI Studio key, used only for this voice
//   NIVARA_GEMINI_TTS_VOICE  optional voice id, default "en-in-assistant-10"
//   NIVARA_GEMINI_TTS_STYLE  optional, short description of the delivery
//   SARVAM_API_KEY      Sarvam AI key (dashboard.sarvam.ai → API keys)
//   SARVAM_TTS_MODEL    optional, default "bulbul:v4-flash"
//   SARVAM_TTS_SPEAKER  optional, default "dev_en_conversational"
//   SARVAM_TTS_PACE     optional, 0.5–2.0, default 1.0 (normal conversation speed)
//   OPENAI_API_KEY      optional backup (already used by the project)
//   NIVARA_TTS_MODEL    optional, default "gpt-4o-mini-tts"
//   NIVARA_TTS_VOICE    optional, default "ash"
//   NIVARA_TTS_STYLE    optional, overrides the speaking instructions below
//
// Note: OpenAI has announced gpt-4o-mini-tts shuts down on 6 Jan 2027. Set
// NIVARA_TTS_MODEL to its successor when available; until then the widget
// simply uses the browser voice if this endpoint errors.

const MAX_CHARS = 1200;

const DEFAULT_STYLE =
  "Voice: a friendly young Indian man from Bengaluru, speaking natural Indian English. " +
  "Accent: authentic, natural Indian English accent throughout — Indian intonation and rhythm, " +
  "soft retroflex consonants, the way an educated urban Indian speaks in everyday conversation. " +
  "Never sound American or British. " +
  "Pace: slow and relaxed, with natural pauses at commas and full stops. " +
  "Tone: warm, welcoming, helpful and genuinely human — like a real person talking, not an announcer or a robot. " +
  "Pronounce 'NIVARA' as 'nee-VAA-rah'. Say 'Namaste' the Indian way.";

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return {};
    }
  }
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch (_) {
    return {};
  }
}

function cleanText(t) {
  return String(t || "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CHARS);
}

// Only answer requests coming from the site itself (keeps the key from being
// used as a free TTS service by other websites).
function allowedOrigin(req, env) {
  const src = req.headers.origin || req.headers.referer || "";
  if (!src) return true; // same-origin GETs from <audio>/fetch may omit Origin
  let host = "";
  try {
    host = new URL(src).host;
  } catch (_) {
    return false;
  }
  const ok = [
    "nivara-xi.vercel.app",
    "localhost",
    "127.0.0.1",
    env.VERCEL_URL,
    env.VERCEL_PROJECT_PRODUCTION_URL,
    env.NIVARA_SITE_URL && env.NIVARA_SITE_URL.replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
  ].filter(Boolean);
  return ok.some((h) => host === h || host.split(":")[0] === h || host.endsWith(".vercel.app") && host.startsWith("nivara"));
}

/* ---------- Google Gemini ---------- */
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_STYLE = "natural, everyday conversation"; // short on purpose: long directions sound acted
// Google's Indian-English library voice: a man, from the everyday-assistant set.
// The recordings in assets/voice use it too: change both together.
const GEMINI_VOICE = "en-in-assistant-10";
const GEMINI_STREAM_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"];

// Raw 16-bit mono samples → WAV, for when the reply has no WAV header.
function toWav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function geminiRequest(text, env) {
  const voice = env.NIVARA_GEMINI_TTS_VOICE || GEMINI_VOICE;
  const style = env.NIVARA_GEMINI_TTS_STYLE || GEMINI_STYLE;
  return {
    method: "POST",
    headers: { "x-goog-api-key": env.NIVARA_GEMINI_TTS_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      // <…> would be read as a sound effect tag, so it is removed.
      contents: [{ role: "user", parts: [{ text: text.replace(/[<>]/g, " "), speech_metadata: { style } }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice } } },
    }),
  };
}

// Yields raw 16-bit 24 kHz samples as Gemini produces them.
async function* geminiChunks(model, text, env, fetchImpl) {
  const r = await fetchImpl(`${GEMINI}/models/${model}:streamGenerateContent?alt=sse`, geminiRequest(text, env));
  if (!r.ok) throw new Error(`gemini_stream_${r.status}`);
  const decoder = new TextDecoder();
  let buf = "";
  let first = true;
  for await (const bytes of r.body) {
    buf += decoder.decode(bytes, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      let evt;
      try {
        evt = JSON.parse(line.slice(5));
      } catch (_) {
        continue;
      }
      for (const p of evt?.candidates?.[0]?.content?.parts || []) {
        if (!p.inlineData || !p.inlineData.data) continue;
        let pcm = Buffer.from(p.inlineData.data, "base64");
        if (first && pcm.toString("latin1", 0, 4) === "RIFF") pcm = pcm.subarray(44);
        first = false;
        if (pcm.length) yield pcm;
      }
    }
  }
}

// Sends speech while it is being generated. Returns false, with nothing sent,
// if no audio arrived, so the caller can use the ordinary route instead.
async function streamGemini(text, env, fetchImpl, res) {
  for (const model of GEMINI_STREAM_MODELS) {
    const chunks = geminiChunks(model, text, env, fetchImpl);
    let head;
    try {
      head = await chunks.next();
    } catch (_) {
      continue;
    }
    if (head.done) continue;
    res.statusCode = 200;
    res.setHeader("Content-Type", "audio/L16; rate=24000; channels=1");
    res.setHeader("X-Nivara-Voice", "gemini");
    res.setHeader("X-Nivara-Model", model);
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.write(head.value);
    try {
      for await (const pcm of chunks) res.write(pcm);
    } catch (_) {} // keep what has already been spoken
    res.end();
    return true;
  }
  return false;
}

async function geminiSpeech(text, env, fetchImpl) {
  let last = null;
  // The lighter model is tried when the main one is busy or over its limit.
  for (const model of ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"]) {
    const r = await fetchImpl(`${GEMINI}/models/${model}:generateContent`, geminiRequest(text, env));
    if (r.ok) {
      const j = await r.json();
      const part = (j?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData && p.inlineData.data);
      if (part) {
        const buf = Buffer.from(part.inlineData.data, "base64");
        if (buf.toString("latin1", 0, 4) === "RIFF") return buf;
        const rate = Number((/rate=(\d+)/.exec(part.inlineData.mimeType || "") || [])[1]) || 24000;
        return toWav(buf, rate);
      }
      last = { status: 502, detail: "empty_audio" };
      continue;
    }
    let detail = "";
    try {
      detail = (await r.json()).error.status || "";
    } catch (_) {}
    last = { status: r.status, detail: String(detail).slice(0, 120) };
    if (r.status === 401 || r.status === 403) break;
  }
  const err = new Error("gemini_failed");
  err.info = last;
  throw err;
}

// Sarvam AI → Buffer (mp3). Tries the configured model/speaker (a man's
// conversational voice by default), then two other men's voices if it is rejected.
async function sarvamSpeech(text, env, fetchImpl) {
  const pace = Math.min(2, Math.max(0.5, Number(env.SARVAM_TTS_PACE) || 1));
  const attempts = [
    { model: env.SARVAM_TTS_MODEL || "bulbul:v4-flash", speaker: env.SARVAM_TTS_SPEAKER || "dev_en_conversational" },
    { model: "bulbul:v4-flash", speaker: "sunny_en_social" },
    { model: "bulbul:v3", speaker: "shubh" },
  ];
  let last = null;
  for (const a of attempts) {
    const r = await fetchImpl("https://api.sarvam.ai/text-to-speech", {
      method: "POST",
      headers: { "api-subscription-key": env.SARVAM_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        language_code: "en-IN",
        model: a.model,
        speaker: a.speaker,
        pace,
        speech_sample_rate: 24000,
        output_audio_codec: "mp3",
        enable_preprocessing: true,
      }),
    });
    if (r.ok) {
      const j = await r.json();
      const parts = (j && j.audios) || [];
      if (parts.length) return Buffer.concat(parts.map((b) => Buffer.from(b, "base64")));
      last = { status: 502, detail: "empty_audio" };
      continue;
    }
    let detail = "";
    try {
      const j = await r.json();
      detail = (j && j.error && (j.error.code || j.error.message)) || "";
    } catch (_) {}
    last = { status: r.status, detail: String(detail).slice(0, 120) };
    // Wrong key / out of credit / rate-limited: another voice won't help.
    if (r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429) break;
  }
  const err = new Error("sarvam_failed");
  err.info = last;
  throw err;
}

async function openaiSpeech(text, env, fetchImpl) {
  const r = await fetchImpl("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.NIVARA_TTS_MODEL || "gpt-4o-mini-tts",
      voice: env.NIVARA_TTS_VOICE || "ash",
      input: text,
      instructions: env.NIVARA_TTS_STYLE || DEFAULT_STYLE,
      response_format: "mp3",
    }),
  });
  if (!r.ok) {
    let detail = "";
    try {
      const j = await r.json();
      detail = (j && j.error && (j.error.code || j.error.type)) || "";
    } catch (_) {}
    const err = new Error("openai_failed");
    err.info = { status: r.status, detail };
    throw err;
  }
  return Buffer.from(await r.arrayBuffer());
}

function createHandler(deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      return res.end();
    }
    if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    if (!env.NIVARA_GEMINI_TTS_KEY && !env.SARVAM_API_KEY && !env.OPENAI_API_KEY) return sendJson(res, 503, { ok: false, error: "tts_not_configured" });
    if (!allowedOrigin(req, env)) return sendJson(res, 403, { ok: false, error: "forbidden" });

    let text = "";
    let stream = false;
    if (req.method === "GET") {
      const q = req.query && req.query.text != null ? req.query.text : new URL(req.url, "http://x").searchParams.get("text");
      text = cleanText(Array.isArray(q) ? q[0] : q);
    } else {
      const body = await readBody(req);
      text = cleanText(body && body.text);
      stream = !!(body && body.stream);
    }
    if (!text) return sendJson(res, 400, { ok: false, error: "missing_text" });

    if (stream && env.NIVARA_GEMINI_TTS_KEY && (await streamGemini(text, env, fetchImpl, res))) return;

    const providers = [];
    if (env.NIVARA_GEMINI_TTS_KEY) providers.push({ name: "gemini", run: geminiSpeech });
    if (env.SARVAM_API_KEY) providers.push({ name: "sarvam", run: sarvamSpeech });
    if (env.OPENAI_API_KEY) providers.push({ name: "openai", run: openaiSpeech });
    let audio = null;
    let used = "";
    const failures = [];
    for (const p of providers) {
      try {
        audio = await p.run(text, env, fetchImpl);
        used = p.name;
        break;
      } catch (err) {
        failures.push({ provider: p.name, ...(err.info || { detail: "unreachable" }) });
      }
    }
    if (!audio) return sendJson(res, 502, { ok: false, error: "tts_failed", failures });

    res.statusCode = 200;
    res.setHeader("Content-Type", used === "gemini" ? "audio/wav" : "audio/mpeg");
    res.setHeader("Content-Length", String(audio.length));
    res.setHeader("X-Nivara-Voice", used);
    // The fixed welcome (GET) is cached at Vercel's edge, so it is generated once.
    res.setHeader(
      "Cache-Control",
      req.method === "GET" ? "public, max-age=86400, s-maxage=31536000, immutable" : "no-store"
    );
    res.end(audio);
  };
}

const handler = createHandler();
module.exports = handler;
module.exports.createHandler = createHandler;
module.exports.config = { maxDuration: 30 };
