// NIVARA Guide — website knowledge index (chatbot-only module).
//
// Builds a searchable index of the WHOLE website, automatically, from the
// files that are actually deployed:
//   • every HTML page reachable from index.html (visible text in reading
//     order, headings, buttons, links, form fields, dropdown options,
//     dialogs, hidden-until-used panels, ids usable for navigation)
//   • every JavaScript module those pages load or import (feature logic,
//     calculations, data tables, storage keys, error messages)
//   • data/*.json files the code fetches, README.md
//   • the serverless API source (duplicate detection, health check)
//
// Nothing here is hand-written knowledge: change a page, redeploy, and the
// next index build reflects it. Retrieval is BM25 with light stemming,
// camelCase splitting, typo-tolerant term expansion and context boosts.
//
// Used by api/chat.js. No dependencies; CommonJS so tests can require it.

"use strict";

const fs = require("fs");
const path = require("path");

/* ------------------------------------------------------------------ */
/* Loaders                                                             */
/* ------------------------------------------------------------------ */

// Files never indexed: secrets, the Guide itself (its old keyword answers
// would compete with the real pages), tests, styles, binaries.
const EXCLUDE = [
  /(^|\/)config\.local\.js$/,
  /(^|\/)js\/chatbot\.js$/,
  /(^|\/)api\/chat\.js$/,
  /(^|\/)api\/_lib\/guide-/,
  /(^|\/)tests\//,
  /(^|\/)node_modules\//,
  /\.(css|svg|png|jpe?g|gif|webp|ico|mp4|webm|woff2?)$/i,
];
const isExcluded = (p) => EXCLUDE.some((re) => re.test(p));

// Seeds for the crawl. Everything else is discovered from links, script
// tags, imports and fetch() calls.
const SEEDS = ["index.html", "README.md"];

// Serverless source files (not publicly served, so read from the bundle).
// Literal paths keep them in Vercel's file trace.
const SERVER_FILES = [
  ["api/duplicate-check.js", () => path.join(__dirname, "..", "duplicate-check.js")],
  ["api/health.js", () => path.join(__dirname, "..", "health.js")],
  ["api/_lib/matching.js", () => path.join(__dirname, "matching.js")],
];

function diskLoader(root) {
  return {
    name: "disk:" + root,
    async read(rel) {
      try {
        return fs.readFileSync(path.join(root, rel), "utf8");
      } catch {
        return null;
      }
    },
  };
}

function httpLoader(origin, fetchImpl = globalThis.fetch) {
  const base = origin.replace(/\/+$/, "");
  return {
    name: "http:" + base,
    async read(rel) {
      try {
        const res = await fetchImpl(base + "/" + rel, { headers: { "x-nivara-guide": "indexer" } });
        if (!res.ok) return null;
        // A protected deployment redirects to a login page on another host.
        if (res.redirected && res.url && new URL(res.url).host !== new URL(base).host) return null;
        const type = res.headers && res.headers.get ? res.headers.get("content-type") || "" : "";
        const text = await res.text();
        // Single-page fallbacks may answer unknown paths with index.html.
        if (!rel.endsWith(".html") && /text\/html/i.test(type) && /<html/i.test(text)) return null;
        return text;
      } catch {
        return null;
      }
    },
  };
}

function normalizeRel(fromFile, ref) {
  if (!ref) return null;
  let r = String(ref).trim();
  if (/^(https?:|mailto:|tel:|data:|javascript:|#|\/\/)/i.test(r)) return null;
  r = r.split("#")[0].split("?")[0];
  if (!r) return null;
  const baseDir = path.posix.dirname(fromFile);
  const joined = r.startsWith("/") ? r.slice(1) : path.posix.normalize(path.posix.join(baseDir, r));
  if (joined.startsWith("..")) return null;
  return joined;
}

function discoverRefs(file, text) {
  const out = new Set();
  const add = (ref) => {
    const rel = normalizeRel(file, ref);
    if (rel && /\.(html|js|json|md)$/i.test(rel) && !isExcluded(rel)) out.add(rel);
  };
  if (file.endsWith(".html")) {
    for (const m of text.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  }
  if (file.endsWith(".js") || file.endsWith(".html")) {
    for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+\.js[^"']*)["']/g)) add(m[1]);
    for (const m of text.matchAll(/["'`]((?:\.{1,2}\/|\/)?[\w\-/.]+\.json)(?:[?#][^"'`]*)?["'`]/g)) add(m[1]);
    // Page links in scripts ("console.html", `report.html?ref=…`) are
    // relative to the page that runs them, i.e. the site root.
    for (const m of text.matchAll(/["'`>=]\s*\/?([\w-]+\.html)/g)) {
      const rel = normalizeRel("index.html", m[1]);
      if (rel && !isExcluded(rel)) out.add(rel);
    }
    // loadMockData("issues") → data/issues.json
    for (const m of text.matchAll(/loadMockData\(\s*["'](\w[\w-]*)["']/g)) out.add("data/" + m[1] + ".json");
  }
  return [...out];
}

async function crawl(loader, { seeds = SEEDS, maxFiles = 120 } = {}) {
  const files = new Map();
  const queue = [...seeds];
  const seen = new Set(queue);
  while (queue.length && files.size < maxFiles) {
    const batch = queue.splice(0, 12);
    const texts = await Promise.all(batch.map((rel) => loader.read(rel)));
    batch.forEach((rel, i) => {
      const text = texts[i];
      if (text == null) return;
      files.set(rel, text);
      for (const ref of discoverRefs(rel, text)) {
        if (!seen.has(ref)) {
          seen.add(ref);
          queue.push(ref);
        }
      }
    });
  }
  return files;
}

function readServerFiles() {
  const out = new Map();
  for (const [rel, resolve] of SERVER_FILES) {
    try {
      out.set(rel, fs.readFileSync(resolve(), "utf8"));
    } catch {
      /* not bundled — skip */
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* GitHub repository source                                            */
/* ------------------------------------------------------------------ */

const zlib = require("zlib");

const DEFAULT_REPO = "NITHIN205/NIVARA-PROJECT";
const REPO_TEXT = /\.(js|cjs|mjs|ts|jsx|tsx|html|json|md|txt|ya?ml|example)$/i;
const REPO_SKIP = [/(^|\/)node_modules\//, /(^|\/)package-lock\.json$/, /(^|\/)chatbot\.(js|css)$/, /(^|\/)config\.local\.js$/, /(^|\/)\.env(\.|$)(?!example)/, /(^|\/)dist\//, /\.min\.js$/];

function repoSettings(env = process.env) {
  const raw = env.NIVARA_GITHUB_REPO == null ? DEFAULT_REPO : String(env.NIVARA_GITHUB_REPO).trim();
  if (!raw || /^(none|off|false|0)$/i.test(raw)) return null;
  const m = raw.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").match(/^([\w.-]+)\/([\w.-]+)/);
  if (!m) return null;
  return { repo: `${m[1]}/${m[2]}`, ref: env.NIVARA_GITHUB_REF || "", token: env.GITHUB_TOKEN || "" };
}

// Minimal tar reader (ustar + pax), enough for GitHub archives.
function parseTar(buf) {
  const files = new Map();
  let off = 0;
  let paxPath = null;
  let comment = "";
  const str = (a, b) => buf.toString("utf8", a, b).replace(/\0[\s\S]*$/, "");
  const readPax = (data) => {
    const out = {};
    let i = 0;
    while (i < data.length) {
      const sp = data.indexOf(" ", i);
      if (sp === -1) break;
      const len = parseInt(data.slice(i, sp), 10);
      if (!len) break;
      const rec = data.slice(sp + 1, i + len - 1);
      const eq = rec.indexOf("=");
      if (eq !== -1) out[rec.slice(0, eq)] = rec.slice(eq + 1);
      i += len;
    }
    return out;
  };
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = str(off, off + 100);
    const size = parseInt(str(off + 124, off + 136).trim() || "0", 8) || 0;
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = str(off + 345, off + 500);
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === "g") {
      comment = readPax(data.toString("utf8")).comment || comment;
      continue;
    }
    if (type === "x") {
      paxPath = readPax(data.toString("utf8")).path || null;
      continue;
    }
    const full = paxPath || (prefix ? prefix + "/" + name : name);
    paxPath = null;
    if (type === "0" || type === "\0") files.set(full, data);
  }
  return { files, comment };
}

async function fetchGithubRepo(settings, fetchImpl = globalThis.fetch) {
  const { repo, ref, token } = settings;
  const headers = { "user-agent": "nivara-guide", accept: "application/vnd.github+json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const urls = [
    `https://api.github.com/repos/${repo}/tarball${ref ? "/" + encodeURIComponent(ref) : ""}`,
    `https://github.com/${repo}/archive/${ref ? "refs/heads/" + encodeURIComponent(ref) : "HEAD"}.tar.gz`,
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { headers, redirect: "follow" });
      if (!res.ok) throw new Error(`GitHub download failed (${res.status})`);
      const ab = await res.arrayBuffer();
      if (ab.byteLength > 40 * 1024 * 1024) throw new Error("Repository archive too large to index");
      const { files: raw, comment } = parseTar(zlib.gunzipSync(Buffer.from(ab)));
      const files = new Map();
      for (const [full, data] of raw) {
        const rel = full.split("/").slice(1).join("/"); // drop "<repo>-<sha>/" prefix
        if (!rel || !REPO_TEXT.test(rel) || REPO_SKIP.some((re) => re.test(rel)) || data.length > 300000) continue;
        const text = data.toString("utf8");
        if (text.includes("\u0000")) continue;
        files.set(rel, text);
      }
      return { repo, ref: ref || "default branch", commit: (comment || "").slice(0, 12), files, url: `https://github.com/${repo}` };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("GitHub download failed");
}

function repoChunks(gh) {
  const label = `GitHub repo ${gh.repo.split("/")[1]}`;
  const out = [];
  const blob = (rel) => `${gh.url}/blob/${gh.commit || "HEAD"}/${rel}`;
  const header = (rel) => `From the GitHub repository ${gh.repo}${gh.commit ? ` (commit ${gh.commit})` : ""}, file ${rel}. This is source code in the repository; it may differ from what the live website runs.`;
  for (const [rel, text] of [...gh.files].sort(([a], [b]) => a.localeCompare(b))) {
    let chunks = [];
    if (/\.html$/i.test(rel)) chunks = extractPage(rel, text).chunks;
    else if (/\.(js|cjs|mjs|ts|jsx|tsx)$/i.test(rel)) chunks = chunkJs(rel, text).chunks;
    else if (/\.json$/i.test(rel)) chunks = chunkJson(rel, redact(text));
    else chunks = chunkMarkdown(rel, text);
    for (const c of chunks) {
      const parts = c.text.split("\n\n");
      out.push({
        source: "github:" + rel,
        kind: "repo",
        anchor: "",
        url: blob(rel) + (c.lines ? `#L${c.lines[0]}-L${c.lines[1]}` : ""),
        lines: c.lines,
        title: `${label} — ${c.title.replace(/^Home page/, rel).replace(/^[^›—]*? page(?= [›—])/, rel)}`,
        text: header(rel) + "\n" + parts[0] + "\n\n" + redact(parts.slice(1).join("\n\n")),
      });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Redaction                                                           */
/* ------------------------------------------------------------------ */

function redact(text) {
  return String(text)
    .replace(/AIza[0-9A-Za-z_\-]{35}/g, "[redacted-browser-key]")
    .replace(/(sk-ant-[A-Za-z0-9_\-]{10,})/g, "[redacted]")
    .replace(/((?:api[_-]?key|secret|token|password)\s*[:=]\s*["'])([^"'\s]{16,})(["'])/gi, "$1[redacted]$3")
    .replace(/("(?:password|passwordHash|pass|secret|token|apiKey|api_key|accessCode|otp)"\s*:\s*")([^"]*)(")/gi, "$1[redacted]$3")
    .replace(/\b(mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|rediss):\/\/[^\s"'`]+/gi, "$1://[redacted-connection-string]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted-token]");
}

/* ------------------------------------------------------------------ */
/* HTML parsing & extraction                                           */
/* ------------------------------------------------------------------ */

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "template", "noscript"]);

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&middot;/g, "·")
    .replace(/&rarr;/g, "→")
    .replace(/&times;/g, "×")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function parseAttrs(src) {
  const attrs = {};
  for (const m of src.matchAll(/([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function parseHtml(html) {
  const root = { tag: "#root", attrs: {}, children: [], parent: null };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)|</gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      const tag = m[1].toLowerCase();
      let n = cur;
      while (n && n.tag !== tag) n = n.parent;
      if (n && n.parent) cur = n.parent;
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const node = { tag, attrs: parseAttrs(m[3] || ""), children: [], parent: cur };
      cur.children.push(node);
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf("</" + tag, re.lastIndex);
        const stop = end === -1 ? html.length : end;
        node.raw = html.slice(re.lastIndex, stop);
        re.lastIndex = stop;
        const close = html.indexOf(">", stop);
        if (close !== -1) re.lastIndex = close + 1;
      } else if (!VOID.has(tag) && !m[4]) {
        cur = node;
      }
    } else if (m[5] != null) {
      cur.children.push({ tag: "#text", text: decodeEntities(m[5]), parent: cur });
    } else if (m[0] === "<") {
      cur.children.push({ tag: "#text", text: "<", parent: cur });
    }
  }
  return root;
}

function textOf(node) {
  if (!node) return "";
  if (node.tag === "#text") return node.text;
  if (RAW.has(node.tag) || node.tag === "svg") return node.tag === "svg" && node.attrs["aria-label"] ? node.attrs["aria-label"] : "";
  return node.children.map(textOf).join(" ");
}
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();

function find(node, pred, out = []) {
  for (const c of node.children || []) {
    if (c.tag === "#text") continue;
    if (pred(c)) out.push(c);
    find(c, pred, out);
  }
  return out;
}

const BLOCK = new Set(["p", "div", "li", "ol", "ul", "h1", "h2", "h3", "h4", "h5", "h6", "article", "section", "header", "footer", "aside", "form", "label", "nav", "main", "table", "tr", "fieldset", "legend", "small", "dl", "dt", "dd", "figure", "figcaption", "blockquote"]);
const BOUNDARY = (n) =>
  ["section", "header", "footer", "aside"].includes(n.tag) ||
  n.attrs.role === "dialog" ||
  (n.tag === "form" && n.attrs.id) ||
  (n.tag === "div" && /\bmodal\b/.test(n.attrs.class || ""));

function labelFor(node, doc) {
  const id = node.attrs.id;
  if (id) {
    const lab = find(doc, (n) => n.tag === "label" && n.attrs.for === id)[0];
    if (lab) return squash(textOf(lab));
  }
  let p = node.parent;
  while (p && p.tag !== "#root") {
    if (p.tag === "label") {
      return squash(p.children.filter((c) => c !== node && !["input", "select", "textarea"].includes(c.tag)).map(textOf).join(" "));
    }
    p = p.parent;
  }
  return node.attrs["aria-label"] || node.attrs.placeholder || node.attrs.name || "";
}

function describeControl(n, doc) {
  const a = n.attrs;
  const idPart = a.id ? ` #${a.id}` : "";
  const flags = [];
  if (a.required != null) flags.push("required");
  if (a.hidden != null) flags.push("hidden initially");
  if (a.disabled != null) flags.push("disabled initially");
  for (const k of ["min", "max", "step", "minlength", "maxlength", "pattern", "accept", "inputmode", "autocomplete"]) {
    if (a[k]) flags.push(`${k}=${a[k]}`);
  }
  if (a.multiple != null) flags.push("multiple");
  if (a.checked != null) flags.push("checked by default");
  if (a.value && a.type !== "hidden" && n.tag === "input" && a.type !== "text") flags.push(`value=${a.value}`);
  const data = Object.keys(a).filter((k) => k.startsWith("data-")).map((k) => `${k}=${a[k]}`);
  const fl = [...flags, ...data].length ? ` (${[...flags, ...data].join(", ")})` : "";

  if (n.tag === "a") {
    const t = squash(textOf(n)) || a["aria-label"] || a.title || "";
    return `[Link${idPart}: "${t}" → ${a.href || "(no href)"}${a.target ? " opens in new tab" : ""}]${fl}`;
  }
  if (n.tag === "button") {
    const t = squash(textOf(n)) || a["aria-label"] || a.title || "";
    const al = a["aria-label"] && a["aria-label"] !== t ? `, aria-label "${a["aria-label"]}"` : "";
    return `[Button${idPart}: "${t}"${al}, type=${a.type || "submit"}]${fl}`;
  }
  if (n.tag === "select") {
    const opts = find(n, (c) => c.tag === "option").map((o) => {
      const t = squash(textOf(o));
      const v = o.attrs.value != null && o.attrs.value !== t ? `${t} (value "${o.attrs.value}")` : t;
      return o.attrs.selected != null ? v + " [default]" : v;
    });
    return `[Dropdown${idPart} "${labelFor(n, doc)}"${a.name ? ` name=${a.name}` : ""}: ${opts.join(" | ")}]${fl}`;
  }
  if (n.tag === "textarea") {
    return `[Text area${idPart} "${labelFor(n, doc)}"${a.name ? ` name=${a.name}` : ""}${a.placeholder ? `, placeholder "${a.placeholder}"` : ""}]${fl}`;
  }
  if (n.tag === "input") {
    if (a.type === "hidden") return "";
    return `[Input${idPart} type=${a.type || "text"} "${labelFor(n, doc)}"${a.name ? ` name=${a.name}` : ""}${a.placeholder ? `, placeholder "${a.placeholder}"` : ""}]${fl}`;
  }
  return "";
}

// Render a subtree to readable lines, stopping at nested boundaries.
function renderNode(node, doc, lines, isTop) {
  for (const c of node.children || []) {
    if (c.tag === "#text") {
      const t = squash(c.text);
      if (t) lines.push({ inline: t });
      continue;
    }
    if (RAW.has(c.tag)) continue;
    if (!isTop && BOUNDARY(c) && c !== node) {
      const h = headingOf(c);
      lines.push({ block: `(Sub-panel: ${h || c.attrs["aria-label"] || c.attrs.id || c.tag} — described separately)` });
      continue;
    }
    if (c.tag === "svg") {
      if (c.attrs["aria-label"]) lines.push({ block: `[Graphic: ${c.attrs["aria-label"]}${c.attrs.id ? " #" + c.attrs.id : ""}]` });
      continue;
    }
    if (c.tag === "canvas") {
      lines.push({ block: `[Chart canvas${c.attrs.id ? " #" + c.attrs.id : ""}: ${c.attrs["aria-label"] || "drawn by script"}]` });
      continue;
    }
    if (c.tag === "img") {
      if (c.attrs.alt) lines.push({ inline: `[Image: ${c.attrs.alt}]` });
      continue;
    }
    if (["a", "button", "select", "textarea", "input"].includes(c.tag)) {
      const d = describeControl(c, doc);
      if (d) lines.push({ block: d });
      continue;
    }
    if (/^h[1-6]$/.test(c.tag)) {
      lines.push({ block: "#".repeat(Math.min(4, Number(c.tag[1]) + 1)) + " " + squash(textOf(c)) + (c.attrs.id ? ` {#${c.attrs.id}}` : "") });
      continue;
    }
    const isBlock = BLOCK.has(c.tag);
    const empty = !squash(textOf(c)) && !find(c, (x) => ["a", "button", "select", "input", "textarea", "canvas"].includes(x.tag)).length;
    if (isBlock && c.attrs.id && empty) {
      lines.push({ block: `[Empty container #${c.attrs.id}${c.attrs.class ? ` .${c.attrs.class.split(/\s+/)[0]}` : ""} — filled by script at runtime]` });
      continue;
    }
    if (isBlock) lines.push({ block: c.tag === "li" ? "- " : "" , open: true });
    if (isBlock && c.attrs.hidden != null) lines.push({ inline: "(hidden until activated)" });
    renderNode(c, doc, lines, false);
    if (isBlock) lines.push({ close: true });
  }
}

function linesToText(lines) {
  const out = [];
  let buf = "";
  const flush = () => {
    const t = squash(buf);
    if (t && t !== "-") out.push(t);
    buf = "";
  };
  for (const l of lines) {
    if (l.open) {
      flush();
      buf = l.block;
    } else if (l.close) flush();
    else if (l.block != null) {
      flush();
      out.push(l.block);
    } else buf += " " + l.inline;
  }
  flush();
  return out.filter((t, i) => t !== out[i - 1]).join("\n");
}

function headingOf(node) {
  const h = find(node, (n) => /^h[1-4]$/.test(n.tag))[0];
  return h ? squash(textOf(h)) : "";
}

function extractPage(file, html) {
  const doc = parseHtml(html);
  const title = squash(textOf(find(doc, (n) => n.tag === "title")[0] || { tag: "#text", text: "" }));
  const desc = (find(doc, (n) => n.tag === "meta" && n.attrs.name === "description")[0] || { attrs: {} }).attrs.content || "";
  const body = find(doc, (n) => n.tag === "body")[0] || doc;
  const scripts = find(doc, (n) => n.tag === "script" && n.attrs.src).map((n) => n.attrs.src.split("?")[0]);
  const shortTitle = title.split(/[—–|-]/)[0].trim() || file;

  const segments = [];
  const visit = (node, trail) => {
    for (const c of node.children || []) {
      if (c.tag === "#text" || RAW.has(c.tag)) continue;
      if (BOUNDARY(c)) {
        const heading = headingOf(c) || c.attrs["aria-label"] || "";
        segments.push({ node: c, heading, trail });
        visit(c, [...trail, heading || c.attrs.id || c.tag]);
      } else visit(c, trail);
    }
  };
  visit(body, []);

  // Content outside any boundary (e.g. skip link, loader, floating buttons)
  const loose = { tag: "#loose", attrs: {}, children: body.children.filter((c) => c.tag === "#text" || !BOUNDARY(c)), parent: null };

  const chunks = [];
  const pageLabel = file === "index.html" ? "Home page" : `${shortTitle} page`;
  for (const seg of segments) {
    const lines = [];
    renderNode(seg.node, doc, lines, true);
    const text = linesToText(lines);
    if (squash(text).length < 30) continue;
    const id = seg.node.attrs.id || "";
    const kind = seg.node.attrs.role === "dialog" || /\bmodal\b/.test(seg.node.attrs.class || "") ? "dialog" : seg.node.tag;
    const name = seg.heading || seg.node.attrs["aria-label"] || id || kind;
    const meta = [
      `Page: ${file} (${title})`,
      seg.trail.length ? `Inside: ${seg.trail.filter(Boolean).join(" › ")}` : "",
      `Element: <${seg.node.tag}${id ? ` id="${id}"` : ""}${seg.node.attrs.class ? ` class="${seg.node.attrs.class}"` : ""}>${seg.node.attrs.hidden != null ? " (hidden until activated)" : ""}${kind === "dialog" ? " (dialog/modal)" : ""}`,
      id ? `Link to it: ${file === "index.html" ? "#" + id : file + "#" + id}` : "",
    ].filter(Boolean);
    chunks.push({
      source: file,
      kind: "page",
      anchor: id ? "#" + id : "",
      title: `${pageLabel} › ${name}`,
      text: meta.join("\n") + "\n\n" + text,
    });
  }
  const looseLines = [];
  renderNode(loose, doc, looseLines, true);
  const looseText = linesToText(looseLines);
  if (squash(looseText).length > 30) {
    chunks.push({ source: file, kind: "page", anchor: "", title: `${pageLabel} › other page elements`, text: `Page: ${file}\nElements outside the main sections (skip link, loader, floating buttons, etc.)\n\n${looseText}` });
  }

  const outline = segments
    .filter((s) => s.node.tag === "section" || s.node.attrs.role === "dialog" || s.node.tag === "form")
    .map((s) => ({ id: s.node.attrs.id || "", heading: s.heading || s.node.attrs["aria-label"] || "", tag: s.node.tag, hidden: s.node.attrs.hidden != null }));
  const navLinks = find(body, (n) => n.tag === "a" && n.attrs.href)
    .map((n) => ({ text: squash(textOf(n)) || n.attrs["aria-label"] || "", href: n.attrs.href }))
    .filter((l, i, arr) => l.text && arr.findIndex((x) => x.href === l.href && x.text === l.text) === i);
  const ids = find(body, (n) => n.attrs && n.attrs.id).map((n) => n.attrs.id);

  chunks.unshift({
    source: file,
    kind: "page",
    anchor: "",
    title: `${pageLabel} — overview`,
    text:
      `Page: ${file}\nTitle: ${title}\nDescription: ${desc}\nScripts: ${scripts.join(", ") || "none"}\n\nSections and panels on this page:\n` +
      outline.map((o) => `- ${o.heading || "(untitled)"}${o.id ? ` (#${o.id})` : ""}${o.hidden ? " — hidden until activated" : ""}`).join("\n") +
      `\n\nLinks and buttons that lead elsewhere:\n` +
      navLinks.slice(0, 40).map((l) => `- "${l.text}" → ${l.href}`).join("\n"),
  });

  return { file, title, description: desc, scripts, outline, navLinks, ids, chunks };
}

/* ------------------------------------------------------------------ */
/* JS / JSON / Markdown chunking                                       */
/* ------------------------------------------------------------------ */

const DECL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;

function chunkJs(file, src) {
  const lines = src.split("\n");
  const header = [];
  let i = 0;
  while (i < lines.length && /^\s*(\/\/|\/\*|\*|$)/.test(lines[i])) header.push(lines[i++]);
  const fileSummary = squash(header.join(" ").replace(/\/\/|\/\*+|\*\/|\*/g, " ")).slice(0, 400);

  const segs = [];
  let cur = { start: 0, name: "file header", lines: [] };
  let pendingComment = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const isComment = /^(\/\/|\/\*|\s\*)/.test(line);
    const m = line.match(DECL) || (/^\(function/.test(line) ? [line, "function", "module wrapper"] : null);
    if (m) {
      if (cur.lines.length) segs.push(cur);
      cur = { start: n - pendingComment.length, name: `${m[1] === "class" ? "class" : m[1].startsWith("function") ? "function" : "constant"} ${m[2]}`, lines: [...pendingComment] };
      pendingComment = [];
      cur.lines.push(line);
    } else if (isComment && /^\S/.test(line)) {
      pendingComment.push(line);
    } else {
      if (pendingComment.length) {
        cur.lines.push(...pendingComment);
        pendingComment = [];
      }
      cur.lines.push(line);
    }
  }
  cur.lines.push(...pendingComment);
  if (cur.lines.length) segs.push(cur);

  // Merge small neighbours, split large ones.
  const merged = [];
  for (const s of segs) {
    const prev = merged[merged.length - 1];
    const size = s.lines.join("\n").length;
    if (prev && size < 350 && prev.lines.join("\n").length + size < 1800) {
      prev.lines.push(...s.lines);
      prev.name += ", " + s.name;
    } else merged.push({ ...s, lines: [...s.lines] });
  }
  const chunks = [];
  for (const s of merged) {
    const parts = [];
    let buf = [];
    let len = 0;
    s.lines.forEach((l, k) => {
      const clipped = l.length > 1500 ? l.slice(0, 1500) + " …" : l;
      if (len + clipped.length > 3200 && buf.length) {
        parts.push({ from: s.start + k - buf.length, lines: buf });
        buf = buf.slice(-3);
        len = buf.join("\n").length;
      }
      buf.push(clipped);
      len += clipped.length + 1;
    });
    if (buf.length) parts.push({ from: s.start + s.lines.length - buf.length, lines: buf });
    parts.forEach((p, k) => {
      const body = p.lines.join("\n").trim();
      if (body.length < 20) return;
      const from = p.from + 1;
      const to = p.from + p.lines.length;
      chunks.push({
        source: file,
        kind: file.startsWith("api/") ? "server" : "code",
        anchor: "",
        lines: [from, to],
        title: `${file} — ${s.name}${parts.length > 1 ? ` (part ${k + 1})` : ""}`,
        text: `Source file: ${file} (lines ${from}-${to})${fileSummary ? `\nFile purpose: ${fileSummary}` : ""}\n\n${redact(body)}`,
      });
    });
  }
  return { summary: fileSummary, chunks };
}

function chunkJson(file, src) {
  let data;
  try {
    data = JSON.parse(src);
  } catch {
    return [{ source: file, kind: "data", anchor: "", title: file, text: `Data file: ${file}\n\n${src.slice(0, 3000)}` }];
  }
  const items = Array.isArray(data) ? data : Object.entries(data).map(([k, v]) => ({ [k]: v }));
  const chunks = [];
  let buf = [];
  let len = 0;
  const flush = () => {
    if (!buf.length) return;
    chunks.push({ source: file, kind: "data", anchor: "", title: `${file} (records ${chunks.length + 1})`, text: `Data file: ${file} — demonstration records loaded by the site\n\n${buf.join("\n")}` });
    buf = [];
    len = 0;
  };
  for (const it of items) {
    const s = JSON.stringify(it);
    if (len + s.length > 2200) flush();
    buf.push(s);
    len += s.length;
  }
  flush();
  return chunks;
}

function chunkMarkdown(file, src) {
  const parts = src.split(/\n(?=#{1,3}\s)/);
  return parts
    .map((p) => {
      const h = (p.match(/^#{1,3}\s+(.+)/) || [, "Introduction"])[1].trim();
      return { source: file, kind: "docs", anchor: "", title: `${file} — ${h}`, text: `Project documentation: ${file}\n\n${redact(p.trim())}` };
    })
    .filter((c) => c.text.length > 60);
}

/* ------------------------------------------------------------------ */
/* Tokenizing & BM25                                                   */
/* ------------------------------------------------------------------ */

const STOP = new Set(
  "a an and are as at be but by can do does for from how i if in into is it its me my of on or our so than that the their them then there these they this to up was we what when where which who why will with you your yours about would could should please tell explain show give want need know get".split(" ")
);

function stem(w) {
  if (w.length <= 3 || /^\d/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (/(ss|us|is)$/.test(w)) return w;
  if (/(ches|shes|xes|sses)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s")) return w.slice(0, -1);
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  return w;
}

function tokenize(text, { keepStop = false } = {}) {
  const raw = String(text || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
  const out = [];
  for (const m of raw.matchAll(/[a-z0-9]+(?:\.[0-9]+[a-z]?)*/g)) {
    const w = m[0];
    if (w.includes(".")) out.push(w);
    for (const part of w.split(".")) {
      if (!part || (!keepStop && STOP.has(part))) continue;
      if (part.length === 1 && !/\d/.test(part)) continue;
      out.push(stem(part));
    }
  }
  return out;
}

// Generic vocabulary bridges (not answers): everyday words → site words.
const SYNONYMS = {
  complaint: ["report", "issue"], complain: ["report", "issue"], problem: ["issue"], grievance: ["report"],
  login: ["sign", "signin"], logon: ["sign"], signin: ["sign"], logout: ["sign", "out"], register: ["signup", "account"],
  signup: ["account", "create"], password: ["password", "reset"], officer: ["authority"], official: ["authority"], admin: ["authority", "console"],
  carbon: ["co2e", "co2"], co2: ["co2e", "carbon"], emission: ["co2e"], footprint: ["co2e", "calculator"],
  pin: ["marker", "location"], gps: ["location", "geolocation"], address: ["location"], photo: ["image", "photo"], picture: ["image", "photo"],
  dashboard: ["live", "city", "kpi"], metric: ["kpi"], number: ["kpi", "count"], aqi: ["air"], pollution: ["air"],
  track: ["track", "reference", "status"], ticket: ["reference", "report"], id: ["reference"], duplicate: ["duplicate", "phash"],
  sdg: ["goal", "sdg"], goal: ["sdg"], un: ["united", "nation"], website: ["nivara", "site"], site: ["nivara"], app: ["nivara"],
  delete: ["delete", "remove"], save: ["store", "localstorage"], store: ["localstorage"], data: ["localstorage", "demonstration"],
  map: ["map", "google"], filter: ["filter", "chip"], click: ["button", "link"], button: ["button"],
};

const REPO_HINT = /\b(git ?hub|repo|repository|commit|backend|back-end|server|mongo\w*|database|db|express|mongoose|model|schema|seed\w*|route|endpoint|rest api|node)\b/i;
const CODE_HINT = /\b(code|implement|implementation|function|algorithm|logic|formula|stored?|storage|localstorage|api|endpoint|backend|server|redis|hash|phash|sha|calculat\w*|computed?|how (is|are|does).{0,40}(work|calculated|computed|stored|decided|generated|built))\b/i;

function levenshtein(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev[j - 2] + 1);
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function buildSearch(chunks) {
  const docs = chunks.map((c) => {
    const tf = new Map();
    const toks = [...tokenize(c.title), ...tokenize(c.title), ...tokenize(c.title), ...tokenize(c.text)];
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    return { tf, len: toks.length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const avg = docs.reduce((s, d) => s + d.len, 0) / Math.max(1, docs.length);
  const vocab = [...df.keys()];
  return { docs, df, avg, vocab, N: docs.length };
}

function expandQuery(search, query) {
  const weights = new Map();
  const add = (t, w) => weights.set(t, Math.max(weights.get(t) || 0, w));
  for (const t of tokenize(query)) {
    add(t, 1);
    const syn = SYNONYMS[t];
    if (syn) syn.forEach((s) => add(stem(s), 0.6));
    if (!search.df.has(t) && t.length >= 4 && !/^\d/.test(t)) {
      const max = t.length >= 7 ? 2 : 1;
      const cands = [];
      for (const v of search.vocab) {
        if (v[0] !== t[0] && t.length < 6) continue;
        const d = levenshtein(t, v, max);
        if (d <= max) cands.push([v, d]);
      }
      cands
        .sort((a, b) => a[1] - b[1] || search.df.get(b[0]) - search.df.get(a[0]))
        .slice(0, 3)
        .forEach(([v, d]) => add(v, d === 1 ? 0.8 : 0.55));
    }
  }
  return weights;
}

/* ------------------------------------------------------------------ */
/* Index                                                               */
/* ------------------------------------------------------------------ */

function buildIndexFromFiles(files, gh = null) {
  const pages = [];
  const modules = [];
  let chunks = [];
  const order = [...files.keys()].sort((a, b) => (a === "index.html" ? -1 : b === "index.html" ? 1 : a.localeCompare(b)));
  for (const file of order) {
    const text = files.get(file);
    if (file.endsWith(".html")) {
      const p = extractPage(file, text);
      pages.push(p);
      chunks.push(...p.chunks);
    } else if (file.endsWith(".js")) {
      const r = chunkJs(file, text);
      modules.push({ file, summary: r.summary, lines: text.split("\n").length });
      chunks.push(...r.chunks);
    } else if (file.endsWith(".json")) chunks.push(...chunkJson(file, text));
    else if (file.endsWith(".md")) chunks.push(...chunkMarkdown(file, text));
  }
  if (gh && gh.files) chunks.push(...repoChunks(gh));
  chunks = chunks.map((c, i) => ({ ...c, id: "c" + (i + 1) }));
  const search = buildSearch(chunks);
  const sources = new Map([...files].filter(([f]) => !isExcluded(f)).map(([f, t]) => [f, redact(t)]));
  if (gh && gh.files) for (const [f, t] of gh.files) sources.set("github:" + f, redact(t));
  const repo = gh ? (gh.files ? { name: gh.repo, url: gh.url, ref: gh.ref, commit: gh.commit, files: [...gh.files.keys()] } : { name: gh.repo, error: gh.error }) : null;
  return { builtAt: Date.now(), files: [...files.keys()], pages, modules, chunks, search, sources, repo };
}

async function buildIndex({ loader, includeServer = true, github = null, fetchImpl } = {}) {
  const repoP = github
    ? fetchGithubRepo(github, fetchImpl).catch((err) => ({ repo: github.repo, files: null, error: String(err && err.message) }))
    : Promise.resolve(null);
  const files = await crawl(loader);
  if (includeServer) for (const [k, v] of readServerFiles()) if (!files.has(k)) files.set(k, v);
  return buildIndexFromFiles(files, await repoP);
}

function retrieve(index, query, { k = 8, scope = "all", page = "", section = "", maxPerSource = 4, exclude = [] } = {}) {
  const { search, chunks } = index;
  const q = expandQuery(search, query);
  if (!q.size) return [];
  const wantsCode = CODE_HINT.test(query);
  const wantsRepo = REPO_HINT.test(query);
  const k1 = 1.4;
  const b = 0.72;
  const scored = [];
  chunks.forEach((c, i) => {
    if (exclude.includes(c.id)) return;
    if (scope === "pages" && c.kind !== "page") return;
    if (scope === "code" && !["code", "server"].includes(c.kind)) return;
    if (scope === "data" && c.kind !== "data") return;
    if (scope === "repo" && c.kind !== "repo") return;
    const d = search.docs[i];
    let s = 0;
    let hits = 0;
    for (const [t, w] of q) {
      const f = d.tf.get(t);
      if (!f) continue;
      hits++;
      const n = search.df.get(t);
      const idf = Math.log(1 + (search.N - n + 0.5) / (n + 0.5));
      s += w * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / search.avg)));
    }
    if (!s) return;
    s *= 1 + 0.15 * Math.min(hits, 4);
    if (c.kind === "page") s *= wantsCode ? 0.95 : 1.25;
    else if (c.kind === "code" || c.kind === "server") s *= wantsCode ? 1.3 : 0.9;
    else if (c.kind === "repo") s *= wantsRepo ? 1.45 : wantsCode ? 0.95 : 0.7;
    if (page && c.source === page) s *= 1.15;
    if (section && c.anchor === section && c.source === page) s *= 1.35;
    scored.push([s, c]);
  });
  scored.sort((a, b2) => b2[0] - a[0]);
  const out = [];
  const perSource = new Map();
  const seenBodies = new Set();
  for (const [score, c] of scored) {
    const n = perSource.get(c.source) || 0;
    if (n >= maxPerSource) continue;
    // Near-identical passages (e.g. login.html vs authority.html share a
    // template) waste context: keep the best-scoring copy only.
    const sig = c.text.split("\n\n").slice(1).join(" ").replace(/\s+/g, " ").slice(0, 400);
    if (sig.length > 80 && seenBodies.has(sig)) continue;
    seenBodies.add(sig);
    perSource.set(c.source, n + 1);
    out.push({ ...c, score: Math.round(score * 100) / 100 });
    if (out.length >= k) break;
  }
  return out;
}

function readSource(index, file, start = 1, end = start + 160) {
  let rel = String(file || "").replace(/^\.?\//, "");
  if (/^https?:\/\/github\.com\//i.test(rel)) rel = "github:" + rel.replace(/^https?:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\//i, "").replace(/#.*$/, "");
  const text = index.sources.get(rel);
  if (text == null) return null;
  const lines = text.split("\n");
  const s = Math.max(1, Math.floor(start) || 1);
  const e = Math.min(lines.length, Math.max(s, Math.floor(end) || s + 160), s + 220);
  return { file: rel, start: s, end: e, total: lines.length, text: lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l.length > 600 ? l.slice(0, 600) + " …" : l}`).join("\n") };
}

// Compact always-on map of the site, built from the index (no hand-written content).
function siteMap(index, { compact = false } = {}) {
  const lines = ["PAGES (every page of the deployed site):"];
  for (const p of index.pages) {
    lines.push(`• ${p.file} — ${p.title}${p.description ? ` — ${p.description}` : ""}`);
    const secs = p.outline.filter((o) => o.heading || o.id).map((o) => `${o.heading || o.tag}${o.id ? ` (#${o.id})` : ""}${o.hidden ? " [hidden until used]" : ""}`);
    if (secs.length) lines.push(`   sections/panels: ${secs.join("; ")}`);
  }
  const home = index.pages.find((p) => p.file === "index.html");
  if (home) {
    const nav = home.navLinks.slice(0, 14).map((l) => `${l.text} → ${l.href}`);
    lines.push("", "MAIN NAVIGATION (home page): " + nav.join(" · "));
  }
  if (compact) {
    lines.push("", "CODE MODULES: " + index.modules.map((m) => m.file).join(", "));
  } else {
    lines.push("", "CODE MODULES (feature logic you can search or read):");
    for (const m of index.modules) lines.push(`• ${m.file} (${m.lines} lines)${m.summary ? ` — ${m.summary.slice(0, 160)}` : ""}`);
  }
  const data = index.files.filter((f) => f.endsWith(".json"));
  if (data.length) lines.push("", "DATA FILES: " + data.join(", "));
  if (index.repo && index.repo.files) {
    lines.push(
      "",
      `GITHUB REPOSITORY ${index.repo.name} (${index.repo.url}${index.repo.commit ? `, commit ${index.repo.commit}` : ""}) — also indexed. Passages titled "GitHub repo …" come from it; read_file accepts "github:<path>". Files: ${index.repo.files.join(", ")}`
    );
  } else if (index.repo && index.repo.error) {
    lines.push("", `GITHUB REPOSITORY ${index.repo.name}: could not be downloaded right now (${index.repo.error}).`);
  }
  return lines.join("\n");
}

// Navigation targets the assistant may offer as buttons.
function navTargets(index, { compact = false } = {}) {
  const t = new Set();
  for (const p of index.pages) {
    t.add(p.file);
    const ids = compact ? (p.file === "index.html" ? p.outline.filter((o) => o.tag === "section" && o.id).map((o) => o.id) : []) : p.ids;
    for (const id of ids) t.add(p.file === "index.html" ? "#" + id : `${p.file}#${id}`);
    for (const l of p.navLinks) if (/^[\w-]+\.html(\?[^#\s]*)?$/.test(l.href) || /^#[\w-]+$/.test(l.href)) t.add(l.href);
  }
  return [...t];
}

/* ------------------------------------------------------------------ */
/* Cached index for the serverless function                            */
/* ------------------------------------------------------------------ */

const CACHE_TTL_MS = 10 * 60 * 1000;
let cache = null;

async function getIndex({ origin, root, fetchImpl, force = false, github = repoSettings() } = {}) {
  const key = (origin || root || "default") + "|" + (github ? github.repo + "@" + github.ref : "-");
  if (!force && cache && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) return cache.promise;
  const promise = (async () => {
    // Prefer files bundled with the function / local checkout; otherwise
    // crawl the deployed site over HTTP so knowledge = what is live.
    const localRoot = root || process.cwd();
    if (fs.existsSync(path.join(localRoot, "index.html"))) {
      return buildIndex({ loader: diskLoader(localRoot), github, fetchImpl });
    }
    if (!origin) throw new Error("No site files available to index.");
    return buildIndex({ loader: httpLoader(origin, fetchImpl), github, fetchImpl });
  })();
  cache = { key, at: Date.now(), promise };
  promise.catch(() => {
    if (cache && cache.promise === promise) cache = null;
  });
  return promise;
}

module.exports = {
  parseHtml,
  extractPage,
  chunkJs,
  tokenize,
  expandQuery,
  buildIndex,
  buildIndexFromFiles,
  retrieve,
  readSource,
  siteMap,
  navTargets,
  getIndex,
  diskLoader,
  httpLoader,
  crawl,
  discoverRefs,
  redact,
  parseTar,
  fetchGithubRepo,
  repoSettings,
};
