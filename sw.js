// ファイルを更新して公開するときは、CACHEのバージョンも変更してください。
const CACHE = 'setnote-v1.2.0';
const BASE = new URL('./', self.location).href;
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
].map((p) => new URL(p, BASE).href);
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith('setnote-') && k !== CACHE).map((k) => caches.delete(k)),
        ),
      ),
  );
});
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !ASSETS.includes(event.request.url)) return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(event.request);
      return cached || fetch(event.request);
    }),
  );
});
