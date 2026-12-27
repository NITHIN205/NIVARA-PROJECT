// The Upstash address and token from Vercel's settings, without the stray
// line breaks, spaces or quotes that pasting them there can leave behind.
const tidy = (v) => String(v || "").replace(/\\[nr]/g, "").replace(/["'\s]/g, "");

function redisEnv(env = process.env) {
  return { url: tidy(env.UPSTASH_REDIS_REST_URL), token: tidy(env.UPSTASH_REDIS_REST_TOKEN) };
}

module.exports = { redisEnv };
