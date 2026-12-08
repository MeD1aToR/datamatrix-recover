/**
 * Service worker приложения.
 *
 * Без него PWA, добавленный на «Домой» в iOS, остаётся на той версии,
 * которую закешировали при добавлении: браузер отдаёт старые файлы
 * из обычного HTTP-кэша и не знает, что на сервере есть новая сборка.
 *
 * Правила кэширования:
 * - навигация (index.html) — сначала сеть, при неудаче кэш: новая сборка
 *   попадает в приложение сразу, без «на шаг позади»;
 * - /assets/ — из кэша: имя файла содержит хеш содержимого и не меняется;
 * - /wasm/ и version.json — сначала сеть: имя постоянное, содержимое меняется;
 * - остальное — из кэша, с обновлением в фоне.
 */

const CACHE = 'dm-shell-v1';
const TIMEOUT = 4000;

/** Список файлов текущей сборки: берём из index.html. */
async function shellAssets() {
  const response = await fetch(new URL('index.html', self.registration.scope).href, {
    cache: 'no-cache',
  });
  const html = await response.text();
  const urls = [];
  const pattern = /(?:src|href)="([^"]+)"/g;
  let match = pattern.exec(html);
  while (match) {
    const url = match[1];
    if (url.includes('/assets/')) urls.push(new URL(url, self.registration.scope).href);
    match = pattern.exec(html);
  }
  return urls;
}

/** Кэширует оболочку приложения: index.html и файлы текущей сборки. */
async function precache() {
  const cache = await caches.open(CACHE);
  const indexUrl = new URL('index.html', self.registration.scope).href;
  const response = await fetch(indexUrl, { cache: 'no-cache' });
  await cache.put(indexUrl, response.clone());
  await cache.addAll(await shellAssets());
}

/** Убирает из кэша файлы прошлых сборок. */
async function prune() {
  const cache = await caches.open(CACHE);
  const keep = new Set(await shellAssets());
  for (const request of await cache.keys()) {
    const url = new URL(request.url);
    if (!keep.has(url.href) && !url.pathname.includes('/wasm/')) {
      await cache.delete(request);
    }
  }
}

self.addEventListener('install', (event) => {
  // Новый worker вступает в силу сразу — приложение обновляется без
  // ожидания, пока пользователь закроет все вкладки.
  self.skipWaiting();
  event.waitUntil(precache().catch(() => undefined));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
      await prune().catch(() => undefined);
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

/** Запрос с ограничением по времени: при медленной сети отдаём кэш. */
function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const timed = new Request(request, { signal: controller.signal });
    fetch(timed).then(
      (response) => {
        clearTimeout(timer);
        resolve(response);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Сначала сеть, при неудаче — кэш. */
async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetchWithTimeout(request, TIMEOUT);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

/** Из кэша; в кэше нет — в сеть. */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** Из кэша, но обновляем кэш в фоне. */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response.ok) void cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  const response = await network;
  if (response) return response;
  return new Response('', { status: 504, statusText: 'Offline' });
}

/** Что за файл: имя с хешем (неизменяемое) или постоянное имя. */
function strategyFor(request, url) {
  if (request.mode === 'navigate') return 'network';
  if (url.pathname.endsWith('/version.json')) return 'network';
  if (url.pathname.includes('/wasm/')) return 'network';
  if (url.pathname.includes('/assets/')) return 'cache';
  return 'stale';
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const strategy = strategyFor(request, url);
  if (strategy === 'network') {
    event.respondWith(networkFirst(request));
  } else if (strategy === 'cache') {
    event.respondWith(cacheFirst(request));
  } else {
    event.respondWith(staleWhileRevalidate(request));
  }
});
