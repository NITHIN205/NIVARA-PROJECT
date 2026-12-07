// NIVARA Guide — GitHub repository knowledge source tests.
// Run: node --test tests/guide-github.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const zlib = require("node:zlib");
const K = require("../api/_lib/guide-knowledge.js");

// Build a GitHub-style archive in memory: pax global header with the
// commit id, everything under "<repo>-<sha>/".
function tarGz(entries, commit = "abc123def4567890") {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (buf) => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
  const rec = `comment=${commit}\n`;
  const paxLine = (() => { let len = rec.length + 3; let line = `${len} ${rec}`; if (line.length !== len) line = `${line.length} ${rec}`; return line; })();
  blocks.push(header("pax_global_header", Buffer.byteLength(paxLine), "g"), pad(Buffer.from(paxLine)));
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    blocks.push(header(`REPO-${commit.slice(0, 7)}/${name}`, data.length, "0"), pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const REPO = {
  "server.js": "const express = require('express');\n// Express server exposing the MongoDB REST API on port 5050\nconst app = express();\napp.listen(5050);\n",
  "db.js": "// Connects Mongoose to MongoDB\nconst uri = 'mongodb+srv://admin:hunter2@cluster0.example.net/nivara';\nmodule.exports = () => mongoose.connect(uri);\n",
  "users.json": '[{"name":"Alex","email":"a@x.test","password":"super-secret-pw"}]',
  "README.md": "# NIVARA — Backend\nMongoDB database and Express REST API for civic reports.\n",
  "logo.png": "\u0000PNGDATA",
  "package-lock.json": "{}",
  "node_modules/x/index.js": "module.exports = 1",
};
const archive = tarGz(REPO);
const fetchArchive = async (url, opts) => {
  assert.equal(opts.headers["user-agent"], "nivara-guide");
  return { ok: true, status: 200, arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.length) };
};
const settings = { repo: "NITHIN205/NIVARA-PROJECT", ref: "", token: "" };

test("repoSettings parses owner/repo, URLs, and can be disabled", () => {
  assert.equal(K.repoSettings({}).repo, "NITHIN205/NIVARA-PROJECT");
  assert.equal(K.repoSettings({ NIVARA_GITHUB_REPO: "https://github.com/a/b.git" }).repo, "a/b");
  assert.equal(K.repoSettings({ NIVARA_GITHUB_REPO: "none" }), null);
  assert.equal(K.repoSettings({ GITHUB_TOKEN: "t" }).token, "t");
});

test("downloads and unpacks the repo, keeping only indexable text files", async () => {
  const gh = await K.fetchGithubRepo(settings, fetchArchive);
  assert.equal(gh.commit, "abc123def456");
  assert.deepEqual([...gh.files.keys()].sort(), ["README.md", "db.js", "server.js", "users.json"]);
});

test("repo passages are labelled, linked to GitHub, searchable, and redacted", async () => {
  const ix = await K.buildIndex({ loader: K.diskLoader(path.join(__dirname, "..")), github: settings, fetchImpl: fetchArchive });
  assert.equal(ix.repo.name, "NITHIN205/NIVARA-PROJECT");
  const rs = K.retrieve(ix, "which database does the backend server use", { k: 5 });
  assert.ok(rs.length && rs[0].kind === "repo", rs.map((r) => r.title).join(" | "));
  assert.match(rs[0].title, /^GitHub repo NIVARA-PROJECT — /);
  assert.match(rs[0].url, /^https:\/\/github\.com\/NITHIN205\/NIVARA-PROJECT\/blob\//);
  const all = ix.chunks.filter((c) => c.kind === "repo").map((c) => c.text).join("\n");
  assert.ok(!all.includes("hunter2") && !all.includes("super-secret-pw"), "secrets must be redacted");
  assert.match(all, /mongodb\+srv:\/\/\[redacted-connection-string\]/);
  assert.match(K.siteMap(ix), /GITHUB REPOSITORY NITHIN205\/NIVARA-PROJECT/);
  const src = K.readSource(ix, "github:server.js", 1, 2);
  assert.match(src.text, /1: const express/);
  assert.ok(!K.readSource(ix, "github:db.js").text.includes("hunter2"));
  // website questions still prefer the live site
  const site = K.retrieve(ix, "how does the sustainability calculator work", { k: 3 });
  assert.equal(site[0].kind, "page");
  // repo scope
  assert.ok(K.retrieve(ix, "express", { scope: "repo" }).every((r) => r.kind === "repo"));
});

test("a GitHub outage never breaks the website index", async () => {
  const down = async () => ({ ok: false, status: 503 });
  const ix = await K.buildIndex({ loader: K.diskLoader(path.join(__dirname, "..")), github: settings, fetchImpl: down });
  assert.ok(ix.pages.length >= 7);
  assert.match(ix.repo.error, /503/);
  assert.match(K.siteMap(ix), /could not be downloaded/);
});
