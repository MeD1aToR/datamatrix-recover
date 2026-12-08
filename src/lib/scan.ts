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

import { recoverFromDetector, recoverSymbolReport, type RecoveryHints } from './dmPipeline';
import type { SymbolCorners } from './dmRecover';

let prepared = false;

/** Настраивает загрузку wasm из public/wasm. Вызывается один раз. */
export function prepareScanner(): void {
  if (prepared) return;
  prepared = true;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) => {
        if (path.endsWith('.wasm')) {
          return new URL('wasm/zxing_reader.wasm', document.baseURI).href;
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
export function isGs1(result: ReadResult): boolean {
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
  /** Чем получено: обычное чтение, по стёртым словам, по подсказкам или мягкое чтение. */
  mode: 'decoded' | 'erasures' | 'hints' | 'structure' | 'soft';
  /** Сколько кодовых слов исправлено. */
  errors: number;
  /** Размер символа в модулях. */
  size: number;
  /** Найдены ли в тексте введённые значения. */
  confirmed: { gtin: boolean; sn: boolean };
  /** Восстановлена только известная часть: подпись (91)/(92) — нет. */
  partial?: boolean;
  /** Почему восстановление неполное. */
  note?: string;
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
 */
export async function recoverFromPositions(
  positions: { position: SymbolCorners; imageData: ImageData }[],
  hints?: RecoveryHints,
): Promise<RecoveryOutcome> {
  const problems: string[] = [];
  /** Частичный результат: известная часть подтверждена, подпись — нет. */
  let partial: RecoveredResult | null = null;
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
        partial: recovered.code.partial,
        note: recovered.code.note,
      };
      // Частичный результат не прерывает поиск: на другой позиции символ
      // может прочитаться целиком.
      if (recovered.code.partial) {
        if (!partial) partial = result;
        continue;
      }
      return { result, problems: [] };
    }
    if (recovered.problems.length && !problems.length) problems.push(...recovered.problems);
  }
  return {
    result: partial,
    problems: partial ? [] : problems.length ? problems : [],
  };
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
  /** Частичный результат: известная часть подтверждена, подпись — нет. */
  let partial: RecoveredResult | null = null;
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
        partial: found.code.partial,
        note: found.code.note,
      };
      // Частичный результат не прерывает поиск: на другом кадре символ
      // может прочитаться целиком.
      if (found.code.partial) {
        if (!partial) partial = result;
        continue;
      }
      return { result, problems: [] };
    }
    if (found.problems.length && !problems.length) problems.push(...found.problems);
  }
  return { result: partial, problems: partial ? [] : problems };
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
  /** Частичный результат: известная часть подтверждена, подпись — нет. */
  let partial: RecoveredResult | null = null;

  for (const binarizer of binarizers) {
    const results = await readBarcodes(imageData, baseReaderOptions({ binarizer, returnErrors: true }));
    for (const result of results) {
      if (!result.position) continue;
      positions.push({ position: result.position, imageData });
    }
  }

  // Частичный результат не завершает поиск: полное восстановление важнее,
  // поэтому следующий путь всё равно пробуется.
  if (positions.length) {
    const byPositions = await recoverFromPositions(positions, hints);
    if (byPositions.result) {
      if (!byPositions.result.partial) return { ...byPositions, ms: Date.now() - started };
      if (!partial) partial = byPositions.result;
    }
    if (byPositions.problems.length && !problems.length) problems.push(...byPositions.problems);
  }

  // zxing символ не нашёл — а восстановлению нужны углы. Ищем символ своим
  // детектором: он находит сетку и на замазанном коде. Путь работает и без
  // подсказок — тогда отбор гипотез идёт по структуре символа.
  {
    const found = await recoverByOwnDetector([{ label: 'кадр', imageData }], hints);
    if (found.result) {
      if (!found.result.partial) return { ...found, ms: Date.now() - started };
      if (!partial) partial = found.result;
    }
    if (found.problems.length && !problems.length) problems.push(...found.problems);
  }

  return {
    result: partial,
    problems: partial
      ? []
      : problems.length
        ? problems
        : ['Восстановить не удалось: повреждений слишком много или код на кадре не найден.'],
    ms: Date.now() - started,
  };
}

/** Попытки чтения разными бинаризаторами; на первом успешном останавливаемся. */
export async function readWithFallbacks(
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
