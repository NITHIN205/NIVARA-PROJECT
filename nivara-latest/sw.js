// NIVARA offline pages.
//
// Keeps a copy of the site's pages on the phone so they open without internet.
// With internet the newest page is always used; the copy is only for when the
// network fails or takes too long. Reports themselves are not kept here: they
// stay in the browser's storage and js/sync.js sends them.

const CACHE = "nivara-offline-1";
const PAGES = ["index.html", "report.html", "my-reports.html", "drive.html", "map.html", "login.html"];
const EXTRA = ["assets/voice/clips.json?v=4", ...[1, 2, 3, 4, 5].map((n) => `assets/voice/d-lines-${n}.mp3?v=4`)];
const SLOW_MS = 4000;
const SKIP = /^\/(api|assets\/(models|video|videos))\//;

const here = (path) => new URL(path, self.registration.scope).href;

async function saveSite() {
  const cache = await caches.open(CACHE);
  const seen = new Set();
  async function save(url, parent) {
    const full = new URL(url, parent);
    if (full.origin !== self.location.origin || seen.has(full.href) || SKIP.test(full.pathname)) return;
    seen.add(full.href);
    const res = await fetch(full.href, { cache: "no-cache" });
    if (!res.ok || res.redirected) return;
    await cache.put(full.href, res.clone());
    let links = [];
    if (/\.html$/.test(full.pathname)) links = [...(await res.text()).matchAll(/(?:src|href)="([^"#:]+\.(?:js|css|svg)[^"]*)"/g)];
    else if (/\.js$/.test(full.pathname)) links = [...(await res.text()).matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)];
    await Promise.allSettled(links.map((m) => save(m[1], full.href)));
  }
  await Promise.allSettled([...PAGES, ...EXTRA].map((p) => save(here(p))));
}

self.addEventListener("install", (e) => e.waitUntil(saveSite().then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith("nivara-offline-") && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

/** The kept copy: this exact version, or else any version of the same file. */
async function kept(cache, url) {
  const path = url.pathname.endsWith("/") ? here("index.html") : url.href;
  return (await cache.match(path)) || cache.match(path, { ignoreSearch: true });
}

async function keep(cache, url, page, res) {
  const key = page ? url.origin + (url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname) : url.href;
  for (const old of await cache.keys()) { // drop older versions of the same file
    const u = new URL(old.url);
    if (u.pathname === new URL(key).pathname && u.href !== key) await cache.delete(old);
  }
  await cache.put(key, res);
}

async function answer(event, url) {
  const page = event.request.mode === "navigate";
  const cache = await caches.open(CACHE);
  const network = fetch(event.request).then((res) => {
    if (res.ok && !res.redirected && res.status === 200) event.waitUntil(keep(cache, url, page, res.clone()).catch(() => {}));
    return res;
  });
  const copy = await kept(cache, url);
  if (!copy) return network;
  network.catch(() => {});
  const slow = new Promise((r) => setTimeout(r, SLOW_MS, copy));
  return Promise.race([network, slow]).catch(() => copy);
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || SKIP.test(url.pathname) || e.request.headers.has("range")) return;
  e.respondWith(answer(e, url));
});

/* ---------- phone notifications (js/phone-updates.js, api/_lib/push.js) ---------- */
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch { /* shown with the default words */ }
  e.waitUntil(self.registration.showNotification(String(m.title || "NIVARA"), {
    body: String(m.body || "Your report has an update."), tag: m.tag || undefined, renotify: Boolean(m.tag),
    icon: here("assets/icons/app-192.png"),
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = here("my-reports.html");
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((tabs) => {
    const tab = tabs.find((t) => new URL(t.url).pathname === new URL(url).pathname);
    return tab ? tab.focus() : self.clients.openWindow(url);
  }));
});
