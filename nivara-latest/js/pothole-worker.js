// Runs the pothole model away from the page, so Drive mode stays smooth.
// In:  { type:"load", model } then { type:"frame", id, rgba } (640×640 pixels)
// Out: { type:"progress"|"ready"|"error"|"boxes" }

const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const SIZE = 640;
const MIN_SCORE = 0.35;
const OVERLAP = 0.45;
let ort = null, session = null;
const input = new Float32Array(3 * SIZE * SIZE);

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`model ${r.status}`);
  const total = Number(r.headers.get("content-length")) || 9852325;
  const reader = r.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    postMessage({ type: "progress", part: Math.min(1, got / total) });
  }
  const all = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

async function load(url) {
  const model = await download(url);
  // The graphics chip is several times faster; the processor always works.
  for (const kind of navigator.gpu ? ["webgpu", "wasm"] : ["wasm"]) {
    try {
      ort = await import(`${ORT}ort.${kind}.min.mjs`);
      ort.env.wasm.wasmPaths = ORT;
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
      session = await ort.InferenceSession.create(model.slice(), { executionProviders: [kind], graphOptimizationLevel: "all" });
      await run(); // warm up, and prove that this route really works
      postMessage({ type: "ready", kind });
      return;
    } catch (err) {
      session = null;
      if (kind === "wasm") throw err;
    }
  }
}

async function run() {
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]) });
  return out[session.outputNames[0]];
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / (a.w * a.h + b.w * b.h - w * h) : 0;
}

function boxes(tensor) { // [1, 5, 8400]: centre x, centre y, width, height, score
  const n = tensor.dims[2], d = tensor.data, found = [];
  for (let i = 0; i < n; i++) {
    const score = d[4 * n + i];
    if (score < MIN_SCORE) continue;
    const w = d[2 * n + i], h = d[3 * n + i];
    found.push({ x: d[i] - w / 2, y: d[n + i] - h / 2, w, h, score });
  }
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const b of found) if (kept.length < 20 && !kept.some((k) => overlap(k, b) > OVERLAP)) kept.push(b);
  return kept;
}

onmessage = async ({ data }) => {
  try {
    if (data.type === "load") return await load(data.model);
    if (data.type === "frame" && session) {
      const px = new Uint8ClampedArray(data.rgba), n = SIZE * SIZE;
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        input[i] = px[p] / 255; input[n + i] = px[p + 1] / 255; input[2 * n + i] = px[p + 2] / 255;
      }
      const t = performance.now();
      const found = boxes(await run());
      postMessage({ type: "boxes", id: data.id, boxes: found, ms: performance.now() - t });
    }
  } catch (err) {
    postMessage({ type: "error", id: data.id, message: String(err?.message || err) });
  }
};
