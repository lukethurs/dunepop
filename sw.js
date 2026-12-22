// Offline support. The game page always tries the network first, so updates still arrive.
const CACHE = 'dunepop-1', PAGE = './';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll([PAGE, 'manifest.webmanifest', 'icon-192.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('dunepop-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const save = (key, res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(key, copy)); } return res; };
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET') return;
  if (r.mode === 'navigate') {
    if (u.pathname.replace(/index\.html$/, '') !== new URL(self.registration.scope).pathname) return;
    e.respondWith(fetch(r).then(res => save(PAGE, res)).catch(() => caches.match(PAGE)));
  } else if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.match(r.url).then(hit => hit || fetch(r.url, { mode: 'cors', credentials: 'omit' }).then(res => save(r.url, res))));
  }
});
