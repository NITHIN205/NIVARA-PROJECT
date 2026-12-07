// Unit tests for duplicate civic report detection.
// Run: node --test tests/duplicate-detection.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");

// The browser hashing module is ESM — import it dynamically from CJS.
const duplicateApi = import("../js/api/duplicate-api.js");
const duplicateLocal = import("../js/api/duplicate-local.js");
const matching = require("../api/_lib/matching.js");
const handlerModule = require("../api/duplicate-check.js");

const {
  normalizeRadius,
  haversineMetres,
  withinRadius,
  hammingHex,
  pHashesMatch,
  parseCheckRequest,
  parseRegisterRequest,
  MIN_RADIUS_METRES,
  MAX_RADIUS_METRES,
  PHASH_DISTANCE,
} = matching;

/* ------------------------------------------------------- location matching */

test("haversine measures a known latitude offset", () => {
  // 0.001° of latitude ≈ 111.19 m anywhere on Earth.
  const d = haversineMetres(12.97, 77.59, 12.971, 77.59);
  assert.ok(d > 110 && d < 112, `expected ≈111 m, got ${d}`);
});

test("withinRadius accepts points inside and rejects points outside", () => {
  // ~0.0003° lat ≈ 33 m.
  assert.equal(withinRadius(12.97, 77.59, 12.9703, 77.59, 40), true);
  // ~0.0009° lat ≈ 100 m.
  assert.equal(withinRadius(12.97, 77.59, 12.9709, 77.59, 40), false);
  assert.equal(withinRadius(null, null, 12.97, 77.59, 40), false);
});

test("radius is clamped into the supported 30–50 m window", () => {
  assert.equal(normalizeRadius(10), MIN_RADIUS_METRES);
  assert.equal(normalizeRadius(500), MAX_RADIUS_METRES);
  assert.equal(normalizeRadius(40), 40);
  assert.equal(normalizeRadius("nonsense"), 40);
  assert.equal(normalizeRadius(undefined), 40);
});

/* ---------------------------------------------------------- image matching */

test("hammingHex counts differing bits", () => {
  assert.equal(hammingHex("0000000000000000", "0000000000000000"), 0);
  assert.equal(hammingHex("0000000000000000", "ffffffffffffffff"), 64);
  assert.equal(hammingHex("0000000000000001", "0000000000000000"), 1);
  // Single-bit flip in the middle nibble.
  assert.equal(hammingHex("000000000000f000", "0000000000000000"), 4);
  assert.equal(hammingHex("not-a-hash", "0000000000000000"), Infinity);
});

test("pHashesMatch honours the similarity threshold", () => {
  const base = "0123456789abcdef";
  const almost = "0123456789abcdee"; // 1 bit off
  assert.equal(pHashesMatch([base], [base]), true);
  assert.equal(pHashesMatch([almost], [base]), true);
  const far = "fedcba9876543210"; // many bits off
  assert.equal(pHashesMatch([far], [base]), false);
  assert.equal(pHashesMatch([], [base]), false);
  assert.ok(PHASH_DISTANCE >= 8 && PHASH_DISTANCE <= 12);
});

/* ------------------------------------------------------------ request parse */

test("parseCheckRequest accepts a well-formed body and cleans hashes", () => {
  const parsed = parseCheckRequest({
    sha256: ["A".repeat(64), "bad", "B".repeat(64)],
    pHashes: ["0123456789ABCDEF"],
    latitude: "12.97",
    longitude: 77.59,
    radiusMeters: 999,
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sha256.length, 2);
  assert.equal(parsed.sha256[0], "a".repeat(64));
  assert.equal(parsed.pHashes[0], "0123456789abcdef");
  assert.equal(parsed.radiusMeters, MAX_RADIUS_METRES);
});

test("parseCheckRequest rejects missing hashes or coordinates", () => {
  assert.equal(parseCheckRequest({ latitude: 1, longitude: 2 }).ok, false);
  assert.equal(
    parseCheckRequest({ sha256: ["a".repeat(64)], latitude: "x", longitude: 2 }).ok,
    false,
  );
});

test("parseRegisterRequest requires a report id", () => {
  const good = parseRegisterRequest({
    reportId: "nvr-abc12",
    sha256: ["a".repeat(64)],
    pHashes: ["0123456789abcdef"],
    latitude: 12.97,
    longitude: 77.59,
  });
  assert.equal(good.ok, true);
  assert.equal(good.reportId, "NVR-ABC12");
  assert.equal(parseRegisterRequest({ sha256: ["a".repeat(64)], latitude: 1, longitude: 2 }).ok, false);
});

/* ------------------------------------------------------- browser hashing */

test("grayscaleFromRgba converts pixels with the luminance formula", async () => {
  const { grayscaleFromRgba } = await duplicateApi;
  const gray = grayscaleFromRgba(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]), 2, 1);
  assert.ok(Math.abs(gray[0] - 0.299 * 255) < 1e-9);
  assert.ok(Math.abs(gray[1] - 0.587 * 255) < 1e-9);
});

test("pHash is stable for the same image and differs for a different one", async () => {
  const { grayscaleFromRgba, phashFromGrayscale } = await duplicateApi;
  const size = 32;
  const solid = (v) => {
    const rgba = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
    return grayscaleFromRgba(rgba, size, size);
  };
  const gradient = (() => {
    const rgba = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const v = Math.round((x / (size - 1)) * 255);
        rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
        rgba[i + 3] = 255;
      }
    }
    return grayscaleFromRgba(rgba, size, size);
  })();

  const hashA = phashFromGrayscale(solid(128), size);
  const hashB = phashFromGrayscale(solid(128), size);
  const hashC = phashFromGrayscale(gradient, size);
  assert.match(hashA, /^[0-9a-f]{16}$/);
  assert.equal(hashA, hashB);
  assert.notEqual(hashA, hashC);
  assert.ok(hammingHex(hashA, hashC) > PHASH_DISTANCE);
});

test("sha256Hex produces the canonical digest", async () => {
  const { sha256Hex } = await duplicateApi;
  const bytes = new TextEncoder().encode("abc");
  const hex = await sha256Hex(bytes);
  assert.equal(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

/* ------------------------------------------------- serverless handler flow */

// Fake Redis implementing the @upstash/redis v1.40 TYPED method surface
// (get/set/hget/hset/geoadd/geosearch). The real SDK in this version has no
// sendCommand()/customCommand() — an older fake that implemented sendCommand
// masked a production TypeError, so this fake deliberately has NO
// sendCommand property at all: any raw-array usage fails the suite.
function fakeRedis() {
  const sha = new Map();
  const reports = new Map();
  const geo = [];
  return {
    sha,
    reports,
    geo,
    async get(key) {
      return sha.get(key) ?? null;
    },
    async set(key, value) {
      sha.set(key, value);
      return "OK";
    },
    async hset(key, kv) {
      const record = reports.get(key) || {};
      for (const [field, value] of Object.entries(kv)) record[field] = value;
      reports.set(key, record);
      return Object.keys(kv).length;
    },
    async hget(key, field) {
      return reports.get(key)?.[field] ?? null;
    },
    async geoadd(key, memberObj) {
      // Mirrors GeoAddCommand: geoadd(key, {longitude, latitude, member}).
      geo.push({
        id: memberObj.member,
        lat: Number(memberObj.latitude),
        lng: Number(memberObj.longitude),
      });
      return 1;
    },
    // Mirrors GeoSearchCommand: geosearch(key, centerPoint, shape, order, opts).
    // Returns the raw member-string array (the shape produced when the client
    // is built with automaticDeserialization:false, as in production).
    async geosearch(key, centerPoint, shape, order, opts) {
      if (!centerPoint || centerPoint.type !== "FROMLONLAT") {
        throw new Error("fake redis: only FROMLONLAT geosearch is supported");
      }
      if (!shape || shape.type !== "BYRADIUS") {
        throw new Error("fake redis: only BYRADIUS geosearch is supported");
      }
      const qlng = Number(centerPoint.coordinate.lon);
      const qlat = Number(centerPoint.coordinate.lat);
      const limit = opts?.count?.limit ?? Infinity;
      return geo
        .filter((p) => withinRadius(qlat, qlng, p.lat, p.lng, Number(shape.radius)))
        .sort(
          (a, b) =>
            haversineMetres(qlat, qlng, a.lat, a.lng) -
            haversineMetres(qlat, qlng, b.lat, b.lng),
        )
        .slice(0, limit)
        .map((p) => p.id);
    },
  };
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(chunk) {
      this.body = chunk == null ? null : JSON.parse(chunk);
    },
  };
}

function post(body) {
  return { method: "POST", body: JSON.stringify(body) };
}

test("a second submission of the same image at the same place is flagged", async () => {
  const redis = fakeRedis();
  const sha = "a".repeat(64);
  const pHash = "0123456789abcdef";

  // First citizen submits.
  let res = fakeRes();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1001", sha256: [sha], pHashes: [pHash], latitude: 12.97, longitude: 77.59 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 200);

  // Second citizen, same photo, ~10 m away → HTTP 409 Conflict.
  res = fakeRes();
  await handlerModule.handle(
    post({ sha256: [sha], pHashes: [pHash], latitude: 12.97009, longitude: 77.59, radiusMeters: 40 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.duplicate, true);
  assert.equal(res.body.existingReportId, "NVR-1001");
  assert.equal(res.body.match, "sha256");
});

test("the same photo file used ~1 km away is NOT a duplicate (SHA-256 location gate)", async () => {
  const redis = fakeRedis();
  const sha = "f".repeat(64);
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1006", sha256: [sha], pHashes: ["0000000000000000"], latitude: 12.97, longitude: 77.59 }),
    fakeRes(),
    redis,
  );
  // Identical bytes, different place — e.g. the same photo reused for an
  // unrelated issue elsewhere. Must not be blocked as a duplicate.
  const res = fakeRes();
  await handlerModule.handle(
    post({ sha256: [sha], pHashes: ["0000000000000000"], latitude: 12.98, longitude: 77.59, radiusMeters: 50 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.duplicate, false);
});

test("a matching image far away is NOT a duplicate (location gate)", async () => {
  const redis = fakeRedis();
  const pHash = "0123456789abcdef";
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1002", sha256: ["b".repeat(64)], pHashes: [pHash], latitude: 12.97, longitude: 77.59 }),
    fakeRes(),
    redis,
  );
  // ~1.1 km north — same picture, different place (e.g. same pothole photo reused).
  const res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["c".repeat(64)], pHashes: [pHash], latitude: 12.98, longitude: 77.59, radiusMeters: 50 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.duplicate, false);
});

test("a visually similar image within the radius is a duplicate", async () => {
  const redis = fakeRedis();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1003", sha256: ["d".repeat(64)], pHashes: ["0123456789abcdef"], latitude: 12.97, longitude: 77.59 }),
    fakeRes(),
    redis,
  );
  // Different bytes (recompressed) but 1-bit-off pHash, ~20 m away.
  const res = fakeRes();
  await handlerModule.handle(
    post({
      sha256: ["e".repeat(64)],
      pHashes: ["0123456789abcdee"],
      latitude: 12.97018,
      longitude: 77.59,
      radiusMeters: 40,
    }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.duplicate, true);
  assert.equal(res.body.existingReportId, "NVR-1003");
  assert.equal(res.body.match, "phash");
});

test("different images at the same place are not duplicates", async () => {
  const redis = fakeRedis();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1004", sha256: ["1".repeat(64)], pHashes: ["0000000000000000"], latitude: 12.97, longitude: 77.59 }),
    fakeRes(),
    redis,
  );
  const res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["2".repeat(64)], pHashes: ["ffffffffffffffff"], latitude: 12.97, longitude: 77.59 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.duplicate, false);
});

test("invalid bodies are rejected with 400", async () => {
  const res = fakeRes();
  await handlerModule.handle(post({ sha256: ["nope"] }), res, fakeRedis());
  assert.equal(res.statusCode, 400);
  assert.ok(res.body.error);

  const res2 = fakeRes();
  await handlerModule.handle({ method: "GET" }, res2, fakeRedis());
  assert.equal(res2.statusCode, 405);
});

test("the radius used for the geo search stays inside 30–50 m", async () => {
  const redis = fakeRedis();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-1005", sha256: ["3".repeat(64)], pHashes: ["0000000000000001"], latitude: 12.97, longitude: 77.59 }),
    fakeRes(),
    redis,
  );
  // ~35.6 m away (0.00032° lat): outside the clamped 30 m minimum, so a
  // client asking for radius 10 (clamped up to 30) must NOT match…
  let res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["4".repeat(64)], pHashes: ["0000000000000001"], latitude: 12.97032, longitude: 77.59, radiusMeters: 10 }),
    res,
    redis,
  );
  assert.equal(res.body.duplicate, false);
  // …but the same point with radius 50 (inside the allowed window) must.
  res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["4".repeat(64)], pHashes: ["0000000000000001"], latitude: 12.97032, longitude: 77.59, radiusMeters: 50 }),
    res,
    redis,
  );
  assert.equal(res.body.duplicate, true);
});

/* ------------------------------------------- production integration paths */

test("unconfigured Upstash env → 503 with unavailable flag (no silent pass-through)", async () => {
  const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
  const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    const res = fakeRes();
    await handlerModule(
      post({ sha256: ["a".repeat(64)], pHashes: ["0123456789abcdef"], latitude: 12.97, longitude: 77.59 }),
      res,
    );
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.unavailable, true);
    assert.equal(res.body.redisConfigured, false);
  } finally {
    if (savedUrl != null) process.env.UPSTASH_REDIS_REST_URL = savedUrl;
    if (savedToken != null) process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
  }
});

test("Redis runtime failure → 503 with unavailable flag", async () => {
  const brokenRedis = {
    async get() {
      throw new Error("connection refused");
    },
  };
  const res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["a".repeat(64)], pHashes: ["0123456789abcdef"], latitude: 12.97, longitude: 77.59 }),
    res,
    brokenRedis,
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.unavailable, true);
  assert.ok(res.body.error);
});

test("regression: handler uses only the @upstash/redis v1.40 typed method surface (no sendCommand)", async () => {
  // Production broke with TypeError: redis.sendCommand is not a function
  // because @upstash/redis@1.40.0 exposes no sendCommand()/customCommand().
  // The fake has no sendCommand property; a Proxy trap asserts the handler
  // only ever calls methods that exist on the real client.
  const allowed = new Set(["get", "set", "hget", "hset", "geoadd", "geosearch"]);
  const inner = fakeRedis();
  const redis = new Proxy(inner, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !allowed.has(prop) && prop !== "then") {
        throw new Error(`unexpected Redis method called: ${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal("sendCommand" in inner, false); // the fake has no such method

  let res = fakeRes();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-2001", sha256: ["9".repeat(64)], pHashes: ["0123456789abcdef"], latitude: 12.97, longitude: 77.59 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 200);

  res = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["9".repeat(64)], pHashes: ["0123456789abcdef"], latitude: 12.97005, longitude: 77.59, radiusMeters: 40 }),
    res,
    redis,
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.existingReportId, "NVR-2001");
});

test("frontend: HTTP 409 is reported as a duplicate with the existing report ID", async () => {
  const api = await duplicateApi;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ duplicate: true, existingReportId: "NVR-QP8JT", match: "sha256" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    );
  try {
    const result = await api.checkDuplicateReport({
      sha256: ["a".repeat(64)],
      pHashes: ["0123456789abcdef"],
      latitude: 12.97,
      longitude: 77.59,
    });
    assert.equal(result.status, "duplicate");
    assert.equal(result.existingReportId, "NVR-QP8JT");
    assert.equal(result.match, "sha256");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("frontend: HTTP 200 clean check → status 'clear' (submission allowed)", async () => {
  const api = await duplicateApi;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ duplicate: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  try {
    const result = await api.checkDuplicateReport({
      sha256: ["a".repeat(64)],
      pHashes: ["0123456789abcdef"],
      latitude: 12.97,
      longitude: 77.59,
    });
    assert.equal(result.status, "clear");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("frontend: backend 503 → status 'unavailable' (never silently allowed)", async () => {
  const api = await duplicateApi;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "Duplicate check is not configured.", unavailable: true }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  try {
    const result = await api.checkDuplicateReport({
      sha256: ["a".repeat(64)],
      pHashes: ["0123456789abcdef"],
      latitude: 12.97,
      longitude: 77.59,
    });
    assert.equal(result.status, "unavailable");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("frontend: network failure → status 'unavailable' (never silently allowed)", async () => {
  const api = await duplicateApi;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  try {
    const result = await api.checkDuplicateReport({
      sha256: ["a".repeat(64)],
      pHashes: ["0123456789abcdef"],
      latitude: 12.97,
      longitude: 77.59,
    });
    assert.equal(result.status, "unavailable");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("frontend: no image or no coordinates → status 'skipped' (nothing to verify)", async () => {
  const api = await duplicateApi;
  const noImage = await api.checkDuplicateReport({ sha256: [], pHashes: [], latitude: 12.97, longitude: 77.59 });
  assert.equal(noImage.status, "skipped");
  const noCoords = await api.checkDuplicateReport({ sha256: ["a".repeat(64)], pHashes: [], latitude: null, longitude: null });
  assert.equal(noCoords.status, "skipped");
});

test("frontend: registerReportHashes posts mode 'register' with the report ID", async () => {
  const api = await duplicateApi;
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, opts) => {
    sent.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await api.registerReportHashes({
      reportId: "NVR-JGCW4",
      sha256: ["a".repeat(64)],
      pHashes: ["0123456789abcdef"],
      latitude: 12.97,
      longitude: 77.59,
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].mode, "register");
    assert.equal(sent[0].reportId, "NVR-JGCW4");
    assert.deepEqual(sent[0].sha256, ["a".repeat(64)]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("full flow: register → duplicate check across 'devices' returns 409", async () => {
  // Production-like integration: the same Redis store serves citizen A's
  // register call, then citizen B's check from a different "device".
  const redis = fakeRedis();
  const registerRes = fakeRes();
  await handlerModule.handle(
    post({ mode: "register", reportId: "NVR-QP8JT", sha256: ["9".repeat(64)], pHashes: ["fedcba9876543210"], latitude: 12.97, longitude: 77.59 }),
    registerRes,
    redis,
  );
  assert.equal(registerRes.statusCode, 200);
  assert.equal(registerRes.body.ok, true);

  const checkRes = fakeRes();
  await handlerModule.handle(
    post({ sha256: ["9".repeat(64)], pHashes: ["fedcba9876543210"], latitude: 12.97005, longitude: 77.59, radiusMeters: 40 }),
    checkRes,
    redis,
  );
  assert.equal(checkRes.statusCode, 409);
  assert.equal(checkRes.body.duplicate, true);
  assert.equal(checkRes.body.existingReportId, "NVR-QP8JT");
});

/* ------------------------------------------------------- /api/health route */

const healthModule = require("../api/health.js");

function get(url, opts = {}) {
  return { method: "GET", url };
}

test("health: plain GET reports env-var detection without touching Redis", async () => {
  let pinged = false;
  const handler = healthModule.createHandler({
    env: { UPSTASH_REDIS_REST_URL: "https://example.upstash.io", UPSTASH_REDIS_REST_TOKEN: "token" },
    ping: async () => { pinged = true; return "PONG"; },
  });
  const res = fakeRes();
  await handler(get("/api/health"), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.redisConfigured, true);
  assert.equal(pinged, false, "plain GET must not ping Redis");
});

test("health: plain GET with missing env vars still returns 200 + hint", async () => {
  const handler = healthModule.createHandler({ env: {}, ping: async () => "PONG" });
  const res = fakeRes();
  await handler(get("/api/health"), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.redisConfigured, false);
  assert.match(res.body.hint, /UPSTASH_REDIS_REST_URL/);
});

test("health: ?ping=1 with env vars present verifies live Redis connectivity", async () => {
  const handler = healthModule.createHandler({
    env: { UPSTASH_REDIS_REST_URL: "https://example.upstash.io", UPSTASH_REDIS_REST_TOKEN: "token" },
    ping: async () => "PONG",
  });
  const res = fakeRes();
  await handler(get("/api/health?ping=1"), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.redisConfigured, true);
  assert.equal(res.body.redisReachable, true);
  assert.equal(res.body.ping, "PONG");
  assert.equal(typeof res.body.latencyMs, "number");
});

test("health: ?ping=1 fails loudly (503) when Redis is unreachable", async () => {
  const handler = healthModule.createHandler({
    env: { UPSTASH_REDIS_REST_URL: "https://example.upstash.io", UPSTASH_REDIS_REST_TOKEN: "token" },
    ping: async () => { throw new Error("upstream connect error"); },
  });
  const res = fakeRes();
  await handler(get("/api/health?ping=1"), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.redisConfigured, true);
  assert.equal(res.body.redisReachable, false);
  assert.match(res.body.error, /upstream connect error/);
});

test("health: ?ping=1 with missing env vars returns 503 (never a false pass)", async () => {
  const handler = healthModule.createHandler({ env: {} });
  const res = fakeRes();
  await handler(get("/api/health?ping=1"), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.redisConfigured, false);
  assert.equal(res.body.redisReachable, false);
});

test("health: non-GET methods are rejected with 405", async () => {
  const handler = healthModule.createHandler({ env: {} });
  const res = fakeRes();
  await handler({ method: "POST", url: "/api/health" }, res);
  assert.equal(res.statusCode, 405);
});

/* ------------------------------------- local fallback (Redis-optional path)
   When the backend is unconfigured or down, duplicate detection compares
   SHA-256 hashes against imageHashes persisted on local reports.          */

const LH1 = "1f".repeat(32); // 64 hex chars — a SHA-256 digest
const LH2 = "2e".repeat(32);

test("local fallback: identical image at the same place is a duplicate", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  const stored = [{ id: "NVR-AAAA", imageHashes: [LH1], latitude: 12.97, longitude: 77.59 }];
  const match = findLocalDuplicate(stored, {
    sha256Hashes: [LH1],
    latitude: 12.9701,
    longitude: 77.5901,
  });
  assert.ok(match, "expected a local duplicate match");
  assert.equal(match.report.id, "NVR-AAAA");
  assert.equal(match.match, "sha256");
  assert.equal(typeof match.distanceMeters, "number");
  assert.ok(match.distanceMeters <= 40, `distance ${match.distanceMeters} m within radius`);
});

test("local fallback: identical image ~1 km away is NOT a duplicate", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  const stored = [{ id: "NVR-BBBB", imageHashes: [LH1], latitude: 12.97, longitude: 77.59 }];
  const match = findLocalDuplicate(stored, {
    sha256Hashes: [LH1],
    latitude: 12.98,
    longitude: 77.59,
  });
  assert.equal(match, null, "same photo far away must not be blocked");
});

test("local fallback: a different image at the same place is NOT a duplicate", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  const stored = [{ id: "NVR-CCCC", imageHashes: [LH1], latitude: 12.97, longitude: 77.59 }];
  const match = findLocalDuplicate(stored, {
    sha256Hashes: [LH2],
    latitude: 12.97,
    longitude: 77.59,
  });
  assert.equal(match, null, "different bytes at the same spot are different issues");
});

test("local fallback: reports without hashes / missing coords are skipped", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  const stored = [
    { id: "NVR-DDDD", latitude: 12.97, longitude: 77.59 }, // legacy report, no imageHashes
    { id: "NVR-EEEE", imageHashes: [LH1], latitude: null, longitude: null },
  ];
  assert.equal(
    findLocalDuplicate(stored, { sha256Hashes: [LH1], latitude: 12.97, longitude: 77.59 }),
    null,
  );
});

test("local fallback: no hashes or no coordinates → nothing to check", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  const stored = [{ id: "NVR-FFFF", imageHashes: [LH1], latitude: 12.97, longitude: 77.59 }];
  assert.equal(findLocalDuplicate(stored, { sha256Hashes: [], latitude: 12.97, longitude: 77.59 }), null);
  assert.equal(findLocalDuplicate(stored, { sha256Hashes: [LH1], latitude: null, longitude: null }), null);
  assert.equal(findLocalDuplicate([], { sha256Hashes: [LH1], latitude: 12.97, longitude: 77.59 }), null);
});

test("local fallback: radius is clamped into the 30–50 m window", async () => {
  const { findLocalDuplicate, clampRadius } = await duplicateLocal;
  assert.equal(clampRadius(10), 30);
  assert.equal(clampRadius(200), 50);
  assert.equal(clampRadius(undefined), 40);
  // 0.000225° latitude ≈ 25 m: rejected at the raw 10 m request, accepted
  // once clamped up to the supported 30 m minimum.
  const stored = [{ id: "NVR-GGGG", imageHashes: [LH1], latitude: 12.97, longitude: 77.59 }];
  const match = findLocalDuplicate(stored, {
    sha256Hashes: [LH1],
    latitude: 12.970225,
    longitude: 77.59,
    radiusMeters: 10,
  });
  assert.ok(match, "25 m away must match once the 10 m request is clamped to 30 m");
  assert.ok(match.distanceMeters <= 30, `clamped radius honoured (${match.distanceMeters} m)`);
});

test("local fallback: submit flow round-trip — stored report is found again", async () => {
  const { findLocalDuplicate } = await duplicateLocal;
  // The shape report.js persists after createReport + updateReport(imageHashes).
  const accepted = {
    id: "NVR-HHHH",
    title: "Pothole",
    imageHashes: [LH1, LH2],
    latitude: 12.9667,
    longitude: 77.611,
  };
  const match = findLocalDuplicate([accepted], {
    sha256Hashes: [LH2],
    latitude: 12.96672,
    longitude: 77.61101,
  });
  assert.ok(match);
  assert.equal(match.report.id, "NVR-HHHH");
});
