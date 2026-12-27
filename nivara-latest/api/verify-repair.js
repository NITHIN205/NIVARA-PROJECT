// /api/verify-repair — AI repair verification.
//
// POST /api/verify-repair
//   { before: "data:image/jpeg;base64,..." (citizen's problem photo, optional),
//     after:  "data:image/jpeg;base64,..." (officer's live proof photo),
//     category: "Pothole" }
//   → 200 { ok:true, verdict:"fixed"|"not_fixed"|"unclear", confidence:0-1,
//           sameLocation:true|false|null, summary, observations[], provider }
//
// A vision model compares the "before" and "after" photos and judges whether
// the reported problem was actually repaired. Used by js/proof-camera.js when
// an officer submits fix proof. The verdict is advisory: it is shown to the
// officer, the citizen and the authority console, and a confident "not fixed"
// flags the claim — but the citizen still makes the final call.
//
// Providers and keys are the same ones /api/analyze-photo already uses:
//   1. Groq   GROQ_API_KEY    (GROQ_VISION_MODELS)
//   2. Gemini GEMINI_API_KEY  (GEMINI_VISION_MODEL)
//   3. OpenAI OPENAI_API_KEY  (OPENAI_VISION_MODEL)

const MAX_IMAGE_CHARS = 6 * 1024 * 1024;

function promptFor(category, hasBefore) {
  const issue = String(category || "civic issue").slice(0, 40);
  if (hasBefore) {
    return (
      `You are auditing a city repair. The FIRST photo is what a citizen reported (a ${issue}). ` +
      "The SECOND photo is the officer's proof that it has been fixed.\n" +
      "Compare them carefully and reply with ONLY a JSON object, no other text:\n" +
      "{\n" +
      '  "sameLocation": true, false or null (null if you cannot tell whether both photos show the same spot),\n' +
      '  "repaired": "yes", "no" or "unclear" (yes = the reported problem is clearly fixed in the second photo; no = the problem is still visible, only partly fixed, or the second photo does not show the reported spot),\n' +
      '  "confidence": a number from 0 to 1,\n' +
      '  "observations": an array of 1-4 short facts you can see, e.g. ["Fresh asphalt patch where the hole was", "Edges not compacted"],\n' +
      '  "summary": one plain sentence for a citizen\n' +
      "}"
    );
  }
  return (
    `You are auditing a city repair of a reported ${issue}. The photo is the officer's proof that it has been fixed.\n` +
    "Reply with ONLY a JSON object, no other text:\n" +
    "{\n" +
    '  "sameLocation": null,\n' +
    `  "repaired": "yes", "no" or "unclear" (yes = the photo clearly shows a repaired / problem-free ${issue} area; no = a ${issue} problem is still visible or the photo does not show a road or civic area),\n` +
    '  "confidence": a number from 0 to 1,\n' +
    '  "observations": an array of 1-4 short facts you can see,\n' +
    '  "summary": one plain sentence for a citizen\n' +
    "}"
  );
}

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

function parseJson(text) {
  const cleaned = String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) { return null; }
}

async function askProvider(p, prompt, images, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 22000);
  try {
    const r = await fetchImpl(p.url, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.key}` },
      body: JSON.stringify({
        model: p.model,
        ...(p.extras || {}),
        temperature: 0.1,
        max_tokens: 450,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            ...images.map((url) => ({ type: "image_url", image_url: { url } })),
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

function clean(s, max) {
  return String(s || "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Turn the model's answer into a fixed, safe shape. */
function normalise(raw) {
  const repaired = String(raw.repaired || "").trim().toLowerCase();
  let confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) confidence = 0.5;
  if (confidence > 1 && confidence <= 100) confidence /= 100;
  confidence = Math.max(0, Math.min(1, confidence));
  const sameLocation = raw.sameLocation === true || raw.sameLocation === "true"
    ? true : raw.sameLocation === false || raw.sameLocation === "false" ? false : null;

  let verdict = "unclear";
  if (repaired === "yes" && confidence >= 0.55) verdict = "fixed";
  else if (repaired === "no" && confidence >= 0.55) verdict = "not_fixed";
  // A photo of somewhere else is never accepted as proof of this repair.
  if (sameLocation === false && confidence >= 0.6) verdict = "not_fixed";

  const observations = (Array.isArray(raw.observations) ? raw.observations : [])
    .map((o) => clean(o, 90)).filter(Boolean).slice(0, 4);
  const fallback = {
    fixed: "The AI sees the reported problem repaired in the proof photo.",
    not_fixed: "The AI thinks the reported problem is not properly fixed in the proof photo.",
    unclear: "The AI could not tell from the photos whether the repair was done.",
  }[verdict];
  return {
    verdict,
    confidence: Math.round(confidence * 100) / 100,
    sameLocation,
    observations,
    summary: clean(raw.summary, 220) || fallback,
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
    const valid = (s) => typeof s === "string" && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(s) && s.length <= MAX_IMAGE_CHARS;
    const after = body.after;
    const before = valid(body.before) ? body.before : null;
    if (!valid(after)) return sendJson(res, 400, { ok: false, error: "bad_image" });

    const prompt = promptFor(body.category, Boolean(before));
    const images = before ? [before, after] : [after];
    const failures = [];
    for (const p of providers) {
      try {
        const raw = await askProvider(p, prompt, images, fetchImpl);
        return sendJson(res, 200, { ok: true, provider: p.name, compared: Boolean(before), ...normalise(raw) });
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
