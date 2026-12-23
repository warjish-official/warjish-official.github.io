const CACHE_NAME = "warjish-pwa-v1";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  // Always fetch live data (Google Sheets / Apps Script) from the network
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
