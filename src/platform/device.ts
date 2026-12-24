/**
 * Экран телефона и вибрация.
 *
 * На кассе телефон лежит рядом с терминалом: экран не должен гаснуть, пока идёт
 * отбитие, а человек должен понимать, что код засчитан, не глядя на экран.
 *
 * Ошибки не бросаются наружу: браузер может не знать этих API вовсе, и тогда
 * приложение работает как обычно — просто без блокировки экрана и без вибрации.
 */

/** Разрешение на то, чтобы экран не гас. */
export interface ScreenWakeLock {
  release(): Promise<void>;
}

/** Просит браузер не гасить экран. null — браузер не умеет или запретил. */
export async function requestScreenWakeLock(): Promise<ScreenWakeLock | null> {
  try {
    const nav = globalThis.navigator as Navigator & {
      wakeLock?: { request(type: 'screen'): Promise<ScreenWakeLock> };
    };
    if (!nav.wakeLock) return null;
    return await nav.wakeLock.request('screen');
  } catch {
    return null;
  }
}

/** Возвращает экрану право гаснуть. */
export function releaseScreenWakeLock(lock: ScreenWakeLock | null): void {
  try {
    void lock?.release();
  } catch {
    // Экран погаснет по таймауту — это не поломка.
  }
}

/** Короткая вибрация — подтверждение, что код засчитан. */
export function buzz(pattern: number | number[] = 25): void {
  try {
    const nav = globalThis.navigator as Navigator & {
      vibrate?: (p: number | number[]) => boolean;
    };
    nav.vibrate?.(pattern);
  } catch {
    // Вибрации нет — человек увидит, что позиция добавилась.
  }
}
