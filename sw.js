/**
 * Folio — Zero-Build Offline Service Worker
 * Precaches the app shell and caches immutable CDN libraries & fonts so
 * Folio opens instantly and works 100% offline on mid-end Android devices
 * without spending cellular data on static assets.
 */

const SHELL_CACHE = 'folio-shell-v2';
const RUNTIME_CACHE = 'folio-runtime-v1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './quiz-engine.js',
  './anki-parser.js',
  './github-sync.js',
  './fsrs.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/pwa-192x192.png',
  './icons/pwa-512x512.png',
  './icons/apple-touch-icon.png',
];

const IMMUTABLE_CDN_HOSTS = new Set([
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.allSettled(
          APP_SHELL_ASSETS.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache GitHub API traffic in the Service Worker; IndexedDB + app sync handles it.
  if (url.hostname === 'api.github.com' || url.hostname.endsWith('.githubusercontent.com')) {
    return;
  }

  // Immutable CDN libraries (JSZip, sql.js + wasm, DOMPurify) & Google Fonts -> CacheFirst
  if (IMMUTABLE_CDN_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && (resp.ok || resp.type === 'opaque')) {
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        } catch (_) {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Same-origin navigation & app shell files -> CacheFirst with background refresh
  // (Instant launch on mid-end phones and weak cellular connections!)
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });

        const networkPromise = fetch(req)
          .then((resp) => {
            if (resp && resp.ok && resp.type === 'basic') {
              cache.put(req, resp.clone()).catch(() => {});
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          // Refresh silently in background without blocking startup
          event.waitUntil(networkPromise);
          return cached;
        }

        const networkResp = await networkPromise;
        if (networkResp) return networkResp;

        // Offline navigation fallback to app shell index.html
        if (req.mode === 'navigate') {
          const fallback = await cache.match('./index.html');
          if (fallback) return fallback;
        }
        return Response.error();
      })
    );
  }
});
