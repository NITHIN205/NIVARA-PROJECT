// NIVARA Guide — /api/chat endpoint tests (AI service simulated).
// Run: node --test tests/guide-chat.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Readable } = require("node:stream");
const K = require("../api/_lib/guide-knowledge.js");
const { createHandler, _internal } = require("../api/chat.js");

const ROOT = path.join(__dirname, "..");
const indexP = K.buildIndex({ loader: K.diskLoader(ROOT) });

function sse(events) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(text)])) };
}
const textStream = (t, stop = "end_turn") => [
  { type: "message_start", message: {} },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ...t.match(/.{1,12}/gs).map((piece) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } })),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop } },
  { type: "message_stop" },
];
const toolStream = (name, input) => [
  { type: "message_start", message: {} },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input).slice(0, 10) } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input).slice(10) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" } },
];

function mockRes() {
  const res = { statusCode: 0, headers: {}, chunks: [], ended: false };
  res.setHeader = (k, v) => (res.headers[k.toLowerCase()] = v);
  res.write = (c) => res.chunks.push(String(c));
  res.end = (c) => {
    if (c) res.chunks.push(String(c));
    res.ended = true;
  };
  res.events = () => res.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  res.json = () => JSON.parse(res.chunks.join(""));
  return res;
}
const req = (method, body, ip = "1.2.3.4") => ({ method, body, headers: { "x-forwarded-for": ip }, url: "/api/chat" });

test("GET reports configuration and index coverage", async () => {
  const handler = createHandler({ env: {}, getIndex: () => indexP, redisFactory: null });
  const res = mockRes();
  await handler(req("GET"), res);
  const body = res.json();
  assert.equal(res.statusCode, 200);
  assert.equal(body.aiConfigured, false);
  assert.ok(body.index.pages.includes("index.html") && body.index.pages.includes("console.html"));
  assert.ok(body.index.passages > 100);
});

test("rejects malformed requests", async () => {
  const handler = createHandler({ env: {}, getIndex: () => indexP, redisFactory: null });
  for (const body of [{}, { messages: [] }, { messages: [{ role: "assistant", content: "hi" }] }, { messages: "x" }]) {
    const res = mockRes();
    await handler(req("POST", body), res);
    assert.equal(res.statusCode, 400);
  }
  const res = mockRes();
  await handler(req("DELETE"), res);
  assert.equal(res.statusCode, 405);
});

test("without an API key answers from the website index, clearly labelled", async () => {
  const handler = createHandler({ env: {}, getIndex: () => indexP, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "How does the sustainability calculator work?" }] }), res);
  const ev = res.events();
  const text = ev.filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.match(text, /isn't configured/);
  assert.match(text, /quieter impact|calculator/i);
  assert.deepEqual(ev.at(-1), { type: "done", mode: "retrieval" });
  assert.ok(ev.some((e) => e.type === "passages" && e.items.length));
});

test("AI path: tool search round, then streamed grounded answer", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    assert.equal(opts.headers["x-api-key"], "test-key");
    return calls.length === 1 ? sse(toolStream("search_site", { query: "calculator formula", scope: "code" })) : sse(textStream("Each trip saves **0.64 kg** CO₂e.\n[[go:#calculator|Open the calculator]]\n[[sources:c1]]"));
  };
  const handler = createHandler({ env: { ANTHROPIC_API_KEY: "test-key" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(
    req("POST", {
      messages: [
        { role: "user", content: "what is NIVARA" },
        { role: "assistant", content: "An SDG 11 platform." },
        { role: "user", content: "how is the calculator result computed?" },
      ],
      context: { page: "index.html", section: { id: "calculator", heading: "Illustrate a week", text: "Weekly public-transport trips 6" }, controls: ["[name=trips] \"Weekly trips\": 6"] },
    }),
    res
  );
  assert.equal(calls.length, 2);
  // first call carries history, page context, retrieved passages, tools, cached system prompt
  const first = calls[0];
  assert.equal(first.model, "claude-haiku-5-5");
  assert.equal(first.stream, true);
  assert.equal(first.messages.length, 3);
  assert.match(first.messages[2].content, /<page_context>[\s\S]*Weekly public-transport trips 6/);
  assert.match(first.messages[2].content, /<retrieved_passages>[\s\S]*<passage id="c\d+"/);
  assert.equal(first.system[0].cache_control.type, "ephemeral");
  assert.match(first.system[0].text, /SITE MAP[\s\S]*console\.html/);
  assert.deepEqual(first.tools.map((t) => t.name), ["search_site", "read_file"]);
  // second call includes the tool result built from the real index
  const second = calls[1];
  const toolResult = second.messages.at(-1).content[0];
  assert.equal(toolResult.type, "tool_result");
  assert.match(toolResult.content, /initCalculator/);
  const ev = res.events();
  assert.ok(ev.some((e) => e.type === "status" && /Searching the site/.test(e.text)));
  assert.equal(ev.filter((e) => e.type === "text").map((e) => e.text).join(""), "Each trip saves **0.64 kg** CO₂e.\n[[go:#calculator|Open the calculator]]\n[[sources:c1]]");
  assert.deepEqual(ev.at(-1), { type: "done", mode: "ai", provider: "anthropic", model: "claude-haiku-5-5" });
});

test("read_file tool returns real source lines and refuses unknown files", async () => {
  let n = 0;
  let toolContent = "";
  const fetchImpl = async (url, opts) => {
    n++;
    if (n === 1) return sse(toolStream("read_file", { path: "js/main.js", start_line: 1, end_line: 2 }));
    toolContent = JSON.parse(opts.body).messages.at(-1).content[0].content;
    return sse(textStream("ok"));
  };
  const handler = createHandler({ env: { ANTHROPIC_API_KEY: "k" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  await handler(req("POST", { messages: [{ role: "user", content: "show main.js start" }] }), mockRes());
  assert.match(toolContent, /js\/main\.js lines 1-2[\s\S]*1: import/);
});

test("AI failure falls back to retrieval and discards partial text", async () => {
  const fetchImpl = async () => ({ ok: false, status: 529, text: async () => "overloaded" });
  const handler = createHandler({ env: { ANTHROPIC_API_KEY: "k" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "how do I reset my password" }] }), res);
  const ev = res.events();
  assert.match(ev.filter((e) => e.type === "text").map((e) => e.text).join(""), /unavailable[\s\S]*Reset your password/);
  assert.equal(ev.at(-1).mode, "retrieval");
});

test("rate limiting per IP", async () => {
  const handler = createHandler({ env: { NIVARA_GUIDE_RATE_LIMIT: "2" }, getIndex: () => indexP, redisFactory: null });
  const ask = async () => {
    const res = mockRes();
    await handler(req("POST", { messages: [{ role: "user", content: "hi" }] }, "9.9.9.9"), res);
    return res.statusCode;
  };
  assert.equal(await ask(), 200);
  assert.equal(await ask(), 200);
  assert.equal(await ask(), 429);
});

test("history is trimmed, merged and must end with the user", () => {
  const long = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "m" + i }));
  const out = _internal.cleanMessages([...long, { role: "user", content: "last" }]);
  assert.ok(out.length <= 16);
  assert.equal(out[0].role, "user");
  assert.equal(out.at(-1).content.endsWith("last"), true);
  assert.equal(_internal.cleanMessages([{ role: "system", content: "x" }]), null);
});

test("follow-up questions inherit the previous topic for retrieval", () => {
  const q = _internal.retrievalQuery(
    [
      { role: "user", content: "Tell me about the Live City dashboard" },
      { role: "assistant", content: "…" },
      { role: "user", content: "how does it help?" },
    ],
    null
  );
  assert.match(q, /Live City/);
});

test("site origins never trust arbitrary Host headers", () => {
  const o = _internal.siteOrigins({ headers: { host: "evil.example" } }, { VERCEL_URL: "nivara-abc.vercel.app" });
  assert.deepEqual(o, ["https://nivara-abc.vercel.app"]);
  assert.ok(_internal.siteOrigins({ headers: { host: "localhost:3000" } }, {}).includes("http://localhost:3000"));
});

// ---------- Groq / OpenAI-compatible free providers ----------

const oaiStream = (text, finish = "stop") => {
  const pieces = text.match(/.{1,9}/gs).map((t) => ({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }));
  const lines = [...pieces, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(lines)])) };
};

test("Groq: single lean call with trimmed context, no tools, reasoning hidden", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.authorization });
    return oaiStream("<think>internal</think>The calculator assumes **8 km** per trip.\n[[sources:c1]]");
  };
  const handler = createHandler({ env: { GROQ_API_KEY: "gsk_test" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "How does the calculator work?" }], context: { page: "index.html", section: { id: "calculator", heading: "Calc", text: "x".repeat(5000) } } }), res);
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(c.auth, "Bearer gsk_test");
  assert.equal(c.body.model, "openai/gpt-oss-120b");
  assert.equal(c.body.reasoning_effort, "low");
  assert.equal(c.body.include_reasoning, false);
  assert.equal(c.body.tools, undefined);
  assert.equal(c.body.messages[0].role, "system");
  const chars = c.body.messages.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(chars < 24000, `request too large for an 8K TPM free tier: ${chars} chars`);
  const ev = res.events();
  const text = ev.filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.equal(text, "The calculator assumes **8 km** per trip.\n[[sources:c1]]");
  assert.deepEqual(ev.at(-1), { type: "done", mode: "ai", provider: "groq", model: "openai/gpt-oss-120b" });
});

test("Groq: a rate-limited model falls over to the next free model", async () => {
  const models = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    models.push(body.model);
    if (body.model === "openai/gpt-oss-120b") return { ok: false, status: 429, text: async () => "rate limit" };
    assert.equal(body.reasoning_effort, "none");
    assert.equal(body.reasoning_format, "hidden");
    return oaiStream("Answer from Qwen.");
  };
  const handler = createHandler({ env: { GROQ_API_KEY: "g" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "what is nivara" }] }), res);
  assert.deepEqual(models, ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]);
  assert.equal(res.events().at(-1).model, "qwen/qwen3.8-27b");
});

test("Groq: when every free model is exhausted, answers from the site and says why", async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => "limit" });
  const handler = createHandler({ env: { GROQ_API_KEY: "g" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "how do I reset my password" }] }), res);
  const text = res.events().filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.match(text, /usage limit[\s\S]*Reset your password/);
});

test("Gemini via OpenAI-compatible API supports the tool loop", async () => {
  let n = 0;
  let second;
  const fetchImpl = async (url, opts) => {
    n++;
    assert.match(url, /generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions/);
    const body = JSON.parse(opts.body);
    if (n === 1) {
      assert.equal(body.tools[0].function.name, "search_site");
      const evs = [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "search_site", arguments: '{"query":"calc' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ulator"}' } }] }, finish_reason: "tool_calls" }] },
      ];
      return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""))])) };
    }
    second = body;
    return oaiStream("Done.");
  };
  const handler = createHandler({ env: { GEMINI_API_KEY: "AIzaTest" }, getIndex: () => indexP, fetchImpl, redisFactory: null });
  const res = mockRes();
  await handler(req("POST", { messages: [{ role: "user", content: "calculator?" }] }), res);
  const assistant = second.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.tool_calls[0].function.name, "search_site");
  const tool = second.messages.find((m) => m.role === "tool");
  assert.equal(tool.tool_call_id, "t1");
  assert.match(tool.content, /passage/);
  assert.equal(res.events().at(-1).provider, "gemini");
});

test("thinkFilter strips reasoning split across chunks", () => {
  let out = "";
  const f = _internal.thinkFilter((t) => (out += t));
  ["Hi <th", "ink>secret", " stuff</thi", "nk> there <", "b>"].forEach(f);
  f("");
  assert.equal(out.replace("<b>", ""), "Hi  there ");
});

test("status endpoint lists configured free providers", async () => {
  const handler = createHandler({ env: { GROQ_API_KEY: "g" }, getIndex: () => indexP, redisFactory: null });
  const res = mockRes();
  await handler(req("GET"), res);
  const body = res.json();
  assert.equal(body.aiConfigured, true);
  assert.deepEqual(body.providers, ["groq:openai/gpt-oss-120b", "groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-20b"]);
});
