// City news and weather for the Home page (Bengaluru).
//   GET /api/news → { ok, updatedAt, news: [{ title, url, source, at, topic }], weather, air }
// Headlines: the newspapers' own RSS feeds (title and link only; the stories
// stay on their sites). A feed that is down is skipped. Weather and air:
// Open-Meteo. None of these needs a key.
// Vercel keeps each answer for an hour, so the news is refreshed hourly and
// the feeds are asked at most about once an hour.

// Node gives up on a distant server after 250 ms by default; allow longer.
require("node:net").setDefaultAutoSelectFamilyAttemptTimeout?.(4000);

const KEEP_MS = 5 * 60e3; // short, because Vercel already keeps the answer for an hour
const RETRY_MS = 60e3;
const PLACE = { lat: 12.9716, lng: 77.5946 };

const DAYS = 14;
// topic: for headlines that name no topic themselves.
const FEEDS = [
  { source: "The Hindu", url: "https://www.thehindu.com/news/cities/bangalore/feeder/default.rss" },
  { source: "The Times of India", url: "https://timesofindia.indiatimes.com/rssfeeds/-2128833038.cms" },
  { source: "The Hindu", url: "https://www.thehindu.com/news/national/karnataka/feeder/default.rss" },
  { source: "The Indian Express", url: "https://indianexpress.com/section/cities/bangalore/feed/" },
  { source: "Citizen Matters", url: "https://citizenmatters.in/feed/" },
  { source: "Mongabay India", url: "https://india.mongabay.com/feed/", topic: "environment" },
];
const at = `latitude=${PLACE.lat}&longitude=${PLACE.lng}&timezone=Asia%2FKolkata`;
const WEATHER_URL = `https://api.open-meteo.com/v1/forecast?${at}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=3`;
const AIR_URL = `https://air-quality-api.open-meteo.com/v1/air-quality?${at}&current=us_aqi,pm2_5`;

// Decided from the headline alone. The first match wins.
const TOPICS = [
  ["civic", /\b(pot-?holes?|garbage|waste|litter|sewage|sewer|drain(s|age)?|street ?lights?|footpaths?|pavements?|sidewalks?|water (supply|crisis|leak|tanker|shortage)|power (cuts?|outage)|manholes?|encroach\w*|civic|stray dogs?|public toilets?|pedestrians?)\b/i],
  ["roads", /\b(roads?|flyovers?|underpass(es)?|tunnel road|metro|highways?|expressway|asphalt\w*|white-?topping|bridges?|suburban rail|traffic|junctions?|ring road|(road|metro|rail|elevated) corridor)\b/i],
  ["weather", /\b(weather|rains?|rainfall|showers?|monsoon|IMD|temperatures?|heat ?wave|cold (wave|snap)|chill|fog|storms?|thunder\w*|cyclone|flood\w*|waterlog\w*|(yellow|orange|red) alert)\b/i],
  ["environment", /\b(environment\w*|pollut\w*|air quality|AQI|lakes?|trees?|green cover|forests?|climate|wildlife|recycl\w*|plastic|ecolog\w*|sustainab\w*|emissions?|solar|wetlands?|groundwater|biodiversity)\b/i],
];
const HERE = /\b(bengaluru|bangalore|karnataka|BBMP|GBA|BWSSB|BESCOM|BMRCL|BMTC|namma|kempegowda|whitefield|hebbal|yelahanka|koramangala|bellandur|varthur|electronic city|silk board|outer ring road)\b/i;
const ELSEWHERE = /\b(delhi|mumbai|chennai|hyderabad|pune|kolkata|noida|gurugram|gurgaon|ahmedabad|jaipur|lucknow|kerala|goa|punjab|bihar|odisha|assam|kashmir|himachal|uttarakhand|rajasthan|gujarat|maharashtra|telangana|nagpur|indore|bhopal|coimbatore|visakhapatnam|vijayawada|kochi|thiruvananthapuram|pakistan|china|dubai|us|uk)\b/i;
// Crime, accidents, elections, business, sport and entertainment are left out.
const NOT_CIVIC = /\b(stocks?|shares?|IPO|sensex|nifty|cricket|IPL|box office|horoscope|murder\w*|rap(e|ed|ist)|molest\w*|assault\w*|attack(s|ed)?|stab\w*|robb\w*|theft|loot\w*|arrest\w*|held|nabbed|suicide|killed|kills|dead|die|dies|died|explosion|deaths?|crash(es|ed)?|collision|road rage|ransomware|cyber\w*|police|cops|new year(’s|'s)?( eve)?|polls?|elections?|actor|actress|film|movie|songs?|dancing)\b/i;

const tidyTitle = (t) => String(t || "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ")
  .replace(/\s+([,.:;?!%)\]’])/g, "$1").replace(/([(\[‘₹])\s+/g, "$1").replace(/(\w) ' (s|t|re|ll|ve|m)\b/gi, "$1'$2").replace(/(\d) ?- ?(\w)/g, "$1-$2").replace(/(\d), (\d{3})\b/g, "$1,$2")
  .trim().replace(/^(.{160}\S*)\s[\s\S]+$/, "$1…");

function topicOf(title, usual = null) {
  if (NOT_CIVIC.test(title) || (ELSEWHERE.test(title) && !HERE.test(title))) return null;
  const hit = TOPICS.find(([, re]) => re.test(title));
  return hit ? hit[0] : usual;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…" };
const plain = (t) => String(t || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " ")
  .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (m, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? m;
    const n = hex ? parseInt(hex, 16) : Number(dec);
    return n > 31 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  });

function readFeed(xml, feed) {
  return [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(([, item]) => {
    const tag = (name) => plain((new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(item) || [])[1]).trim();
    return { title: tag("title"), url: tag("link"), at: Date.parse(tag("pubDate")), feed };
  });
}

function pickNews(items, now = Date.now()) {
  const seen = new Set(), counts = {}, out = [];
  for (const a of [...items].sort((x, y) => y.at - x.at)) {
    const title = tidyTitle(a.title);
    let url;
    try { url = new URL(a.url); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || title.length < 15 || !(a.at > now - DAYS * 864e5) || a.at > now + 36e5) continue;
    const topic = topicOf(title, a.feed.topic);
    const key = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").slice(0, 7).join(" ");
    if (!topic || seen.has(key)) continue;
    seen.add(key);
    if ((counts[topic] = (counts[topic] || 0) + 1) > (topic === "environment" ? 8 : 12)) continue;
    out.push({ title, url: url.href, source: a.feed.source, at: a.at, topic });
  }
  return out;
}

async function getText(fetchImpl, url, ms) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(ms), headers: { "User-Agent": "NIVARA student project (nivara-xi.vercel.app)" } });
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
}

const getJson = async (...a) => JSON.parse(await getText(...a));

function createHandler({ fetch: fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  const kept = {}; // part → { value, at, tried }
  async function part(name, load) {
    const k = (kept[name] = kept[name] || { value: null, at: 0, tried: 0 });
    if (now() - k.at < KEEP_MS || now() - k.tried < RETRY_MS) return k.running || k;
    k.tried = now();
    k.running = load().then((v) => { k.value = v; k.at = now(); }, (err) => console.warn(`news: ${name}:`, err.message, err.cause?.code || err.cause?.message || "")).then(() => { k.running = null; return k; });
    return k.running;
  }
  return async function handler(req, res) {
    const [news, weather, air] = await Promise.all([
      part("news", async () => {
        const read = await Promise.all(FEEDS.map((f) => getText(fetchImpl, f.url, 12000).then((x) => readFeed(x, f), (err) => { console.warn(`news: ${f.source} skipped:`, err.message, err.cause?.code || ""); return []; })));
        const list = pickNews(read.flat(), now());
        console.log(`news: ${list.length} headlines from ${FEEDS.map((f, i) => `${f.source} ${read[i].length}`).join(", ")}`);
        if (!list.length) throw new Error("no headlines");
        return list;
      }),
      part("weather", async () => {
        const { current: c, daily: d } = await getJson(fetchImpl, WEATHER_URL, 8000);
        return { temp: c.temperature_2m, humidity: c.relative_humidity_2m, wind: c.wind_speed_10m, code: c.weather_code,
          days: d.time.map((date, i) => ({ date, code: d.weather_code[i], max: d.temperature_2m_max[i], min: d.temperature_2m_min[i], rain: d.precipitation_probability_max[i] })) };
      }),
      part("air", async () => { const { current: c } = await getJson(fetchImpl, AIR_URL, 8000); return { aqi: c.us_aqi, pm25: c.pm2_5 }; }),
    ]);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", !news.value ? "no-store" : `public, max-age=0, s-maxage=${weather.value && air.value ? 3600 : 300}`);
    res.end(JSON.stringify({ ok: true, updatedAt: news.at || null, news: news.value || [], weather: weather.value, air: air.value }));
  };
}

module.exports = createHandler();
Object.assign(module.exports, { createHandler, pickNews, readFeed, topicOf, tidyTitle });
