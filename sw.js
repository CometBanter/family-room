/* Family Room Service Worker — Offline Caching & App Shell */
const SHELL_CACHE = 'family-room-shell-v20';
const RUNTIME_CACHE = 'family-room-runtime-v20';

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon.svg',
  './pwa-192x192.png',
  './pwa-512x512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      await Promise.allSettled(
        PRECACHE_URLS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Skip Vite dev HMR internals or chrome-extension URLs
  if (!url.protocol.startsWith('http') || url.pathname.includes('/@vite') || url.pathname.includes('/@fs')) {
    return;
  }

  // Google Fonts: Cache-first for offline crisp typography
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response.ok || response.type === 'opaque') {
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Same-origin requests: Network-first for HTML navigations, Stale-While-Revalidate for assets
  if (url.origin === self.location.origin) {
    if (request.mode === 'navigate') {
      // Only the app shell may overwrite the offline index.html. A navigation to
      // another page (admin.html) must never poison it.
      const isShell = /\/(index\.html)?$/.test(url.pathname);
      event.respondWith(
        fetch(request)
          .then((response) => {
            if (isShell) {
              const copy = response.clone();
              caches.open(SHELL_CACHE).then((cache) => cache.put('./index.html', copy));
            }
            return response;
          })
          .catch(() =>
            isShell
              ? caches.match('./index.html').then((r) => r || caches.match('./'))
              : caches.match(request)
          )
      );
      return;
    }

    // Network first: an installed app must pick up the newest build on its next
    // launch, not the launch after that. Cache is the offline fallback.
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = (await cache.match(request)) || (await caches.match(request));
        try {
          const response = await fetch(request);
          if (response && response.status === 200 && response.type === 'basic') {
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          return cached || Response.error();
        }
      })
    );
  }
});

// Background Sync hook to flush IndexedDB outbox when connectivity returns
self.addEventListener('sync', (event) => {
  if (event.tag === 'family-room-outbox') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        clients.forEach((client) => client.postMessage({ type: 'FLUSH_OUTBOX' }));
      })
    );
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});


/* Web Push: the worker sends one notification per new family message */
self.addEventListener('push', (event) => {
  let payload = { title: 'Family Room', body: 'New message' };
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { title: 'Family Room', body: event.data.text() || 'New message' };
    }
  }
  const title = payload.sender ? String(payload.sender) : payload.title || 'Family Room';
  const body = payload.body || 'New message';
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, {
        body,
        icon: './pwa-192x192.png',
        badge: './pwa-192x192.png',
        tag: payload.tag || 'family-room',
        data: { url: payload.url || './' }
      });
      // A push is the only thing that should trigger a read: tell any open copy
      // of the app to refresh once instead of it polling on a timer.
      const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      open.forEach((client) => client.postMessage({ type: 'NEW_MESSAGE' }));
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({ type: 'NEW_MESSAGE' });
          return client.focus();
        }
      }
      return self.clients.openWindow('./');
    })
  );
});
