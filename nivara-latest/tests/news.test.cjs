// City news: feeds are read safely, sorted into the right topics, and one
// broken feed never empties the section.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHandler, readFeed, pickNews, topicOf } = require("../api/news.js");

const when = new Date(Date.now() - 36e5).toUTCString();
const item = (title, link) => `<item><title>${title}</title><link>${link}</link><pubDate>${when}</pubDate></item>`;
const feed = { source: "Test" };

test("headlines are sorted by topic and off-topic ones are left out", () => {
  assert.equal(topicOf("BBMP to fix 5,000 potholes"), "civic");
  assert.equal(topicOf("Hebbal flyover work: diversions announced"), "roads");
  assert.equal(topicOf("Yellow alert as heavy rain lashes Bengaluru"), "weather");
  assert.equal(topicOf("Bellandur lake turns green again"), "environment");
  for (const t of ["Ten killed as SUV crashes on highway", "Dates for Bengaluru civic polls", "Delhi air quality turns severe"]) assert.equal(topicOf(t), null, t);
});

test("unsafe links, old stories and repeats are dropped", () => {
  const xml = item("Road closed for repair work this week", "javascript:alert(1)") + item("<![CDATA[Potholes &amp; drains fixed in Hebbal]]>", "https://a.in/1") + item("Potholes &amp; drains fixed in Hebbal", "https://a.in/2")
    + `<item><title>Old pothole story from long ago</title><link>https://a.in/3</link><pubDate>Mon, 05 Jan 2026 00:00:00 GMT</pubDate></item>`;
  assert.deepEqual(pickNews(readFeed(xml, feed)).map((n) => [n.title, n.url]), [["Potholes & drains fixed in Hebbal", "https://a.in/1"]]);
});

async function ask(fetchImpl) {
  const head = {}; let body;
  const res = { setHeader(k, v) { head[k] = v; }, end(b) { body = JSON.parse(b); } };
  await createHandler({ fetch: fetchImpl })({ method: "GET" }, res);
  return { head, body };
}

test("a broken feed is skipped, and a failed answer is never kept", async () => {
  const some = await ask(async (u) => (u.includes("thehindu") ? { ok: true, text: async () => item("Garbage piles up in Whitefield again", "https://a.in/9") } : { ok: false, status: 403 }));
  assert.equal(some.body.news.length, 1);
  assert.equal(some.head["Cache-Control"], "public, max-age=0, s-maxage=300");
  const none = await ask(async () => { throw new Error("offline"); });
  assert.deepEqual(none.body.news, []);
  assert.equal(none.head["Cache-Control"], "no-store");
});
