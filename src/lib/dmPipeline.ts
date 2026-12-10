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

import { detectCandidatesBySize, fitCorners, SIZE_PRIORITY, type FittedCandidate } from './dmDetect';
import { adaptFrame } from './dmFrame';
import { fitCornersByKnown, prefixAgreement, prefixBits, rotateCorners } from './dmPrefix';
import {
  calibratePhase,
  collectCandidates,
  MAX_CANDIDATES,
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
 *
 * sizes — какие размеры символа проверять. Размер известен заранее, когда
 * символ нашли детектором: перебор остальных размеров в разы дороже, а
 * результата не даёт.
 */
export function recoverSymbolReport(
  frame: Frame,
  corners: SymbolCorners,
  hints?: RecoveryHints,
  sizes?: number[],
): RecoveryReport {
  const report = recoverPipeline(frame, corners, hints, sizes);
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
  sizes?: number[],
): PipelineReport {
  const startedAt = Date.now();
  const candidates = collectCandidates(frame, corners, sizes);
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

/**
 * Совпадение гипотезы с известной частью кода и лучший поворот символа.
 *
 * Считается по всем четырём поворотам: детектор не всегда знает, как повёрнут
 * символ, а на снимке с маркировкой он обычно повёрнут.
 *
 * Это главный признак настоящей сетки: у неё известное начало кода читается
 * верно, у случайной — нет. Поэтому гипотезы отбираются по нему, а не по
 * структуре символа: на упаковке с текстом структурная оценка такая же, как на
 * настоящем символе.
 */
export function agreementOf(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): { agreement: number; turn: number } {
  if (!hints?.gtin) return { agreement: 0, turn: 0 };
  const bits = prefixBits(size, hints);
  if (!bits.length) return { agreement: 0, turn: 0 };
  let best = -1;
  let bestTurn = 0;
  for (let turn = 0; turn < 4; turn += 1) {
    const value = prefixAgreement(frame, rotateCorners(corners, turn), size, bits);
    if (value > best) {
      best = value;
      bestTurn = turn;
    }
  }
  return { agreement: best, turn: bestTurn };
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

/**
 * Восстановление по геометрии собственного детектора.
 *
 * Нужно там, где zxing символ не нашёл вовсе: он не нашёл — значит и положения
 * не отдал, а восстановление без углов невозможно. Свой детектор находит
 * гипотезы сетки даже на замазанном коде.
 *
 * Порядок работы:
 * 1. детектор даёт гипотезы всех размеров; углы доводятся по структуре
 *    символа — после подгонки настоящий символ выходит на первое место даже
 *    там, где его исходная оценка была низкой;
 * 2. гипотезы ранжируются по совпадению с **известной частью кода** (GTIN и
 *    серийный номер с этикетки): у настоящей сетки известное начало читается
 *    верно, у случайной — нет. Структурная оценка обманчива: на упаковке с
 *    текстом она так же высока, как на настоящем символе;
 * 3. для отобранных гипотез геометрия доводится двумя способами — по
 *    структуре символа и по известной части кода; каждый способ даёт свой
 *    вариант сетки;
 * 4. по готовой сетке идёт восстановление **этого размера**: перебирать все
 *    остальные размеры смысла нет — размер уже известен.
 */
export function recoverFromDetector(
  frame: Frame,
  hints?: RecoveryHints,
  options: DetectorRecoveryOptions = {},
): { code: RecoveredCode | null; problems: string[]; tried: number } {
  const { attempts = 8, sizes = SIZE_PRIORITY, budgetMs = 3000, totalMs = 9000 } = options;
  const problems: string[] = [];
  let tried = 0;
  const startedAt = Date.now();
  const deadline = startedAt + totalMs;

  /**
   * Проверяет список гипотез; код — если нашёлся.
   *
   * Геометрия доводится двумя способами, и оба нужны:
   *  - по структуре символа — на сильно искажённых снимках, где доводка по
   *    коду уводит сетку в шум;
   *  - по известной части кода — там, где содержимое видно, а структура
   *    символа врёт (например, символ БАД на упаковке).
   */
  const tryHypotheses = (
    list: { size: number; candidate: FittedCandidate; turn: number }[],
    stopAt: number,
  ): RecoveredCode | null => {
    for (const item of list) {
      if (Date.now() > stopAt) return null;
      tried += 1;
      // Символ может быть повёрнут: при отборе гипотез найден лучший поворот,
      // и читать надо именно в нём.
      const turned = rotateCorners(item.candidate.corners, item.turn);
      const geometries: SymbolCorners[] = [
        fitCorners(frame, {
          corners: turned,
          size: item.size,
          score: item.candidate.score,
        }).corners,
      ];
      if (hints?.gtin) {
        geometries.push(fitCornersByKnown(frame, turned, item.size, hints).corners);
      }
      for (const corners of geometries) {
        // Рабочий кадр: символ выпрямляется и увеличивается. На выпрямленном
        // кадре модуль крупный, сетка встаёт точнее, и код читается там, где на
        // сыром снимке он не читался вовсе.
        const working = adaptFrame(frame, corners, item.size);
        // Размер известен: перебор остальных размеров не нужен.
        const report = recoverSymbolReport(working.frame, working.corners, hints, [item.size]);
        if (report.code) return report.code;
        if (report.problems.length && !problems.length) problems.push(...report.problems);
      }
    }
    return null;
  };

  // Гипотезы детектора: все размеры, углы подогнаны по структуре символа.
  // Подгонка обязательна: по сырой оценке детектора настоящий символ стоит
  // в хвосте списка (на БАД — шестым), а после подгонки выходит на первое
  // место. Отбор по структуре идёт после подгонки, а не до неё.
  const groups = [
    ...detectCandidatesBySize(frame, sizes, {
      budgetMs,
      fit: 'structure',
      fitTop: 0,
      deadline: startedAt + totalMs * 0.5,
    }),
  ];

  const hypotheses: { size: number; candidate: FittedCandidate }[] = [];
  for (const [size, candidates] of groups) {
    for (const candidate of candidates) hypotheses.push({ size, candidate });
  }
  if (!hypotheses.length) {
    return {
      code: null,
      problems: ['Код не восстановлен: на кадре не нашлось символа, который можно прочитать.'],
      tried,
    };
  }

  // Ранжирование: по известной части кода, а без неё — по структуре.
  const scored = hypotheses.map((item) => {
    const { agreement, turn } = agreementOf(frame, item.candidate.corners, item.size, hints);
    return { ...item, agreement, turn };
  });
  scored.sort((a, b) => {
    if (hints?.gtin) {
      if (a.agreement !== b.agreement) return b.agreement - a.agreement;
    }
    return b.candidate.score - a.candidate.score;
  });

  const found = tryHypotheses(scored.slice(0, attempts * 2), deadline);
  if (found) return { code: found, problems: [], tried };

  return {
    code: null,
    problems: problems.length
      ? problems
      : ['Код не восстановлен: на кадре не нашлось символа, который можно прочитать.'],
    tried,
  };
}
