/**
 * Warjish Phase 2 service worker.
 *
 * - App shell (index.html, styles.css, app.js, constitution.json,
 *   manifest.json, icons): cached at install, network-first
 *   afterwards with cache as offline fallback.
 * - Last standings CSV + last Today JSON: network-first, last good
 *   response kept for offline viewing (frontend shows last-synced).
 * - Updates take over IMMEDIATELY: install calls skipWaiting(),
 *   activate claims clients and deletes old caches; the page
 *   reloads once on controllerchange. (v13: the old wait-for-tap
 *   prompt left members running stale app.js for hours.)
 * - Bump WARJISH_SW_VERSION on every release that changes shell
 *   files; old caches are deleted on activate.
 * - Only GET is handled. Punches/auth POSTs are never cached or
 *   intercepted — a punch succeeds only on the server receipt.
 */
'use strict';

var WARJISH_SW_VERSION = 'v13';
var SHELL_CACHE = 'warjish-shell-' + WARJISH_SW_VERSION;
var DATA_CACHE = 'warjish-data-' + WARJISH_SW_VERSION;

var APP_SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'constitution.json',
  'manifest.json',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  // Cache each shell file independently: one missing file (e.g.
  // during staged rollout) must not fail the whole install.
  // Take over immediately; never wait for a user tap.
  self.skipWaiting();
  event.waitUntil(
    caches.open(SHELL_CACHE).then(function (cache) {
      return Promise.all(APP_SHELL.map(function (url) {
        return cache.add(url).catch(function () { /* optional */ });
      }));
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== SHELL_CACHE && key !== DATA_CACHE) {
          return caches.delete(key);
        }
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('message', function (event) {
  var data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ type: 'VERSION', version: WARJISH_SW_VERSION });
  }
});

function isStandingsCsv(url) {
  return url.hostname === 'docs.google.com' &&
    url.pathname.indexOf('/spreadsheets/') !== -1 &&
    url.searchParams.get('output') === 'csv';
}

function isConstitutionJson(url) {
  return url.origin === self.location.origin &&
    /\/constitution\.json$/.test(url.pathname);
}

function isTodayEndpoint(url) {
  return url.hostname === 'script.google.com' &&
    url.searchParams.get('mode') === 'today';
}

// Cache key without the page's cache-buster (?t=...), so the
// offline fallback actually hits what was stored online.
function dataCacheKey(url) {
  var clean = new URL(url.href);
  clean.searchParams.delete('t');
  return clean.href;
}

function networkFirstData(request) {
  var key = dataCacheKey(new URL(request.url));
  return fetch(request).then(function (response) {
    if (response && response.ok) {
      var copy = response.clone();
      caches.open(DATA_CACHE).then(function (cache) {
        cache.put(key, copy);
      });
    }
    return response;
  }).catch(function (err) {
    return caches.match(key).then(function (cached) {
      if (cached) return cached;
      throw err;
    });
  });
}

function networkFirstShell(request) {
  // Network-first: a new release's app.js/styles.css must never be
  // served stale from cache (ignoreSearch stale-while-revalidate
  // did exactly that). Cache is offline fallback only.
  return fetch(request).then(function (response) {
    if (response && response.ok) {
      var copy = response.clone();
      caches.open(SHELL_CACHE).then(function (cache) {
        cache.put(request, copy);
      });
    }
    return response;
  }).catch(function (err) {
    return caches.match(request, { ignoreSearch: true }).then(function (cached) {
      if (cached) return cached;
      throw err;
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return; // punches/auth: untouched

  var url;
  try { url = new URL(request.url); } catch (err) { return; }

  // Live data + constitution: fresh when online (constitution
  // amendments must never wait behind a stale shell cache),
  // last good copy when offline.
  if (isStandingsCsv(url) || isTodayEndpoint(url) || isConstitutionJson(url)) {
    event.respondWith(networkFirstData(request));
    return;
  }

  // Page navigations: network-first so a new release is seen
  // promptly, cached shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(SHELL_CACHE).then(function (cache) {
            cache.put('index.html', copy);
          });
        }
        return response;
      }).catch(function () {
        return caches.match('index.html', { ignoreSearch: true });
      })
    );
    return;
  }

  // Same-origin static shell assets.
  if (url.origin === self.location.origin) {
    event.respondWith(networkFirstShell(request));
  }
  // Everything else (meme embed, anthem, images): default network.
});
