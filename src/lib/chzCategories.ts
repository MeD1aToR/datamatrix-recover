/**
 * Названия товарных групп «Честного знака».
 *
 * В ответе проверки приходит только код группы (`category`: drugs, tobacco…),
 * а русское название лежит в конфиге приложения «Честного знака»
 * (`generalCategorySettings.categories[].shortName`). Этот конфиг отдаёт
 * сервис проверки: он берёт название сам и добавляет в ответ поля
 * `categoryName`/`categoryFullName`.
 *
 * Если сервис название не прислал, берём его из локального кэша: карта групп
 * меняется редко, поэтому храним её в localStorage на месяц.
 */

/** Название товарной группы. */
export interface ChzCategory {
  /** Короткое название: «Лекарства». */
  short: string;
  /** Полное название: «Пиво и слабоалкогольные напитки». */
  full: string;
}

/** Карта «код группы → название». */
export type ChzCategoryMap = Record<string, ChzCategory>;

/** Ключ в localStorage. */
const STORAGE_KEY = 'dm.chz.categories.v1';

/** Сколько живёт кэш: месяц — названия групп меняются редко. */
const CACHE_TTL_MS = 30 * 86_400_000;

/** Минимальный интерфейс хранилища; в браузере это localStorage. */
export interface ChzStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** localStorage, если он доступен (в приватном режиме может быть недоступен). */
export function browserStorage(): ChzStorage | null {
  try {
    const store = globalThis.localStorage;
    if (!store) return null;
    return {
      getItem: (key) => store.getItem(key),
      setItem: (key, value) => store.setItem(key, value),
    };
  } catch {
    return null;
  }
}

/** Кэш групп из хранилища; null — кэша нет, он битый или протух. */
export function readCachedCategories(
  storage: ChzStorage | null,
  now = Date.now(),
): ChzCategoryMap | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { updatedAt?: number; categories?: ChzCategoryMap };
    if (!parsed || typeof parsed.updatedAt !== 'number' || !parsed.categories) return null;
    if (now - parsed.updatedAt > CACHE_TTL_MS) return null;
    return parsed.categories;
  } catch {
    return null;
  }
}

/** Сохраняет карту групп в хранилище. Ошибки хранилища не ломают приложение. */
export function writeCachedCategories(
  storage: ChzStorage | null,
  categories: ChzCategoryMap,
  now = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ updatedAt: now, categories }));
  } catch {
    // Приватный режим или переполнение — просто работаем без кэша.
  }
}

/**
 * Забирает карту названий групп у сервиса проверки и кладёт её в кэш.
 *
 * Сначала берётся кэш; если его нет или он протух — запрос к сервису.
 * Любая ошибка не бросается наружу: приложение работает и без названий групп.
 */
export async function loadCategories(
  url: string,
  storage: ChzStorage | null = browserStorage(),
): Promise<ChzCategoryMap> {
  const cached = readCachedCategories(storage);
  if (cached) return cached;

  try {
    const resp = await fetch(`${url}?categories=1`, { headers: { Accept: 'application/json' } });
    if (!resp.ok) return {};
    const data = (await resp.json()) as { categories?: ChzCategoryMap };
    const categories = data?.categories;
    if (!categories || typeof categories !== 'object') return {};
    if (Object.keys(categories).length) writeCachedCategories(storage, categories);
    return categories;
  } catch {
    return {};
  }
}

/**
 * Название группы по её коду.
 *
 * Приоритет: название из ответа сервиса → кэш → сам код.
 */
export function categoryTitle(
  code: string | undefined,
  fromResponse?: string | null,
  cached?: ChzCategoryMap | null,
): string | undefined {
  if (fromResponse) return fromResponse;
  if (!code) return undefined;
  const hit = cached?.[code];
  return hit?.short || hit?.full || code;
}
