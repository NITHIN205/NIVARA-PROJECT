// /api/analyze-photo — reads a civic-issue photo and drafts the report.
//
// POST /api/analyze-photo  { image: "data:image/jpeg;base64,..." }
//   → 200 { ok:true, isCivicIssue, category, priority, title, hazards[], description, provider }
//
// Used by js/photo-autofill.js on report.html to fill in the complaint form
// automatically. Vision providers are tried in order (first configured one
// that answers wins), reusing the keys the project already has:
//   1. Groq         GROQ_API_KEY     models: GROQ_VISION_MODELS (comma list,
//                                    default qwen/qwen3.8-27b, meta-models/muse-spark-open)
//   2. Gemini       GEMINI_API_KEY   model:  GEMINI_VISION_MODEL
//   3. OpenAI       OPENAI_API_KEY   model:  OPENAI_VISION_MODEL
// If none is configured or all fail, the form simply stays as it is.

const CATEGORIES = [
  "Pothole", "Road damage", "Streetlight", "Garbage", "Drainage", "Water leak",
  "Sidewalk", "Traffic signal", "Public toilet", "Park / green space", "Accessibility", "Other",
];
const PRIORITIES = ["Low", "Medium", "High", "Critical"];
const MAX_IMAGE_CHARS = 6 * 1024 * 1024; // data URL length cap (~4.5 MB image)

const PROMPT =
  "You are helping a citizen file a civic complaint with their city from a photo.\n" +
  "Look at the photo and reply with ONLY a JSON object, no other text:\n" +
  "{\n" +
  '  "isCivicIssue": true or false (false if the photo shows no public civic problem),\n' +
  `  "category": one of ${JSON.stringify(CATEGORIES)},\n` +
  `  "priority": one of ${JSON.stringify(PRIORITIES)} (Critical = immediate danger to life; High = likely injury, accident or major disruption soon; Medium = clear problem that needs fixing; Low = minor or cosmetic),\n` +
  '  "title": a short specific title, max 80 characters, e.g. "Large water-filled pothole on main road",\n' +
  '  "hazards": an array of 1-4 short safety hazards visible in the photo, e.g. ["Two-wheeler skid risk", "Hidden depth after rain"],\n' +
  '  "description": 2-3 plain sentences describing what is visible, its approximate size or extent, and who is affected. Do not invent a street name or location.\n' +
  "}";

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch (_) { return {}; }
  }
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch (_) { return {}; }
}

// Only the site itself may use this endpoint (protects the API keys' quota).
function allowedOrigin(req, env) {
  const src = req.headers.origin || req.headers.referer || "";
  if (!src) return false;
  let host = "";
  try { host = new URL(src).host; } catch (_) { return false; }
  const bare = host.split(":")[0];
  const ok = [
    "nivara-xi.vercel.app", "localhost", "127.0.0.1",
    env.VERCEL_URL, env.VERCEL_PROJECT_PRODUCTION_URL,
    env.NIVARA_SITE_URL && env.NIVARA_SITE_URL.replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
  ].filter(Boolean);
  return ok.some((h) => host === h || bare === h) || (host.endsWith(".vercel.app") && host.startsWith("nivara"));
}

function providersFrom(env) {
  const list = [];
  if (env.GROQ_API_KEY) {
    const models = String(env.GROQ_VISION_MODELS || "qwen/qwen3.8-27b,meta-models/muse-spark-open")
      .split(",").map((m) => m.trim()).filter(Boolean);
    for (const model of models) {
      // same settings the chatbot (api/chat.js) uses for Qwen on Groq: no thinking
      const extras = /qwen/.test(model) ? { reasoning_effort: "none", reasoning_format: "hidden" } : {};
      list.push({ name: "groq", url: "https://api.groq.com/openai/v1/chat/completions", key: env.GROQ_API_KEY, model, extras });
    }
  }
  if (env.GEMINI_API_KEY) {
    list.push({
      name: "gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      key: env.GEMINI_API_KEY,
      model: env.GEMINI_VISION_MODEL || "gemini-flash-latest",
    });
  }
  if (env.OPENAI_API_KEY) {
    list.push({ name: "openai", url: "https://api.openai.com/v1/chat/completions", key: env.OPENAI_API_KEY, model: env.OPENAI_VISION_MODEL || "gpt-4o-mini" });
  }
  return list;
}

async function askProvider(p, image, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetchImpl(p.url, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.key}` },
      body: JSON.stringify({
        model: p.model,
        ...(p.extras || {}),
        temperature: 0.2,
        max_tokens: 500,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "image_url", image_url: { url: image } },
          ],
        }],
      }),
    });
    if (!r.ok) {
      let detail = "";
      try { const j = await r.json(); detail = (j && j.error && (j.error.code || j.error.message)) || ""; } catch (_) {}
      const err = new Error("provider_failed");
      err.info = { provider: p.name, model: p.model, status: r.status, detail: String(detail).slice(0, 120) };
      throw err;
    }
    const j = await r.json();
    const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    const parsed = parseJson(typeof text === "string" ? text : "");
    if (!parsed) {
      const err = new Error("bad_output");
      err.info = { provider: p.name, model: p.model, status: 502 };
      throw err;
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text) {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) { return null; }
}

function pick(list, value, fallback) {
  const v = String(value || "").trim().toLowerCase();
  return list.find((x) => x.toLowerCase() === v) || list.find((x) => v && x.toLowerCase().startsWith(v.split(/[ /]/)[0])) || fallback;
}

function clean(s, max) {
  return String(s || "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// Normalise the model's answer to exactly what the form accepts.
function normalise(raw) {
  const hazards = (Array.isArray(raw.hazards) ? raw.hazards : [])
    .map((h) => clean(h, 60)).filter(Boolean).slice(0, 4);
  const category = pick(CATEGORIES, raw.category, "Other");
  const priority = pick(PRIORITIES, raw.priority, "Medium");
  let title = clean(raw.title, 90) || `${category} issue reported`;
  let body = clean(raw.description, 480);
  if (body.length < 12) body = `${category} issue visible in the attached photo.`;
  const hazardLine = hazards.length ? ` Hazards: ${hazards.join("; ")}.` : "";
  const description = (body + hazardLine).slice(0, 600);
  return {
    isCivicIssue: raw.isCivicIssue !== false && raw.isCivicIssue !== "false",
    category, priority, title, hazards, description,
  };
}

function createHandler(deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      return res.end();
    }
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    const providers = providersFrom(env);
    if (!providers.length) return sendJson(res, 503, { ok: false, error: "vision_not_configured" });
    if (!allowedOrigin(req, env)) return sendJson(res, 403, { ok: false, error: "forbidden" });

    const body = await readBody(req);
    const image = typeof body.image === "string" ? body.image : "";
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(image) || image.length > MAX_IMAGE_CHARS) {
      return sendJson(res, 400, { ok: false, error: "bad_image" });
    }

    const failures = [];
    for (const p of providers) {
      try {
        const raw = await askProvider(p, image, fetchImpl);
        return sendJson(res, 200, { ok: true, provider: p.name, ...normalise(raw) });
      } catch (err) {
        failures.push(err.info || { provider: p.name, model: p.model, status: 0 });
      }
    }
    return sendJson(res, 502, { ok: false, error: "vision_failed", failures });
  };
}

const handler = createHandler();
module.exports = handler;
module.exports.createHandler = createHandler;
module.exports.normalise = normalise;
module.exports.config = { maxDuration: 30 };
