const CACHE = "wj-staging-cache-v0.6.0-ui-6b.2a";
importScripts("./pdf-assets.js");
const ROOT = new URL("./", self.location);
const files = ["./", "index.html", "style.css", "app.js", "staging-api.js", "weld-map.js", "journal.js", "xlsx.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png", "pdf-assets.js", ...PDF_ASSETS];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache =>
    cache.addAll(files.map(file => new Request(new URL(file, ROOT), {cache: "reload"})))
  ).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith("wj-staging-cache-") && key !== CACHE)
      .map(key => caches.delete(key))
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== ROOT.origin || !url.pathname.startsWith(ROOT.pathname)) return;
  const path = event.request.mode === "navigate" && [ROOT.pathname, new URL("index.html", ROOT).pathname].includes(url.pathname)
    ? ROOT : url;
  if (!files.some(file => new URL(file, ROOT).href === path.href)) return;
  event.respondWith(caches.open(CACHE).then(cache =>
    cache.match(path.href).then(response => response || fetch(event.request))
  ));
});
