// AI repair verification (client side).
// Sends the citizen's "before" photo and the officer's "after" proof photo to
// /api/verify-repair, where a vision AI judges whether the repair was done.
// Never throws: if the AI is unreachable (e.g. the local preview server, which
// cannot run /api functions) it resolves with { verdict: "unavailable" }.

const TIMEOUT_MS = 28000;

/** Shrink a data-URL image so the request stays small and fast. */
function shrink(dataUrl, max = 800) {
  return new Promise((resolve) => {
    if (!dataUrl) return resolve(null);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL("image/jpeg", 0.75));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export const AI_VERDICT_TEXT = {
  fixed: "AI check: repair looks done",
  not_fixed: "AI check: problem still visible",
  unclear: "AI check: can't tell from the photos",
  unavailable: "AI check unavailable — the citizen will verify",
};

export async function aiCheckRepair({ before, after, category }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const [b, a] = await Promise.all([shrink(before), shrink(after, 960)]);
    if (!a) return { verdict: "unavailable" };
    const r = await fetch("/api/verify-repair", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ before: b, after: a, category }),
    });
    if (!r.ok) return { verdict: "unavailable", status: r.status };
    const j = await r.json();
    if (!j || !j.ok || !["fixed", "not_fixed", "unclear"].includes(j.verdict)) return { verdict: "unavailable" };
    return {
      verdict: j.verdict,
      confidence: j.confidence,
      sameLocation: j.sameLocation,
      summary: j.summary,
      observations: j.observations || [],
      provider: j.provider,
      compared: j.compared,
      checkedAt: new Date().toISOString(),
    };
  } catch {
    return { verdict: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}
