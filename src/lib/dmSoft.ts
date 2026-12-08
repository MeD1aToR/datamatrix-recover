/**
 * Мягкое чтение символа: не «тёмный/светлый», а вероятность.
 *
 * Обычная бинаризация теряет информацию: модуль, который «вроде тёмный»,
 * при пороге становится уверенным 0 или 1, и Reed-Solomon считает его
 * испорченным. Здесь у каждого модуля есть вероятность, а у каждого
 * кодового слова — уверенность; слова с низкой уверенностью стираются
 * первыми, и тогда на них остаётся меньше работы.
 *
 * Это даёт шанс вытянуть крипто-хвост: неизвестных слов (ключ подписи и
 * сама подпись) больше, чем контрольных слов ECC, поэтому часть подписи
 * должна быть прочитана уверенно — остальное Reed-Solomon достроит.
 *
 * Декодирование итеративное: сначала стираются самые подозрительные слова,
 * затем Reed-Solomon исправляет остальное. Если при этом решение перестало
 * соответствовать картинке (мягкая правдоподобность упала), слова, где
 * исправление выглядит сомнительным, стираются и декодирование повторяется.
 */

import { symbolWidth, wordModulesOf, type SymbolInfo } from './dm';
import { reedSolomonDecodeWithErasures } from './rs';

/** Вероятность, что модуль тёмный: 1 — точно тёмный, 0 — точно светлый. */
export type ModuleProbabilities = Float64Array;

/**
 * Локальные уровни яркости вокруг модуля: среднее по тёмным и по светлым
 * соседям в окне 5×5.
 *
 * Локальные уровни вместо общих: на залитом снимке общий контраст мал,
 * а рядом с чистым участком он нормальный — и без локальности модуль
 * на границе заливки читался бы как уверенный.
 * Если в окне нет обоих классов (полностью тёмная или полностью светлая
 * область — как вокруг размытого модуля), берёмся общие уровни: иначе
 * размытый модуль «сравнялся» бы с соседями и выглядел уверенным.
 */
function levelsAround(
  values: Float64Array,
  size: number,
  row: number,
  col: number,
  threshold: number,
  globalDark: number,
  globalLight: number,
): { dark: number; light: number } {
  const darks: number[] = [];
  const lights: number[] = [];
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const rr = row + dr;
      const cc = col + dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const value = values[rr * size + cc];
      if (value < threshold) darks.push(value);
      else lights.push(value);
    }
  }
  if (darks.length < 2 || lights.length < 2) return { dark: globalDark, light: globalLight };
  // Медиана, а не среднее: размытые соседи тянут среднее в середину,
  // и модуль рядом с ними выглядел бы уверенным.
  darks.sort((a, b) => a - b);
  lights.sort((a, b) => a - b);
  return {
    dark: darks[Math.floor(darks.length / 2)],
    light: lights[Math.floor(lights.length / 2)],
  };
}

/**
 * Вероятности по модулям сетки.
 *
 * Модуль оценивается между уровнями чернила и бумаги: чем ближе яркость
 * к середине, тем меньше уверенности. Локальный контраст вокруг модуля
 * уточняет оценку: в размытом месте даже тёмный модуль нельзя считать
 * уверенным — там вероятность стягивается к 0.5.
 */
export function moduleProbabilities(
  values: Float64Array,
  size: number,
  threshold: number,
): ModuleProbabilities {
  // Общие уровни чернила и бумаги — по всему символу.
  let darkSum = 0;
  let darkCount = 0;
  let lightSum = 0;
  let lightCount = 0;
  for (const value of values) {
    if (value < threshold) {
      darkSum += value;
      darkCount += 1;
    } else {
      lightSum += value;
      lightCount += 1;
    }
  }
  const globalDark = darkCount ? darkSum / darkCount : 0;
  const globalLight = lightCount ? lightSum / lightCount : 255;
  const span = Math.max(1, globalLight - globalDark);

  const probs = new Float64Array(size * size);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const value = values[row * size + col];
      // Насколько модуль тёмный по общим уровням.
      const base = (globalLight - value) / span;
      // Насколько вообще можно доверять картинке рядом: в смазанном
      // месте локальный контраст мал, и уверенность падает до 0.5.
      const local = levelsAround(values, size, row, col, threshold, globalDark, globalLight);
      const contrast = Math.max(0, Math.min(1, (local.light - local.dark) / span));
      probs[row * size + col] = Math.max(0, Math.min(1, 0.5 + (base - 0.5) * contrast));
    }
  }
  return probs;
}

/** Уверенность и направление одного кодового слова. */
export interface WordConfidence {
  /** Сколько битов в слове, скорее всего, прочитаны неверно (ожидание). */
  expectedErrors: number;
  /** Насколько уверенно слово прочитано: 0 — не уверены, 1 — уверены. */
  confidence: number;
  /** Кодовое слово по наиболее вероятным битам. */
  word: number;
}

/**
 * Уверенность каждого кодового слова символа.
 *
 * Ожидаемое число ошибок — сумма по битам вероятности ошибки (min(p, 1-p)).
 * Одно смазанное место делает слово подозрительным, но не делает его
 * бесполезным: такие слова стираются по порядку, от худших к лучшим.
 */
export function wordConfidences(
  si: SymbolInfo,
  probs: ModuleProbabilities,
  size: number,
): WordConfidence[] {
  const modules = wordModulesOf(si);
  const out: WordConfidence[] = [];
  for (let w = 0; w < modules.length; w += 1) {
    const group = modules[w];
    if (!group) break;
    let word = 0;
    let expectedErrors = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const [row, col] = group[bit];
      const p = probs[row * size + col];
      const value = p >= 0.5 ? 1 : 0;
      word = (word << 1) | value;
      expectedErrors += Math.min(p, 1 - p);
    }
    out.push({ expectedErrors, confidence: 1 - expectedErrors / 8, word });
  }
  return out;
}

/** Кодовые слова символа по вероятностям модулей. */
export function wordsFromProbabilities(
  si: SymbolInfo,
  probs: ModuleProbabilities,
  size: number,
): number[] {
  const modules = wordModulesOf(si);
  const out: number[] = [];
  for (let w = 0; w < modules.length; w += 1) {
    const group = modules[w];
    if (!group) break;
    let word = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const [row, col] = group[bit];
      word = (word << 1) | (probs[row * size + col] >= 0.5 ? 1 : 0);
    }
    out.push(word);
  }
  return out;
}

/**
 * Порядок стирания: сначала слова, в которых мы меньше всего уверены.
 *
 * Защищённые (заведомо верные) слова в список не попадают.
 */
export function erasureOrder(
  confidences: WordConfidence[],
  protectedWords: number[] = [],
): number[] {
  const protectedSet = new Set(protectedWords);
  return confidences
    .map((item, index) => ({ index, errors: item.expectedErrors }))
    .filter((item) => !protectedSet.has(item.index))
    .sort((a, b) => b.errors - a.errors)
    .map((item) => item.index);
}

/**
 * Мягкая правдоподобность потока кодовых слов: сумма лог-вероятностей битов.
 *
 * Чем выше, тем лучше поток согласуется со снимком. Это позволяет сравнивать
 * два разных решения Reed-Solomon и оставить то, которое ближе к картинке.
 */
export function likelihood(
  si: SymbolInfo,
  codewords: number[],
  probs: ModuleProbabilities,
  size: number,
): number {
  const modules = wordModulesOf(si);
  let sum = 0;
  for (let w = 0; w < modules.length && w < codewords.length; w += 1) {
    const group = modules[w];
    if (!group) break;
    for (let bit = 0; bit < 8; bit += 1) {
      const [row, col] = group[bit];
      const p = Math.max(1e-6, Math.min(1 - 1e-6, probs[row * size + col]));
      const value = (codewords[w] >> (7 - bit)) & 1;
      sum += value ? Math.log(p) : Math.log(1 - p);
    }
  }
  return sum;
}

/** Настройки мягкого декодирования. */
export interface SoftDecodeOptions {
  /** Слова, значение которых известно наверняка: их нельзя менять и стирать. */
  protectedWords?: number[];
  /** Максимум стёртых слов (по умолчанию — лимит ECC минус один). */
  maxErasures?: number;
  /** Сколько итераций уточнения (по умолчанию 3). */
  rounds?: number;
  /** Сколько кандидатов вернуть (по умолчанию 6). */
  limit?: number;
}

/** Вариант решения, полученный мягким декодированием. */
export interface SoftCandidate {
  /** Поток кодовых слов после исправления (данные + ECC). */
  codewords: number[];
  /** Данные символа. */
  data: number[];
  /** Сколько слов исправлено. */
  errors: number;
  /** Какие слова стёрли при декодировании. */
  erased: number[];
  /** Мягкая правдоподобность: больше — лучше. */
  likelihood: number;
}

/** Сколько слов стирать пробуем за раз. */
const ERASURE_PLANS = [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40];

/**
 * Декодирование с уточнением: Reed-Solomon исправляет слова, а если решение
 * перестало согласовываться со снимком, спорные слова стираются и попытка
 * повторяется.
 */
function decodeWithRefinement(
  si: SymbolInfo,
  received: number[],
  probs: ModuleProbabilities,
  size: number,
  erased: number[],
  protectedWords: number[],
  rounds: number,
): SoftCandidate | null {
  let current = [...erased];
  let fixed = reedSolomonDecodeWithErasures(received, si, current, protectedWords);
  if (!fixed) return null;

  for (let round = 0; round < rounds; round += 1) {
    // Слова, где Reed-Solomon поправил принятое значение: там картинка
    // говорит одно, а исправление — другое.
    const erasedSet = new Set(current);
    const next = [...current];
    for (let i = 0; i < fixed.codewords.length; i += 1) {
      if (erasedSet.has(i)) continue;
      if (fixed.codewords[i] === received[i]) continue;
      if (next.length >= si.rsBlockError - 1) break;
      next.push(i);
    }
    if (next.length === current.length) break;

    const refined = reedSolomonDecodeWithErasures(received, si, next, protectedWords);
    if (!refined) break;
    // Уточнение оправдано, только если решение стало ближе к снимку.
    if (likelihood(si, refined.codewords, probs, size) <= likelihood(si, fixed.codewords, probs, size)) {
      break;
    }
    current = next;
    fixed = refined;
  }

  return {
    codewords: fixed.codewords,
    data: fixed.codewords.slice(0, si.dataCapacity),
    errors: fixed.errors,
    erased: current,
    likelihood: likelihood(si, fixed.codewords, probs, size),
  };
}

/**
 * Мягкое декодирование символа.
 *
 * Перебираем число стёртых слов (от нуля к пределу), каждый раз стирая
 * наименее уверенные слова. Возвращаем варианты, отсортированные по
 * правдоподобности: решение, согласующееся со снимком, всегда первое.
 */
export function softDecode(
  si: SymbolInfo,
  received: number[],
  probs: ModuleProbabilities,
  size: number,
  options: SoftDecodeOptions = {},
): SoftCandidate[] {
  const protectedWords = options.protectedWords ?? [];
  const limit = Math.min(options.maxErasures ?? si.rsBlockError - 1, si.rsBlockError - 1);
  const rounds = options.rounds ?? 3;
  const confidences = wordConfidences(si, probs, size);
  const order = erasureOrder(confidences, protectedWords);

  const out: SoftCandidate[] = [];
  const seen = new Set<string>();
  for (const count of ERASURE_PLANS) {
    if (count > limit) continue;
    const erased = order.slice(0, count);
    const candidate = decodeWithRefinement(
      si,
      received,
      probs,
      size,
      erased,
      protectedWords,
      rounds,
    );
    if (!candidate) continue;
    const key = candidate.codewords.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }

  out.sort((a, b) => b.likelihood - a.likelihood);
  return out.slice(0, options.limit ?? 6);
}

/** Ширина символа в модулях — для проверок. */
export function sizeOf(si: SymbolInfo): number {
  return symbolWidth(si);
}
