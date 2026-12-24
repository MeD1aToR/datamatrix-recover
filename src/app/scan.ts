/**
 * Чтение Data Matrix через zxing-cpp (WASM). wasm лежит рядом с приложением
 * (public/wasm), а не на CDN — сканер работает без внешних запросов.
 */

import {
  prepareZXingModule,
  readBarcodes,
  type ReadResult,
  type ReaderOptions,
} from 'zxing-wasm/reader';

import {
  recoverFromDetector,
  recoverSymbolReport,
  type RecoveryHints,
} from '../lib/dmPipeline';
import { adaptFrame } from '../lib/dmFrame';
import { SIZE_PRIORITY } from '../lib/dmDetect';
import { bySize, type SymbolInfo } from '../lib/dm';
import { detectCandidatesBySize } from '../lib/dmDetect';
import {
  prefixMismatch,
  prefixProbes,
  readableSizes,
  sampleGrid,
  windowRadius,
  type Frame,
  type SymbolCorners,
} from '../lib/dmRecover';
import { structureCorrelation } from '../lib/dmScore';

let prepared = false;

/**
 * Адрес wasm-модуля декодера: он лежит рядом с приложением, не на CDN.
 *
 * В воркере document нет, поэтому адрес передают туда из главного потока.
 */
export function scannerWasmUrl(): string {
  return new URL('wasm/zxing_reader.wasm', document.baseURI).href;
}

/**
 * Настраивает загрузку wasm из public/wasm. Вызывается один раз.
 *
 * В воркере document нет: адрес wasm приходит аргументом, из главного потока.
 * Если адреса нет (например, в Node, где wasm готовят заранее), модуль не
 * трогаем — подготовленный модуль остаётся в силе.
 */
export function prepareScanner(wasmUrl?: string): void {
  if (prepared) return;
  const url = wasmUrl ?? (typeof document === 'undefined' ? null : scannerWasmUrl());
  if (!url) return;
  prepared = true;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) => {
        if (path.endsWith('.wasm')) {
          return url;
        }
        return prefix + path;
      },
    },
  });
}

export type BinarizerName = 'LocalAverage' | 'GlobalHistogram' | 'FixedThreshold' | 'BoolCast';

export interface ScanOptions {
  /** Подпись варианта чтения — показывается в интерфейсе. */
  label?: string;
  binarizer?: BinarizerName;
  tryHarder?: boolean;
  tryRotate?: boolean;
  tryInvert?: boolean;
  tryDenoise?: boolean;
  /** Искать код в уменьшенной копии кадра — быстрее, если код мелкий. */
  tryDownscale?: boolean;
  textMode?: 'Plain' | 'HRI' | 'Escaped' | 'Hex';
  maxNumberOfSymbols?: number;
  /** Возвращать и невалидные результаты (например, с ошибкой контрольной суммы). */
  returnErrors?: boolean;
}

/** Базовая опция чтения: только Data Matrix, все ориентации, инверсия. */
export function baseReaderOptions(options: ScanOptions = {}): ReaderOptions {
  return {
    formats: ['DataMatrix'],
    binarizer: options.binarizer ?? 'LocalAverage',
    tryHarder: options.tryHarder ?? true,
    tryRotate: options.tryRotate ?? true,
    tryInvert: options.tryInvert ?? true,
    tryDenoise: options.tryDenoise ?? false,
    tryDownscale: options.tryDownscale ?? true,
    textMode: options.textMode ?? 'Plain',
    maxNumberOfSymbols: options.maxNumberOfSymbols ?? 1,
    returnErrors: options.returnErrors ?? false,
  };
}

/** Читает Data Matrix из ImageData. */
export async function readDataMatrix(
  imageData: ImageData,
  options: ScanOptions = {},
): Promise<ReadResult[]> {
  prepareScanner();
  return readBarcodes(imageData, baseReaderOptions(options));
}

/** Читает Data Matrix из Blob (файл из галереи). */
export async function readDataMatrixFromBlob(
  blob: Blob,
  options: ScanOptions = {},
): Promise<ReadResult[]> {
  prepareScanner();
  return readBarcodes(blob, baseReaderOptions(options));
}

/** Успешный результат чтения: без ошибок декодирования. */
export function isDecoded(result: ReadResult): boolean {
  return !result.error && result.format === 'DataMatrix';
}

/**
 * ]d2 — GS1-режим (FNC1 в первой позиции). ]d0 — обычный Data Matrix без FNC1:
 * читается как текст, GS1-валидатор его отвергнет. ]d7 / ]d8 — DMRE.
 */
export function isGs1(result: { symbologyIdentifier?: string | null }): boolean {
  return result.symbologyIdentifier === ']d2' || result.symbologyIdentifier === ']d8';
}

/**
 * Подсказка по ошибке декодирования: код найден, но не прочитался.
 * Возвращает null, если ошибки нет.
 */
export function decodeErrorHint(result: ReadResult): string | null {
  if (!result.error) return null;
  const error = result.error.toLowerCase();
  if (error.includes('checksum')) {
    return 'Код найден, но контрольная сумма не сошлась — смаз или плохой фокус. Поднесите ближе и держите ровно.';
  }
  if (error.includes('format')) {
    return 'Код найден, но структура не читается — нужен ровный кадр без бликов и смаза.';
  }
  return `Код не прочитан: ${result.error}`;
}

export interface ScanAttempt {
  /** Название варианта чтения — для показа в интерфейсе. */
  label: string;
  results: ReadResult[];
  /** Текст ошибки, если попытка завершилась исключением. */
  error?: string;
}

/** Результат восстановления кода, который не прочитался обычным способом. */
export interface RecoveredResult {
  text: string;
  gs1: boolean;
  /** Чем получено: обычное чтение, по стёртым словам, по подсказкам, мягкое чтение или по двум кадрам. */
  mode: 'decoded' | 'erasures' | 'hints' | 'structure' | 'soft' | 'pair';
  /** Сколько кодовых слов исправлено. */
  errors: number;
  /** Размер символа в модулях. */
  size: number;
  /** Найдены ли в тексте введённые значения. */
  confirmed: { gtin: boolean; sn: boolean };
}

/** Итог восстановления: код (если восстановился) и причины неудачи. */
export interface RecoveryOutcome {
  /** Восстановленный код; null — восстановить не удалось. */
  result: RecoveredResult | null;
  /** Почему не удалось (пусто — удалось). */
  problems: string[];
  /** Сколько миллисекунд заняло восстановление. */
  ms?: number;
}

/**
 * Восстановление по положениям символа, найденным zxing.
 *
 * zxing не прочитал код, но показал, где он стоит — с этого места мы снимаем
 * матрицу сами и правим ошибки Reed-Solomon.
 *
 * Сначала читаем по найденному положению как есть. Если не вышло, готовим
 * рабочий кадр: символ выпрямляется по перспективе и увеличивается. На нём
 * модуль крупный, сетка встаёт ровно, и код читается там, где на сыром
 * снимке он не читался вовсе.
 */
export async function recoverFromPositions(
  positions: { position: SymbolCorners; imageData: ImageData }[],
  hints?: RecoveryHints,
): Promise<RecoveryOutcome> {
  const problems: string[] = [];
  for (const item of positions) {
    const frame = {
      data: item.imageData.data,
      width: item.imageData.width,
      height: item.imageData.height,
    };
    const recovered = recoverSymbolReport(frame, item.position, hints);
    if (recovered.code) {
      const result: RecoveredResult = {
        text: recovered.code.text,
        gs1: recovered.code.gs1,
        mode: recovered.code.mode,
        errors: recovered.code.errors,
        size: recovered.code.size,
        confirmed: recovered.code.confirmed,
      };
      return { result, problems: [] };
    }
    if (recovered.problems.length && !problems.length) problems.push(...recovered.problems);

    // Рабочий кадр по найденному положению: перебираем размеры, для каждого
    // свой кадр — модуль в нём разный. Размеров много, а кадр строится для
    // каждого, поэтому берутся самые частые: 36×36 у МДЛП, 32×32 у лекарств,
    // 22×22 у БАД.
    for (const size of SIZE_PRIORITY.slice(0, 8)) {
      const working = adaptFrame(frame, item.position, size);
      const adapted = recoverSymbolReport(working.frame, working.corners, hints, [size]);
      if (adapted.code) {
        const result: RecoveredResult = {
          text: adapted.code.text,
          gs1: adapted.code.gs1,
          mode: adapted.code.mode,
          errors: adapted.code.errors,
          size: adapted.code.size,
          confirmed: adapted.code.confirmed,
        };
        return { result, problems: [] };
      }
    }
  }
  return { result: null, problems };
}

/**
 * Восстановление собственным детектором — когда zxing символ вообще не нашёл.
 *
 * Порядок кадров важен: на бинарном кадре (адаптивный порог) детектор видит
 * символ заметно лучше, чем на размытом оригинале.
 *
 * Подсказки необязательны: без них отбор гипотез идёт по структуре символа,
 * а восстановление — обычным чтением и стиранием стёртых слов.
 */
export async function recoverByOwnDetector(
  frames: { label: string; imageData: ImageData }[],
  hints?: RecoveryHints,
): Promise<RecoveryOutcome> {
  const problems: string[] = [];
  for (const item of frames) {
    const frame = {
      data: item.imageData.data,
      width: item.imageData.width,
      height: item.imageData.height,
    };
    const found = recoverFromDetector(frame, hints);
    if (found.code) {
      const result: RecoveredResult = {
        text: found.code.text,
        gs1: found.code.gs1,
        mode: found.code.mode,
        errors: found.code.errors,
        size: found.code.size,
        confirmed: found.code.confirmed,
      };
      return { result, problems: [] };
    }
    if (found.problems.length && !problems.length) problems.push(...found.problems);
  }
  return { result: null, problems };
}

/**
 * Восстановление кода, который zxing нашёл, но не смог прочитать:
 * снимаем матрицу по найденному положению символа и правим ошибки.
 *
 * hints — то, что пользователь ввёл вручную (GTIN, серийный номер):
 * значения GTIN подставляются как известные, это помогает исправить ошибки.
 */
export async function recoverDataMatrix(
  imageData: ImageData,
  hints?: RecoveryHints,
): Promise<RecoveryOutcome> {
  prepareScanner();
  const started = Date.now();
  const binarizers: BinarizerName[] = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold'];
  const problems: string[] = [];
  const positions: { position: SymbolCorners; imageData: ImageData }[] = [];

  for (const binarizer of binarizers) {
    const results = await readBarcodes(imageData, baseReaderOptions({ binarizer, returnErrors: true }));
    for (const result of results) {
      if (!result.position) continue;
      positions.push({ position: result.position, imageData });
    }
  }

  // Код, прочитанный по найденным zxing позициям, — сразу результат.
  if (positions.length) {
    const byPositions = await recoverFromPositions(positions, hints);
    if (byPositions.result) return { ...byPositions, ms: Date.now() - started };
    if (byPositions.problems.length && !problems.length) problems.push(...byPositions.problems);
  }

  // zxing символ не нашёл — а восстановлению нужны углы. Ищем символ своим
  // детектором: он находит сетку и на замазанном коде. Путь работает и без
  // подсказок — тогда отбор гипотез идёт по структуре символа.
  {
    const found = await recoverByOwnDetector([{ label: 'кадр', imageData }], hints);
    if (found.result) return { ...found, ms: Date.now() - started };
    if (found.problems.length && !problems.length) problems.push(...found.problems);
  }

  return {
    result: null,
    problems: problems.length
      ? problems
      : ['Восстановить не удалось: повреждений слишком много или код на кадре не найден.'],
    ms: Date.now() - started,
  };
}

/** Гипотеза о положении символа на кадре. */
export interface SymbolHypothesis {
  /** Размер символа в модулях. */
  size: number;
  /** Углы символа. */
  corners: SymbolCorners;
  /** Откуда взята гипотеза — для отчёта. */
  source: string;
  /** Оценка качества гипотезы: больше — лучше. */
  score: number;
  /** Связь сетки со структурой символа: -1..1. */
  correlation: number;
}

/** Настройки сбора гипотез о положении символа. */
export interface HypothesisOptions {
  /** Какие размеры символа считать. */
  sizes?: number[];
  /** Бюджет времени на поиск детектором, мс. */
  budgetMs?: number;
  /** Сколько гипотез оставить. */
  limit?: number;
}

/** Ожидаемое начало кода по введённому GTIN: FNC1 + AI(01) + пары цифр. */
function gtinWords(gtin: string): number[][] {
  const digits = gtin.replace(/\D/g, '');
  if (digits.length < 8) return [];
  const body: number[] = [];
  for (let i = 0; i + 1 < digits.length; i += 2) {
    body.push(130 + Number(digits.slice(i, i + 2)));
  }
  return [
    [232, 131, ...body],
    [232, ...body],
  ];
}

/**
 * Гипотезы о размере символа для указанных углов.
 *
 * Размер символа пользователю неизвестен, поэтому он подбирается: сетка
 * каждого типового размера сверяется со структурой символа, а если введена
 * известная часть кода — с ней (это важнее: на замазанном коде структура
 * обманчива).
 */
export function sizeHypotheses(
  frame: Frame,
  corners: SymbolCorners,
  sizes: number[],
  hints?: RecoveryHints,
  source = 'указанные углы',
): SymbolHypothesis[] {
  const expected = hints?.gtin ? gtinWords(hints.gtin) : [];
  // Размеры, при которых код читается, — надёжнее любой структурной оценки:
  // на размытом снимке структура врёт и лучше всего «совпадает» неверный размер.
  const readable = new Set(readableSizes(frame, corners, sizes, hints));
  const out: SymbolHypothesis[] = [];
  for (const size of sizes) {
    const si = bySize(size);
    const values = sampleGrid(frame, corners, size, 0, 0, windowRadius(corners, size));
    const correlation = structureCorrelation((row, col) => values[row * size + col], si);
    let score = correlation;
    if (expected.length) {
      const probes = prefixProbes(si, expected[0].length);
      let mismatch = expected[0].length;
      for (const words of expected) {
        mismatch = Math.min(mismatch, prefixMismatch(frame, corners, si, probes, words));
      }
      score = -mismatch + correlation * 0.01;
    }
    if (readable.has(size)) score += 100;
    out.push({ size, corners, source, score, correlation });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/**
 * Гипотезы о положении символа на кадре.
 *
 * Два источника: zxing (нашёл символ, хоть и не прочитал) и собственный
 * детектор (находит сетку и на замазанном коде). Размер символа zxing не
 * сообщает, поэтому он подбирается: сетка каждого типового размера сверяется
 * со структурой символа, и остаётся тот, у кого связь полнее.
 *
 * Отбор — по известной части кода, если она введена, иначе по структуре.
 */
export async function collectSymbolHypotheses(
  imageData: ImageData,
  hints?: RecoveryHints,
  options: HypothesisOptions = {},
): Promise<SymbolHypothesis[]> {
  prepareScanner();
  const { sizes = [36, 32, 26, 22, 16], budgetMs = 1500, limit = 6 } = options;
  const frame: Frame = {
    data: imageData.data,
    width: imageData.width,
    height: imageData.height,
  };
  const out: SymbolHypothesis[] = [];
  const seen = new Set<string>();

  // zxing: символ найден (даже если не прочитан) — положение уже известно.
  const binarizers: BinarizerName[] = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold'];
  for (const binarizer of binarizers) {
    const results = await readBarcodes(imageData, baseReaderOptions({ binarizer, returnErrors: true }));
    for (const result of results) {
      const corners = result.position;
      if (!corners) continue;
      const key = `${Math.round(corners.topLeft.x)}:${Math.round(corners.topLeft.y)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const hypothesis of sizeHypotheses(frame, corners, sizes, hints, 'zxing')) {
        if (hypothesis.correlation > 0.25) out.push(hypothesis);
      }
    }
  }

  // Собственный детектор: находит сетку и на замазанном коде.
  for (const [size, candidates] of detectCandidatesBySize(frame, sizes, { budgetMs })) {
    for (const candidate of candidates.slice(0, 2)) {
      out.push({
        size,
        corners: candidate.corners,
        source: 'детектор',
        score: candidate.score,
        correlation: 0,
      });
    }
  }

  if (!out.length) return [];

  // Отбор по известной части кода: гипотеза, где читается GTIN, — настоящая.
  const expected = hints?.gtin ? gtinWords(hints.gtin) : [];
  if (expected.length) {
    for (const hypothesis of out) {
      const si: SymbolInfo = bySize(hypothesis.size);
      const probes = prefixProbes(si, expected[0].length);
      let mismatch = expected[0].length;
      for (const words of expected) {
        mismatch = Math.min(mismatch, prefixMismatch(frame, hypothesis.corners, si, probes, words));
      }
      hypothesis.score = -mismatch + hypothesis.score * 0.01;
    }
  }

  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

/** Попытки чтения разными бинаризаторами; на первом успешном останавливаемся. */export async function readWithFallbacks(
  imageData: ImageData,
  attempts: ScanOptions[] = defaultAttempts(),
): Promise<ScanAttempt[]> {
  const out: ScanAttempt[] = [];
  for (const attempt of attempts) {
    try {
      const results = await readDataMatrix(imageData, attempt);
      out.push({ label: attempt.label ?? 'по умолчанию', results });
      if (results.some(isDecoded)) break;
    } catch (error) {
      out.push({ label: attempt.label ?? 'по умолчанию', results: [], error: String(error) });
    }
  }
  return out;
}

/** Стандартная цепочка попыток: от простого к сложному. */
export function defaultAttempts(): (ScanOptions & { label: string })[] {
  return [
    { label: 'LocalAverage', binarizer: 'LocalAverage', tryDenoise: false },
    { label: 'GlobalHistogram', binarizer: 'GlobalHistogram', tryDenoise: false },
    { label: 'LocalAverage + денойз', binarizer: 'LocalAverage', tryDenoise: true },
    { label: 'FixedThreshold', binarizer: 'FixedThreshold', tryDenoise: false },
    { label: 'BoolCast', binarizer: 'BoolCast', tryDenoise: false },
  ];
}
