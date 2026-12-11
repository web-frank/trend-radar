'use strict';

/* =========================================================
   Trend Radar - service worker
   - app shell (HTML/CSS/JS/icons): precached, served cache-first
     and refreshed in the background (stale-while-revalidate)
   - card data (demo-cards.json, config/ui.json): network-first,
     falling back to the last cached copy when offline
   - /api/*, /webauthn.php, login/logout: never cached
   Bump CACHE_VERSION on every release to drop old caches.
   ========================================================= */

const CACHE_VERSION = 'v2';
const SHELL_CACHE = `trend-radar-shell-${CACHE_VERSION}`;
const DATA_CACHE = `trend-radar-data-${CACHE_VERSION}`;

const SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'i18n.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/favicon.png',
];
const DATA = ['data/demo-cards.json'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll(SHELL);
    const data = await caches.open(DATA_CACHE);
    // demo data is optional: a missing file must not break installation
    await Promise.all(DATA.map((u) => data.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, DATA_CACHE]);
    for (const key of await caches.keys()) {
      if (key.startsWith('trend-radar-') && !keep.has(key)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

const isData = (url) => /\/(data\/[^/]+\.json|config\/ui\.json)$/.test(url.pathname);
const isDynamic = (url) => /\/(api\/|webauthn\.php|login\.php|logout\.php)/.test(url.pathname);

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || isDynamic(url)) return;

  if (isData(url)) { event.respondWith(networkFirst(req)); return; }
  event.respondWith(staleWhileRevalidate(req));
});

async function networkFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL_CACHE);
  // navigations always resolve to the cached app shell when offline
  const hit = await cache.match(req, { ignoreSearch: true });
  const refresh = fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  }).catch(() => null);
  if (hit) { refresh.catch(() => {}); return hit; }
  const res = await refresh;
  if (res) return res;
  if (req.mode === 'navigate') {
    const shell = await cache.match('index.html');
    if (shell) return shell;
  }
  return new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain' } });
}
