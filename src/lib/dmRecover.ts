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
  symbolPosition,
  symbolStructure,
  symbolWidth,
  visitMatrix,
  type SymbolInfo,
} from './dm';
import { decodeHighLevel } from './dmDecode';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';

export interface Point {
  x: number;
  y: number;
}

export interface SymbolCorners {
  topLeft: Point;
  topRight: Point;
  bottomLeft: Point;
  bottomRight: Point;
}

/** Растр кадра: достаточно data/width/height. */
export interface Frame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Что пользователь ввёл вручную, чтобы помочь исправлению ошибок. */
export interface RecoveryHints {
  /** GTIN: 13 или 14 цифр. */
  gtin?: string;
  /** Серийный номер. */
  sn?: string;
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
  mode: 'decoded' | 'erasures' | 'hints';
  /** Найдены ли в тексте введённые значения (GTIN и SN). */
  confirmed: { gtin: boolean; sn: boolean };
}

/** Квадратные размеры символов Data Matrix ECC200. */
const SIZES = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40, 44, 48, 52];

/** Сдвиги сетки в модулях: углы символа могут указывать и на край модуля, и на его центр. */
const SHIFTS = [-0.5, -0.25, 0, 0.25, 0.5];

/** Сколько сдвигов оставляем для каждого размера. */
const SHIFTS_PER_SIZE = 3;

/** Сколько кандидатов пробуем на декодирование. */
const MAX_CANDIDATES = 24;

/** Яркость пикселя. */
function luma(data: Uint8ClampedArray, index: number): number {
  return 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
}

/**
 * Порог по гистограмме (Otsu) — середина между средними двух классов.
 * Такой порог работает и на чисто чёрно-белом изображении (середина 0 и 255).
 */
function otsu(values: Float64Array): number {
  const hist = new Uint32Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, Math.round(v)))] += 1;
  const total = values.length;
  if (!total) return 128;
  let sum = 0;
  for (let t = 0; t < 256; t += 1) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let bestVar = -1;
  let bestMid = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = (wB * wF * (mB - mF) ** 2) / (total * total);
    if (between > bestVar) {
      bestVar = between;
      bestMid = (mB + mF) / 2;
    }
  }
  return bestMid;
}

/** Точка внутри четырёхугольника по параметрам u (вправо) и v (вниз). */
function pointAt(corners: SymbolCorners, u: number, v: number): [number, number] {
  const { topLeft: tl, topRight: tr, bottomLeft: bl, bottomRight: br } = corners;
  const topX = tl.x + (tr.x - tl.x) * u;
  const topY = tl.y + (tr.y - tl.y) * u;
  const botX = bl.x + (br.x - bl.x) * u;
  const botY = bl.y + (br.y - bl.y) * u;
  return [topX + (botX - topX) * v, topY + (botY - topY) * v];
}

/** Средняя яркость в окне вокруг точки. */
function sampleAt(frame: Frame, x: number, y: number, win: number): number {
  let sum = 0;
  let count = 0;
  const cx = Math.round(x);
  const cy = Math.round(y);
  for (let dy = -win; dy <= win; dy += 1) {
    for (let dx = -win; dx <= win; dx += 1) {
      const px = cx + dx;
      const py = cy + dy;
      if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) continue;
      sum += luma(frame.data, (py * frame.width + px) * 4);
      count += 1;
    }
  }
  return count ? sum / count : 255;
}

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
function sampleGrid(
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

/** Кэш известной структуры символов по размеру. */
const structureCache = new Map<number, (number | null)[][]>();

function structureOf(si: SymbolInfo): (number | null)[][] {
  const key = symbolWidth(si);
  let value = structureCache.get(key);
  if (!value) {
    value = symbolStructure(si);
    structureCache.set(key, value);
  }
  return value;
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
  const structure = structureOf(si);
  const n = structure.length;
  const darkValues: number[] = [];
  const lightValues: number[] = [];
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      const expected = structure[row][col];
      if (expected === null) continue;
      const value = cellValue(frame, corners, n, row, col, du, dv, win);
      if (expected === 1) darkValues.push(value);
      else lightValues.push(value);
    }
  }
  if (!darkValues.length || !lightValues.length) return 0;
  const darkMean = darkValues.reduce((a, b) => a + b, 0) / darkValues.length;
  const lightMean = lightValues.reduce((a, b) => a + b, 0) / lightValues.length;
  if (darkMean >= lightMean) return 0;
  const threshold = (darkMean + lightMean) / 2;
  let matched = 0;
  let total = 0;
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      const expected = structure[row][col];
      if (expected === null) continue;
      const value = cellValue(frame, corners, n, row, col, du, dv, win);
      total += 1;
      if ((value < threshold ? 1 : 0) === expected) matched += 1;
    }
  }
  return total ? matched / total : 0;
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
 * Годится ли результат: обычное чтение всегда годится, а восстановленное
 * — только если текст похож на настоящий и (если задан) содержит GTIN.
 */
function accepts(
  text: string,
  mode: RecoveredCode['mode'],
  hints?: RecoveryHints,
): boolean {
  if (mode === 'decoded') return true;
  if (!looksValid(text) || text.length < 4) return false;
  const confirmed = checkHints(text, hints);
  if (hints?.gtin && hints.gtin.replace(/\D/g, '').length >= 8) return confirmed.gtin;
  return true;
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
        if (score > 0.5) found.push({ size, du, dv, score });
      }
    }
    found.sort((a, b) => b.score - a.score);
    candidates.push(...found.slice(0, SHIFTS_PER_SIZE));
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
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
function wordModulesOf(si: SymbolInfo): [number, number][][] {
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
 * Пытается прочитать матрицу: сначала обычным декодированием, затем по
 * стёртым словам, затем с подсказками пользователя (GTIN/SN).
 */
function readMatrixWithHints(
  matrix: number[][],
  size: number,
  values: Float64Array,
  hints?: RecoveryHints,
): RecoveredCode | null {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);

  const plain = decodeMatrix(matrix, size);
  if (plain) {
    return {
      ...plain,
      size,
      mode: 'decoded',
      confirmed: checkHints(plain.text, hints),
    };
  }

  const suspects = suspectWords(codewords, si, values, size);

  // Подсказка: слова GTIN известны точно — подставляем их и защищаем от правок.
  // Пробуем раньше стираний: с подсказкой результат строго проверяется.
  if (hints?.gtin) {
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
          if (!accepts(decoded.text, 'hints', hints)) continue;
          return {
            text: decoded.text,
            gs1: decoded.gs1,
            errors: fixed.errors,
            size,
            mode: 'hints',
            confirmed: checkHints(decoded.text, hints),
          };
        }
      }
    }
  }

  // Стирания: чем больше слов помечаем, тем больше ошибок RS осилит.
  for (const count of [4, 8, 12, 16, 20, 24, 28, 32, 36, 40]) {
    const fixed = reedSolomonDecodeWithErasures(codewords, si, suspects.slice(0, count));
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    if (!decoded) continue;
    if (!accepts(decoded.text, 'erasures', hints)) continue;
    return {
      text: decoded.text,
      gs1: decoded.gs1,
      errors: fixed.errors,
      size,
      mode: 'erasures',
      confirmed: checkHints(decoded.text, hints),
    };
  }

  return null;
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
  const candidates = collectCandidates(frame, corners);
  if (!candidates.length) return null;

  // Сначала пробуем без подсказок — так быстрее и не нужен перебор позиций.
  for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
    const values = sampleGrid(
      frame,
      corners,
      candidate.size,
      candidate.du,
      candidate.dv,
      windowRadius(corners, candidate.size),
    );
    const matrix = matrixFromValues(values, candidate.size);
    const decoded = readMatrixWithHints(matrix, candidate.size, values, hints);
    if (decoded) return decoded;
  }

  // С подсказками перебираем и позиции подстановки GTIN — только лучшие сетки.
  if (hints?.gtin) {
    for (const candidate of candidates.slice(0, 3)) {
      const values = sampleGrid(
        frame,
        corners,
        candidate.size,
        candidate.du,
        candidate.dv,
        windowRadius(corners, candidate.size),
      );
      const matrix = matrixFromValues(values, candidate.size);
      const decoded = readMatrixWithHints(matrix, candidate.size, values, hints);
      if (decoded) return decoded;
    }
  }

  return null;
}
