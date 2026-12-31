/* Offline support: always prefer the network, fall back to the last copy seen. */
const CACHE = 'hyom-v1';
const FILES = ['./', 'logic.js', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'apple-touch-icon.png'];
const FONTS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  // The github.io origin is shared with other projects, so only touch our own caches.
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('hyom-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const origin = new URL(e.request.url).origin;
  if (e.request.method !== 'GET' || (origin !== location.origin && !FONTS.includes(origin))) return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok || res.type === 'opaque') {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy)));
    }
    return res;
  }).catch(() => caches.match(e.request).then(hit => hit || Response.error())));
});
