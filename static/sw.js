// Service Worker to intercept __data.json requests and cache app assets for offline support
// This handles requests that Capacitor's native layer can't serve and enables offline functionality

// v4: split content-hashed /_app/immutable/* chunks into their own Cache-First
// store so repeat visits don't stall on network-first JS fetches, while keeping
// non-hashed static assets in a separate bounded store and excluding mutable
// deploy/control files (version.json, appearance.js, sw.js) and /cdn-cgi/image/.
const IMMUTABLE_CACHE_NAME = 'zapcooking-immutable-v4';
const STATIC_CACHE_NAME = 'zapcooking-static-v4';
const CURRENT_CACHES = new Set([IMMUTABLE_CACHE_NAME, STATIC_CACHE_NAME]);
const APP_ORIGIN = self.location.origin;

// Bound both caches so neither grows without limit across deploys or browsing
// sessions. Entries beyond the cap are evicted oldest-first (Cache keys iterate
// in insertion order).
const MAX_IMMUTABLE_CACHE_ENTRIES = 600;
const MAX_STATIC_CACHE_ENTRIES = 400;

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    const excess = keys.length - maxEntries;
    if (excess > 0) {
      for (const key of keys.slice(0, excess)) {
        await cache.delete(key);
      }
    }
  } catch (e) {
    // Non-fatal — trimming is best-effort
  }
}

// Same-origin pathname patterns for assets that should be cached
const ASSET_PATH_PATTERNS = [
  /^\/_app\//,          // SvelteKit app bundles & styles
  /^\/models\/.*\.bin$/,// ML/spam filter binaries (e.g. /models/nspam.bin)
  /\.js$/,              // JavaScript files
  /\.css$/,             // CSS files
  /\.woff2?$/,          // Web fonts
  /\.ttf$/,             // TrueType fonts
  /\.png$/,             // Images
  /\.jpg$/,             // Images
  /\.jpeg$/,            // Images
  /\.svg$/,             // SVG images
  /\.webp$/,            // WebP images
  /\.ico$/,             // Favicons
  /^\/static\//,        // Static assets
];

// Pathname patterns that must NOT be cached by the SW
const EXCLUDE_PATH_PATTERNS = [
  /^\/api\//,           // API endpoints
  /^\/cdn-cgi\/image\//,// Cloudflare image transforms (high-cardinality feed photos)
  /^\/_app\/version\.json$/, // SvelteKit deploy version check
  /^\/appearance\.js$/, // Stable-URL theme bootstrap script (must revalidate)
  /^\/sw\.js$/,         // Service worker script itself
  /\.br$/,              // Brotli compressed files (let browser handle)
  /\.gz$/,              // Gzip compressed files (let browser handle)
];

function classifyCacheRequest(request) {
  // Don't cache non-GET requests
  if (request.method && request.method !== 'GET') {
    return null;
  }

  const urlString = request.url || (typeof request === 'string' ? request : request.toString());

  let urlObj;
  try {
    urlObj = new URL(urlString);
    if (urlObj.origin !== APP_ORIGIN) {
      return null;
    }
  } catch (e) {
    return null;
  }

  const pathname = urlObj.pathname;

  for (const pattern of EXCLUDE_PATH_PATTERNS) {
    if (pattern.test(pathname)) {
      return null;
    }
  }

  let matched = false;
  for (const pattern of ASSET_PATH_PATTERNS) {
    if (pattern.test(pathname)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return null;
  }

  // Content-hashed SvelteKit build chunks are immutable forever -> Cache-First
  if (pathname.startsWith('/_app/immutable/')) {
    return 'immutable';
  }

  // Non-immutable app code (e.g. non-hashed JS or /_app/ runtime files) -> Network-First
  if (pathname.startsWith('/_app/') || pathname.endsWith('.js')) {
    return 'network-first';
  }

  // Static assets (fonts, icons, images, /models/*.bin, CSS) -> Cache-First
  return 'static';
}

// Empty SvelteKit devalue payload for __data.json requests in packaged
// static/Capacitor builds, which have no server to answer them. Mirrors
// the isPackagedStatic mocks in app.html and hooks.client.ts (the SW
// can't read window.Capacitor, so the caller decides when to use it).
function mockDataResponse() {
  const mockData = {
    type: 'data',
    nodes: [
      null, // layout data
      {
        type: 'data',
        data: [{ ogMeta: 1 }, null], // devalue-encoded { ogMeta: null }
        uses: {}
      }
    ]
  };

  return new Response(JSON.stringify(mockData), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

self.addEventListener('install', (event) => {
  console.log('[SW] Installing service worker');
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  console.log('[SW] Activating service worker');
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (!CURRENT_CACHES.has(cacheName)) {
            console.log('[SW] Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => {
      return clients.claim();
    })
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;

  // __data.json exists only on the SSR web deployment. Serve the real
  // response whenever the network provides one; fall back to the mock
  // when it doesn't (packaged static builds have no server — a fetch
  // there fails, 404s, or returns the SPA index.html, none of which is
  // usable data). This used to mock unconditionally, which starved web
  // clients of real +page.server.ts data on client-side navigations.
  if (url.includes('__data.json')) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const contentType = response.headers.get('content-type') || '';
          if (response.ok && contentType.includes('application/json')) {
            return response;
          }
          console.debug('[SW] __data.json not served as JSON, using mock for:', url);
          return mockDataResponse();
        })
        .catch(() => mockDataResponse())
    );
    return;
  }

  const strategy = classifyCacheRequest(event.request);
  if (!strategy) {
    // Let the browser handle API calls, external resources, and excluded URLs directly
    return;
  }

  if (strategy === 'immutable') {
    // Cache-First for content-hashed /_app/immutable/* bundles
    event.respondWith(
      caches.open(IMMUTABLE_CACHE_NAME).then((cache) =>
        cache.match(event.request).then((cachedResponse) => {
          if (cachedResponse) {
            return cachedResponse;
          }

          return fetch(event.request)
            .then((networkResponse) => {
              if (networkResponse.status === 200) {
                const responseClone = networkResponse.clone();
                cache
                  .put(event.request, responseClone)
                  .then(() => trimCache(cache, MAX_IMMUTABLE_CACHE_ENTRIES));
              }
              return networkResponse;
            })
            .catch((error) => {
              console.warn('[SW] Failed to fetch immutable asset:', url, error);
              return new Response(null, {
                status: 404,
                statusText: 'Not Found'
              });
            });
        })
      )
    );
    return;
  }

  if (strategy === 'network-first') {
    // Network-First for non-immutable app JS
    event.respondWith(
      caches.open(STATIC_CACHE_NAME).then((cache) =>
        fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse.status === 200) {
              const responseClone = networkResponse.clone();
              cache
                .put(event.request, responseClone)
                .then(() => trimCache(cache, MAX_STATIC_CACHE_ENTRIES));
            }
            return networkResponse;
          })
          .catch((error) => {
            console.warn('[SW] Network failed, trying cache:', url, error);
            return cache.match(event.request).then((cachedResponse) => {
              if (cachedResponse) {
                return cachedResponse;
              }
              return new Response(null, {
                status: 404,
                statusText: 'Not Found'
              });
            });
          })
      )
    );
    return;
  }

  // Cache-First for static assets (fonts, images, /models/*.bin, CSS)
  event.respondWith(
    caches.open(STATIC_CACHE_NAME).then((cache) =>
      cache.match(event.request).then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }

        return fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse.status === 200) {
              const responseClone = networkResponse.clone();
              cache
                .put(event.request, responseClone)
                .then(() => trimCache(cache, MAX_STATIC_CACHE_ENTRIES));
            }
            return networkResponse;
          })
          .catch((error) => {
            console.warn('[SW] Failed to fetch and not in cache:', url, error);
            return new Response(null, {
              status: 404,
              statusText: 'Not Found'
            });
          });
      })
    )
  );
});


