/**
 * Хранилище инвентаризации: список позиций в localStorage.
 *
 * Список должен пережить перезагрузку страницы и закрытие вкладки: инвентаризация
 * идёт по складу, телефон могут выключить или телефон переключат на другое дело.
 *
 * Ошибки хранилища (приватный режим, переполнение) не ломают приложение:
 * список живёт в памяти, а в хранилище просто не попадает.
 */

import type { InventoryItem } from '../lib/inventory';

/** Ключ в localStorage. */
const STORAGE_KEY = 'dm.inventory.v1';

/** Минимальный интерфейс хранилища; в браузере это localStorage. */
export interface InventoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage, если он доступен (в приватном режиме может быть недоступен). */
export function browserInventoryStorage(): InventoryStorage | null {
  try {
    const store = globalThis.localStorage;
    if (!store) return null;
    return {
      getItem: (key) => store.getItem(key),
      setItem: (key, value) => store.setItem(key, value),
      removeItem: (key) => store.removeItem(key),
    };
  } catch {
    return null;
  }
}

/** Позиция выглядит как позиция: строки есть, счётчик — целое не меньше единицы. */
function isItem(value: unknown): value is InventoryItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<InventoryItem>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.text === 'string' &&
    item.text.length > 0 &&
    typeof item.gs1 === 'boolean' &&
    typeof item.count === 'number' &&
    Number.isFinite(item.count) &&
    item.count >= 1 &&
    typeof item.addedAt === 'number'
  );
}

/**
 * Читает список из хранилища.
 *
 * Битое или чужое содержимое игнорируется: список пустой, приложение работает.
 */
export function readInventory(storage: InventoryStorage | null): InventoryItem[] {
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { items?: unknown };
    if (!parsed || !Array.isArray(parsed.items)) return [];
    return parsed.items.filter(isItem);
  } catch {
    return [];
  }
}

/** Сохраняет список в хранилище. Ошибка хранилища не ломает приложение. */
export function writeInventory(storage: InventoryStorage | null, items: InventoryItem[]): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ updatedAt: Date.now(), items }));
  } catch {
    // Приватный режим или переполнение — работаем без хранилища.
  }
}

/** Убирает список из хранилища. */
export function clearInventory(storage: InventoryStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Хранилище недоступно — список всё равно очищен в памяти.
  }
}
