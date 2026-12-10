/**
 * Распознавание текста на этикетке.
 *
 * Распознавание идёт в браузере: снимок никуда не уходит, всё считается на
 * устройстве.
 *
 * Два пути, в порядке предпочтения:
 *
 * 1. **системный распознаватель** (`TextDetector`) — если браузер его умеет,
 *    работает мгновенно и ничего не качает; сегодня это Chrome за флагом
 *    и часть систем на Android;
 * 2. **локальный tesseract** — распознаватель на WebAssembly, лежит в
 *    поставке приложения и работает офлайн на любом устройстве.
 *
 * Путь выбирается сам, пользователю ничего выбирать не нужно.
 */

import { analyzeOcr, type OcrAnalysis, type OcrLine } from './ocrText';
import { readGtinBarcode, type GtinBarcode } from './barcode';
import type { PSM } from 'tesseract.js';

/** Прямоугольник в пикселях кадра. */
interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Что сделал распознаватель. */
export type OcrEngine = 'system' | 'tesseract';

/** Итог распознавания. */
export interface OcrResult {
  /** Чем распознано. */
  engine: OcrEngine;
  /** Распознанные строки с их положением на снимке. */
  lines: OcrLine[];
  /** Разбор: где GTIN, где серийный номер. */
  analysis: OcrAnalysis;
  /** GTIN, прочитанный со штрихкода на этикетке, если штрихкод есть. */
  barcode: GtinBarcode | null;
}

/** Ход распознавания для показа пользователю. */
export interface OcrProgress {
  /** Что сейчас делает распознаватель. */
  stage: string;
  /** Доля от 0 до 1; -1 — неизвестно. */
  ratio: number;
}

/** Символы, которые нужны для GTIN и серийного номера. */
const WHITELIST =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-./:;_ ';

/** Длинная сторона изображения для распознавания, px. */
const MAX_SIDE = 1800;

/** Есть ли в браузере системный распознаватель текста. */
export function systemOcrAvailable(): boolean {
  return typeof window !== 'undefined' && 'TextDetector' in window;
}

/**
 * Готовит кадр к распознаванию: кладёт пиксели на холст и масштабирует.
 *
 * Кадр приходит как `ImageData` — это набор пикселей, а не картинка, поэтому
 * в `drawImage` его передать нельзя: для этого есть `putImageData`. Когда
 * кадр нужно уменьшить, пиксели сначала кладутся на холст без изменений, а
 * уже потом холст тянется в нужный размер.
 */
function toCanvas(frame: ImageData): HTMLCanvasElement {
  const scale = Math.min(1, MAX_SIDE / Math.max(frame.width, frame.height));
  const width = Math.max(1, Math.round(frame.width * scale));
  const height = Math.max(1, Math.round(frame.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    if (scale === 1) {
      ctx.putImageData(frame, 0, 0);
    } else {
      // Пиксели кладём без изменений, а потом холст тянем в нужный размер.
      const full = document.createElement('canvas');
      full.width = frame.width;
      full.height = frame.height;
      full.getContext('2d')?.putImageData(frame, 0, 0);
      ctx.drawImage(full, 0, 0, width, height);
    }
  }
  return canvas;
}

/** Минимальный набор типов системного распознавателя. */
interface SystemTextDetector {
  detect(source: ImageBitmapSource): Promise<{
    rawValue: string;
    boundingBox: DOMRectReadOnly;
  }[]>;
}

interface SystemTextDetectorConstructor {
  new (options?: { langs?: string[] }): SystemTextDetector;
}

/** Распознавание системным распознавателем. */
async function runSystemOcr(
  frame: ImageData,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrLine[]> {
  const Constructor = (window as unknown as { TextDetector?: SystemTextDetectorConstructor })
    .TextDetector;
  if (!Constructor) throw new Error('системный распознаватель недоступен');
  const detector = new Constructor();
  const source = await createImageBitmap(toCanvas(frame));
  onProgress?.({ stage: 'Системный распознаватель читает текст…', ratio: -1 });
  const found = await detector.detect(source);
  source.close?.();
  return found
    .map((item) => ({
      text: (item.rawValue ?? '').trim(),
      box: {
        x: item.boundingBox.x,
        y: item.boundingBox.y,
        width: item.boundingBox.width,
        height: item.boundingBox.height,
      },
    }))
    .filter((line) => line.text.length > 0);
}

/** Путь к файлам распознавателя в поставке приложения. */
function assetUrl(name: string): string {
  return new URL(`tesseract/${name}`, window.location.href).href;
}

/** Загруженный распознаватель: тяжёлый, держим между запусками. */
let workerPromise: Promise<import('tesseract.js').Worker> | null = null;

/** Освобождает распознаватель, если он был запущен. */
export async function disposeOcr(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  if (!pending) return;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // Распознаватель и не запускался — освобождать нечего.
  }
}

/** Запускает локальный распознаватель (один раз на сессию). */
async function getWorker(
  onProgress?: (progress: OcrProgress) => void,
): Promise<import('tesseract.js').Worker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('tesseract.js');
      const worker = await createWorker('eng', 1, {
        workerPath: assetUrl('worker.min.js'),
        corePath: assetUrl('.').replace(/\/$/, ''),
        langPath: assetUrl('.').replace(/\/$/, ''),
        logger: (message: { status?: string; progress?: number }) => {
          onProgress?.({
            stage: message.status ?? 'Распознавание…',
            ratio: typeof message.progress === 'number' ? message.progress : -1,
          });
        },
      });
      await worker.setParameters({ tessedit_char_whitelist: WHITELIST });
      return worker;
    })();
  }
  return workerPromise;
}

/** Распознаёт кадр с заданной разметкой страницы и собирает строки. */
async function recognizeWith(
  worker: import('tesseract.js').Worker,
  frame: ImageData,
  psm: PSM,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrLine[]> {
  await worker.setParameters({ tessedit_pageseg_mode: psm });
  onProgress?.({ stage: 'Распознавание текста…', ratio: -1 });
  const { data } = await worker.recognize(toCanvas(frame), {}, { text: true, blocks: true });
  const lines: OcrLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        const text = (line.text ?? '').trim();
        if (!text) continue;
        const box: Rect = {
          x: line.bbox.x0,
          y: line.bbox.y0,
          width: line.bbox.x1 - line.bbox.x0,
          height: line.bbox.y1 - line.bbox.y0,
        };
        lines.push({
          text,
          box,
          confidence: typeof line.confidence === 'number' ? line.confidence / 100 : undefined,
        });
      }
    }
  }
  return lines;
}

/** Склеивает строки двух проходов, убирая повторы. */
function mergeLines(base: OcrLine[], extra: OcrLine[]): OcrLine[] {
  const out = [...base];
  for (const line of extra) {
    // Тот же текст рядом по вертикали — это одна и та же строка, увиденная
    // двумя проходами: показывать её дважды незачем.
    const duplicate = out.some(
      (other) => other.text === line.text && Math.abs(other.box.y - line.box.y) < 30,
    );
    if (duplicate) continue;
    out.push(line);
  }
  return out.sort((a, b) => a.box.y - b.box.y);
}

/**
 * Распознавание локальным tesseract.
 *
 * Сначала идёт обычная разметка страницы. Если в её результате нет строки с
 * GTIN, делается второй проход с разметкой «разбросанного текста»: на
 * этикетке надписи лежат отдельными кусками (цифры, маркировка, срок
 * годности), и обычная разметка их нередко пропускает, особенно когда на
 * кадре есть штрихкод — он тянет на себя всё внимание распознавателя.
 */
async function runTesseractOcr(
  frame: ImageData,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrLine[]> {
  const worker = await getWorker(onProgress);
  let lines = await recognizeWith(worker, frame, '3' as PSM, onProgress);
  if (!analyzeOcr(lines, null).gtin) {
    const extra = await recognizeWith(worker, frame, '11' as PSM, onProgress);
    if (extra.length) lines = mergeLines(lines, extra);
  }
  return lines;
}

/**
 * Распознаёт текст на снимке.
 *
 * Сначала пробуется системный распознаватель; если его нет или он не
 * справился, включается локальный tesseract.
 */
export async function runOcr(
  frame: ImageData | null | undefined,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrResult> {
  if (!frame || !frame.width || !frame.height) {
    throw new Error('нет кадра для распознавания');
  }
  // Штрихкод читается первым: GTIN с него надёжнее, чем из распознанного
  // текста, — там цифры не путаются с буквами, а контрольную цифру проверяет
  // сам декодер.
  onProgress?.({ stage: 'Читаем штрихкод…', ratio: -1 });
  const barcode = await readGtinBarcode(frame);
  if (systemOcrAvailable()) {
    try {
      const lines = await runSystemOcr(frame, onProgress);
      if (lines.length) {
        return { engine: 'system', lines, analysis: analyzeOcr(lines, barcode), barcode };
      }
    } catch {
      // Системный распознаватель не справился — переходим к локальному.
    }
  }
  const lines = await runTesseractOcr(frame, onProgress);
  return { engine: 'tesseract', lines, analysis: analyzeOcr(lines, barcode), barcode };
}
