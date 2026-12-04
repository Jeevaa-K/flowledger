// FlowLedger Progressive Web App Service Worker
const VERSION = '2.1.6';
const CACHE_NAME = `flowledger-v${VERSION}`;

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/css/style.css',
  '/js/chart.min.js',
  '/js/charts.js',
  '/js/qrcode.min.js',
  '/js/import.js',
  '/js/api.js',
  '/js/auth.js',
  '/js/ui.js',
  '/js/groups.js',
  '/js/recurring.js',
  '/js/main.js',
  '/js/modules/ai.js',
  '/js/modules/budgets.js',
  '/js/modules/dashboard.js',
  '/js/modules/goals.js',
  '/js/modules/notifications.js',
  '/js/modules/profile.js',
  '/js/modules/reports.js',
  '/js/modules/state.js',
  '/js/modules/subscriptions.js',
  '/js/modules/tags.js',
  '/js/modules/transactions.js',
  '/js/pwa.js',
  '/manifest.json',
  '/favicon.svg',
  '/favicon.png',
  '/favicon-192.png',
  '/favicon-512.png'
];

// Install: pre-cache application shell
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting())
      .catch(err => console.warn('PWA Precache warning:', err))
  );
});

// Activate: clean up outdated caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch handler
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);

  // Non-GET requests (POST, PUT, DELETE) pass directly to network
  if (req.method !== 'GET') {
    return;
  }

  // API Requests: Network-only, fall back to 503 JSON when offline (never cache financial data)
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(req).catch(() => {
        return new Response(
          JSON.stringify({ offline: true, error: "You are currently offline. Check your internet connection." }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          }
        );
      })
    );
    return;
  }

  // HTML page navigations: Network-first with cached index.html fallback
  if (req.mode === 'navigate') {
    const hasReset = url.searchParams.has('reset');
    event.respondWith(
      fetch(req)
        .then(res => {
          if (!hasReset && res && res.ok) {
            const resClone = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, resClone));
          }
          return res;
        })
        .catch(() => caches.match('/index.html').then(r => r || caches.match('/')))
    );
    return;
  }

  // First-party JS/CSS: Network-first so code updates apply immediately while keeping offline fallback
  if ((url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/')) && !url.pathname.endsWith('.min.js')) {
    event.respondWith(
      fetch(req)
        .then(networkRes => {
          if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
          }
          return networkRes;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Static Assets (scripts, styles, fonts, images): Cache-first with background network revalidation
  event.respondWith(
    caches.match(req).then(cached => {
      const fetchPromise = fetch(req)
        .then(networkRes => {
          if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
          }
          return networkRes;
        })
        .catch(() => cached);

      return cached || fetchPromise;
    })
  );
});
