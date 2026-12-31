// Beaver web app: offline support. Online, every file comes fresh from the server (so a new
// version shows up on the next load); offline, the copy saved here is used instead.
// tools/build-web.mjs fills in the version and the list of files to save on first visit.
const VERSION = "0.4.1-cdccc09d";
const FILES = ["./","./css/app.css","./icon.png","./icons/icon-192.png","./icons/maskable-512.png","./index.html","./js/app.js","./js/core/cam.js","./js/core/clip.js","./js/core/doc.js","./js/core/dxf.js","./js/core/estimate.js","./js/core/fill.js","./js/core/gcode.js","./js/core/gcode3d.js","./js/core/geom.js","./js/core/image.js","./js/core/optimize.js","./js/core/pathparse.js","./js/core/planner.js","./js/core/settings.js","./js/core/shapes.js","./js/core/stocksim.js","./js/core/svg.js","./js/core/text.js","./js/core/trace.js","./js/core/type1.js","./js/machine/controller.js","./js/machine/simulator.js","./js/machine/transport.js","./js/platform.js","./js/ui/actions.js","./js/ui/dialogs.js","./js/ui/dom.js","./js/ui/icons.js","./js/ui/panels.js","./js/ui/router.js","./js/ui/view.js","./js/ui/viewer3d.js","./manifest.webmanifest","./vendor/clipper.js","./vendor/hershey.js","./vendor/opentype.mjs","./vendor/three/OrbitControls.js","./vendor/three/three.core.js","./vendor/three/three.module.js"];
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
