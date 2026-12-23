// Beaver web app: offline support. Online, every file comes fresh from the server (so a new
// version shows up on the next load); offline, the copy saved here is used instead.
// tools/build-web.mjs fills in the version and the list of files to save on first visit.
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `beaver-${VERSION}`;

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).catch(() => {}));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('beaver-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) { const c = await caches.open(CACHE); c.put(req, res.clone()); }
      return res;
    } catch {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return (await caches.match('./index.html')) || (await caches.match('./'));
      throw new Error('offline');
    }
  })());
});
