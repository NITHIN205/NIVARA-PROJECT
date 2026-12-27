// GET /api/photo?id=<sha256> — a report photo from the shared database
// (saved through POST /api/reports {mode:"photo"}). The id is the photo's own
// fingerprint, so the content behind an address never changes.

const { redisEnv } = require("./_lib/redis-env.js");

function createHandler(deps = {}) {
  let client = deps.redis || null;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const id = (req.query && req.query.id) || new URL(req.url, "http://x").searchParams.get("id") || "";
    const fail = (status) => { res.statusCode = status; res.setHeader("Cache-Control", "no-store"); res.end(); };
    if (req.method !== "GET" && req.method !== "HEAD") return fail(405);
    if (!/^[a-f0-9]{64}$/.test(String(id))) return fail(400);
    try {
      if (!client) {
        const { url, token } = redisEnv(env);
        if (!url || !token) return fail(503);
        const { Redis } = require("@upstash/redis");
        client = new Redis({ url, token, automaticDeserialization: false });
      }
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String((await client.get(`nivara:db:photo:${id}`)) || ""));
      if (!m) return fail(404);
      res.statusCode = 200;
      res.setHeader("Content-Type", m[1]);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
      res.end(Buffer.from(m[2], "base64"));
    } catch (err) {
      console.error("NIVARA photo failed:", err);
      fail(503);
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
