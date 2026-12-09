/**
 * Folio — Zero-Build Offline Service Worker
 * Precaches the app shell and caches immutable CDN libraries & fonts so
 * Folio opens instantly and works 100% offline on mid-end Android devices
 * without spending cellular data on static assets.
 */

const SHELL_CACHE = 'folio-shell-v4';
const RUNTIME_CACHE = 'folio-runtime-v1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './quiz-engine.js',
  './reminders.js',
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

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

function fetchWithTimeout(req, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SW network timeout')), timeoutMs);
    fetch(req)
      .then((resp) => {
        clearTimeout(timer);
        resolve(resp);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache GitHub API traffic or dev server internal endpoints
  if (
    url.hostname === 'api.github.com' ||
    url.hostname.endsWith('.githubusercontent.com') ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/node_modules/')
  ) {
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

  // Same-origin static icons -> CacheFirst
  if (url.origin === self.location.origin && url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && resp.ok && resp.type === 'basic') {
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        } catch (_) {
          return Response.error();
        }
      })
    );
    return;
  }

  // Same-origin app shell (index.html, app.js, styles.css, modules) -> NetworkFirst with fast offline fallback
  // Ensures HTML and JS are always in lockstep when online, while still launching offline on mobile!
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        try {
          const networkResp = await fetchWithTimeout(req, 2500);
          if (networkResp && networkResp.ok && networkResp.type === 'basic') {
            cache.put(req, networkResp.clone()).catch(() => {});
          }
          return networkResp;
        } catch (_) {
          const cached = await cache.match(req, { ignoreSearch: true });
          if (cached) return cached;

          if (req.mode === 'navigate') {
            const fallback = await cache.match('./index.html');
            if (fallback) return fallback;
          }
          return Response.error();
        }
      })
    );
  }
});
