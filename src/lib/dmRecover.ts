/**
 * Восстановление кода, который zxing-cpp прочитать не смог.
 *
 * zxing-cpp при ошибке контрольной суммы не отдаёт содержимое, но отдаёт
 * положение символа. По углам снимаем матрицу сами, исправляем ошибки
 * Reed-Solomon (rs.ts) и разбираем данные (dmDecode.ts).
 *
 * Сетка выбирается по известной структуре символа (finder и timing-паттерны):
 * это надёжнее L-шаблона, когда часть кода закрыта грязью.
 */

import {
  bySize,
  codewordsFromBitMatrix,
  dataHeight,
  dataWidth,
  PAD,
  padCodewords,
  symbolPosition,
  symbolHeight,
  symbolWidth,
  visitMatrix,
  wordModulesOf,
  type SymbolInfo,
} from './dm';
import { contentFailure, contentProblems, paddingProblem } from './dmContent';
import { recoverByContext } from './dmContext';
import { decodeHighLevel } from './dmDecode';
import { matrixFromNorm, DEFAULT_RADIUS, NORMALIZE_RADII, normalizeGrid } from './dmLocal';
import { base64Codewords, layoutVariants, paddingConsistent, paddingScore, tailWordCounts } from './dmLayout';
import { structureCells, structureCorrelation } from './dmScore';
import { encodeHighLevel } from './dmEncode';
import { encodeAscii } from './gs1';
import { luma, otsu, pointAt, project, sampleAt, type Frame, type Point, type SymbolCorners } from './pixels';
import { containsSimilar, snCandidates } from './ocrSimilar';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';
import { erasureOrder, moduleProbabilities, softDecode, wordConfidences } from './dmSoft';

export type { Frame, Point, SymbolCorners };
export { wordModulesOf };

/** Что пользователь ввёл вручную, чтобы помочь исправлению ошибок. */
export interface RecoveryHints {
  /** GTIN: 13 или 14 цифр. */
  gtin?: string;
  /** Серийный номер (CN). */
  sn?: string;
  /** Серия (номер партии) — обычно AI (10). */
  series?: string;
  /** Дата изготовления: 07-2025 или 250707. */
  dateMade?: string;
  /** Годен до: 07-2028 или 280707. */
  dateExp?: string;
}

export interface RecoveredCode {
  /** Текст кода; разделитель групп — символ GS (0x1D). */
  text: string;
  /** FNC1 в первой позиции — режим GS1. */
  gs1: boolean;
  /** Сколько кодовых слов исправлено. */
  errors: number;
  /** Размер символа в модулях. */
  size: number;
  /** Чем получено: обычное чтение, по стёртым словам, по подсказкам, мягкое чтение или по двум кадрам. */
  mode: 'decoded' | 'erasures' | 'hints' | 'structure' | 'soft' | 'pair';
  /**
   * Найдены ли в тексте введённые значения (GTIN и SN).
   *
   * `snExact` — совпал ли серийный номер буква в букву. Если нет, значит, он
   * совпал только по похожим символам («l» вместо «1»), и такой код стоит
   * сверить с этикеткой.
   */
  confirmed: { gtin: boolean; sn: boolean; snExact?: boolean };
}

/** Квадратные размеры символов Data Matrix ECC200. */
const SIZES = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40, 44, 48, 52];

/** Сдвиги сетки в модулях: углы символа могут указывать и на край модуля, и на его центр. */
const SHIFTS = [-0.5, -0.25, 0, 0.25, 0.5];

/** Сколько сдвигов оставляем для каждого размера. */
const SHIFTS_PER_SIZE = 3;

/** Сколько кандидатов пробуем на декодирование. */
export const MAX_CANDIDATES = 24;

/**
 * Порог связи со структурой символа: ниже — сетка не годится.
 *
 * Порог низкий: у сильно повреждённого символа связь со структурой слабая,
 * но правильная сетка всё равно лучше любой другой.
 */
const CANDIDATE_SCORE = 0.2;

/** Радиус окна усреднения для сетки n x n. */
export function windowRadius(corners: SymbolCorners, n: number): number {
  const side = Math.hypot(
    corners.topRight.x - corners.topLeft.x,
    corners.topRight.y - corners.topLeft.y,
  );
  return Math.max(1, Math.round((side / n) * 0.22));
}

/** Яркость одной ячейки сетки. */
function cellValue(
  frame: Frame,
  corners: SymbolCorners,
  n: number,
  row: number,
  col: number,
  du: number,
  dv: number,
  win: number,
): number {
  const [x, y] = pointAt(corners, (col + 0.5) / n + du / n, (row + 0.5) / n + dv / n);
  return sampleAt(frame, x, y, win);
}

/** Снимает яркость всех ячеек сетки n x n. */
export function sampleGrid(
  frame: Frame,
  corners: SymbolCorners,
  n: number,
  du: number,
  dv: number,
  win: number,
): Float64Array {
  const values = new Float64Array(n * n);
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      values[row * n + col] = cellValue(frame, corners, n, row, col, du, dv, win);
    }
  }
  return values;
}

/**
 * Насколько снятая сетка совпадает с известной структурой символа
 * (finder и timing-паттерны): -1..1.
 *
 * Метрика — корреляция Пирсона, а не доля совпадений с порогом: у сетки,
 * сдвинутой на пол-модуля, доля совпадений остаётся такой же, как у настоящей
 * (модули читаются по границам), и настоящая сетка выпадает из отбора.
 * Корреляция на сдвиг реагирует: у настоящей сетки связь полная.
 */
function structureScore(
  frame: Frame,
  corners: SymbolCorners,
  si: SymbolInfo,
  du: number,
  dv: number,
  win: number,
): number {
  const n = symbolWidth(si);
  return structureCorrelation(
    (row, col) => cellValue(frame, corners, n, row, col, du, dv, win),
    si,
  );
}

/** Слова ASCII-режима для цифр: пары 130+nn, непарный хвост — одиночный символ. */
export function digitWords(digits: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i + 1 < digits.length) {
    out.push(130 + Number(digits.slice(i, i + 2)));
    i += 2;
  }
  if (i < digits.length) out.push(digits.charCodeAt(i) - 0x1f);
  return out;
}

/**
 * Варианты кодовых слов для введённого GTIN: сам GTIN, GTIN с парой «01»
 * (AI 01), с FNC1 в начале или без него.
 */
function gtinVariants(gtin: string): number[][] {
  const digits = gtin.replace(/\D/g, '');
  if (digits.length < 8) return [];
  const body = digitWords(digits);
  const withAi = [131, ...body];
  return [body, withAi, [232, ...body], [232, ...withAi]];
}

/**
 * Проверяет, что введённые значения есть в восстановленном тексте.
 *
 * GTIN подтверждается точно: он состоит из цифр, и в коде он один.
 *
 * Серийный номер подтверждается мягко: в нём встречаются символы, которые
 * одинаково выглядят («l» и «1», «O» и «0»), и такая ошибка не видна глазом.
 * Если найденный в коде номер отличается от введённого только похожими
 * символами — это тот же номер, просто с опечаткой.
 */
function checkHints(
  text: string,
  hints?: RecoveryHints,
): { gtin: boolean; sn: boolean; snExact?: boolean } {
  const gtin = hints?.gtin ? hints.gtin.replace(/\D/g, '') : '';
  const sn = hints?.sn?.trim() ?? '';
  const exact = sn.length >= 2 ? text.includes(sn) : false;
  const soft = sn.length >= 2 && !exact ? containsSimilar(text, sn) : false;
  return {
    gtin: gtin.length >= 8 ? text.includes(gtin) : false,
    sn: exact || soft,
    snExact: exact || sn.length < 2,
  };
}

/** AI с фиксированной длиной значения: после них разделитель GS не нужен. */
const FIXED_LENGTH_AI = new Set(['00', '01', '02', '11', '13', '15', '17', '20', '30', '37']);

/** Вариант известной части кода: её текст и кодовые слова. */
interface PrefixVariant {
  /** Текст известной части — как он записан в коде. */
  text: string;
  /** Кодовые слова известной части. */
  codewords: number[];
}

/** Перестановки полей — порядок дополнительных полей в коде неизвестен. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

/**
 * Варианты кодовых слов известной части кода (по полям этикетки).
 * Различаются составом и порядком дополнительных полей.
 * Разделитель GS ставится после полей переменной длины — как в кодах «Честного знака».
 *
 * `typos` — подставлять ли варианты серийного номера с заменой на похожий
 * символ. Основной заход идёт без них: если номер введён верно, никакой
 * перебор не нужен, а лишние варианты стоят времени. Варианты с опечатками
 * проверяются вторым заходом — когда основной не сошёлся.
 */
function prefixVariants(hints: RecoveryHints, typos = false): PrefixVariant[] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints.sn?.trim() ?? '';
  if (gtin.length < 8) return [];

  const optional: { ai: string; value: string }[] = [];
  if (hints.series?.trim()) optional.push({ ai: '10', value: hints.series.trim() });
  // Даты с этикетки в код не подставляются: в коде их может не быть, а день
  // на этикетке всё равно неизвестен. Даты — только сверка (см. gs1Check).

  const variants: PrefixVariant[] = [];
  const seen = new Set<string>();
  /**
   * Наборы известной части.
   *
   * Серийный номер пробуется и как введён, и с заменой на похожий символ:
   * опечатка в «l» вместо «1» иначе не даст приложению восстановить код.
   */
  const snList = sn.length < 2 ? [''] : typos ? snCandidates(sn, 8).slice(1) : [sn];
  for (const snValue of snList) {
    const required: { ai: string; value: string }[] = [{ ai: '01', value: gtin }];
    if (snValue) required.push({ ai: '21', value: snValue });
    // Подмножества дополнительных полей: не все поля есть в каждом коде.
    for (let mask = 0; mask < 1 << optional.length; mask += 1) {
      const chosen = optional.filter((_, i) => mask & (1 << i));
      for (const order of permutations(chosen)) {
        const list = [...required, ...order];
        let text = '';
        let previousVariable = false;
        for (const part of list) {
          if (previousVariable) text += '\x1d';
          text += part.ai + part.value;
          previousVariable = !FIXED_LENGTH_AI.has(part.ai);
        }
        if (seen.has(text)) continue;
        seen.add(text);
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
        const encoded = encodeHighLevel(bytes, { gs1: true, mode: 'ascii', separator: 'gs' });
        variants.push({ text, codewords: encoded.codewords });
      }
    }
  }
  // Сначала варианты с большим числом полей: чем длиннее известная часть,
  // тем короче неизвестный хвост — тем меньше слов нужно стереть.
  variants.sort((a, b) => b.codewords.length - a.codewords.length);
  return variants;
}

/** Слово заполнения randomize253 по ISO 16022 (позиция — с единицы). */
function randomize253Word(index: number): number {
  const pseudoRandom = ((149 * (index + 1)) % 253) + 1;
  const temp = PAD + pseudoRandom;
  return temp <= 254 ? temp : temp - 254;
}

/**
 * Где начинается заполнение символа: ищем PAD (129) и следующие за ним слова
 * randomize253. Самое длинное совпадение — вероятное начало заполнения.
 */
function findPaddingStart(codewords: number[], from: number, capacity: number): number {
  let best = -1;
  let bestRun = 0;
  for (let i = from; i < capacity; i += 1) {
    if (codewords[i] !== PAD) continue;
    let run = 1;
    while (i + run < capacity && codewords[i + run] === randomize253Word(i + run)) run += 1;
    if (run > bestRun) {
      bestRun = run;
      best = i;
    }
  }
  return bestRun >= 2 ? best : -1;
}

/** Где в принятом потоке начинается известная часть и насколько она совпала. */
function matchPrefix(
  codewords: number[],
  prefix: number[],
): { position: number; ratio: number } {
  let best = { position: 0, ratio: 0 };
  for (let p = 0; p + prefix.length <= codewords.length; p += 1) {
    let same = 0;
    for (let i = 0; i < prefix.length; i += 1) {
      if (codewords[p + i] === prefix[i]) same += 1;
    }
    const ratio = same / prefix.length;
    if (ratio > best.ratio) best = { position: p, ratio };
  }
  return best;
}

/**
 * Частичное восстановление не выдаётся: без криптографической подписи
 * (92)/(93) содержимое бесполезно. Вместо кода возвращаем честное объяснение
 * (см. contentFailure в dmContent.ts).
 */

/** Вариант сетки: размер, сдвиг и качество совпадения со структурой. */
export interface GridCandidate {
  size: number;
  du: number;
  dv: number;
  score: number;
}

/**
 * Собирает варианты сетки: по каждому размеру лучшие сдвиги.
 *
 * sizes — какие размеры символа проверять. Когда размер уже известен (символ
 * найден детектором), перебор всех остальных пуст: он в разы дороже и
 * результата не даёт.
 */
export function collectCandidates(
  frame: Frame,
  corners: SymbolCorners,
  sizes: number[] = SIZES,
): GridCandidate[] {
  const candidates: GridCandidate[] = [];
  for (const size of sizes) {
    const si = bySize(size);
    const win = windowRadius(corners, size);
    const found: GridCandidate[] = [];
    for (const du of SHIFTS) {
      for (const dv of SHIFTS) {
        const score = structureScore(frame, corners, si, du, dv, win);
        // Порог низкий: у сильно повреждённого символа структура читается
        // плохо, но правильная сетка всё равно даёт больше совпадений,
        // чем любая другая. Отсекаем совсем hopeless-варианты.
        if (score > CANDIDATE_SCORE) found.push({ size, du, dv, score });
      }
    }
    // Нулевой сдвиг — самая естественная гипотеза: углы детектора указывают
    // на край символа, и модули лежат ровно в этих границах. На размытом
    // снимке связь со структурой слабее, поэтому нулевой сдвиг берётся
    // всегда, а не только когда он обошёл другие по оценке.
    if (!found.some((candidate) => candidate.du === 0 && candidate.dv === 0)) {
      found.push({
        size,
        du: 0,
        dv: 0,
        score: structureScore(frame, corners, si, 0, 0, win),
      });
    }
    found.sort((a, b) => b.score - a.score);
    candidates.push(...found.slice(0, SHIFTS_PER_SIZE));
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Лучшие сетки по размеру символа: по две на каждый размер.
 *
 * Глобальный отбор по оценке структуры обманчив: у сильно повреждённого
 * символа лучше выглядит маленький размер (меньше ячеек — больше «тёмного»),
 * а настоящий размер уходит в хвост списка. Поэтому для дорогих стадий
 * восстановления берём лучшие сетки каждого размера, а не общий топ.
 */
export function topPerSize(candidates: GridCandidate[], perSize = 2, limit = 12): GridCandidate[] {
  const groups = new Map<number, GridCandidate[]>();
  for (const candidate of candidates) {
    const list = groups.get(candidate.size) ?? [];
    list.push(candidate);
    groups.set(candidate.size, list);
  }
  const out: GridCandidate[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => b.score - a.score);
    out.push(...list.slice(0, perSize));
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

/**
 * Отбор сеток, при котором каждый размер символа представлен.
 *
 * Настоящий размер символа заранее неизвестен, а общий отбор по оценке
 * структуры выкидывает его в хвост: у сильно повреждённого снимка маленькие
 * размеры выглядят лучше, и на настоящий размер кандидатов не остаётся.
 * Поэтому сначала берётся лучшая сетка каждого размера, а остальные места
 * достаются гипотезам по общей оценке.
 */
export function spreadPerSize(candidates: GridCandidate[], limit: number): GridCandidate[] {
  const groups = new Map<number, GridCandidate[]>();
  for (const candidate of candidates) {
    const list = groups.get(candidate.size) ?? [];
    list.push(candidate);
    groups.set(candidate.size, list);
  }
  const key = (candidate: GridCandidate): string =>
    `${candidate.size}:${candidate.du}:${candidate.dv}`;
  const out: GridCandidate[] = [];
  const taken = new Set<string>();
  for (const list of groups.values()) {
    list.sort((a, b) => b.score - a.score);
    const best = list[0];
    out.push(best);
    taken.add(key(best));
  }
  const rest = candidates
    .filter((candidate) => !taken.has(key(candidate)))
    .sort((a, b) => b.score - a.score);
  for (const candidate of rest) {
    if (out.length >= limit) break;
    out.push(candidate);
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

/** Матрица 0/1 по яркостям ячеек. */
export function matrixFromValues(
  values: Float64Array,
  size: number,
  radius: number = DEFAULT_RADIUS,
): number[][] {
  // Локальные уровни бумаги и чернил: на снимке с перепадом освещения
  // общий порог делит символ пополам, и код не читается вовсе.
  const norm = normalizeGrid(values, size, radius);
  const threshold = otsu(values);
  const matrix: number[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < size; col += 1) {
      const p = norm[row * size + col];
      // Ровно на середине решение неоднозначно — берём общий порог.
      line.push(p > 0.5 ? 1 : p < 0.5 ? 0 : values[row * size + col] < threshold ? 1 : 0);
    }
    matrix.push(line);
  }
  return matrix;
}

/**
 * Известные биты кода — по самому полному варианту состава.
 *
 * Варианты различаются составом (GTIN, серийный номер, серия). Берётся самый
 * полный: короткий вариант при одинаковой доле совпадений выглядит не хуже,
 * а знает меньше, и по нему сетка доводится хуже.
 */
function knownBits(
  size: number,
  hints?: RecoveryHints,
): { row: number; col: number; bit: number }[] {
  if (!hints?.gtin) return [];
  const modules = wordModulesOf(bySize(size));
  let best: { row: number; col: number; bit: number }[] = [];
  for (const prefix of knownPrefixVariants(hints)) {
    const known: { row: number; col: number; bit: number }[] = [];
    for (let w = 0; w < prefix.length; w += 1) {
      const group = modules[w];
      if (!group) break;
      for (let bit = 0; bit < 8; bit += 1) {
        const [row, col] = group[bit];
        known.push({ row, col, bit: (prefix[w] >> (7 - bit)) & 1 });
      }
    }
    if (known.length > best.length) best = known;
  }
  return best.length >= 32 ? best : [];
}

/**
 * Корреляция Пирсона между отсчётами и ожидаемыми битами: -1..1.
 *
 * Доля совпавших бит после порога не годится: сдвиг сетки на пол-модуля
 * почти не меняет её, и доводка геометрии останавливается не там. Корреляция
 * к такому сдвигу чувствительна и не зависит от яркости снимка.
 */
function correlation(values: ArrayLike<number>, bits: ArrayLike<number>): number {
  const n = values.length;
  if (n < 4) return 0;
  let sumV = 0;
  let sumB = 0;
  for (let i = 0; i < n; i += 1) {
    sumV += values[i];
    sumB += bits[i];
  }
  const meanV = sumV / n;
  const meanB = sumB / n;
  let cov = 0;
  let varV = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    const dv = values[i] - meanV;
    const db = bits[i] - meanB;
    cov += dv * db;
    varV += dv * dv;
    varB += db * db;
  }
  if (!varV || !varB) return 0;
  return cov / Math.sqrt(varV * varB);
}

/** Прочитанная сетка символа: значения, матрица и качество чтения. */
export interface GridReading {
  /** Яркости модулей. */
  values: Float64Array;
  /** Матрица 0/1. */
  matrix: number[][];
  /** Радиус окна локальных уровней, в модулях. */
  radius: number;
  /** Сдвиг сетки по горизонтали, в модулях. */
  du: number;
  /** Сдвиг сетки по вертикали, в модулях. */
  dv: number;
  /** Доля неверных битов в известной части кода; null — подсказок нет. */
  errorRate: number | null;
}

/**
 * Сдвиг сетки, при котором известная часть кода читается лучше всего.
 *
 * Меряем связь отсчётов с ожидаемыми битами (корреляция): она не зависит ни от
 * яркости снимка, ни от перепада освещения и чувствительна к сдвигу на долю
 * модуля — в отличие от доли совпавших бит, которая к такому сдвигу почти
 * нечувствительна.
 *
 * Без известной части кода сдвиг не подобрать: возвращается нулевой.
 */
export function calibratePhase(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): { du: number; dv: number } {
  const known = knownBits(size, hints);
  if (!known.length) return { du: 0, dv: 0 };
  const win = windowRadius(corners, size);
  const score = (u: number, v: number): number => {
    const values = new Float64Array(known.length);
    const expected = new Float64Array(known.length);
    for (let i = 0; i < known.length; i += 1) {
      const bit = known[i];
      const [x, y] = pointAt(
        corners,
        (bit.col + 0.5) / size + u / size,
        (bit.row + 0.5) / size + v / size,
      );
      values[i] = sampleAt(frame, x, y, win);
      // Яркость: чем темнее, тем меньше значение. «Модуль должен быть тёмным» —
      // это ожидаемое значение 0.
      expected[i] = 1 - bit.bit;
    }
    return correlation(values, expected);
  };
  let du = 0;
  let dv = 0;
  let best = score(0, 0);
  for (const step of [0.25, 0.1, 0.05]) {
    let moved = true;
    let guard = 0;
    while (moved && guard < 12) {
      moved = false;
      guard += 1;
      for (const [u, v] of [
        [step, 0],
        [-step, 0],
        [0, step],
        [0, -step],
      ]) {
        const value = score(du + u, dv + v);
        if (value > best + 1e-9) {
          best = value;
          du += u;
          dv += v;
          moved = true;
        }
      }
    }
  }
  return { du, dv };
}

/**
 * Вариант чтения сетки: ширина окна локальных уровней и матрица.
 *
 * Окно не должно быть шире размытия снимка: в широком окне соседние модули
 * попадают в оценку «бумаги» и «чернил», и уровни сближаются. На сильно
 * размытом фото узкое окно (1–2 модуля) читает символ втрое точнее широкого.
 */
export interface RadiusReading {
  /** Радиус окна локальных уровней, в модулях. */
  radius: number;
  /** Матрица 0/1. */
  matrix: number[][];
  /** Доля неверных битов в известной части кода; null — подсказок нет. */
  errorRate: number | null;
  /** Связь матрицы со структурой символа: -1..1. */
  structure: number;
}

/**
 * Все варианты чтения сетки: по ширине окна локальных уровней.
 *
 * Ширина окна — не «лучшая по умолчанию», а гипотеза: на чистом снимке
 * подходит любая, на размытом — узкая, и заранее неизвестно какой именно
 * снимок попался. Поэтому варианты перебираются, а решение принимает
 * Reed-Solomon: он и отличает настоящую сетку от мусора.
 *
 * Порядок: сначала по известной части кода (если она есть), иначе — по
 * связи со структурой символа.
 */
export function readingsForValues(
  values: Float64Array,
  size: number,
  hints?: RecoveryHints,
): RadiusReading[] {
  const si = bySize(size);
  const known = knownBits(size, hints);
  const structure = structureCells(si);
  const out: RadiusReading[] = [];
  for (const radius of NORMALIZE_RADII) {
    const norm = normalizeGrid(values, size, radius);
    const matrix = matrixFromNorm(norm, size);
    let errorRate: number | null = null;
    let score = 0;
    if (known.length) {
      let wrong = 0;
      for (const bit of known) {
        const got = matrix[bit.row][bit.col] === 1 ? 1 : 0;
        if (got !== bit.bit) wrong += 1;
      }
      errorRate = wrong / known.length;
      score = -errorRate;
    } else {
      const cellValues = new Float64Array(structure.length);
      const expected = new Float64Array(structure.length);
      for (let i = 0; i < structure.length; i += 1) {
        const cell = structure[i];
        cellValues[i] = norm[cell.row * size + cell.col];
        expected[i] = cell.dark ? 0 : 1;
      }
      score = correlation(cellValues, expected);
    }
    out.push({ radius, matrix, errorRate, structure: score });
  }
  out.sort((a, b) => {
    if (a.errorRate !== null && b.errorRate !== null && a.errorRate !== b.errorRate) {
      return a.errorRate - b.errorRate;
    }
    return b.structure - a.structure;
  });
  return out;
}

/**
 * Размеры символа, при которых код читается.
 *
 * Структурная проверка (finder и timing-паттерны) на размытом или перерисованном
 * снимке врёт: чем мельче сетка, тем больше «совпадений», и лучше всего
 * выглядит неверный размер. Надёжный признак один — по правильному размеру
 * код читается: Reed-Solomon сходится, содержимое разбирается, замечаний нет.
 *
 * Размер — свойство кода, а не картинки: у разных кадров одного символа он
 * одинаков. Поэтому размер, подтверждённый читаемым кадром, годится и для
 * размытого.
 */
export function readableSizes(
  frame: Frame,
  corners: SymbolCorners,
  sizes: number[],
  hints?: RecoveryHints,
): number[] {
  const out: number[] = [];
  for (const size of sizes) {
    let si: SymbolInfo;
    try {
      si = bySize(size);
    } catch {
      continue;
    }
    const values = sampleGrid(frame, corners, size, 0, 0, windowRadius(corners, size));
    const best = readingsForValues(values, size, hints)[0];
    if (!best) continue;
    const words = codewordsFromBitMatrix(best.matrix, si);
    const fixed = reedSolomonDecode(words, si);
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    if (!decoded) continue;
    if (contentProblems(decoded.text, hints, si.dataCapacity).length) continue;
    out.push(size);
  }
  return out;
}

/**
 * Матрица символа по снятым значениям: подбирается ширина окна локальных
 * уровней.
 *
 * На снимке с перепадом освещения общее деление на чёрное и белое делит символ
 * пополам не по модулям. Поэтому уровни бумаги и чернил ищутся локально, окно
 * берётся узким (не шире размытия снимка).
 *
 * Радиус выбирается по известной части кода, а без неё — по структуре символа.
 * Возвращается также доля неверных битов в известной части: по ней видно,
 * читаем ли снимок вообще, — это и есть честная диагностика размытия.
 */
export function matrixForValues(
  values: Float64Array,
  size: number,
  hints?: RecoveryHints,
): { matrix: number[][]; radius: number; errorRate: number | null } {
  const best = readingsForValues(values, size, hints)[0];
  return {
    matrix: best?.matrix ?? matrixFromValues(values, size),
    radius: best?.radius ?? DEFAULT_RADIUS,
    errorRate: best?.errorRate ?? null,
  };
}

/**
 * Читает сетку символа: сдвиг сетки и ширина окна локальных уровней.
 *
 * Сдвиг подбирается по той части кода, которую мы знаем наверняка (см.
 * calibratePhase), окно — по той же части (см. matrixForValues).
 */
export function readGrid(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
  du = 0,
  dv = 0,
): GridReading {
  const values = sampleGrid(frame, corners, size, du, dv, windowRadius(corners, size));
  const picked = matrixForValues(values, size, hints);
  return {
    values,
    matrix: picked.matrix,
    radius: picked.radius,
    du,
    dv,
    errorRate: picked.errorRate,
  };
}

/** Снимает матрицу по указанной сетке (для отладки и показа в интерфейсе). */
export function readMatrix(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  du = 0,
  dv = 0,
): number[][] {
  const win = windowRadius(corners, size);
  const values = sampleGrid(frame, corners, size, du, dv, win);
  return matrixFromValues(values, size);
}

/** Матрица -> текст: кодовые слова, исправление ошибок, разбор данных. */
export function decodeMatrix(
  matrix: number[][],
  size: number,
): { text: string; gs1: boolean; errors: number; words: number; data: number[] } | null {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const fixed = reedSolomonDecode(codewords, si);
  if (!fixed) return null;
  const data = fixed.codewords.slice(0, si.dataCapacity);
  const decoded = decodeHighLevel(data);
  if (!decoded) return null;
  return {
    text: decoded.text,
    gs1: decoded.gs1,
    errors: fixed.errors,
    words: decoded.words,
    data,
  };
}

/**
 * Кодовые слова известной части кода — по ним калибруется сетка.
 * Варианты отличаются составом и порядком полей: код на фото может
 * содержать (10) до или после (21).
 */
export function knownPrefixVariants(hints: RecoveryHints): number[][] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  if (gtin.length < 8) return [];
  const sn = hints.sn?.trim() ?? '';
  const series = hints.series?.trim() ?? '';
  // Серийный номер с опечаткой в похожем символе («l» вместо «1») не
  // совпадёт с кодом буква в букву, а сетка по нему не откалибруется. Поэтому
  // берём и такие варианты — их немного, а выигрыш в случае опечатки
  // большой.
  const snList = sn.length >= 2 ? snCandidates(sn, 4) : [''];
  const texts: string[] = [`01${gtin}`];
  for (const variant of snList) texts.push(`01${gtin}21${variant}`);
  if (series) texts.push(`01${gtin}10${series}`);
  if (series) {
    for (const variant of snList) texts.push(`01${gtin}10${series}21${variant}`);
  }
  const out: number[][] = [];
  for (const text of texts) {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    out.push(encodeAscii(bytes, { fnc1First: true }));
  }
  return out;
}

/**
 * Подбирает сдвиг сетки по известным битам кода: та часть, которую мы знаем
 * наверняка (GTIN и серийный номер), должна читаться верно.
 * Возвращает null, если ни один вариант не похож на правду.
 */
export function calibrateByKnown(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints: RecoveryHints,
): { du: number; dv: number } | null {
  const si = bySize(size);
  const modules = wordModulesOf(si);
  const win = windowRadius(corners, size);
  const structure = structureCells(si);

  // Известные биты по каждому варианту состава кода.
  const variants: { row: number; col: number; bit: number }[][] = [];
  for (const prefix of knownPrefixVariants(hints)) {
    const known: { row: number; col: number; bit: number }[] = [];
    for (let w = 0; w < prefix.length; w += 1) {
      const group = modules[w];
      if (!group) break;
      for (let bit = 0; bit < 8; bit += 1) {
        const [row, col] = group[bit];
        known.push({ row, col, bit: (prefix[w] >> (7 - bit)) & 1 });
      }
    }
    if (known.length >= 32) variants.push(known);
  }
  if (!variants.length) return null;
  const knownBits = variants.reduce((sum, v) => sum + v.length, 0);

  // Порог — по структурным модулям: они известны и разбросаны по периметру.
  // Он не зависит от сдвига, поэтому считается один раз.
  let darkSum = 0;
  let darkCount = 0;
  let lightSum = 0;
  let lightCount = 0;
  for (const cell of structure) {
    const value = cellValue(frame, corners, size, cell.row, cell.col, 0, 0, win);
    if (cell.dark) {
      darkSum += value;
      darkCount += 1;
    } else {
      lightSum += value;
      lightCount += 1;
    }
  }
  if (!darkCount || !lightCount) return null;
  const threshold = (darkSum / darkCount + lightSum / lightCount) / 2;

  let best: { du: number; dv: number; bad: number } | null = null;
  // Диапазон шире, чем у обычных сдвигов: углы детектора могут указывать
  // на соседний модуль, и тогда нужный сдвиг выходит за половину модуля.
  for (let du = -0.75; du <= 0.7501; du += 0.05) {
    for (let dv = -0.75; dv <= 0.7501; dv += 0.05) {
      // Несовпадения считаем по всем вариантам сразу: длинный префикс
      // (GTIN и серийный номер) весит больше короткого, иначе калибровка
      // цепляется за случайное совпадение в одном поле и берёт не ту сетку.
      let bad = 0;
      for (const known of variants) {
        for (const k of known) {
          const value = cellValue(frame, corners, size, k.row, k.col, du, dv, win);
          if ((value < threshold ? 1 : 0) !== k.bit) bad += 1;
        }
      }
      if (!best || bad < best.bad) best = { du, dv, bad };
    }
  }

  // Если известные биты не сходятся — значит, гипотеза о составе кода неверна,
  // и сдвиг по ним только навредит.
  if (!best || best.bad > knownBits * 0.25) return null;
  return { du: best.du, dv: best.dv };
}

/**
 * Символы, которые не могут быть в ASCII-режиме: в мусоре они встречаются
 * чаще всего, поэтому такие слова первыми идут в стёртые.
 */
function isJunkByte(value: number): boolean {
  if (value === 0 || value === 128) return true;
  if (value >= 230 && value <= 237) return true;
  if (value >= 242 && value <= 253) return true;
  return value === 255;
}

/**
 * Оценивает кодовые слова: чем больше признаков повреждения, тем выше оценка.
 * Учитываем мусорные байты, размытые модули и выбросы яркости (грязь, блик).
 */
function suspectWords(
  codewords: number[],
  si: SymbolInfo,
  values: Float64Array,
  size: number,
): number[] {
  const modules = wordModulesOf(si);

  // Уровни тёмного и светлого — по всем ячейкам сетки.
  const threshold = otsu(values);
  let darkSum = 0;
  let darkCount = 0;
  let lightSum = 0;
  let lightCount = 0;
  for (const v of values) {
    if (v < threshold) {
      darkSum += v;
      darkCount += 1;
    } else {
      lightSum += v;
      lightCount += 1;
    }
  }
  const darkLevel = darkCount ? darkSum / darkCount : 0;
  const lightLevel = lightCount ? lightSum / lightCount : 255;
  const span = Math.max(1, lightLevel - darkLevel);

  const scored: { index: number; score: number }[] = [];
  for (let w = 0; w < codewords.length; w += 1) {
    const group = modules[w];
    if (!group) continue;
    let score = 0;
    if (isJunkByte(codewords[w])) score += 4;
    for (const [row, col] of group) {
      const value = values[row * size + col];
      const distance = Math.abs(value - threshold);
      if (distance < span * 0.18) score += 1; // модуль на границе — смазано
      else if (value > lightLevel + span * 0.35 || value < darkLevel - span * 0.35) score += 1;
    }
    scored.push({ index: w, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.index);
}

/** Насколько сетка по углам совпадает с известной структурой символа (0..1). */
export function gridScore(frame: Frame, corners: SymbolCorners, size: number): number {
  const si = bySize(size);
  const win = windowRadius(corners, size);
  let best = 0;
  for (const du of SHIFTS) {
    for (const dv of SHIFTS) {
      const score = structureScore(frame, corners, si, du, dv, win);
      if (score > best) best = score;
    }
  }
  return best;
}

/** Подробности по одному варианту сетки — для отладки. */
export interface ProbeResult {
  size: number;
  du: number;
  dv: number;
  /** Доля совпадения со структурой символа. */
  score: number;
  /** Сколько слов исправил Reed-Solomon (null — не справился). */
  errors: number | null;
  /** Текст, если разбор данных удался. */
  text: string | null;
}

/**
 * Отладочная проверка: что за варианты сетки находятся по углам и что с ними выходит.
 */
export function probeSymbol(frame: Frame, corners: SymbolCorners, limit = 8): ProbeResult[] {
  const out: ProbeResult[] = [];
  for (const candidate of collectCandidates(frame, corners).slice(0, limit)) {
    const matrix = readMatrix(frame, corners, candidate.size, candidate.du, candidate.dv);
    const decoded = decodeMatrix(matrix, candidate.size);
    out.push({
      size: candidate.size,
      du: candidate.du,
      dv: candidate.dv,
      score: candidate.score,
      errors: decoded ? decoded.errors : null,
      text: decoded ? decoded.text : null,
    });
  }
  return out;
}

/**
 * Структурное восстановление: известная часть кода подставляется как достоверная,
 * неизвестный хвост (91)/(92) помечается стёртым, и Reed-Solomon вычисляет хвост
 * точно — без знания криптоалгоритма.
 *
 * Длина хвоста неизвестна, но заполнение после него детерминировано (PAD + randomize253),
 * поэтому длину можно перебрать: верная даёт согласованное решение ECC.
 */
function recoverByStructure(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  // Сначала серийный номер как введён: если он верный, никакой перебор не
  // нужен, и время не тратится впустую. Если не сошлось — проверяются
  // варианты с опечатками («l» вместо «1» и подобное): опечатка в номере не
  // должна оставлять код невосстановимым.
  for (const typos of [false, true]) {
    for (const variant of prefixVariants(hints, typos)) {
      const outcome = recoverByStructureVariant(variant, codewords, si, size, hints);
      if (outcome.code) return outcome;
      if (outcome.problems.length && !problems.length) problems.push(...outcome.problems);
    }
  }
  return { code: null, problems };
}

/**
 * Структурное восстановление по одному варианту известной части кода.
 *
 * Длина неизвестного хвоста перебирается, и для каждой длины Reed-Solomon
 * считает хвост заново — это самая дорогая часть восстановления, поэтому
 * вариантов известной части должно быть немного.
 */
function recoverByStructureVariant(
  variant: PrefixVariant,
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  const match = matchPrefix(codewords, variant.codewords);
  if (match.ratio < 0.4) return { code: null, problems };
  const start = match.position + variant.codewords.length;
  const known = variant.codewords.map((_, i) => match.position + i);
  const maxLength = Math.min(si.rsBlockError, si.dataCapacity - start);
  if (maxLength < 1) return { code: null, problems };

  // Длины хвоста: сначала самая вероятная (по началу заполнения), потом остальные.
  const lengths: number[] = [];
  const padding = findPaddingStart(codewords, start, si.dataCapacity);
  if (padding > start) lengths.push(padding - start);
  for (let length = 1; length <= maxLength; length += 1) {
    if (length === padding - start) continue;
    lengths.push(length);
  }

  for (const length of lengths) {
    if (length > maxLength) continue;
    const tailStart = start + length;

    const patched = [...codewords];
    for (let i = 0; i < variant.codewords.length; i += 1) {
      patched[match.position + i] = variant.codewords[i];
    }
    // Заполнение после хвоста: PAD в первой свободной позиции, дальше randomize253.
    const filler = padCodewords(new Array(tailStart).fill(0), si.dataCapacity);
    for (let i = tailStart; i < si.dataCapacity; i += 1) patched[i] = filler[i];

    const erased: number[] = [];
    for (let k = 0; k < length; k += 1) erased.push(start + k);

    // Защищаем от правок и известную часть, и заполнение: и то, и другое
    // известно точно, а иначе Reed-Solomon «поправит» их и текст станет мусорным.
    const protectedWords = [...known];
    for (let i = tailStart; i < si.dataCapacity; i += 1) protectedWords.push(i);

    const fixed = reedSolomonDecodeWithErasures(patched, si, erased, protectedWords);
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    if (!decoded) continue;
    // Известная часть должна стоять в тексте — иначе это не наш вариант.
    if (!containsSimilar(decoded.text, variant.text)) continue;
    const found = contentProblems(decoded.text, hints, si.dataCapacity);
    if (found.length) {
      // Подпись не восстановилась — код не выдаём, но продолжаем перебор:
      // на другой длине хвоста решение может сойтись полностью.
      if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
      continue;
    }
    return {
      code: {
        text: decoded.text,
        gs1: decoded.gs1,
        errors: fixed.errors,
        size,
        mode: 'structure',
        confirmed: checkHints(decoded.text, hints),
      },
      problems: [],
    };
  }
  return { code: null, problems };
}
/**
 * Восстановление по известной раскладке содержимого.
 *
 * Известные слова подставляются как достоверные и защищаются от правок,
 * слова подписи с нарушенным алфавитом Base64 стираются, заполнение
 * символа вычисляется точно. Reed-Solomon достраивает ключ подписи,
 * подпись и исправляет оставшиеся ошибки.
 */
function recoverByLayout(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
  values: Float64Array,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  // Порядок стирания — по мягкой уверенности слов: сначала те, где ошибка
  // вероятнее всего.
  const probs = moduleProbabilities(values, size, otsu(values));
  const ranking = erasureOrder(wordConfidences(si, probs, size));
  const base64 = base64Codewords();
  /** Подпись: 44 символа Base64 (32 байта) или 88 (64 байта). */
  const tailCounts = [...tailWordCounts(44), ...tailWordCounts(88)].sort((a, b) => b - a);
  /** Сколько слов подписи не похоже на Base64 — для честного отчёта. */
  let worstTail = 0;

  for (const layout of layoutVariants(hints)) {
    const knownCount = layout.words.length;
    const base = [...codewords];
    const knownPositions: number[] = [];
    for (let i = 0; i < layout.words.length; i += 1) {
      const word = layout.words[i];
      if (word === null) continue;
      base[i] = word;
      knownPositions.push(i);
    }

    // Начало заполнения выводится из известной длины подписи: длина сегмента
    // известна, поэтому вариантов немного, и отбирает их Reed-Solomon.
    const starts = tailCounts
      .map((count) => knownCount + count)
      .filter((start) => start <= si.dataCapacity)
      .sort(
        (a, b) =>
          paddingScore(codewords, si.dataCapacity, b) -
          paddingScore(codewords, si.dataCapacity, a),
      );

    for (const start of starts) {
      // Заполнение символа известно точно — подставляем и защищаем.
      const trial = [...base];
      const fill = padCodewords(new Array(start).fill(0), si.dataCapacity).slice(start);
      for (let i = 0; i < fill.length; i += 1) trial[start + i] = fill[i];
      const protectedWords = [...knownPositions];
      for (let i = start; i < si.dataCapacity; i += 1) protectedWords.push(i);

      // Стирания: ключ подписи (его значение неизвестно) и слова подписи,
      // не похожие на Base64 — по снимку они почти наверняка испорчены.
      const certain: number[] = [];
      for (let i = 0; i < knownCount; i += 1) {
        if (layout.words[i] === null) certain.push(i);
      }
      const tailWords: number[] = [];
      for (let i = knownCount; i < start; i += 1) tailWords.push(i);
      const junkTail = tailWords.filter((word) => !base64.has(trial[word]));
      const uncertain = ranking.filter(
        (word) =>
          !protectedWords.includes(word) &&
          !certain.includes(word) &&
          !junkTail.includes(word),
      );
      worstTail = Math.max(worstTail, junkTail.length);

      // Два способа стирания. Сначала точечный: стираем явно испорченные слова
      // и самые подозрительные по картинке — так подпись восстанавливается
      // целиком, когда контрольные слова целы. Сплошной (весь хвост) — запасной
      // вариант для сильно залитых снимков, где хвост не читается вовсе.
      const plans: number[][] = [];
      for (const extra of [0, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 36, 40]) {
        plans.push([...certain, ...junkTail, ...uncertain.slice(0, extra)]);
      }
      const wholeTail = [...certain];
      for (const word of tailWords) {
        if (wholeTail.length >= 41) break;
        wholeTail.push(word);
      }
      plans.push(wholeTail);

      for (const erased of plans) {
        if (erased.length > 41) continue;
        const fixed = reedSolomonDecodeWithErasures(trial, si, erased, protectedWords);
        if (!fixed) continue;
        const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
        if (!decoded) continue;
        const found = contentProblems(decoded.text, hints, si.dataCapacity);
        if (found.length) {
          // Подпись не восстановилась — код не выдаём, перебор продолжаем.
          if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
          continue;
        }
        return {
          code: {
            text: decoded.text,
            gs1: decoded.gs1,
            errors: fixed.errors,
            size,
            mode: 'structure',
            confirmed: checkHints(decoded.text, hints),
          },
          problems: [],
        };
      }
    }
  }

  if (!problems.length && worstTail > 35) {
    problems.push(
      `Крипто-хвост повреждён в ${worstTail} словах — подпись не восстановить. ` +
        'Остальное содержимое можно сверить с этикеткой.',
    );
  }
  return { code: null, problems };
}

/**
 * Мягкое восстановление: у каждого модуля есть вероятность, а не только
 * «тёмный/светлый».
 *
 * Стираются наименее уверенные слова, Reed-Solomon исправляет остальное,
 * а решение проверяется дважды: по снимку (мягкая правдоподобность) и по
 * заполнению символа (оно детерминировано и мусорному решению не поддаётся).
 *
 * Вариант с подставленной известной частью (GTIN и серийный номер) самый
 * сильный: известная часть защищается от правок, и всё оставшееся усилие
 * Reed-Solomon тратится на крипто-хвост — именно его и не хватает при
 * залитом снимке.
 */
function recoverBySoft(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints | undefined,
  values: Float64Array,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  const probs = moduleProbabilities(values, size, otsu(values));

  /** Варианты: сначала с подставленной известной частью, потом без неё. */
  const setups: { received: number[]; protected: number[] }[] = [];
  if (hints?.gtin) {
    // Сначала серийный номер как введён, потом — варианты с опечатками:
    // опечатка в номере не должна оставлять код невосстановимым.
    for (const typos of [false, true]) {
      for (const variant of prefixVariants(hints, typos)) {
        const match = matchPrefix(codewords, variant.codewords);
        if (match.ratio < 0.5) continue;
        const patched = [...codewords];
        for (let i = 0; i < variant.codewords.length; i += 1) {
          patched[match.position + i] = variant.codewords[i];
        }
        setups.push({
          received: patched,
          protected: variant.codewords.map((_, i) => match.position + i),
        });
      }
    }
  }
  setups.push({ received: [...codewords], protected: [] });

  for (const setup of setups) {
    // Сначала — с защитой подставленных слов. Если не сошлось, пробуем без
    // защиты: подставленное слово может быть неверным (опечатка в
    // серийном номере), и тогда Reed-Solomon его исправит, а содержимое
    // всё равно будет проверено по введённым данным.
    const candidates = [
      ...softDecode(si, setup.received, probs, size, {
        protectedWords: setup.protected,
      }),
      ...softDecode(si, setup.received, probs, size),
    ];
    for (const candidate of candidates) {
      const decoded = decodeHighLevel(candidate.data);
      if (!decoded) continue;
      const found = contentProblems(decoded.text, hints, si.dataCapacity);
      if (found.length) {
        if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
        continue;
      }
      // Заполнение символа детерминировано: если оно не сходится, решение
      // неверное, даже когда содержимое выглядит правдоподобно.
      if (!paddingConsistent(candidate.data, si.dataCapacity)) continue;
      return {
        code: {
          text: decoded.text,
          gs1: decoded.gs1,
          errors: candidate.errors,
          size,
          mode: 'soft',
          confirmed: checkHints(decoded.text, hints),
        },
        problems: [],
      };
    }
  }
  return { code: null, problems };
}

/**
 * Пытается прочитать матрицу: сначала обычным декодированием, затем по
 * стёртым словам, затем с подсказками пользователя (GTIN/SN).
 */
export function readMatrixWithHints(
  matrix: number[][],
  size: number,
  values: Float64Array,
  hints?: RecoveryHints,
  stage: 'plain' | 'structure' | 'hints' | 'erasures' | 'soft' = 'plain',
): { code: RecoveredCode | null; problems: string[] } {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const problems: string[] = [];

  if (stage === 'plain') {
    const plain = decodeMatrix(matrix, size);
    if (!plain) return { code: null, problems };
    // Содержимое проверяется по общим правилам: код маркировки без подписи
    // и с неверной длиной хвоста — не код.
    const found = contentProblems(plain.text, hints, si.dataCapacity);
    if (found.length) {
      problems.push(...contentFailure(plain.text, hints, found));
      return { code: null, problems };
    }
    // Заполнение символа детерминировано: мусорный хвост, который занимает
    // меньше места, чем символ, такой последовательности не достаётся.
    const issue = paddingProblem(plain.words, plain.data, si.dataCapacity);
    if (issue) {
      problems.push(issue);
      return { code: null, problems };
    }
    return {
      code: {
        text: plain.text,
        gs1: plain.gs1,
        errors: plain.errors,
        size,
        mode: 'decoded',
        confirmed: checkHints(plain.text, hints),
      },
      problems: [],
    };
  }

  if (stage === 'structure') {
    if (!hints?.gtin) return { code: null, problems };
    // Сначала раскладка с точными длинами сегментов, затем — подбор длины хвоста,
    // затем — подстановка известного контекста с мягкой оценкой повреждений.
    const attempts = [
      () => recoverByLayout(codewords, si, size, hints, values),
      () => recoverByContext(codewords, si, size, hints, values),
      () => recoverByStructure(codewords, si, size, hints),
    ];
    for (const attempt of attempts) {
      const result = attempt();
      if (result.code) return result;
      if (result.problems.length && !problems.length) problems.push(...result.problems);
    }
    return { code: null, problems };
  }

  if (stage === 'soft') {
    return recoverBySoft(codewords, si, size, hints, values);
  }

  const suspects = suspectWords(codewords, si, values, size);

  // Подсказка: слова GTIN известны точно — подставляем их и защищаем от правок.
  // Пробуем раньше стираний: с подсказкой результат строго проверяется.
  if (stage === 'hints') {
    if (!hints?.gtin) return { code: null, problems };
    const variants = gtinVariants(hints.gtin);
    for (const variant of variants) {
      for (let pos = 0; pos + variant.length <= si.dataCapacity; pos += 1) {
        const patched = [...codewords];
        for (let i = 0; i < variant.length; i += 1) patched[pos + i] = variant[i];
        const known = variant.map((_, i) => pos + i);

        const tries: number[][] = [[], ...[8, 16, 24, 32].map((k) => suspects.slice(0, k))];
        for (const erased of tries) {
          const fixed = reedSolomonDecodeWithErasures(patched, si, erased, known);
          if (!fixed) continue;
          const data = fixed.codewords.slice(0, si.dataCapacity);
          const decoded = decodeHighLevel(data);
          if (!decoded) continue;
          const found = contentProblems(decoded.text, hints, si.dataCapacity);
          if (found.length) {
            if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
            continue;
          }
          // Заполнение символа детерминировано: если хвост короче, чем должен
          // быть, — это не код маркировки, а мусорное решение.
          const issue = paddingProblem(decoded.words, data, si.dataCapacity);
          if (issue) {
            if (!problems.length) problems.push(issue);
            continue;
          }
          return {
            code: {
              text: decoded.text,
              gs1: decoded.gs1,
              errors: fixed.errors,
              size,
              mode: 'hints',
              confirmed: checkHints(decoded.text, hints),
            },
            problems: [],
          };
        }
      }
    }
    return { code: null, problems };
  }

  // Стирания: чем больше слов помечаем, тем больше ошибок RS осилит.
  for (const count of [4, 8, 12, 16, 20, 24, 28, 32, 36, 40]) {
    const fixed = reedSolomonDecodeWithErasures(codewords, si, suspects.slice(0, count));
    if (!fixed) continue;
    const data = fixed.codewords.slice(0, si.dataCapacity);
    const decoded = decodeHighLevel(data);
    if (!decoded) continue;
    const found = contentProblems(decoded.text, hints, si.dataCapacity);
    if (found.length) {
      if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
      continue;
    }
    // Заполнение символа детерминировано: мусорный хвост сразу виден.
    const issue = paddingProblem(decoded.words, data, si.dataCapacity);
    if (issue) {
      if (!problems.length) problems.push(issue);
      continue;
    }
    return {
      code: {
        text: decoded.text,
        gs1: decoded.gs1,
        errors: fixed.errors,
        size,
        mode: 'erasures',
        confirmed: checkHints(decoded.text, hints),
      },
      problems: [],
    };
  }

  return { code: null, problems };
}

/** Позиции модулей первых слов кода в области данных. */
export function prefixProbes(si: SymbolInfo, count: number): [number, number][][] {
  const groups = visitMatrix(dataHeight(si), dataWidth(si));
  return groups
    .slice(0, count)
    .map((group) => group.map(([r, c]) => symbolPosition(si, r, c)));
}

/**
 * Сколько первых слов кода не совпало с ожидаемыми.
 *
 * Читаются только верхние строки области данных — в десять раз дешевле
 * полного чтения символа, а для отбора гипотез этого хватает.
 * Перебираются сдвиги сетки: углы детектора могут указывать на край модуля.
 */
export function prefixMismatch(
  frame: Frame,
  corners: SymbolCorners,
  si: SymbolInfo,
  probes: [number, number][][],
  expected: number[],
): number {
  const width = symbolWidth(si);
  const height = symbolHeight(si);
  const projector = project(corners);
  const values: number[] = [];
  let best = expected.length + 1;
  for (const du of SHIFTS) {
    for (const dv of SHIFTS) {
      values.length = 0;
      for (const group of probes) {
        for (const [row, col] of group) {
          const [x, y] = projector((col + 0.5 + du) / width, (row + 0.5 + dv) / height);
          const px = Math.round(x);
          const py = Math.round(y);
          values.push(
            px < 0 || py < 0 || px >= frame.width || py >= frame.height
              ? 255
              : luma(frame.data, (py * frame.width + px) * 4),
          );
        }
      }
      const threshold = otsu(Float64Array.from(values));
      let mismatch = 0;
      for (let word = 0; word < expected.length; word += 1) {
        let value = 0;
        for (let bit = 0; bit < 8; bit += 1) {
          value = (value << 1) | (values[word * 8 + bit] < threshold ? 1 : 0);
        }
        if (value !== expected[word]) mismatch += 1;
      }
      if (mismatch < best) best = mismatch;
    }
  }
  return best;
}

/** Диагностика одной сетки: сколько слов нужно стереть, чтобы прошёл RS. */
export interface GridDiagnostics {
  size: number;
  du: number;
  dv: number;
  /** Сколько кодовых слов в символе. */
  codewords: number;
  /** Сколько слов выглядят повреждёнными. */
  suspect: number;
  /** Прошёл ли обычный RS без стираний, и сколько ошибок исправлено. */
  plainErrors: number | null;
  /** Минимальное число стёртых слов, при котором RS проходит (null — не проходит). */
  minErasures: number | null;
  /** Ошибок исправлено при этом числе стираний. */
  errors: number | null;
  /** Текст кода (null — RS прошёл, но данные не разобрались). */
  text: string | null;
}

/**
 * Измеряет, чего не хватает сетке: обычное декодирование, затем перебор
 * числа стёртых слов (от самых подозрительных) до первого успеха RS.
 */
export function diagnoseGrid(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  du: number,
  dv: number,
): GridDiagnostics {
  const si = bySize(size);
  const values = sampleGrid(frame, corners, size, du, dv, windowRadius(corners, size));
  const matrix = matrixFromValues(values, size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const plain = reedSolomonDecode(codewords, si);
  const suspects = suspectWords(codewords, si, values, size);

  let minErasures: number | null = null;
  let errors: number | null = null;
  let text: string | null = null;
  const limit = Math.min(suspects.length, si.dataCapacity);
  for (let k = 0; k <= limit; k += 1) {
    const fixed = reedSolomonDecodeWithErasures(codewords, si, suspects.slice(0, k));
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    minErasures = k;
    errors = fixed.errors;
    text = decoded ? decoded.text : null;
    break;
  }

  return {
    size,
    du,
    dv,
    codewords: codewords.length,
    suspect: suspects.length,
    plainErrors: plain ? plain.errors : null,
    minErasures,
    errors,
    text,
  };
}
