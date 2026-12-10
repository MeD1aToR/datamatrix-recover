/**
 * Сетка символа: от кадра и углов до матрицы 0/1.
 *
 * Здесь всё, что превращает картинку в сетку модулей: снятие яркостей,
 * подбор размера и сдвига, выбор ширины окна локальных уровней и чтение
 * матрицы. Сетка выбирается по известной структуре символа (finder и
 * timing-паттерны): это надёжнее L-шаблона, когда часть кода закрыта грязью.
 *
 * Слой известной части кода (dmKnown) лежит ниже и ничего не знает о
 * кадре, поэтому здесь нет обратной зависимости.
 */

import {
  bySize,
  codewordsFromBitMatrix,
  symbolHeight,
  symbolWidth,
  wordModulesOf,
  type SymbolInfo,
} from './dm';
import { contentProblems } from './dmContent';
import { decodeHighLevel } from './dmDecode';
import { knownPrefixVariants } from './dmKnown';
import { matrixFromNorm, DEFAULT_RADIUS, NORMALIZE_RADII, normalizeGrid } from './dmLocal';
import { structureCells, structureCorrelation } from './dmScore';
import { luma, otsu, pointAt, project, sampleAt, type Frame, type SymbolCorners } from './pixels';
import { reedSolomonDecode } from './rs';
import type { RecoveryHints } from './dmTypes';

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
