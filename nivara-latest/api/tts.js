// /api/tts — natural Indian-English voice for the NIVARA Guide chatbot.
//
// Turns a short piece of text into speech with OpenAI's text-to-speech model,
// steered to a warm, natural Indian-English accent at a calm pace. Used by
// js/chatbot-voice.js; if this endpoint fails for any reason the chatbot falls
// back to the browser's own voice, so nothing breaks.
//
//   GET  /api/tts?text=...      → audio/mpeg (cacheable — used for the fixed welcome)
//   POST /api/tts {text}        → audio/mpeg (chat replies)
//
// Voices are tried in this order; the first that is configured and works wins:
//   1. Sarvam AI "Bulbul" (Indian company, voices made for Indian accents)
//   2. OpenAI gpt-4o-mini-tts, steered to an Indian-English accent
//
// Env:
//   SARVAM_API_KEY      Sarvam AI key (dashboard.sarvam.ai → API keys)
//   SARVAM_TTS_MODEL    optional, default "bulbul:v4-flash"
//   SARVAM_TTS_SPEAKER  optional, default "simran_en_customer"
//   SARVAM_TTS_PACE     optional, 0.5–2.0, default 0.9 (a little slower)
//   OPENAI_API_KEY      optional backup (already used by the project)
//   NIVARA_TTS_MODEL    optional, default "gpt-4o-mini-tts"
//   NIVARA_TTS_VOICE    optional, default "coral"
//   NIVARA_TTS_STYLE    optional, overrides the speaking instructions below
//
// Note: OpenAI has announced gpt-4o-mini-tts shuts down on 6 Jan 2027. Set
// NIVARA_TTS_MODEL to its successor when available; until then the widget
// simply uses the browser voice if this endpoint errors.

const MAX_CHARS = 1200;

const DEFAULT_STYLE =
  "Voice: a friendly young Indian woman from Bengaluru, speaking natural Indian English. " +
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

// Sarvam AI → Buffer (mp3). Tries the configured model/speaker, then the
// stable bulbul:v3 voice "priya" if the first attempt is rejected.
async function sarvamSpeech(text, env, fetchImpl) {
  const pace = Math.min(2, Math.max(0.5, Number(env.SARVAM_TTS_PACE) || 0.9));
  const attempts = [
    { model: env.SARVAM_TTS_MODEL || "bulbul:v4-flash", speaker: env.SARVAM_TTS_SPEAKER || "simran_en_customer" },
    { model: "bulbul:v3", speaker: "priya" },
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
    // Wrong key / out of credit / rate-limited: the second attempt won't help.
    if (r.status === 401 || r.status === 403 || r.status === 429) break;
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
      voice: env.NIVARA_TTS_VOICE || "coral",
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
    if (!env.SARVAM_API_KEY && !env.OPENAI_API_KEY) return sendJson(res, 503, { ok: false, error: "tts_not_configured" });
    if (!allowedOrigin(req, env)) return sendJson(res, 403, { ok: false, error: "forbidden" });

    let text = "";
    if (req.method === "GET") {
      const q = req.query && req.query.text != null ? req.query.text : new URL(req.url, "http://x").searchParams.get("text");
      text = cleanText(Array.isArray(q) ? q[0] : q);
    } else {
      const body = await readBody(req);
      text = cleanText(body && body.text);
    }
    if (!text) return sendJson(res, 400, { ok: false, error: "missing_text" });

    const providers = [];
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
    res.setHeader("Content-Type", "audio/mpeg");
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
