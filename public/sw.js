// Minimal service worker: cache the shell, network-first for API.
const CACHE = 'ht-v1';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-180.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))));
self.addEventListener('fetch', e => {
  if (e.request.url.includes('/api/')) return; // always live
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
