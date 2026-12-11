// Pocket Scribe service worker.
// 1. Offline lock: while it is on, every request to another origin is refused.
// 2. Keeps the app shell on the device so it opens without a connection.
// 3. Adds security headers on hosts that cannot send them.

const VERSION = 'ps-shell-v1';
const STATE = 'ps-state';
const LOCAL = ['localhost', '127.0.0.1'].includes(self.location.hostname);

const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/store.js', 'js/crypto.js', 'js/settings.js', 'js/recorder.js', 'js/worklet.js',
  'js/audio-util.js', 'js/templates.js', 'js/crosscheck.js', 'js/outline.js', 'js/engines/index.js', 'js/engines/web-worker.js',
  'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-512.png',
];

// Large runtime files: saved in the background so the first screen is not held up.
const RUNTIME = [
  'vendor/transformers/transformers.min.js',
  'vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs', 'vendor/transformers/ort-wasm-simd-threaded.asyncify.wasm',
  'vendor/transformers/ort-wasm-simd-threaded.mjs', 'vendor/transformers/ort-wasm-simd-threaded.wasm',
];

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' https://huggingface.co https://*.huggingface.co https://*.hf.co; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let state = null; // { on, blocked }

async function loadState() {
  if (state) return state;
  const c = await caches.open(STATE);
  const r = await c.match('state');
  state = r ? await r.json() : { on: false, blocked: 0 };
  return state;
}

async function saveState() {
  const c = await caches.open(STATE);
  await c.put('state', new Response(JSON.stringify(state), { headers: { 'content-type': 'application/json' } }));
}

loadState().catch(() => {});

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('ps-shell-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
  caches.open(VERSION).then(async (c) => {
    for (const f of RUNTIME) if (!(await c.match(f))) await c.add(f).catch(() => {});
  });
});

self.addEventListener('message', (e) => {
  const port = e.ports[0];
  e.waitUntil((async () => {
    const s = await loadState();
    if (e.data?.type === 'netlock-set') {
      s.on = !!e.data.on;
      await saveState();
    }
    port?.postMessage({ on: s.on, blocked: s.blocked, version: VERSION });
  })());
});

function secure(resp) {
  if (!resp || resp.type === 'opaque' || resp.type === 'opaqueredirect' || resp.status === 0) return resp;
  const h = new Headers(resp.headers);
  if (!h.has('content-security-policy')) h.set('Content-Security-Policy', CSP);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('X-Content-Type-Options', 'nosniff');
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

async function sameOrigin(request) {
  const cache = await caches.open(VERSION);
  if (LOCAL) {
    // Development: always take the newest file, fall back to the saved copy.
    try {
      const fresh = await fetch(request);
      if (fresh.ok && request.method === 'GET') cache.put(request, fresh.clone());
      return secure(fresh);
    } catch {
      const hit = await cache.match(request, { ignoreSearch: true });
      return hit ? secure(hit) : Response.error();
    }
  }
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return secure(hit);
  const fresh = await fetch(request);
  if (fresh.ok && request.method === 'GET') cache.put(request, fresh.clone());
  return secure(fresh);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin) {
    e.respondWith(sameOrigin(e.request));
    return;
  }
  // With the lock known to be off, stay out of the way: large model downloads
  // go straight from the network to the page.
  if (state && !state.on) return;
  e.respondWith((async () => {
    const s = await loadState();
    if (!s.on) return fetch(e.request);
    s.blocked++;
    saveState();
    return new Response('Blocked by the Pocket Scribe offline lock', { status: 403, statusText: 'Offline lock' });
  })());
});
