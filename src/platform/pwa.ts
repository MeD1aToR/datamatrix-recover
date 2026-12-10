/**
 * Service worker и обновление PWA.
 *
 * Без service worker приложение, добавленное на «Домой» в iOS, остаётся
 * на той версии, которую закешировали при добавлении. Service worker отдаёт
 * свежий index.html, а версия сборки сверяется с version.json: если сервер
 * новее — показываем предложение обновиться.
 */

import { APP_VERSION } from '../lib/version';

export interface ServiceWorkerOptions {
  /** Новая сборка доступна — её можно применить. */
  onReady: () => void;
}

/** Зарегистрирован ли service worker в этой браузерной сессии. */
export function serviceWorkerSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
}

/**
 * Сверяет версию загруженной сборки с серверной.
 * Если сервер отдаёт новую версию — обновление готово.
 */
export async function checkVersion(onNewer: () => void): Promise<void> {
  try {
    const response = await fetch(new URL('version.json', document.baseURI).href, {
      cache: 'no-cache',
    });
    if (!response.ok) return;
    const data = (await response.json()) as { version?: string };
    if (data.version && data.version !== APP_VERSION) onNewer();
  } catch {
    // Сети нет — обновление недоступно, работаем из кэша.
  }
}

/** Перезагрузка с обходом кэша: новая сборка должна прийти из сети. */
export function reloadForUpdate(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('v', APP_VERSION);
  window.location.replace(url.toString());
}

/**
 * Регистрирует service worker и следит за обновлениями.
 * В разработке не регистрируется: кэш только мешает.
 */
export function setupServiceWorker(options: ServiceWorkerOptions): void {
  if (!serviceWorkerSupported()) return;
  if (!import.meta.env.PROD) return;

  const swUrl = new URL('sw.js', document.baseURI).href;
  let announced = false;

  const announce = (): void => {
    if (announced) return;
    announced = true;
    options.onReady();
  };

  const watchWorker = (worker: ServiceWorker | null): void => {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && navigator.serviceWorker.controller) announce();
    });
  };

  void navigator.serviceWorker
    .register(swUrl)
    .then((registration) => {
      watchWorker(registration.installing);
      registration.addEventListener('updatefound', () => watchWorker(registration.installing));
      void registration.update();
    })
    .catch(() => undefined);

  // Возврат на вкладку — повод проверить, не вышло ли обновление.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    void checkVersion(announce);
  });
}
