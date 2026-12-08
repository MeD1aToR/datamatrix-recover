/**
 * Глубокий поиск: перебор вариантов сетки с прогрессом и оценкой времени.
 *
 * Обычное восстановление идёт по самым правдоподобным гипотезам и укладывается
 * в несколько секунд. Когда снимок трудный, нужен перебор: все размеры символа,
 * все сдвиги сетки, несколько гипотез детектора на каждый размер.
 *
 * Перебор длинный, поэтому он разбит на три хода:
 * 1. **поиск символа** — детектор даёт гипотезы сетки по размерам;
 * 2. **разведка** — по всем размерам и сдвигам считается качество сетки:
 *    совпадение со структурой символа и с известной частью кода;
 * 3. **разбор** — лучшие сетки доводятся (калибруются по известному началу
 *    кода) и разбираются полностью, со всеми стадиями восстановления.
 *
 * Между шагами сообщается, сколько сделано и сколько примерно осталось.
 */

import { bySize, wordModulesOf, type SymbolInfo } from './dm';
import { detectCandidatesBySize, fitCorners, SIZE_PRIORITY } from './dmDetect';
import { normalizeGrid } from './dmLocal';
import {
  knownPrefixVariants,
  matrixFromValues,
  readMatrixWithHints,
  sampleGrid,
  windowRadius,
  type Frame,
  type RecoveredCode,
  type RecoveryHints,
  type SymbolCorners,
} from './dmRecover';
import { scoreStructure } from './dmScore';
import { otsu } from './pixels';

/** Что сейчас делает поиск. */
export type DeepPhase = 'поиск символа' | 'разведка' | 'разбор' | 'готово';

/** Прогресс глубокого поиска. */
export interface DeepProgress {
  /** Сколько вариантов проверено. */
  done: number;
  /** Сколько вариантов всего (0 — размер ещё не известен). */
  total: number;
  /** Что сейчас делается. */
  phase: DeepPhase;
  /** Человеческое описание текущего шага. */
  current: string;
  /** Прошло миллисекунд. */
  elapsedMs: number;
  /** Примерно сколько осталось, мс; null — оценки пока нет. */
  etaMs: number | null;
  /** Найден полный код — поиск можно прервать. */
  code?: RecoveredCode;
  /** Найден только известный фрагмент — код целиком пока нет. */
  partial?: RecoveredCode;
}

/** Настройки глубокого поиска. */
export interface DeepSearchOptions {
  /** Сообщать о прогрессе. */
  onProgress?: (progress: DeepProgress) => void;
  /** Проверять отмену (между шагами). */
  isCancelled?: () => boolean;
  /** Какие размеры символа перебирать (по умолчанию — приоритетные). */
  sizes?: number[];
  /** Сколько гипотез детектора проверять на каждый размер. */
  hypotheses?: number;
  /** Шаг сетки в фазе разведки, в модулях. */
  step?: number;
  /** Сколько лучших сеток разбирать в фазе разбора. */
  deep?: number;
  /** Ограничение по времени, мс (0 — без ограничения). */
  timeLimitMs?: number;
  /** Доводить ли лучшие сетки по известному началу кода. */
  calibrate?: boolean;
}

/** Сетка, найденная перебором. */
export interface DeepGrid {
  size: number;
  du: number;
  dv: number;
  /** Качество сетки: больше — лучше. */
  score: number;
  /** Углы, по которым сетка снята. */
  corners: SymbolCorners;
  /** Совпадение с известным началом кода: 0..1. */
  prefix: number;
}

/** Сдвиги сетки от -0.5 до 0.5 с заданным шагом. */
export function shiftGrid(step: number): number[] {
  const out: number[] = [];
  const count = Math.max(1, Math.round(1 / step));
  for (let i = 0; i <= count; i += 1) {
    out.push(Math.round((-0.5 + (i * step)) * 1000) / 1000);
  }
  return out;
}

/** Сколько всего вариантов в разведке: размеры × гипотезы × сдвиги². */
export function deepUnitCount(
  sizes: number[],
  hypotheses: number,
  shifts: number[],
  hypothesisCounts: Map<number, number>,
): number {
  let total = 0;
  for (const size of sizes) {
    const count = hypothesisCounts.get(size) ?? 0;
    total += Math.min(count, hypotheses) * shifts.length * shifts.length;
  }
  return total;
}

/**
 * Совпадение сетки с известным началом кода: доля совпавших бит.
 *
 * Известная часть (GTIN и серийный номер) читается по модулям, а не по
 * кодовым словам: так видно, что сетка взята не по тому краю символа.
 */
export function prefixMatch(
  values: Float64Array,
  size: number,
  si: SymbolInfo,
  hints?: RecoveryHints,
): number {
  if (!hints?.gtin) return 0;
  const variants = knownPrefixVariants(hints);
  if (!variants.length) return 0;
  const modules = wordModulesOf(si);
  const norm = normalizeGrid(values, size);
  const threshold = otsu(values);
  let best = 0;
  for (const prefix of variants) {
    let same = 0;
    let total = 0;
    for (let w = 0; w < prefix.length; w += 1) {
      const group = modules[w];
      if (!group) break;
      for (let bit = 0; bit < 8; bit += 1) {
        const [row, col] = group[bit];
        const p = norm[row * size + col];
        const value = p > 0.5 ? 1 : p < 0.5 ? 0 : values[row * size + col] < threshold ? 1 : 0;
        total += 1;
        if (value === ((prefix[w] >> (7 - bit)) & 1)) same += 1;
      }
    }
    if (total) best = Math.max(best, same / total);
  }
  return best;
}

/**
 * Качество сетки: совпадение со структурой символа плюс совпадение с
 * известной частью кода (GTIN и серийный номер), если она введена.
 *
 * Известная часть весит больше: у повреждённого снимка структура читается
 * плохо, а вот начало кода обычно видно.
 */
export function gridQuality(
  values: Float64Array,
  size: number,
  si: SymbolInfo,
  hints?: RecoveryHints,
): number {
  const structure = scoreStructure((row, col) => values[row * size + col], si);
  const prefix = prefixMatch(values, size, si, hints);
  return structure + 2 * prefix;
}

/** Оценка остатка по уже сделанной работе. */
export function estimateEta(done: number, total: number, elapsedMs: number): number | null {
  if (!done || !total || done >= total) return null;
  return Math.round((elapsedMs / done) * (total - done));
}

/**
 * Доводка сетки по известному началу кода.
 *
 * Сдвиг сетки на долю модуля меняет, как читаются почти все слова, поэтому
 * точная сетка важнее любой эвристики. Подбираем сдвиг так, чтобы известное
 * начало кода совпало с картинкой.
 */
export function calibrateGrid(
  frame: Frame,
  grid: DeepGrid,
  hints?: RecoveryHints,
): DeepGrid {
  if (!hints?.gtin) return grid;
  const si = bySize(grid.size);
  const win = windowRadius(grid.corners, grid.size);
  let best = grid;
  let bestScore = prefixMatch(
    sampleGrid(frame, grid.corners, grid.size, grid.du, grid.dv, win),
    grid.size,
    si,
    hints,
  );
  for (const step of [0.04, 0.02, 0.01]) {
    let moved = true;
    let guard = 0;
    while (moved && guard < 8) {
      moved = false;
      guard += 1;
      for (const [du, dv] of [
        [step, 0],
        [-step, 0],
        [0, step],
        [0, -step],
      ]) {
        const score = prefixMatch(
          sampleGrid(frame, grid.corners, grid.size, best.du + du, best.dv + dv, win),
          grid.size,
          si,
          hints,
        );
        if (score > bestScore) {
          bestScore = score;
          best = { ...best, du: best.du + du, dv: best.dv + dv };
          moved = true;
        }
      }
    }
  }
  return best;
}

/**
 * Глубокий поиск по кадру.
 *
 * Возвращает полный код, если он нашёлся; иначе — частичный (известная часть
 * подтверждена) или ничего.
 */
export function runDeepSearch(
  frame: Frame,
  hints?: RecoveryHints,
  options: DeepSearchOptions = {},
): { code: RecoveredCode | null; problems: string[] } {
  const {
    sizes = SIZE_PRIORITY,
    hypotheses = 3,
    step = 0.25,
    deep: deepCount = 8,
    timeLimitMs = 0,
    calibrate = true,
  } = options;
  const startedAt = Date.now();
  const shifts = shiftGrid(step);
  const problems: string[] = [];
  let partialFound: RecoveredCode | null = null;

  const report = (progress: DeepProgress): void => options.onProgress?.(progress);

  // 1. Гипотезы детектора — по каждому размеру символа.
  report({
    done: 0,
    total: 0,
    phase: 'поиск символа',
    current: 'ищем символ на кадре',
    elapsedMs: 0,
    etaMs: null,
  });
  const groups = [...detectCandidatesBySize(frame, sizes, { budgetMs: 2000 })];
  const counts = new Map<number, number>();
  for (const [size, candidates] of groups) counts.set(size, candidates.length);
  const total = deepUnitCount(sizes, hypotheses, shifts, counts);

  // 2. Разведка: по всем размерам и сдвигам ищем лучшие сетки.
  const best: DeepGrid[] = [];
  let done = 0;
  for (const [size, candidates] of groups) {
    if (options.isCancelled?.()) break;
    if (timeLimitMs && Date.now() - startedAt > timeLimitMs) break;
    const si = bySize(size);
    const win = windowRadius(candidates[0].corners, size);
    for (const candidate of candidates.slice(0, hypotheses)) {
      if (options.isCancelled?.()) break;
      const precise = fitCorners(frame, {
        corners: candidate.corners,
        size: candidate.size,
        score: candidate.score,
      });
      for (const du of shifts) {
        for (const dv of shifts) {
          if (options.isCancelled?.()) break;
          const values = sampleGrid(frame, precise.corners, size, du, dv, win);
          const score = gridQuality(values, size, si, hints);
          best.push({
            size,
            du,
            dv,
            score,
            corners: precise.corners,
            prefix: prefixMatch(values, size, si, hints),
          });
          done += 1;
          if (done % 8 === 0 || done === total) {
            report({
              done,
              total,
              phase: 'разведка',
              current: `размер ${size}, сдвиг ${du.toFixed(2)}/${dv.toFixed(2)}`,
              elapsedMs: Date.now() - startedAt,
              etaMs: estimateEta(done, total, Date.now() - startedAt),
            });
          }
        }
      }
    }
  }
  best.sort((a, b) => b.score - a.score);
  const top = best.slice(0, deepCount);

  // 3. Разбор лучших сеток — со всеми стадиями восстановления.
  const stages = ['plain', 'structure', 'hints', 'erasures', 'soft'] as const;
  const deepTotal = top.length * stages.length;
  let deepDone = 0;
  for (const raw of top) {
    if (options.isCancelled?.()) break;
    if (timeLimitMs && Date.now() - startedAt > timeLimitMs) break;
    report({
      done: total + deepDone,
      total: total + deepTotal,
      phase: 'разбор',
      current: `размер ${raw.size}, сдвиг ${raw.du.toFixed(2)}/${raw.dv.toFixed(2)}`,
      elapsedMs: Date.now() - startedAt,
      etaMs: estimateEta(deepDone, deepTotal, Date.now() - startedAt),
    });
    // Доводка сетки по известному началу кода — точная сетка важнее эвристики.
    const grid = calibrate ? calibrateGrid(frame, raw, hints) : raw;
    const win = windowRadius(grid.corners, grid.size);
    const values = sampleGrid(frame, grid.corners, grid.size, grid.du, grid.dv, win);
    const matrix = matrixFromValues(values, grid.size);
    for (const stage of stages) {
      deepDone += 1;
      const result = readMatrixWithHints(matrix, grid.size, values, hints, stage);
      if (!result.code) {
        if (result.problems.length && !problems.length) problems.push(...result.problems);
        continue;
      }
      if (result.code.partial) {
        if (!partialFound) partialFound = result.code;
        continue;
      }
      report({
        done: total + deepDone,
        total: total + deepTotal,
        phase: 'готово',
        current: 'код восстановлен',
        elapsedMs: Date.now() - startedAt,
        etaMs: 0,
        code: result.code,
      });
      return { code: result.code, problems: [] };
    }
  }

  report({
    done: total + deepDone,
    total: total + deepTotal,
    phase: 'готово',
    current: partialFound ? 'восстановлена известная часть' : 'код не восстановлен',
    elapsedMs: Date.now() - startedAt,
    etaMs: 0,
    partial: partialFound ?? undefined,
  });
  return { code: partialFound, problems: partialFound ? [] : problems };
}
