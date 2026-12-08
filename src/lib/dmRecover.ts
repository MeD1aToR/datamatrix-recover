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
  type SymbolInfo,
} from './dm';
import { decodeHighLevel } from './dmDecode';
import { detectCandidatesBySize, fitCorners, SIZE_PRIORITY } from './dmDetect';
import { base64Codewords, layoutVariants, paddingScore, tailWordCounts } from './dmLayout';
import { scoreStructure, structureCells } from './dmScore';
import { encodeHighLevel } from './dmEncode';
import { checkContent } from './gs1Check';
import { encodeAscii } from './gs1';
import { luma, otsu, pointAt, project, sampleAt, type Frame, type Point, type SymbolCorners } from './pixels';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';

export type { Frame, Point, SymbolCorners };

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
  /** Чем получено: обычное чтение, по стёртым словам или по подсказкам. */
  mode: 'decoded' | 'erasures' | 'hints' | 'structure';
  /** Найдены ли в тексте введённые значения (GTIN и SN). */
  confirmed: { gtin: boolean; sn: boolean };
  /**
   * Восстановлена только известная часть кода: GTIN и серийный номер
   * подтвердились, а криптографическая подпись (91)/(92) — нет.
   */
  partial?: boolean;
  /** Почему восстановление неполное — показывается пользователю. */
  note?: string;
}

/** Квадратные размеры символов Data Matrix ECC200. */
const SIZES = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40, 44, 48, 52];

/** Сдвиги сетки в модулях: углы символа могут указывать и на край модуля, и на его центр. */
const SHIFTS = [-0.5, -0.25, 0, 0.25, 0.5];

/** Сколько сдвигов оставляем для каждого размера. */
const SHIFTS_PER_SIZE = 3;

/** Сколько кандидатов пробуем на декодирование. */
const MAX_CANDIDATES = 24;

/** Радиус окна усреднения для сетки n x n. */
function windowRadius(corners: SymbolCorners, n: number): number {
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
 * (finder и timing-паттерны): 0..1.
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
  return scoreStructure(
    (row, col) => cellValue(frame, corners, n, row, col, du, dv, win),
    si,
  );
}

/** Слова ASCII-режима для цифр: пары 130+nn, непарный хвост — одиночный символ. */
function digitWords(digits: string): number[] {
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

/** Проверяет, что введённые значения есть в восстановленном тексте. */
function checkHints(
  text: string,
  hints?: RecoveryHints,
): { gtin: boolean; sn: boolean } {
  const gtin = hints?.gtin ? hints.gtin.replace(/\D/g, '') : '';
  const sn = hints?.sn?.trim() ?? '';
  return {
    gtin: gtin.length >= 8 ? text.includes(gtin) : false,
    sn: sn.length >= 2 ? text.includes(sn) : false,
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
 */
function prefixVariants(hints: RecoveryHints): PrefixVariant[] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints.sn?.trim() ?? '';
  if (gtin.length < 8) return [];

  const required: { ai: string; value: string }[] = [{ ai: '01', value: gtin }];
  if (sn.length >= 2) required.push({ ai: '21', value: sn });

  const optional: { ai: string; value: string }[] = [];
  if (hints.series?.trim()) optional.push({ ai: '10', value: hints.series.trim() });
  // Даты с этикетки в код не подставляются: в коде их может не быть, а день
  // на этикетке всё равно неизвестен. Даты — только сверка (см. gs1Check).

  const variants: PrefixVariant[] = [];
  const seen = new Set<string>();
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

/** Текст без управляющих символов — похож на настоящее содержимое кода. */
function looksValid(text: string): boolean {
  if (!text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x1d) continue;
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/**
 * Проблемы содержимого восстановленного кода (пусто — всё сходится).
 * Используется и для отчёта пользователю: почему код не принят.
 */
function contentProblems(text: string, hints?: RecoveryHints): string[] {
  if (!looksValid(text) || text.length < 4) {
    return ['Содержимое кода нечитаемо: есть непечатные символы.'];
  }
  return checkContent(text, {
    gtin: hints?.gtin,
    sn: hints?.sn,
    dateMade: hints?.dateMade,
    dateExp: hints?.dateExp,
  }).problems;
}

/**
 * Подтвердилась ли известная часть кода: GTIN или серийный номер
 * с этикетки найдены в восстановленном тексте.
 */
function knownPartConfirmed(text: string, hints?: RecoveryHints): boolean {
  const gtin = hints?.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints?.sn?.trim() ?? '';
  if (gtin.length >= 8 && text.includes(gtin)) return true;
  return sn.length >= 2 && text.includes(sn);
}

/**
 * Частичное восстановление: известная часть подтвердилась, а криптографическая
 * подпись (91)/(92) — нет: снимок повреждён, ECC не выдерживает.
 *
 * Возвращаем только известную часть: мусорный хвост в коде не нужен и только
 * сбивает проверку «Честного знака». Пользователь видит подтверждённые GTIN
 * и серийный номер и понимает, что подпись восстановить не удалось.
 */
function partialCode(
  text: string,
  hints: RecoveryHints | undefined,
  size: number,
  errors: number,
  gs1: boolean,
): RecoveredCode | null {
  if (!knownPartConfirmed(text, hints)) return null;
  const gtin = hints?.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints?.sn?.trim() ?? '';
  let cut = 0;
  if (gtin.length >= 8) {
    const at = text.indexOf(gtin);
    if (at < 0) return null;
    cut = at + gtin.length;
  }
  if (sn.length >= 2) {
    const at = text.indexOf(sn);
    if (at < 0) return null;
    cut = Math.max(cut, at + sn.length);
  }
  if (!cut) return null;
  const known = text.slice(0, cut);
  return {
    text: known,
    gs1,
    errors,
    size,
    mode: 'structure',
    confirmed: checkHints(known, hints),
    partial: true,
    note:
      'GTIN и серийный номер подтверждены, криптографическая подпись не восстановлена — ' +
      'снимок повреждён (залитая печать или блик).',
  };
}
/** Вариант сетки: размер, сдвиг и качество совпадения со структурой. */
interface GridCandidate {
  size: number;
  du: number;
  dv: number;
  score: number;
}

/** Собирает варианты сетки: по каждому размеру лучшие сдвиги. */
function collectCandidates(frame: Frame, corners: SymbolCorners): GridCandidate[] {
  const candidates: GridCandidate[] = [];
  for (const size of SIZES) {
    const si = bySize(size);
    const win = windowRadius(corners, size);
    const found: GridCandidate[] = [];
    for (const du of SHIFTS) {
      for (const dv of SHIFTS) {
        const score = structureScore(frame, corners, si, du, dv, win);
        // Порог низкий: у сильно повреждённого символа структура читается
        // плохо, но правильная сетка всё равно даёт больше совпадений,
        // чем любая другая. Отсекаем совсем hopeless-варианты.
        if (score > 0.3) found.push({ size, du, dv, score });
      }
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
function topPerSize(candidates: GridCandidate[], perSize = 2, limit = 12): GridCandidate[] {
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

/** Матрица 0/1 по яркостям ячеек. */
function matrixFromValues(values: Float64Array, size: number): number[][] {
  const threshold = otsu(values);
  const matrix: number[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < size; col += 1) {
      line.push(values[row * size + col] < threshold ? 1 : 0);
    }
    matrix.push(line);
  }
  return matrix;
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
function decodeMatrix(
  matrix: number[][],
  size: number,
): { text: string; gs1: boolean; errors: number } | null {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const fixed = reedSolomonDecode(codewords, si);
  if (!fixed) return null;
  const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
  if (!decoded) return null;
  return { text: decoded.text, gs1: decoded.gs1, errors: fixed.errors };
}

/** Кэш: модули каждого кодового слова в полном символе. */
const wordModulesCache = new Map<number, [number, number][][]>();

/** Модули каждого кодового слова символа (по размещению ISO 16022). */
export function wordModulesOf(si: SymbolInfo): [number, number][][] {
  const key = symbolWidth(si);
  let value = wordModulesCache.get(key);
  if (!value) {
    value = visitMatrix(dataHeight(si), dataWidth(si)).map((group) =>
      group.map(([r, c]) => symbolPosition(si, r, c)),
    );
    wordModulesCache.set(key, value);
  }
  return value;
}

/**
 * Кодовые слова известной части кода — по ним калибруется сетка.
 * Варианты отличаются составом и порядком полей: код на фото может
 * содержать (10) до или после (21).
 */
function knownPrefixVariants(hints: RecoveryHints): number[][] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  if (gtin.length < 8) return [];
  const sn = hints.sn?.trim() ?? '';
  const series = hints.series?.trim() ?? '';
  const texts: string[] = [`01${gtin}`];
  if (sn.length >= 2) texts.push(`01${gtin}21${sn}`);
  if (series) texts.push(`01${gtin}10${series}`);
  if (series && sn.length >= 2) texts.push(`01${gtin}10${series}21${sn}`);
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
 * Разброс яркости вокруг модуля (кольцо радиуса 2 модуля).
 * В повреждённом месте модули сливаются: разброс падает.
 */
function localRange(values: Float64Array, size: number, row: number, col: number): number {
  let min = 255;
  let max = 0;
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      if (Math.max(Math.abs(dr), Math.abs(dc)) !== 2) continue;
      const rr = row + dr;
      const cc = col + dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const value = values[rr * size + cc];
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return max - min;
}

/**
 * Оценивает кодовые слова по картинке, а не по значениям байт: в крипто-хвосте
 * байты выглядят случайными, и по ним почти каждое слово кажется подозрительным.
 * Уверенность модуля — запас от порога плюс разброс яркости вокруг него.
 */
export function damagedWords(
  si: SymbolInfo,
  values: Float64Array,
  size: number,
  threshold: number,
): number[] {
  const modules = wordModulesOf(si);
  const scored: { index: number; weakness: number }[] = [];
  for (let w = 0; w < modules.length; w += 1) {
    const group = modules[w];
    if (!group) continue;
    let weakness = Infinity;
    for (const [row, col] of group) {
      const margin = Math.abs(values[row * size + col] - threshold);
      const spread = localRange(values, size, row, col);
      const score = margin + spread;
      if (score < weakness) weakness = score;
    }
    scored.push({ index: w, weakness });
  }
  scored.sort((a, b) => a.weakness - b.weakness);
  return scored.map((s) => s.index);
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
  /** Первый частичный результат: полное восстановление важнее. */
  let partialCandidate: RecoveredCode | null = null;
  for (const variant of prefixVariants(hints)) {
    const match = matchPrefix(codewords, variant.codewords);
    if (match.ratio < 0.4) continue;
    const start = match.position + variant.codewords.length;
    const known = variant.codewords.map((_, i) => match.position + i);
    const maxLength = Math.min(si.rsBlockError, si.dataCapacity - start);
    if (maxLength < 1) continue;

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
      if (!decoded.text.includes(variant.text)) continue;
      const found = contentProblems(decoded.text, hints);
      if (found.length) {
        // Подпись могла не восстановиться — запоминаем известную часть,
        // но продолжаем: полное восстановление важнее частичного.
        if (!partialCandidate) {
          partialCandidate = partialCode(decoded.text, hints, size, fixed.errors, decoded.gs1);
        }
        if (!problems.length) problems.push(...found);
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
  if (partialCandidate) return { code: partialCandidate, problems: [] };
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
  const ranking = damagedWords(si, values, size, otsu(values));
  const base64 = base64Codewords();
  /** Подпись: 44 символа Base64 (32 байта) или 88 (64 байта). */
  const tailCounts = [...tailWordCounts(44), ...tailWordCounts(88)].sort((a, b) => b - a);
  /** Сколько слов подписи не похоже на Base64 — для честного отчёта. */
  let worstTail = 0;
  /** Первый частичный результат: полное восстановление важнее. */
  let partialCandidate: RecoveredCode | null = null;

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
        const found = contentProblems(decoded.text, hints);
        if (found.length) {
          // Подпись могла не восстановиться — запоминаем известную часть,
          // но продолжаем: полное восстановление важнее частичного.
          if (!partialCandidate) {
            partialCandidate = partialCode(decoded.text, hints, size, fixed.errors, decoded.gs1);
          }
          if (!problems.length) problems.push(...found);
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

  if (partialCandidate) return { code: partialCandidate, problems: [] };

  if (!problems.length && worstTail > 35) {
    problems.push(
      `Крипто-хвост повреждён в ${worstTail} словах — подпись не восстановить. ` +
        'Остальное содержимое можно сверить с этикеткой.',
    );
  }
  return { code: null, problems };
}

/**
 * Пытается прочитать матрицу: сначала обычным декодированием, затем по
 * стёртым словам, затем с подсказками пользователя (GTIN/SN).
 */
function readMatrixWithHints(
  matrix: number[][],
  size: number,
  values: Float64Array,
  hints?: RecoveryHints,
  stage: 'plain' | 'structure' | 'hints' | 'erasures' = 'plain',
): { code: RecoveredCode | null; problems: string[] } {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const problems: string[] = [];

  if (stage === 'plain') {
    const plain = decodeMatrix(matrix, size);
    if (!plain) return { code: null, problems };
    return {
      code: {
        ...plain,
        size,
        mode: 'decoded',
        confirmed: checkHints(plain.text, hints),
      },
      problems: [],
    };
  }

  if (stage === 'structure') {
    if (!hints?.gtin) return { code: null, problems };
    // Сначала раскладка с точными длинами сегментов, затем — подбор длины хвоста.
    const byLayout = recoverByLayout(codewords, si, size, hints, values);
    if (byLayout.code) return byLayout;
    const byStructure = recoverByStructure(codewords, si, size, hints);
    if (byStructure.code) return byStructure;
    return {
      code: null,
      problems: byLayout.problems.length ? byLayout.problems : byStructure.problems,
    };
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
          const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
          if (!decoded) continue;
          const found = contentProblems(decoded.text, hints);
          if (found.length) {
            if (!problems.length) problems.push(...found);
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
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    if (!decoded) continue;
    const found = contentProblems(decoded.text, hints);
    if (found.length) {
      if (!problems.length) problems.push(...found);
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

/** Итог восстановления: код (если восстановился) и причины неудачи. */
export interface RecoveryReport {
  /** Восстановленный код; null — восстановить не удалось. */
  code: RecoveredCode | null;
  /** Почему не удалось (пусто — удалось). */
  problems: string[];
}

/**
 * Пытается прочитать символ по его углам: перебирает размер сетки и сдвиг,
 * снимает матрицу, исправляет ошибки Reed-Solomon и разбирает данные.
 * null — восстановить не удалось.
 */
export function recoverSymbol(
  frame: Frame,
  corners: SymbolCorners,
  hints?: RecoveryHints,
): RecoveredCode | null {
  return recoverSymbolReport(frame, corners, hints).code;
}

/**
 * То же, но с объяснением: если код не принят, возвращается, что с ним
 * не так (пустой крипто-хвост, неверная контрольная цифра и тому подобное).
 */
export function recoverSymbolReport(
  frame: Frame,
  corners: SymbolCorners,
  hints?: RecoveryHints,
): RecoveryReport {
  const candidates = collectCandidates(frame, corners);
  if (!candidates.length) {
    return { code: null, problems: ['Символ на кадре не найден.'] };
  }

  /** Калибровка сдвига по известным полям — один раз на размер символа. */
  const calibration = new Map<number, { du: number; dv: number } | null>();
  const problems: string[] = [];
  /** Частичное восстановление: известная часть подтверждена, подпись — нет. */
  let partialFound: RecoveredCode | null = null;

  /** Пробует один способ восстановления по списку сеток. */
  const tryStage = (
    stage: 'plain' | 'structure' | 'hints' | 'erasures',
    list: GridCandidate[],
  ): { code: RecoveredCode | null; problems: string[] } => {
    for (const candidate of list) {
      let du = candidate.du;
      let dv = candidate.dv;
      if ((stage === 'structure' || stage === 'hints') && hints?.gtin) {
        if (!calibration.has(candidate.size)) {
          calibration.set(candidate.size, calibrateByKnown(frame, corners, candidate.size, hints));
        }
        const shifted = calibration.get(candidate.size);
        if (shifted) {
          du = shifted.du;
          dv = shifted.dv;
        }
      }
      const values = sampleGrid(
        frame,
        corners,
        candidate.size,
        du,
        dv,
        windowRadius(corners, candidate.size),
      );
      const matrix = matrixFromValues(values, candidate.size);
      const result = readMatrixWithHints(matrix, candidate.size, values, hints, stage);
      if (result.code) {
        // Частичный результат — известная часть подтверждена, подпись нет.
        // Полное восстановление важнее: запоминаем и продолжаем перебор.
        if (result.code.partial) {
          if (!partialFound) partialFound = result.code;
          continue;
        }
        return result;
      }
      if (result.problems.length && !problems.length) problems.push(...result.problems);
    }
    return { code: null, problems };
  };

  // 1. Обычное чтение — по всем найденным сеткам.
  const plain = tryStage('plain', candidates.slice(0, MAX_CANDIDATES));
  if (plain.code) return plain;

  // 2. Структурное восстановление — по лучшим сеткам каждого размера:
  //    перебор длин дорогой, но настоящий размер символа не обязан быть
  //    первым по оценке структуры.
  if (hints?.gtin) {
    const structure = tryStage('structure', topPerSize(candidates));
    if (structure.code) return structure;
  }

  // 3. Подстановка введённого GTIN.
  if (hints?.gtin) {
    const byHints = tryStage('hints', topPerSize(candidates));
    if (byHints.code) return byHints;
  }

  // 4. Стирания подозрительных слов.
  const byErasures = tryStage('erasures', candidates.slice(0, MAX_CANDIDATES));
  if (byErasures.code) return byErasures;

  // Частичное восстановление — известная часть кода подтверждена.
  if (partialFound) return { code: partialFound, problems: [] };

  return {
    code: null,
    problems: problems.length
      ? problems
      : ['Восстановить не удалось: повреждений слишком много или код на кадре не найден.'],
  };
}

/** Настройки поиска символа собственным детектором. */
export interface DetectorRecoveryOptions {
  /** Сколько гипотез проверяем восстановлением. */
  attempts?: number;
  /** Приоритет размеров символа (36x36 — основной для МДЛП). */
  sizes?: number[];
  /** Бюджет времени на подгонку углов, мс. */
  budgetMs?: number;
  /** Общий бюджет времени на весь поиск, мс. */
  totalMs?: number;
}

/** Ожидаемое начало кода по введённому GTIN: FNC1 + AI(01) + пары цифр. */
function gtinPrefixCandidates(gtin: string): number[][] {
  const digits = gtin.replace(/\D/g, '');
  if (digits.length < 8) return [];
  const body = digitWords(digits);
  return [
    [232, 131, ...body],
    [232, ...body],
  ];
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

/**
 * Восстановление по геометрии собственного детектора.
 *
 * Нужно там, где zxing символ не нашёл вовсе: он не нашёл — значит и положения
 * не отдал, а восстановление без углов невозможно. Свой детектор находит
 * гипотезы сетки даже на замазанном коде.
 *
 * Порядок работы:
 * 1. детектор даёт гипотезы, дешёвые фильтры отсекают случайные сетки;
 * 2. быстрая подгонка углов (структура символа);
 * 3. отбор по содержимому: начало кода должно совпасть с введённым GTIN;
 * 4. точная подгонка углов и восстановление для отобранных гипотез.
 */
export function recoverFromDetector(
  frame: Frame,
  hints?: RecoveryHints,
  options: DetectorRecoveryOptions = {},
): { code: RecoveredCode | null; problems: string[]; tried: number } {
  const { attempts = 6, sizes = SIZE_PRIORITY, budgetMs = 1200, totalMs = 9000 } = options;
  const problems: string[] = [];
  let tried = 0;
  const startedAt = Date.now();

  const groups = detectCandidatesBySize(frame, sizes, { budgetMs });
  const expected = hints?.gtin ? gtinPrefixCandidates(hints.gtin) : [];

  for (const [size, candidates] of groups) {
    if (Date.now() - startedAt > totalMs) break;
    const si = bySize(size);
    // Отбор по содержимому: гипотеза, где читается известный GTIN, — настоящая.
    const shortlist: { candidate: (typeof candidates)[number]; mismatch: number }[] = [];
    if (expected.length) {
      const probes = prefixProbes(si, expected[0].length);
      for (const candidate of candidates) {
        let mismatch = expected[0].length;
        for (const words of expected) {
          mismatch = Math.min(mismatch, prefixMismatch(frame, candidate.corners, si, probes, words));
        }
        if (mismatch <= 3) shortlist.push({ candidate, mismatch });
      }
      shortlist.sort((a, b) => a.mismatch - b.mismatch);
    }
    const list = shortlist.length
      ? [
          ...shortlist.map((item) => item.candidate),
          // Отбор по содержимому — приоритет, но не единственный: если гипотеза
          // читает GTIN плохо (фото сильно повреждено), верная сетка может
          // остаться вне шортлиста — добавляем лучшие по оценке структуры.
          ...candidates
            .slice(0, attempts)
            .filter((c) => !shortlist.some((item) => item.candidate === c)),
        ]
      : candidates.slice(0, attempts);

    for (const candidate of list.slice(0, attempts * 2)) {
      if (Date.now() - startedAt > totalMs) break;
      tried += 1;
      const precise = fitCorners(frame, {
        corners: candidate.corners,
        size: candidate.size,
        score: candidate.score,
      });
      const report = recoverSymbolReport(frame, precise.corners, hints);
      if (report.code) return { code: report.code, problems: [], tried };
      if (report.problems.length && !problems.length) problems.push(...report.problems);
    }
  }
  return { code: null, problems, tried };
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
