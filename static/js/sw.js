// Service Worker: dos trabajos.
//   1. Cachear el "app shell" para que la app abra sin señal. Sin esto todo el diseño
//      offline (fotos en IndexedDB + Background Sync) era inútil: el repartidor sin
//      cobertura no podía ni cargar la página para tomar la foto.
//   2. Drenar la cola de IndexedDB cuando el navegador dispara 'sync'.
importScripts('/static/js/idb-queue.js', '/static/js/upload-core.js', '/static/js/no-entregado.js');

// IMPORTANTE: subir este número al cambiar app.css, index.html o los JS. Los estáticos
// se sirven desde caché primero y se refrescan en segundo plano, así que sin bump el
// repartidor sigue viendo la versión anterior hasta la siguiente apertura de la app.
const CACHE = 'entregas-shell-v15';

// Todo same-origin: si un recurso viniera de un CDN, install fallaría sin red y el
// SW nunca se activaría.
const SHELL = [
  '/',
  '/static/css/app.css',
  '/static/js/idb-queue.js',
  '/static/js/upload-core.js',
  '/static/js/no-entregado.js',
  '/static/js/compress.js',
  '/static/img/icon.svg',
  '/manifest.webmanifest',
];

// Nunca cachear: siempre tienen que ir a la red.
const NO_CACHE = ['/start_upload', '/get_order_info', '/api/', '/admin/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
    // Los jobs terminados guardan los blobs de las fotos; sin purga el
    // almacenamiento del teléfono crece hasta llenarse.
    try { await UploadQueue.purgeOldJobs(); } catch (e) { /* no es crítico */ }
  })());
});

// ---------- Caché ----------
function isShellRequest(url) {
  return SHELL.includes(url.pathname);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (NO_CACHE.some((p) => url.pathname.startsWith(p))) return;

  // Navegación: red primero (para que los cambios lleguen), caché como respaldo.
  // Solo se responde desde caché la raíz — servir la app de entregas cuando se pidió
  // /historial sería engañoso.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        if (url.pathname === '/' && fresh.ok) {
          const cache = await caches.open(CACHE);
          cache.put('/', fresh.clone());
        }
        return fresh;
      } catch (e) {
        const cached = await caches.match(url.pathname === '/' ? '/' : req);
        if (cached) return cached;
        throw e;
      }
    })());
    return;
  }

  // Estáticos del shell: caché primero (arranque instantáneo), refresco en segundo plano.
  if (isShellRequest(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req);
      if (cached) {
        fetch(req)
          .then((fresh) => { if (fresh.ok) cache.put(req, fresh); })
          .catch(() => {});
        return cached;
      }
      const fresh = await fetch(req);
      if (fresh.ok) cache.put(req, fresh.clone());
      return fresh;
    })());
  }
});

// ---------- Cola de subidas ----------
// La lógica vive en upload-core.js, compartida con la página. Aquí solo se usa como
// respaldo: la página sube al instante y el Service Worker reintenta lo que quedó
// pendiente (sin señal, app cerrada).
async function broadcast(jobId, status, extra) {
  const clientsList = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  clientsList.forEach((c) => c.postMessage({ type: 'job-status', job_id: jobId, status, ...extra }));
}

// Las dos colas van por separado: que falle una no frena a la otra.
async function drainQueue() {
  const res = await Promise.allSettled([UploadCore.drainQueue(broadcast), NoEntregado.enviarPendientes()]);
  const fallo = res.find((r) => r.status === 'rejected');
  if (fallo) throw fallo.reason;
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'upload-queue') {
    event.waitUntil(drainQueue());
  }
});

// Respaldo: si el navegador no soporta Background Sync, la página pide un intento inmediato.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'try-upload') {
    event.waitUntil(drainQueue().catch(() => {}));
  }
});
