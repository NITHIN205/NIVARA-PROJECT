// WhatsApp: one account, one chosen phone, never blocking a save.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const wa = require("../api/_lib/whatsapp.js");
const { keyOfEmail } = require("../api/_lib/mail.js");

const env = { NIVARA_WHATSAPP_TOKEN: "t".repeat(80), NIVARA_WHATSAPP_PHONE_ID: "123456789", NIVARA_WHATSAPP_ACCOUNT: "Ravi@Example.com", NIVARA_WHATSAPP_TO: "+91 98765 43210, 09876543211, 9876543212" };
const KEY = keyOfEmail("ravi@example.com");
const r = (o = {}) => ({ id: "NVR-ABCDE", title: "Deep\npothole", status: "Reported", reporterKey: KEY, slaHours: 12, ...o });
const redis = () => { const kv = new Map(); return { incr: async (k) => { kv.set(k, (kv.get(k) || 0) + 1); return kv.get(k); }, expire: async () => 1 }; };
const fail = (code) => Object.assign(new Error("x"), { code });

test("each step goes to the first chosen phone as the approved text", async () => {
  const sent = [];
  assert.equal(await wa.notify(redis(), null, r(), {}, { env, whatsappApi: async (_s, m) => { sent.push(m); } }), 1);
  assert.deepEqual(sent.map((m) => m.to), ["919876543210"]);
  const p = sent[0].template.components[0].parameters.map((x) => x.text);
  assert.equal(p[0], "We received your report");
  assert.equal(p[1], "Deep pothole (NVR-ABCDE)");
  assert.ok(p.every((t) => t && !/\n|\s{2}/.test(t)));
});

test("other accounts send and see nothing", async () => {
  const sent = [];
  await wa.notify(redis(), null, r({ reporterKey: keyOfEmail("other@example.com") }), {}, { env, whatsappApi: async () => { sent.push(1); } });
  assert.equal(sent.length, 0);
  assert.deepEqual(wa.status("someone", env), { on: false });
  assert.deepEqual(wa.status(KEY, env), { on: true, phones: 1 });
});

test("a plain message is used only while the text is not approved yet", async () => {
  const one = { ...env, NIVARA_WHATSAPP_TO: "9876543210" }, kinds = [];
  const out = await wa.trial(redis(), one, async (_s, m) => { kinds.push(m.type); if (m.type === "template") throw fail(132001); });
  assert.deepEqual(kinds, ["template", "text"]);
  assert.deepEqual(out, { sent: 1, plain: true, code: null });
  assert.deepEqual(await wa.trial(redis(), one, async () => { throw fail(190); }), { sent: 0, plain: false, code: 190 });
});

test("problems never throw, tests are limited, and half a setup is off", async () => {
  assert.equal(await wa.notify(redis(), null, r(), {}, { env, whatsappApi: async () => { throw fail(131030); } }), 0);
  const db = redis(); let last;
  for (let i = 0; i < 11; i++) last = await wa.trial(db, env, async () => {});
  assert.equal(last.code, "too_many");
  assert.equal(wa.settings({ ...env, NIVARA_WHATSAPP_TO: "123" }), null);
  assert.equal(wa.settings({}), null);
});

test("the setup file creates the same text the server sends", () => {
  const s = fs.readFileSync(path.join(__dirname, "../add-whatsapp.command"), "utf8");
  const t = JSON.parse(/-d '(\{"name".*?\})' "\$GRAPH/.exec(s)[1]);
  assert.equal(t.name, wa.TEMPLATE);
  assert.equal(t.language, "en");
  assert.equal(new Set(t.components[0].text.match(/\{\{\d\}\}/g)).size, 3);
});
