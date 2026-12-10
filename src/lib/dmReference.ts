/**
 * Эталонный символ: как код должен выглядеть.
 *
 * Зачем. При ручной починке человек смотрит на снимок и решает, какие модули
 * испорчены. Снимок один, и понять, «должен» модуль быть тёмным или светлым,
 * по нему нельзя: рядом нет второго источника. Эталон — это чистый символ,
 * собранный приложением из известной части кода: GTIN и серийный номер с
 * этикетки известны наверняка, значит, начало кода известно точно.
 *
 * Что в эталоне достоверно, а что нет:
 * - finder- и timing-полосы — всегда верны: это часть структуры символа;
 * - начало кода (GTIN и SN) — верно, если человек ввёл их правильно;
 * - хвост и контрольные слова — неверны по определению: подпись (91)/(92)
 *   приложению неизвестна, и всё, что после известной части, — заполнение.
 *
 * Поэтому неизвестная часть показывается отдельно: она нарисована блёклой
 * заливкой, и видно, где заканчивается достоверная часть.
 */

import { buildSymbol, bySize } from './dm';
import { knownModulesOf } from './dmRepair';
import { knownPrefixVariants, type RecoveryHints } from './dmRecover';

/** Эталонный символ. */
export interface ReferenceSymbol {
  /** Размер символа в модулях. */
  size: number;
  /** Матрица символа: 1 — тёмный модуль, 0 — светлый. */
  matrix: number[][];
  /** Сколько кодовых слов известно достоверно. */
  knownWords: number;
  /** Модули достоверной части: индексы `row * size + col`. */
  knownModules: number[];
}

/**
 * Собирает эталонный символ по известной части кода.
 *
 * null — эталон построить нельзя: подсказки не введены, либо известная часть
 * не помещается в символ такого размера (например, длинный серийный номер в
 * символе 22×22 не умещается).
 */
export function referenceSymbol(size: number, hints?: RecoveryHints): ReferenceSymbol | null {
  const si = bySize(size);
  const variants = knownPrefixVariants(hints ?? {});
  if (!variants.length) return null;
  // Варианты от длинных к коротким: сначала пробуем известную часть целиком,
  // а если она не помещается в символ — берём ту, что помещается.
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  const words = ordered.find((variant) => variant.length <= si.dataCapacity);
  if (!words) return null;
  const matrix = buildSymbol(words, si);
  return {
    size,
    matrix,
    knownWords: words.length,
    knownModules: knownModulesOf(size, words),
  };
}
