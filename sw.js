// Service worker for offline support.
// - Page loads (navigations): network-first so updates always arrive; cached shell when offline.
// - Assets: cache-first (they carry ?v= version stamps), refreshed in the background.
const CACHE = 'calendar-app-v6';
const ASSETS = ['./', './index.html', './styles.css?v=8', './photo.css?v=8', './app.js?v=8', './editor.js?v=8', './photo.js?v=8', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if(req.method !== 'GET' || !req.url.startsWith(self.location.origin)) return;

  if(req.mode === 'navigate'){
    e.respondWith(fetch(req).catch(() => caches.match('./index.html')));
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const fresh = fetch(req).then(res => {
        if(res.ok){
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => null);
      return hit || fresh.then(res => res || caches.match(req, { ignoreSearch: true }));
    })
  );
});
