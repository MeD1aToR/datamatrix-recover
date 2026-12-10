/**
 * Глубокий поиск: перебор вариантов сетки с прогрессом и оценкой времени.
 *
 * Обычное восстановление идёт по самым правдоподобным гипотезам и укладывается
 * в несколько секунд. Когда снимок трудный, нужен перебор: все размеры символа
 * и все гипотезы детектора на каждый размер.
 *
 * Перебор длинный, поэтому он разбит на три хода:
 * 1. **поиск символа** — детектор даёт гипотезы сетки по размерам, в двух
 *    режимах: строгом (точных, но мало) и свободном (много, зато находит
 *    символ, повёрнутый так, что finder-шаблона не видно);
 * 2. **разведка** — гипотезы отбираются по известной части кода, и геометрия
 *    уточняется по ней же: на повреждённом снимке структура символа читается
 *    плохо, а известное начало кода видно;
 * 3. **разбор** — лучшие сетки доводятся (калибруются по известному началу
 *    кода) и разбираются полностью, со всеми стадиями восстановления.
 *
 * Между шагами сообщается, сколько сделано и сколько примерно осталось.
 */

import { wordModulesOf, type SymbolInfo } from './dm';
import { detectCandidatesBySize, SIZE_PRIORITY, type FittedCandidate } from './dmDetect';
import { SHARPEN_SETTINGS, sharpen } from './dmDeconv';
import { fitNodesByKnown, sampleNodesGrid, type GridNodes } from './dmDeform';
import { normalizeGrid } from './dmLocal';
import {
  fitCornersByKnown,
  prefixAgreement,
  prefixBits,
  prefixGridAgreement,
  rotateCorners,
  structureAgreement,
  symbolAgreement,
} from './dmPrefix';
import {
  knownPrefixVariants,
  matrixForValues,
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
  /**
   * Углы, указанные человеком.
   *
   * Если углы заданы, перебор идёт не по гипотезам детектора, а по сетке,
   * построенной из этих углов: для каждого размера проверяются четыре
   * поворота, и выигрывает тот, где сходятся структура символа и известная
   * часть кода. Так человек указывает место один раз, а дальше приложение
   * перебирает вокруг него.
   */
  corners?: SymbolCorners;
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
  /** Узлы деформированной сетки (если доводка по деформации сработала). */
  nodes?: GridNodes;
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
  const win = windowRadius(grid.corners, grid.size);
  const bits = prefixBits(grid.size, hints);
  // Метрика — корреляция с известной частью кода: доля совпавших битов после
  // порога к сдвигу на пол-модуля почти нечувствительна, и сетка встаёт
  // неточно.
  const score = (du: number, dv: number): number => {
    const values = sampleGrid(frame, grid.corners, grid.size, du, dv, win);
    return bits.length ? prefixGridAgreement(values, grid.size, bits) : 0;
  };
  let best = grid;
  let bestScore = score(grid.du, grid.dv);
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
        const value = score(best.du + du, best.dv + dv);
        if (value > bestScore) {
          bestScore = value;
          best = { ...best, du: best.du + du, dv: best.dv + dv };
          moved = true;
        }
      }
    }
  }
  return best;
}

/**
 * Гипотезы сетки по указанным человеком углам.
 *
 * Человек указывает четыре угла — а в каком повороте стоит символ, он не знает:
 * на фото код может быть повёрнут, и finder-полосы окажутся не там. Поэтому для
 * каждого размера проверяются все четыре поворота, и выигрывает тот, у которого
 * сходятся два признака: структура символа (finder- и timing-паттерны) и
 * известная часть кода (GTIN и серийный номер).
 *
 * Символ этот считается по-разному, чем при разборе: `symbolAgreement` сам
 * перебирает повороты и выбирает лучший, а здесь поворот задан человеком, и
 * менять его нельзя — иначе поменяется смысл отметок человека.
 */
function cornerCandidates(
  frame: Frame,
  corners: SymbolCorners,
  sizes: number[],
  hints?: RecoveryHints,
): [number, FittedCandidate[]][] {
  const out: [number, FittedCandidate[]][] = [];
  for (const size of sizes) {
    const bits = hints?.gtin ? prefixBits(size, hints) : [];
    const list: FittedCandidate[] = [];
    for (let turn = 0; turn < 4; turn += 1) {
      const turned = rotateCorners(corners, turn);
      const prefix = bits.length ? Math.max(0, prefixAgreement(frame, turned, size, bits)) : 0;
      const score = prefix + structureAgreement(frame, turned, size);
      const modulePx =
        Math.hypot(
          turned.topRight.x - turned.topLeft.x,
          turned.topRight.y - turned.topLeft.y,
        ) / size;
      list.push({ corners: turned, size, score, modulePx });
    }
    list.sort((a, b) => b.score - a.score);
    out.push([size, list]);
  }
  return out;
}

/**
 * Глубокий поиск по кадру.
 *
 * Возвращает полный код, если он нашёлся; иначе — ничего (частичный результат
 * без криптографической подписи кодом не считается).
 */
export function runDeepSearch(
  frame: Frame,
  hints?: RecoveryHints,
  options: DeepSearchOptions = {},
): { code: RecoveredCode | null; problems: string[] } {
  const {
    sizes = SIZE_PRIORITY,
    hypotheses = 8,
    deep: deepCount = 8,
    timeLimitMs = 0,
    calibrate = true,
  } = options;
  const startedAt = Date.now();
  const problems: string[] = [];

  const report = (progress: DeepProgress): void => options.onProgress?.(progress);

  // 1. Гипотезы детектора — по каждому размеру символа.
  //    Строгий режим даёт немного точных гипотез, свободный — много, зато
  //    находит символ, повёрнутый так, что finder-шаблона не видно.
  report({
    done: 0,
    total: 0,
    phase: 'поиск символа',
    current: 'ищем символ на кадре',
    elapsedMs: 0,
    etaMs: null,
  });
  const groups = options.corners
    ? cornerCandidates(frame, options.corners, sizes, hints)
    : [
        ...detectCandidatesBySize(frame, sizes, { budgetMs: 20000, fit: 'structure', fitTop: 24 }),
        ...detectCandidatesBySize(frame, sizes, { budgetMs: 20000, fit: 'none', loose: true }),
      ];
  const total = groups.reduce((sum, [, list]) => sum + Math.min(list.length, hypotheses), 0);

  // 2. Разведка: по каждому размеру отбираем гипотезы по известной части
  //    кода и уточняем геометрию. На повреждённом снимке структура символа
  //    читается плохо, а известное начало кода видно — оно и выбирает сетку.
  const best: DeepGrid[] = [];
  let done = 0;
  for (const [size, candidates] of groups) {
    if (options.isCancelled?.()) break;
    if (timeLimitMs && Date.now() - startedAt > timeLimitMs) break;
    const bits = hints?.gtin ? prefixBits(size, hints) : [];
    const ranked = candidates
      .map((candidate) => ({
        candidate,
        // По указанным углам поворот задан человеком: `symbolAgreement` повороты
        // перебирает сам и выбрал бы другой, а здесь оценка уже посчитана
        // для каждого поворота отдельно.
        agreement: options.corners
          ? candidate.score
          : symbolAgreement(frame, candidate.corners, size, bits),
      }))
      .sort((a, b) => b.agreement - a.agreement || b.candidate.score - a.candidate.score);

    for (const item of ranked.slice(0, hypotheses)) {
      if (options.isCancelled?.()) break;
      // Геометрия уточняется по известной части кода и структуре символа:
      // длина края на размытом снимке меряется неточно, и модуль выходит
      // крупнее или мельче настоящего.
      const fitted = hints
        ? fitCornersByKnown(frame, item.candidate.corners, size, hints)
        : { corners: item.candidate.corners, agreement: item.candidate.score };
      best.push({
        size,
        du: 0,
        dv: 0,
        score: fitted.agreement,
        corners: fitted.corners,
        prefix: fitted.agreement,
      });
      done += 1;
      report({
        done,
        total,
        phase: 'разведка',
        current: `размер ${size}, совпадение ${(fitted.agreement * 100).toFixed(0)}%`,
        elapsedMs: Date.now() - startedAt,
        etaMs: estimateEta(done, total, Date.now() - startedAt),
      });
    }
  }
  best.sort((a, b) => b.prefix - a.prefix || b.score - a.score);
  const top = best.slice(0, deepCount);

  // 3. Подбор компенсации размытия. Снимок бывает смазан, и тогда символ
  //    читается наполовину: модули сливаются. Величину размытия никто заранее
  //    не знает, поэтому перебираем варианты и оставляем тот, при котором
  //    известная часть кода читается лучше всего.
  const pairs: { grid: DeepGrid; setting: number; agreement: number }[] = [];
  const shots = new Map<number, Frame>();
  const shotOf = (setting: number): Frame => {
    let shot = shots.get(setting);
    if (!shot) {
      const params = SHARPEN_SETTINGS[setting];
      shot = params.sigma ? sharpen(frame, params.sigma, params.amount) : frame;
      shots.set(setting, shot);
    }
    return shot;
  };
  SHARPEN_SETTINGS.forEach((_setting, index) => {
    const shot = shotOf(index);
    for (const grid of top) {
      const refined = hints
        ? fitCornersByKnown(shot, grid.corners, grid.size, hints)
        : { corners: grid.corners, agreement: 0 };
      const win = windowRadius(refined.corners, grid.size);
      const values = sampleGrid(shot, refined.corners, grid.size, 0, 0, win);
      const agreement = prefixGridAgreement(
        values,
        grid.size,
        hints ? prefixBits(grid.size, hints) : [],
      );
      pairs.push({
        grid: { ...grid, corners: refined.corners },
        setting: index,
        agreement,
      });
    }
  });
  pairs.sort((a, b) => b.agreement - a.agreement);
  const candidates = pairs.slice(0, deepCount);

  // 4. Доводка сетки по деформации. Символ на фотографии обычно изогнут, и
  //    квад из четырёх углов такую изогнутость не описывает: половина модулей
  //    читается со сдвигом, и символ не читается вовсе. Узлы сетки доводятся
  //    по известной части кода.
  const deformed = candidates
    .map((pair) => {
      if (!hints?.gtin) return pair;
      const shot = shotOf(pair.setting);
      const fitted = fitNodesByKnown(shot, pair.grid.corners, pair.grid.size, hints);
      const win = windowRadius(pair.grid.corners, pair.grid.size);
      const values = sampleNodesGrid(shot, fitted.nodes, pair.grid.size, win);
      const agreement = prefixGridAgreement(
        values,
        pair.grid.size,
        prefixBits(pair.grid.size, hints),
      );
      return { ...pair, grid: { ...pair.grid, nodes: fitted.nodes }, agreement };
    })
    .sort((a, b) => b.agreement - a.agreement);

  // 5. Разбор лучших сеток — со всеми стадиями восстановления.
  const stages = ['plain', 'structure', 'hints', 'erasures', 'soft'] as const;
  const deepTotal = deformed.length * stages.length;
  let deepDone = 0;
  for (const pair of deformed) {
    if (options.isCancelled?.()) break;
    if (timeLimitMs && Date.now() - startedAt > timeLimitMs) break;
    report({
      done: total + deepDone,
      total: total + deepTotal,
      phase: 'разбор',
      current: `размер ${pair.grid.size}, совпадение ${(pair.agreement * 100).toFixed(0)}%`,
      elapsedMs: Date.now() - startedAt,
      etaMs: estimateEta(deepDone, deepTotal, Date.now() - startedAt),
    });
    const shot = shotOf(pair.setting);
    const raw = pair.grid;
    // Доводка сетки по известному началу кода — точная сетка важнее эвристики.
    // Деформированная сетка уже сдвинута: узлы и есть сетка, калибровать её
    // отдельно не нужно.
    const grid = raw.nodes ? raw : calibrate ? calibrateGrid(shot, raw, hints) : raw;
    const win = windowRadius(grid.corners, grid.size);
    const values = grid.nodes
      ? sampleNodesGrid(shot, grid.nodes, grid.size, win)
      : sampleGrid(shot, grid.corners, grid.size, grid.du, grid.dv, win);
    // Матрица — с подбором ширины окна локальных уровней: на размытом снимке
    // общее деление на чёрное и белое не годится.
    const matrix = matrixForValues(values, grid.size, hints).matrix;
    for (const stage of stages) {
      deepDone += 1;
      const result = readMatrixWithHints(matrix, grid.size, values, hints, stage);
      if (!result.code) {
        if (result.problems.length && !problems.length) problems.push(...result.problems);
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
    current: 'код не восстановлен',
    elapsedMs: Date.now() - startedAt,
    etaMs: 0,
  });
  return {
    code: null,
    problems: problems.length
      ? problems
      : ['Глубокий поиск не нашёл читаемого символа: повреждений слишком много или код на кадре не найден.'],
  };
}
