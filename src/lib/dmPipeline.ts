/**
 * Конвейер восстановления кода Data Matrix.
 *
 * Восстановление разбито на стадии: каждая пробует свой способ прочитать
 * символ, и стадии идут от дешёвых и надёжных к дорогим и рискованным.
 * Так каждая попытка видна: по отчёту понятно, чем именно код прочитан
 * и на чём конвейер остановился.
 *
 * 1. Обычное чтение — Reed-Solomon без стираний. Дёшево, работает на чистом снимке.
 * 2. По структуре кода — известная часть (GTIN, серийный номер) подставляется
 *    как достоверная, неизвестный хвост (91)/(92) стирается и считается по ECC.
 * 3. По введённым значениям — GTIN подставляется в любое место потока.
 * 4. По стёртым словам — стираются самые подозрительные слова.
 * 5. Мягкое чтение — у каждого модуля есть вероятность, слова с низкой
 *    уверенностью стираются по вероятности, а решение уточняется по снимку.
 *
 * Частичный результат (известная часть подтверждена, подпись — нет) не
 * прерывает конвейер: полное восстановление важнее, поэтому перебор идёт
 * дальше, а частичный ответ возвращается только в конце.
 */

import { bySize, type SymbolInfo } from './dm';
import { detectCandidatesBySize, fitCorners, SIZE_PRIORITY } from './dmDetect';
import {
  calibratePhase,
  collectCandidates,
  digitWords,
  MAX_CANDIDATES,
  prefixMismatch,
  prefixProbes,
  readingsForValues,
  sampleGrid,
  spreadPerSize,
  windowRadius,
  readMatrixWithHints,
  type Frame,
  type GridCandidate,
  type RecoveredCode,
  type RecoveryHints,
  type SymbolCorners,
} from './dmRecover';

export type { Frame, RecoveredCode, RecoveryHints, SymbolCorners };

/** Стадии восстановления — в порядке запуска. */
export type StageName = 'plain' | 'structure' | 'hints' | 'erasures' | 'soft';

/** Что делает стадия — показывается в отчёте. */
const STAGE_TITLES: Record<StageName, string> = {
  plain: 'обычное чтение',
  structure: 'по структуре кода',
  hints: 'по введённым значениям',
  erasures: 'по стёртым словам',
  soft: 'мягкое чтение',
};

/** След одной стадии. */
export interface StageReport {
  /** Какая стадия отработала. */
  name: StageName;
  /** Что стадия делает. */
  title: string;
  /** Сколько миллисекунд заняла. */
  ms: number;
  /** Сколько вариантов сетки перебрала. */
  tried: number;
  /** Чем закончилась. */
  outcome: 'code' | 'none';
}

/** Итог восстановления: код (если восстановился) и причины неудачи. */
export interface RecoveryReport {
  /** Восстановленный код; null — восстановить не удалось. */
  code: RecoveredCode | null;
  /** Почему не удалось (пусто — удалось). */
  problems: string[];
}

/** Итог конвейера: код, причины неудачи и след по стадиям. */
export interface PipelineReport extends RecoveryReport {
  /** След по стадиям: что пробовали и сколько это заняло. */
  stages: StageReport[];
  /** Общее время конвейера, мс. */
  ms: number;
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
  return recoverPipeline(frame, corners, hints).code;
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
  const report = recoverPipeline(frame, corners, hints);
  return { code: report.code, problems: report.problems };
}

/**
 * Конвейер восстановления: стадии идут по порядку, каждая измеряется.
 *
 * Возвращает код (если восстановился), причины неудачи и след по стадиям —
 * по нему видно, на чём конвейер остановился и сколько это заняло.
 */
export function recoverPipeline(
  frame: Frame,
  corners: SymbolCorners,
  hints?: RecoveryHints,
): PipelineReport {
  const startedAt = Date.now();
  const candidates = collectCandidates(frame, corners);
  const stages: StageReport[] = [];
  if (!candidates.length) {
    return {
      code: null,
      problems: ['Символ на кадре не найден.'],
      stages,
      ms: Date.now() - startedAt,
    };
  }

  /** Калибровка сдвига по известным полям — один раз на размер символа. */
  const calibration = new Map<number, { du: number; dv: number }>();
  const problems: string[] = [];
  /** Доля неверных битов в известной части кода: лучшее из прочитанных. */
  let bestErrorRate: number | null = null;

  /** Пробует один способ восстановления по списку сеток. */
  const tryStage = (
    stage: StageName,
    list: GridCandidate[],
  ): { code: RecoveredCode | null; problems: string[] } => {
    let tried = 0;
    const stageStart = Date.now();
    /** Лучший найденный код: угадывающая сетка даёт больше ошибок, чем верная. */
    let best: RecoveredCode | null = null;
    for (const candidate of list) {
      tried += 1;
      let du = candidate.du;
      let dv = candidate.dv;
      if ((stage === 'structure' || stage === 'hints' || stage === 'soft') && hints?.gtin) {
        if (!calibration.has(candidate.size)) {
          calibration.set(candidate.size, calibratePhase(frame, corners, candidate.size, hints));
        }
        const shifted = calibration.get(candidate.size);
        if (shifted) {
          du = shifted.du;
          dv = shifted.dv;
        }
      }
      // Сетка читается с подбором ширины окна локальных уровней: на снимке с
      // перепадом освещения общее деление на чёрное и белое не годится.
      const values = sampleGrid(
        frame,
        corners,
        candidate.size,
        du,
        dv,
        windowRadius(corners, candidate.size),
      );
      const readings = readingsForValues(values, candidate.size, hints);
      for (const reading of readings) {
        if (
          reading.errorRate !== null &&
          (bestErrorRate === null || reading.errorRate < bestErrorRate)
        ) {
          bestErrorRate = reading.errorRate;
        }
      }
      // Ширина окна — гипотеза: на чистом снимке подходит любая, на размытом —
      // узкая. Обычное чтение дёшево, поэтому перебираем все; дорогие стадии
      // берут лучший вариант (по известной части кода или по структуре).
      const variants = stage === 'plain' ? readings : readings.slice(0, 1);
      for (const reading of variants) {
        const result = readMatrixWithHints(
          reading.matrix,
          candidate.size,
          values,
          hints,
          stage,
        );
        if (result.code) {
          // Из нескольких прочитанных кодов берём тот, где ошибок меньше:
          // сетка, смещённая на пол-модуля, тоже иногда «читается», но хуже.
          if (!best || result.code.errors < best.errors) best = result.code;
          if (best.errors === 0) break;
          continue;
        }
        if (result.problems.length && !problems.length) problems.push(...result.problems);
      }
      if (best && best.errors === 0) break;
    }
    if (best) {
      stages.push({
        name: stage,
        title: STAGE_TITLES[stage],
        ms: Date.now() - stageStart,
        tried,
        outcome: 'code',
      });
      return { code: best, problems: [] };
    }
    stages.push({
      name: stage,
      title: STAGE_TITLES[stage],
      ms: Date.now() - stageStart,
      tried,
      outcome: 'none',
    });
    return { code: null, problems };
  };

  // 1. Обычное чтение — по лучшей сетке каждого размера: настоящий размер
  //    символа заранее неизвестен, и общий отбор по оценке структуры его
  //    выкидывает.
  const plain = tryStage('plain', spreadPerSize(candidates, MAX_CANDIDATES));
  if (plain.code) return { ...plain, stages, ms: Date.now() - startedAt };

  // 2. Структурное восстановление — по лучшим сеткам каждого размера:
  //    перебор длин дорогой, но настоящий размер символа не обязан быть
  //    первым по оценке структуры.
  if (hints?.gtin) {
    const structure = tryStage('structure', spreadPerSize(candidates, 12));
    if (structure.code) return { ...structure, stages, ms: Date.now() - startedAt };
  }

  // 3. Подстановка введённого GTIN.
  if (hints?.gtin) {
    const byHints = tryStage('hints', spreadPerSize(candidates, 12));
    if (byHints.code) return { ...byHints, stages, ms: Date.now() - startedAt };
  }

  // 4. Стирания подозрительных слов.
  const byErasures = tryStage('erasures', spreadPerSize(candidates, MAX_CANDIDATES));
  if (byErasures.code) return { ...byErasures, stages, ms: Date.now() - startedAt };

  // 5. Мягкое чтение: вероятности модулей, стирание по неуверенности и
  //    итеративное уточнение по снимку. Сюда доходит код, у которого хвост
  //    повреждён частично: целиком стёртый хвост уже не вычитывается по ECC,
  //    а вот частично повреждённый — вычитывается.
  //    Стадия дорогая, поэтому берём только лучшие сетки.
  const bySoft = tryStage('soft', spreadPerSize(candidates, 8));
  if (bySoft.code) return { ...bySoft, stages, ms: Date.now() - startedAt };

  // Код не восстановлен: без криптографической подписи результат не выдаётся.
  //
  // Диагностика: по известной части кода видно, насколько снимок читается.
  // Проценты неверных битов говорят владельцу больше, чем общие слова про
  // «повреждения»: из них ясно, нужен ли новый снимок. Причина может быть
  // две — размытие снимка или повреждение самого символа, поэтому в тексте
  // обе, а не одна из них.
  const blur: string[] = [];
  if (bestErrorRate !== null && bestErrorRate > 0.08) {
    blur.push(
      `Прочитано неточно: ${(bestErrorRate * 100).toFixed(0)} % модулей символа ` +
        `(в норме — меньше 5 %). Снимок размыт или символ повреждён — ` +
        'переснимите ближе и ровнее, при ровном свете.',
    );
  }
  return {
    code: null,
    problems: [...blur, ...problems].length
      ? [...blur, ...problems]
      : ['Восстановить не удалось: повреждений слишком много или код на кадре не найден.'],
    stages,
    ms: Date.now() - startedAt,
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
    const si: SymbolInfo = bySize(size);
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
      if (report.code) {
        return { code: report.code, problems: [], tried };
      }
      if (report.problems.length && !problems.length) problems.push(...report.problems);
    }
  }
  return {
    code: null,
    problems: problems.length
      ? problems
      : ['Код не восстановлен: на кадре не нашлось символа, который можно прочитать.'],
    tried,
  };
}
