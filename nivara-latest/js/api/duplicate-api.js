// Duplicate civic report detection — browser side.
//
// Computes a SHA-256 digest and a perceptual hash (pHash) for each uploaded
// image, then asks the NIVARA serverless backend whether the same issue has
// already been reported at this location. The duplicate decision itself is
// made server-side so it holds across citizens and devices.
//
// Pure math (grayscale, DCT, bit packing) is exported for Node tests; the
// canvas and network helpers only run in the browser.

const PHASH_SIZE = 32; // pHash works on a 32×32 thumbnail
const PHASH_BLOCK = 8; // low-frequency DCT block → 64 bits

/* ------------------------------------------------------------- pure math */

/** Convert RGBA pixel data to a Float64 grayscale plane. */
export function grayscaleFromRgba(rgba, width, height) {
  const gray = new Float64Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    const j = i * 4;
    gray[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
  }
  return gray;
}

/** Orthonormal 1D DCT-II. */
function dct1d(input) {
  const N = input.length;
  const out = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    let sum = 0;
    for (let n = 0; n < N; n++) sum += input[n] * Math.cos((Math.PI / N) * (n + 0.5) * k);
    out[k] = sum * (k === 0 ? Math.sqrt(1 / N) : Math.sqrt(2 / N));
  }
  return out;
}

/** 2D DCT-II over a square grayscale plane (rows, then columns). */
export function dct2d(gray, size) {
  const rows = new Float64Array(size * size);
  const tmp = new Float64Array(size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) tmp[x] = gray[y * size + x];
    const row = dct1d(tmp);
    for (let x = 0; x < size; x++) rows[y * size + x] = row[x];
  }
  const out = new Float64Array(size * size);
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) tmp[y] = rows[y * size + x];
    const col = dct1d(tmp);
    for (let y = 0; y < size; y++) out[y * size + x] = col[y];
  }
  return out;
}

/** 64-bit pHash (16 hex characters) from a square grayscale plane. */
export function phashFromGrayscale(gray, size = PHASH_SIZE) {
  const coeffs = dct2d(gray, size);
  const block = [];
  for (let y = 0; y < PHASH_BLOCK; y++) {
    for (let x = 0; x < PHASH_BLOCK; x++) block.push(coeffs[y * size + x]);
  }
  const sorted = [...block].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  let bits = "";
  for (const value of block) bits += value > median ? "1" : "0";
  return BigInt(`0b${bits}`).toString(16).padStart(16, "0");
}

/* ------------------------------------------------------------ browser I/O */

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not load image for hashing."));
    img.src = dataUrl;
  });
}

/** dataURL → raw bytes (the string before base64 is not part of the digest). */
function dataUrlToBytes(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const meta = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new TextEncoder().encode(decodeURIComponent(payload));
}

/** SHA-256 of the exact compressed image bytes, as lowercase hex. */
export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** pHash of an already-loaded image element. */
export async function phashOfImage(img) {
  const canvas = document.createElement("canvas");
  canvas.width = PHASH_SIZE;
  canvas.height = PHASH_SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, PHASH_SIZE, PHASH_SIZE);
  const { data } = ctx.getImageData(0, 0, PHASH_SIZE, PHASH_SIZE);
  const gray = grayscaleFromRgba(data, PHASH_SIZE, PHASH_SIZE);
  return phashFromGrayscale(gray, PHASH_SIZE);
}

/**
 * Hash every uploaded image: SHA-256 (exact bytes) + pHash (visual match).
 * Returns { sha256: string[], pHashes: string[] }. Images that fail to hash
 * are skipped rather than blocking the report.
 */
export async function computeImageHashes(dataUrls = []) {
  const sha256 = [];
  const pHashes = [];
  for (const dataUrl of dataUrls) {
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) continue;
    try {
      sha256.push(await sha256Hex(dataUrlToBytes(dataUrl)));
      const img = await loadImage(dataUrl);
      pHashes.push(await phashOfImage(img));
    } catch (err) {
      console.warn("NIVARA: could not hash an uploaded image.", err);
    }
  }
  return { sha256, pHashes };
}

/* ------------------------------------------------------------- API client */

function duplicateApiUrl() {
  const config = (typeof window !== "undefined" && window.NIVARA_CONFIG) || {};
  return config.duplicateCheckApiUrl || "/api/duplicate-check";
}

/**
 * POST to the duplicate-check endpoint. Returns { status, body, error } —
 * never throws for HTTP responses so the caller can distinguish:
 *   "duplicate"     → HTTP 409 (or a 200 body with duplicate:true)
 *   "clear"         → HTTP 200, no duplicate
 *   "unavailable"   → any other status, network failure, timeout or
 *                     malformed body (verification did NOT complete)
 */
async function postDuplicateCheck(payload, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(duplicateApiUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (response.status === 409) {
      return { status: "duplicate", body: body || {} };
    }
    if (response.ok && body && typeof body === "object") {
      if (body.duplicate === true) return { status: "duplicate", body };
      if (body.unavailable === true) return { status: "unavailable", body, error: body.error || "unavailable" };
      return { status: "clear", body };
    }
    return { status: "unavailable", body, error: `HTTP ${response.status}` };
  } catch (err) {
    return { status: "unavailable", body: null, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the backend whether this report is a duplicate. Returns one of:
 *   { status: "duplicate", existingReportId, match, distanceMeters }
 *   { status: "clear" }                     → not a duplicate; safe to submit
 *   { status: "skipped" }                   → nothing to verify (no image or
 *                                             no pinned coordinates yet)
 *   { status: "unavailable", error }        → verification FAILED; the caller
 *                                             MUST NOT silently submit
 */
export async function checkDuplicateReport({ sha256 = [], pHashes = [], latitude, longitude, radiusMeters } = {}) {
  if (!sha256.length || latitude == null || longitude == null) {
    // No image bytes or no coordinates — the duplicate rule (same image AND
    // same place) cannot be evaluated, so there is nothing to verify.
    return { status: "skipped" };
  }
  const result = await postDuplicateCheck({
    mode: "check",
    sha256,
    pHashes,
    latitude,
    longitude,
    ...(radiusMeters != null ? { radiusMeters } : {}),
  });
  if (result.status === "duplicate") {
    return {
      status: "duplicate",
      existingReportId: result.body?.existingReportId || null,
      match: result.body?.match || null,
      distanceMeters: result.body?.distanceMeters ?? null,
    };
  }
  if (result.status === "clear") return { status: "clear" };
  return { status: "unavailable", error: result.error || "unavailable" };
}

/**
 * Tell the backend about an accepted report so FUTURE submissions — from any
 * citizen, on any device — can be matched against it. Returns the fetch
 * promise; failures are logged but never undo the already-created report.
 */
export function registerReportHashes({ reportId, sha256 = [], pHashes = [], latitude, longitude } = {}) {
  if (!reportId || !sha256.length || latitude == null || longitude == null) return Promise.resolve();
  return postDuplicateCheck({ mode: "register", reportId, sha256, pHashes, latitude, longitude }).then((result) => {
    if (result.status !== "clear" && result.status !== "duplicate") {
      console.warn("NIVARA: could not register report hashes for duplicate detection.", result.error);
    }
    return result;
  });
}
