// Opens instantly and offline from cache. Each opening also fetches the newest version for next time.
const CACHE = 'spendings';
const FILES = ['./', 'index.html', 'app.js', 'plan.js', 'manifest.webmanifest', 'icon.png'];

// All files change together or not at all, so an old page never meets new code.
// no-cache: ask the server, because GitHub lets browsers reuse files for 10 minutes.
const update = async () => (await caches.open(CACHE)).addAll(FILES.map(f => new Request(f, { cache: 'no-cache' })));

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(update());
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
  // The short wait lets this page finish loading its own files first.
  if (e.request.mode === 'navigate') e.waitUntil(new Promise(r => setTimeout(r, 1500)).then(update).catch(() => {}));
});
