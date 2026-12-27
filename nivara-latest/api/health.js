// GET /api/health — deployment verification for the duplicate-detection
// backend. Additive-only helper: does not touch any existing page, endpoint,
// UI, or the /api/duplicate-check contract.
//
//   GET /api/health          → env-var detection only (never touches Redis)
//                              200 {ok:true, redisConfigured:<bool>}
//   GET /api/health?ping=1   → end-to-end Redis connectivity check
//                              200 {ok:true,  redisReachable:true,  latencyMs}
//                              503 {ok:false, redisReachable:false, error|hint}
//
// Env vars are read from the RUNNING serverless function, so a 200 with
// redisConfigured:true proves the deployed backend sees them. No secrets are
// ever echoed back.
//
// The Redis client (PING function) is injectable so tests run without network.

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(payload));
}

function redisEnvPresent(env = process.env) {
  return Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);
}

async function defaultPing() {
  const { Redis } = require("@upstash/redis");
  const redis = new Redis(require("./_lib/redis-env.js").redisEnv());
  return redis.ping();
}

function createHandler({ env = process.env, ping = defaultPing } = {}) {
  return async function handler(req, res) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }

    const wantsPing = /[?&]ping=1(&|$)/.test(req.url || "");
    const redisConfigured = redisEnvPresent(env);

    if (!wantsPing) {
      sendJson(res, 200, {
        ok: true,
        feature: "duplicate-report-detection",
        redisConfigured,
        ...(redisConfigured
          ? {}
          : {
              hint: "Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the Vercel Production environment.",
            }),
      });
      return;
    }

    if (!redisConfigured) {
      sendJson(res, 503, {
        ok: false,
        redisConfigured: false,
        redisReachable: false,
        error: "Redis env vars missing in the running function.",
        hint: "Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the Vercel Production environment, then redeploy.",
      });
      return;
    }

    const startedAt = Date.now();
    try {
      const pong = await ping();
      sendJson(res, 200, {
        ok: true,
        redisConfigured: true,
        redisReachable: true,
        ping: pong == null ? "PONG" : String(pong),
        latencyMs: Date.now() - startedAt,
      });
    } catch (err) {
      sendJson(res, 503, {
        ok: false,
        redisConfigured: true,
        redisReachable: false,
        error: err && err.message ? err.message : String(err),
        latencyMs: Date.now() - startedAt,
      });
    }
  };
}

const handler = createHandler();
module.exports = handler;
module.exports.createHandler = createHandler;
