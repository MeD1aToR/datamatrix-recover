/**
 * Ядро заданий восстановления.
 *
 * Тяжёлые операции — чтение кадра, восстановление по подсказкам, по указанным
 * углам, подбор размера символа — считаются в отдельном потоке. Здесь лежит
 * сама работа, а воркер (`platform/workers/recover.worker.ts`) только принимает задания
 * и отдаёт результат.
 *
 * Ядро не зависит от DOM: кадр приходит массивом пикселей, а адрес wasm
 * декодера передаётся заданием — в потоке нет document, и взять его там
 * неоткуда.
 */

import { recoverSymbolReport, type RecoveryReport } from '../lib/dmPipeline';
import { detectCorners, scaleCorners } from '../lib/dmPairFrames';
import { fitCorners, symbolZone, SYMBOL_SIZES_ALL, type SymbolZone } from '../lib/dmDetect';
import { adaptFrame } from '../lib/dmFrame';
import { detectSymbol, type SymbolDetection } from '../lib/detectStatus';
import {
  fitCornersByKnown,
  prefixAgreement,
  prefixBits,
  rotateCorners,
  structureAgreement,
} from '../lib/dmPrefix';
import { readableSizes, type Frame, type RecoveryHints, type SymbolCorners } from '../lib/dmRecover';
import { enhanceVariants } from '../lib/preprocess';
import {
  collectSymbolHypotheses,
  decodeErrorHint,
  isDecoded,
  prepareScanner,
  readDataMatrix,
  recoverDataMatrix,
  sizeHypotheses,
  type RecoveryOutcome,
  type SymbolHypothesis,
} from './scan';

/** Кадр, переданный в задание. */
export interface RecoverFrame {
  /** Пиксели кадра RGBA. */
  data: ArrayBuffer;
  width: number;
  height: number;
}

/** Общая часть задания. */
export interface RecoverJobBase {
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Адрес wasm-модуля декодера: в потоке нет document. */
  wasmUrl?: string;
}

/** Задание с одним кадром. */
export interface RecoverFrameJob extends RecoverJobBase, RecoverFrame {}

/** Задание воркеру. */
export type RecoverJob =
  /** Прочитать кадр как есть: исходник и улучшенные варианты. */
  | (RecoverFrameJob & { kind: 'read' })
  /** Восстановить код по введённым GTIN и SN. */
  | (RecoverFrameJob & { kind: 'hints' })
  /** Восстановить код по указанным углам. */
  | (RecoverFrameJob & { kind: 'corners'; corners: SymbolCorners })
  /**
   * Найти зону кадра, где стоит символ.
   *
   * Зона нужна ручной разметке углов: показывать человеку весь снимок
   * неудобно — код занимает на нём малую часть, и кликать по его углам
   * приходится приглядываясь.
   */
  | (RecoverFrameJob & { kind: 'zone' })
  /**
   * Размеры символа, при которых код читается.
   *
   * Углы кадра можно не задавать — тогда символ ищется самим детектором:
   * сначала по границам тёмного блока, потом перебором сеток.
   */
  | (RecoverJobBase & {
      kind: 'sizes';
      frames: (RecoverFrame & { corners?: SymbolCorners })[];
      /** Углы и размеры кадра-источника: с него переносится положение символа. */
      transfer?: { corners: SymbolCorners; width: number; height: number };
      sizes: number[];
    })
  /** Подготовка пары кадров: гипотезы о положении символа и читаемые размеры. */
  | (RecoverJobBase & {
      kind: 'pairPrep';
      first: RecoverFrame;
      corners?: SymbolCorners;
      second?: RecoverFrame;
      secondCorners?: SymbolCorners;
      sizes: number[];
    });

/** Прочитанный код — коротко, без служебных полей декодера. */
export interface ReadSummary {
  text: string;
  symbologyIdentifier: string | null;
  contentType: string | null;
  /** Ошибка декодирования: код найден, но не прочитан. */
  error: string | null;
}

/** Результат задания. */
export type RecoverResult =
  | { kind: 'read'; found: ReadSummary | null; failure: string | null; symbol: SymbolDetection | null }
  | { kind: 'hints'; outcome: RecoveryOutcome; symbol: SymbolDetection | null }
  | { kind: 'corners'; report: RecoveryReport }
  | { kind: 'zone'; zone: SymbolZone }
  | { kind: 'sizes'; sizes: number[][] }
  | { kind: 'pairPrep'; hypotheses: SymbolHypothesis[]; readable: number[] };

/** Кадр в виде кадра: тот же набор пикселей, пригодный для расчётов. */
function toFrame(frame: RecoverFrame): Frame {
  return {
    data: new Uint8ClampedArray(frame.data),
    width: frame.width,
    height: frame.height,
  };
}

/** Кадр в виде картинки: так его ждёт декодер. */
function toImageData(frame: RecoverFrame): ImageData {
  return {
    data: new Uint8ClampedArray(frame.data),
    width: frame.width,
    height: frame.height,
  } as ImageData;
}

/**
 * Читает кадр как есть: исходник, улучшенные варианты и разные бинаризаторы.
 *
 * Код, прочитанный без ошибок, возвращается сразу; если код найден, но не
 * прочитан, возвращается подсказка, что именно с ним не так.
 */
async function readFrame(frame: RecoverFrame): Promise<RecoverResult> {
  const imageData = toImageData(frame);
  const variants = [{ label: 'исходник', imageData }, ...enhanceVariants(imageData)];
  const binarizers = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold'] as const;
  let failure: string | null = null;

  for (const variant of variants) {
    for (const binarizer of binarizers) {
      const results = await readDataMatrix(variant.imageData, {
        binarizer,
        returnErrors: true,
      });
      const found = results.find(isDecoded);
      if (found) {
        return {
          kind: 'read',
          found: {
            text: found.text,
            symbologyIdentifier: found.symbologyIdentifier ?? null,
            contentType: found.contentType ?? null,
            error: null,
          },
          failure: null,
          symbol: null,
        };
      }
      const failed = results.find((result) => result.error);
      if (failed) failure = decodeErrorHint(failed) ?? failure;
    }
  }
  // Код не прочитан. Выясняем, есть ли символ на кадре: от этого зависит
  // сообщение — «символ найден, но код не читается» или «кода на кадре нет».
  // Бюджет ограничен: ждать десять секунд ради уточнения сообщения незачем.
  const symbol = detectSymbol(toFrame(frame), undefined, { budgetMs: 1200, totalMs: 4000 });
  return { kind: 'read', found: null, failure, symbol };
}

/**
 * Читает символ по указанным углам.
 *
 * Человек ставит точки так, как видит: углы могут быть промахнуты, а начать он
 * мог с любого угла — символ на фото при этом повёрнут, и сетка не совпадает со
 * структурой. Поэтому работа идёт в три шага:
 *
 * 1. **поворот и размер** — по совпадению с известной частью кода и со структурой
 *    символа; проверяются все четыре поворота и все квадратные размеры, и
 *    выигрывает тот, где сходятся оба признака;
 * 2. **доводка геометрии** — по структуре символа и по известной части кода:
 *    углы человека задают лишь примерное положение, а модули должны лежать
 *    точно;
 * 3. **чтение** — по найденному размеру, без перебора остальных.
 *
 * Если и это не дало кода, читается как есть, по всем размерам, — так ведёт
 * себя приложение и раньше.
 */
function recoverByCorners(
  frame: Frame,
  corners: SymbolCorners,
  hints?: RecoveryHints,
): RecoveryReport {
  // 1. Поворот и размер.
  let best: { size: number; corners: SymbolCorners; score: number } | null = null;
  for (const size of SYMBOL_SIZES_ALL) {
    const bits = hints?.gtin ? prefixBits(size, hints) : [];
    for (let turn = 0; turn < 4; turn += 1) {
      const turned = rotateCorners(corners, turn);
      // Известная часть кода — самый верный признак, структура — запасной:
      // на размытом снимке содержимое не читается, зато виден finder-шаблон.
      const prefix = bits.length ? Math.max(0, prefixAgreement(frame, turned, size, bits)) : 0;
      const score = prefix + structureAgreement(frame, turned, size);
      if (!best || score > best.score) best = { size, corners: turned, score };
    }
  }
  if (!best) return recoverSymbolReport(frame, corners, hints);

  // 2. Доводка геометрии.
  const geometries: SymbolCorners[] = [
    fitCorners(frame, { corners: best.corners, size: best.size, score: best.score }).corners,
  ];
  if (hints?.gtin) {
    geometries.push(fitCornersByKnown(frame, best.corners, best.size, hints).corners);
  }

  let problems: string[] = [];
  for (const geometry of geometries) {
    // Рабочий кадр: символ выпрямляется и увеличивается — на нём код читается
    // там, где на сыром снимке не читался.
    const working = adaptFrame(frame, geometry, best.size);
    const report = recoverSymbolReport(working.frame, working.corners, hints, [best.size]);
    if (report.code) return report;
    if (report.problems.length && !problems.length) problems = report.problems;
  }

  // 3. Запасной путь: как есть, по всем размерам.
  const fallback = recoverSymbolReport(frame, corners, hints);
  if (fallback.code) return fallback;
  return { code: null, problems: [...problems, ...fallback.problems] };
}

/**
 * Подготовка пары кадров: гипотезы о положении символа и размеры, при которых
 * код читается.
 *
 * Размер, при котором код читается, — надёжнее структурной оценки: на размытом
 * снимке структура врёт и лучше всего «совпадает» неверный размер.
 */
async function preparePair(job: Extract<RecoverJob, { kind: 'pairPrep' }>): Promise<RecoverResult> {
  const first = toFrame(job.first);
  const second = job.second ? toFrame(job.second) : null;
  const readable = new Set<number>();
  let hypotheses: SymbolHypothesis[];

  if (job.corners) {
    hypotheses = sizeHypotheses(first, job.corners, job.sizes, job.hints);
    for (const size of readableSizes(first, job.corners, job.sizes, job.hints)) readable.add(size);

    // Положение символа на втором кадре: свои углы, перенос по масштабу или
    // поиск детектором.
    const secondCorners =
      job.secondCorners ??
      (second ? scaleCorners(job.corners, first, second) : null) ??
      (second ? detectCorners(second, job.sizes[0]) : null);
    if (second && secondCorners) {
      for (const size of readableSizes(second, secondCorners, job.sizes, job.hints)) {
        readable.add(size);
      }
    }

    // Сначала те размеры, при которых код читается; среди них — по структуре.
    hypotheses.sort((a, b) => {
      const ra = readable.has(a.size) ? 1 : 0;
      const rb = readable.has(b.size) ? 1 : 0;
      if (ra !== rb) return rb - ra;
      return b.score - a.score;
    });
    // 36×36 — основной размер маркировки: если размер не подтвердился
    // читаемостью, его всё равно стоит попробовать раньше прочих.
    const index36 = hypotheses.findIndex((h) => h.size === job.sizes[0]);
    if (index36 > 0) {
      const [main] = hypotheses.splice(index36, 1);
      hypotheses.splice(1, 0, main);
    }
  } else {
    hypotheses = await collectSymbolHypotheses(toImageData(job.first), job.hints, {
      sizes: job.sizes,
    });
  }

  return { kind: 'pairPrep', hypotheses, readable: [...readable] };
}

/** Выполняет задание. */
export async function runRecoverJob(job: RecoverJob): Promise<RecoverResult> {
  // Декодеру нужен wasm: адрес приходит из главного потока. В Node модуль
  // готовят заранее, и тогда этот вызов ничего не меняет.
  if (job.wasmUrl) prepareScanner(job.wasmUrl);
  switch (job.kind) {
    case 'read':
      return readFrame(job);
    case 'hints': {
      const outcome = await recoverDataMatrix(toImageData(job), job.hints);
      // Код не восстановился: выясняем, найден ли символ на кадре. По
      // известной части кода символ подтверждается даже при сильных
      // повреждениях — и тогда сообщение будет честным: символ есть, код
      // не читается.
      const symbol = outcome.result
        ? null
        : detectSymbol(toFrame(job), job.hints, { budgetMs: 1200, totalMs: 4000 });
      return { kind: 'hints', outcome, symbol };
    }
    case 'corners': {
      const report = recoverByCorners(toFrame(job), job.corners, job.hints);
      return { kind: 'corners', report };
    }
    case 'zone':
      return { kind: 'zone', zone: symbolZone(toFrame(job)) };
    case 'sizes': {
      const sizes = job.frames.map((frame) => {
        const corners =
          frame.corners ??
          (job.transfer
            ? scaleCorners(
                job.transfer.corners,
                { width: job.transfer.width, height: job.transfer.height },
                frame,
              )
            : null) ??
          detectCorners(toFrame(frame), job.sizes[0]);
        if (!corners) return [] as number[];
        return readableSizes(toFrame(frame), corners, job.sizes, job.hints);
      });
      return { kind: 'sizes', sizes };
    }
    case 'pairPrep':
      return preparePair(job);
  }
}
