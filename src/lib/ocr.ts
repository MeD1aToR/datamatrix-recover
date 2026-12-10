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
import { boxToRotated, boxToSource, estimateTextAngle, rotateFrame, unrotateBox, type OcrTransform } from './ocrAngle';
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

/**
 * Символы для повторного, уточняющего чтения.
 *
 * В маркировке используются только цифры и прописные буквы. Строчные в белом
 * списке мешают: распознаватель охотнее выбирает «a», чем «Q», и номер
 * получается вроде «000006JL16aD4» вместо «000006JL16ADQ».
 */
const WHITELIST_UPPER = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-./:;_ ';

/** Длинная сторона изображения для распознавания, px. */
const MAX_SIDE = 1800;

/** Длинная сторона кадра для локального распознавателя, px. */
const OCR_SIDE = 600;

/**
 * Сколько времени отводится распознанию текста, мс.
 *
 * Распознавание идёт в браузере и должно укладываться в ожидание человека.
 * Если времени не хватило, приложение отдаёт то, что успело, — лучше
 * показать часть результата, чем ждать минуту.
 */
const OCR_BUDGET_MS = 20000;

/**
 * Сколько строк перечитывается в полном разрешении.
 *
 * Перечитывание дорогое: каждая строка — это ещё два прохода распознавателя.
 * Поэтому уточняются только строки, похожие на данные, и только несколько
 * самых вероятных.
 */
const REFINE_LINES = 3;

/**
 * Во сколько раз строка увеличивается перед повторным распознаванием.
 *
 * Мелкий точечный шрифт распознаватель читает плохо, а увеличенный — уже
 * заметно лучше: буквы становятся выше, и путаниц «Q» с «A» становится
 * меньше.
 */
const REFINE_SCALE = 2;

/** Есть ли в браузере системный распознаватель текста. */
export function systemOcrAvailable(): boolean {
  return typeof window !== 'undefined' && 'TextDetector' in window;
}

/**
 * Кадр на холст без изменений: для системного распознавателя.
 *
 * Кадр приходит как `ImageData` — это набор пикселей, а не картинка, поэтому
 * в `drawImage` его передать нельзя: для этого есть `putImageData`. Когда
 * кадр нужно уменьшить, пиксели сначала кладутся на холст без изменений, а
 * уже потом холст тянется в нужный размер.
 *
 * Возвращается и масштаб: рамки системный распознаватель отдаёт в координатах
 * холста, а на снимке они должны лежать на своих местах.
 */
function toCanvas(frame: ImageData): { canvas: HTMLCanvasElement; scaleX: number; scaleY: number } {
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
  return {
    canvas,
    scaleX: frame.width / width,
    scaleY: frame.height / height,
  };
}

/**
 * Бинаризация по локальному среднему: пиксель тёмный, если он темнее
 * среднего по своему окружению.
 *
 * На снимке этикетки освещение неровное: одна часть в тени, другая в
 * блике. Один общий порог либо теряет текст в тени, либо выжигает его в
 * блике. Локальное средство выравнивает фон, и надписи остаются читаемыми.
 * Заодно распознавание идёт быстрее: на чёрно-белой картинке ему не надо
 * разбираться с оттенками.
 */
function binarize(frame: ImageData): ImageData {
  const { width, height, data } = frame;
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      rowSum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowSum;
    }
  }
  const radius = Math.max(8, Math.round(Math.min(width, height) / 40));
  const out = new ImageData(width, height);
  const dst = out.data;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * stride + (x1 + 1)] -
        integral[y0 * stride + (x1 + 1)] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];
      const mean = sum / area;
      const i = (y * width + x) * 4;
      const value = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      const shade = value < mean - 12 ? 0 : 255;
      dst[i] = shade;
      dst[i + 1] = shade;
      dst[i + 2] = shade;
      dst[i + 3] = 255;
    }
  }
  return out;
}

/**
 * Кадр для локального распознавателя: чёрно-белый и не длиннее OCR_SIDE.
 *
 * Уменьшение берёт ближайшего соседа, чтобы штрихи остались резкими: на
 * размытой картинке распознавателю важнее чёткие границы, чем плавные
 * переходы.
 */
function prepareFrame(binary: ImageData): HTMLCanvasElement {
  const scale = Math.min(1, OCR_SIDE / Math.max(binary.width, binary.height));
  const width = Math.max(1, Math.round(binary.width * scale));
  const height = Math.max(1, Math.round(binary.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.imageSmoothingEnabled = false;
  const full = document.createElement('canvas');
  full.width = binary.width;
  full.height = binary.height;
  full.getContext('2d')?.putImageData(binary, 0, 0);
  ctx.drawImage(full, 0, 0, width, height);
  return canvas;
}

/**
 * Вырезает кусок кадра.
 */
function cropFrame(frame: ImageData, x: number, y: number, width: number, height: number): ImageData {
  const w = Math.max(1, Math.min(width, frame.width - x));
  const h = Math.max(1, Math.min(height, frame.height - y));
  const out = new ImageData(w, h);
  for (let row = 0; row < h; row += 1) {
    const from = ((y + row) * frame.width + x) * 4;
    out.data.set(frame.data.subarray(from, from + w * 4), row * w * 4);
  }
  return out;
}

/**
 * Обрезает кадр по чернилам: пустые поля убираются.
 *
 * Грубый проход находит строку по тому, что успел прочитать, и часто обрезает
 * хвост: последние буквы читаются хуже, и рамка заканчивается раньше текста.
 * На полном разрешении чернила видны все, и рамку можно довести до конца.
 */
function trimToInk(frame: ImageData): { frame: ImageData; box: Rect } | null {
  const { width, height, data } = frame;
  const columns = new Int32Array(width);
  const rows = new Int32Array(height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4] < 128) {
        columns[x] += 1;
        rows[y] += 1;
      }
    }
  }
  let x0 = -1;
  let x1 = -1;
  let y0 = -1;
  let y1 = -1;
  for (let x = 0; x < width; x += 1) {
    if (columns[x] > 0) {
      if (x0 < 0) x0 = x;
      x1 = x;
    }
  }
  for (let y = 0; y < height; y += 1) {
    if (rows[y] > 0) {
      if (y0 < 0) y0 = y;
      y1 = y;
    }
  }
  if (x0 < 0 || y0 < 0) return null;
  const pad = 2;
  x0 = Math.max(0, x0 - pad);
  x1 = Math.min(width - 1, x1 + pad);
  y0 = Math.max(0, y0 - pad);
  y1 = Math.min(height - 1, y1 + pad);
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  return { frame: cropFrame(frame, x0, y0, w, h), box: { x: x0, y: y0, width: w, height: h } };
}

/**
 * Увеличивает кадр в целое число раз — без размытия.
 */
function scaleFrame(frame: ImageData, factor: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(frame.width * factor));
  canvas.height = Math.max(1, Math.round(frame.height * factor));
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.imageSmoothingEnabled = false;
  const source = document.createElement('canvas');
  source.width = frame.width;
  source.height = frame.height;
  source.getContext('2d')?.putImageData(frame, 0, 0);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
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
  const { canvas, scaleX, scaleY } = toCanvas(frame);
  const source = await createImageBitmap(canvas);
  onProgress?.({ stage: 'Системный распознаватель читает текст…', ratio: -1 });
  const found = await detector.detect(source);
  source.close?.();
  return found
    .map((item) => ({
      text: (item.rawValue ?? '').trim(),
      box: {
        // Распознаватель отдаёт рамку в координатах уменьшенного холста —
        // на снимке она должна лежать на своём месте.
        x: item.boundingBox.x * scaleX,
        y: item.boundingBox.y * scaleY,
        width: item.boundingBox.width * scaleX,
        height: item.boundingBox.height * scaleY,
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
  canvas: HTMLCanvasElement,
  psm: PSM,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrLine[]> {
  await worker.setParameters({ tessedit_pageseg_mode: psm });
  onProgress?.({ stage: 'Распознавание текста…', ratio: -1 });
  const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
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

/**
 * Склеивает строки двух проходов, убирая повторы.
 *
 * Допуск по вертикали считается от высоты кадра: иначе на крупном снимке
 * одна и та же строка, увиденная двумя проходами, сочтётся разными.
 */
function mergeLines(base: OcrLine[], extra: OcrLine[], tolerance: number): OcrLine[] {
  const out = [...base];
  for (const line of extra) {
    // Тот же текст рядом по вертикали — это одна и та же строка, увиденная
    // двумя проходами: показывать её дважды незачем.
    const duplicate = out.some(
      (other) => other.text === line.text && Math.abs(other.box.y - line.box.y) < tolerance,
    );
    if (duplicate) continue;
    out.push(line);
  }
  return out.sort((a, b) => a.box.y - b.box.y);
}

/**
 * Насколько удачен разбор: GTIN важнее серийного номера, а номер — тем
 * длиннее, тем лучше. По этой оценке выбирается лучший из поворотов.
 */
function scoreAnalysis(analysis: OcrAnalysis): number {
  let score = 0;
  if (analysis.gtin) score += 100;
  if (analysis.sn) {
    score += 40;
    score += Math.min(20, analysis.sn.value.length);
  }
  return score;
}

/**
 * Куски строки: колонки с чернилами, разделённые пустыми промежутками.
 *
 * Нужны, чтобы отделить номер от подписи: в строке «SN 000006JL16ADQ» знаки
 * номера идут последними, и их можно вырезать по кускам.
 */
function inkGroups(frame: ImageData, minGap: number): { x0: number; x1: number }[] {
  const { width, height, data } = frame;
  const columns = new Int32Array(width);
  for (let x = 0; x < width; x += 1) {
    let count = 0;
    for (let y = 0; y < height; y += 1) {
      if (data[(y * width + x) * 4] < 128) count += 1;
    }
    columns[x] = count;
  }
  const groups: { x0: number; x1: number }[] = [];
  let start = -1;
  let gap = 0;
  for (let x = 0; x < width; x += 1) {
    if (columns[x] > 0) {
      if (start < 0) start = x;
      gap = 0;
      continue;
    }
    if (start < 0) continue;
    gap += 1;
    if (gap >= minGap) {
      groups.push({ x0: start, x1: x - gap });
      start = -1;
      gap = 0;
    }
  }
  if (start >= 0) groups.push({ x0: start, x1: width - 1 });
  return groups;
}

/**
 * Длина номера в строке: последнее слово, если оно похоже на номер.
 *
 * Возвращает 0, если номер в строке не выделяется: тогда резать строку не на
 * что, и читать её надо целиком.
 */
function valueLength(text: string): number {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const last = tokens[tokens.length - 1];
  const length = last.replace(/[^0-9A-Za-z]/g, '').length;
  if (length < 5) return 0;
  // Похоже на номер: есть цифры и буквы либо одни цифры подлиннее.
  const digits = (last.match(/\d/g) ?? []).length;
  const letters = (last.match(/[A-Za-z]/g) ?? []).length;
  if (!digits) return 0;
  if (!letters && digits < 8) return 0;
  return length;
}

/**
 * Строка, прочитанная заново — в полном разрешении.
 */
interface RefinedLine {
  /** Все прочтения строки: лучшее — первым. */
  readings: string[];
  /** Прочтение, собранное по отдельным знакам, — самое точное. */
  precise?: string;
  /** Уверенность лучшего прочтения, 0..1. */
  confidence?: number;
  /** Рамка строки в координатах повёрнутого кадра. */
  box: Rect;
}

/**
 * Число знаков в строке: по нему выбирается лучшее прочтение.
 *
 * Учитываются только буквы и цифры: пробелы и точки длины не добавляют.
 */
function readableLength(text: string): number {
  return text.replace(/[^0-9A-Za-z]/g, '').length;
}

/**
 * Похоже ли на строку с данными: много цифр или смесь букв и цифр.
 *
 * По этому признаку выбираются строки, которые стоит перечитать в полном
 * разрешении: рекламный текст перечитывать незачем.
 */
function dataScore(text: string): number {
  const digits = (text.match(/\d/g) ?? []).length;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  if (digits >= 8) return digits * 2 + letters;
  if (digits >= 3 && letters >= 2) return digits * 2 + letters;
  return 0;
}

/**
 * Перечитывает строку в полном разрешении.
 *
 * Грубый проход работает с уменьшенным кадром: надписи на этикетке мелкие, и
 * на таком масштабе хвост строки теряется или читается как мусор. Тонкий
 * проход берёт ту же строку из повёрнутого кадра в полном разрешении, обрезает
 * её по чернилам (чтобы не осталось пустых полей) и читает дважды разными
 * способами: «строка» и «одно слово». Лучшее прочтение побеждает, остальные
 * показываются человеку как варианты.
 */
async function refineLine(
  worker: import('tesseract.js').Worker,
  binary: ImageData,
  box: Rect,
  onProgress?: (progress: OcrProgress) => void,
): Promise<RefinedLine | null> {
  const padX = Math.max(12, Math.round(box.width * 0.35));
  const padY = Math.max(6, Math.round(box.height * 0.3));
  const x = Math.max(0, Math.round(box.x - padX));
  const y = Math.max(0, Math.round(box.y - padY));
  const width = Math.min(binary.width - x, Math.round(box.width + padX * 2));
  const height = Math.min(binary.height - y, Math.round(box.height + padY * 2));
  if (width < 24 || height < 10) return null;
  const trimmed = trimToInk(cropFrame(binary, x, y, width, height));
  if (!trimmed) return null;
  // Обрезка не должна захватывать соседние строки: тогда это не та строка.
  if (trimmed.box.height > box.height * 2.2 || trimmed.box.width > box.width * 3) return null;

  const canvas = scaleFrame(trimmed.frame, REFINE_SCALE);
  const readings: string[] = [];
  let confidence = 0;
  // Уточняющее чтение — только прописные и цифры: в маркировке других знаков
  // нет, а строчные буквы сбивают распознаватель с толку.
  await worker.setParameters({ tessedit_char_whitelist: WHITELIST_UPPER });
  for (const psm of ['7', '8'] as PSM[]) {
    const lines = await recognizeWith(worker, canvas, psm, onProgress);
    const text = lines
      .map((line) => line.text)
      .join(' ')
      .trim();
    if (!text) continue;
    readings.push(text);
    confidence = Math.max(confidence, lines[0]?.confidence ?? 0);
  }
  if (!readings.length) return null;
  // Лучшее прочтение — самое длинное: строка, прочитанная целиком, полезнее
  // обрывка из одного знака.
  readings.sort((a, b) => readableLength(b) - readableLength(a));
  const refinedBox = {
    x: x + trimmed.box.x,
    y: y + trimmed.box.y,
    width: trimmed.box.width,
    height: trimmed.box.height,
  };

  // Номер читается отдельно от подписи. В строке «SN 000006JL16ADQ» номер —
  // последние знаки, а вокруг может быть мусор от соседних строк: из-за него
  // хвост номера читается плохо. Значит номер вырезается по кускам строки и
  // читается заново.
  const length = valueLength(readings[0]);
  let precise: string | undefined;
  if (length >= 5) {
    const groups = inkGroups(trimmed.frame, 4);
    if (groups.length >= length + 2) {
      const slice = groups.slice(groups.length - length);
      const x0 = Math.max(0, slice[0].x0 - 4);
      const x1 = Math.min(trimmed.frame.width - 1, slice[slice.length - 1].x1 + 4);
      const part = cropFrame(trimmed.frame, x0, 0, x1 - x0 + 1, trimmed.frame.height);
      const partCanvas = scaleFrame(part, REFINE_SCALE);
      for (const psm of ['7', '8'] as PSM[]) {
        const lines = await recognizeWith(worker, partCanvas, psm, onProgress);
        const text = lines
          .map((line) => line.text)
          .join(' ')
          .trim();
        if (!text) continue;
        readings.push(text);
        confidence = Math.max(confidence, lines[0]?.confidence ?? 0);
      }

      // Знаки по отдельности. Разбор строки целиком может склеить два знака
      // в один или разбить одно на два; по кускам этого не происходит, и
      // количество знаков известно заранее. Но такое прочтение берётся только
      // если оно похоже на разбор строки — иначе это шум.
      const chars: string[] = [];
      const partGroups = inkGroups(part, 4);
      if (partGroups.length === length) {
        // Один знак читается иначе, чем строка: у режима «одна строка» на
        // одиночной цифре распознаватель часто не отвечает вовсе. Поэтому
        // знак читается вторым режимом, а если и он молчит — третьим.
        await worker.setParameters({ tessedit_char_whitelist: WHITELIST });
        for (const group of partGroups) {
          const glyph = cropFrame(part, group.x0 - 3, 0, group.x1 - group.x0 + 7, part.height);
          const glyphCanvas = scaleFrame(glyph, 4);
          let text = '';
          for (const psm of ['10', '8', '13'] as PSM[]) {
            const lines = await recognizeWith(worker, glyphCanvas, psm, onProgress);
            text = lines
              .map((line) => line.text)
              .join('')
              .trim();
            if (text) break;
          }
          chars.push(text[0] ?? '');
        }
        await worker.setParameters({ tessedit_char_whitelist: WHITELIST_UPPER });
        const assembled = chars.join('');
        if (assembled.length === length && /\d/.test(assembled)) {
          const reference = readings[0].replace(/[^0-9A-Za-z]/g, '').slice(-length);
          let same = 0;
          for (let i = 0; i < Math.min(reference.length, assembled.length); i += 1) {
            if (reference[i] === assembled[i]) same += 1;
          }
          if (reference.length && same / reference.length >= 0.5) precise = assembled;
        }
      }
    }
  }

  return { readings, precise, confidence, box: refinedBox };
}

/**
 * Один проход распознавания: кадр поворачивается, готовится и читается.
 *
 * Возвращаются строки в координатах исходного снимка: распознаватель видит
 * уменьшенную повёрнутую копию, а человек сверяет результат с оригиналом, и
 * рамка должна лежать на той же надписи.
 */
interface OcrPass {
  /** Строки в координатах исходного снимка. */
  lines: OcrLine[];
  /** Рамки строк в повёрнутом кадре — по ним строки перечитываются. */
  rotatedBoxes: Rect[];
  /** Как строки перенести обратно на снимок. */
  transform: OcrTransform;
  /** Насколько удачно разобран этот проход. */
  score: number;
}

async function runPass(
  worker: import('tesseract.js').Worker,
  frame: ImageData,
  degrees: number,
  psm: PSM,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrPass> {
  const rotated = degrees === 0 ? frame : rotateFrame(frame, degrees);
  const binary = binarize(rotated);
  const canvas = prepareFrame(binary);
  const found = await recognizeWith(worker, canvas, psm, onProgress);
  const transform: OcrTransform = {
    degrees,
    preparedWidth: canvas.width,
    preparedHeight: canvas.height,
    rotatedWidth: rotated.width,
    rotatedHeight: rotated.height,
    sourceWidth: frame.width,
    sourceHeight: frame.height,
  };
  // Рамки приходят в координатах подготовленного кадра: сперва в повёрнутый
  // кадр, потом на исходный снимок.
  const rotatedBoxes = found.map((line) => boxToRotated(line.box, transform));
  const sourceLines: OcrLine[] = found.map((line) => ({
    ...line,
    box: boxToSource(line.box, transform),
  }));
  return {
    lines: sourceLines,
    rotatedBoxes,
    transform,
    score: scoreAnalysis(analyzeOcr(sourceLines, null)),
  };
}

/**
 * Тонкий проход: строки с данными перечитываются в полном разрешении.
 *
 * Перечитывание идёт после того, как выбран поворот: уточнять все повороты
 * незачем — это в несколько раз дороже, а выигрывает всё равно один.
 */
async function refinePass(
  worker: import('tesseract.js').Worker,
  frame: ImageData,
  pass: OcrPass,
  deadline: number,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrPass> {
  const degrees = pass.transform.degrees;
  const rotated = degrees === 0 ? frame : rotateFrame(frame, degrees);
  const binary = binarize(rotated);
  const order = pass.lines
    .map((line, index) => ({ index, score: dataScore(line.text) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, REFINE_LINES);

  const lines = [...pass.lines];
  for (const item of order) {
    if (Date.now() > deadline) break;
    const box = pass.rotatedBoxes[item.index];
    if (!box) continue;
    const better = await refineLine(worker, binary, box, onProgress);
    if (!better) continue;
    const coarse = lines[item.index];
    // Грубое прочтение не теряется: уточнение выигрывает только когда в нём
    // больше знаков. Иначе плохо обрезанный кусок испортил бы хорошую строку.
    const readings = [coarse.text, ...better.readings];
    const best = readings.reduce((a, b) => (readableLength(b) > readableLength(a) ? b : a));
    const alternatives = readings.filter((value) => value !== best);
    // Прочтение по знакам показывается рядом: человек видит, из чего выбрать.
    if (better.precise && !alternatives.includes(better.precise)) alternatives.push(better.precise);
    if (best === coarse.text) {
      lines[item.index] = { ...coarse, alternatives, precise: better.precise };
      continue;
    }
    lines[item.index] = {
      text: best,
      box: unrotateBox(better.box, pass.transform),
      confidence: better.confidence,
      alternatives,
      precise: better.precise,
    };
  }
  // Белый список возвращается: следующий запуск распознавания начинается с
  // грубого прохода, которому нужны и строчные буквы.
  await worker.setParameters({ tessedit_char_whitelist: WHITELIST });
  return { ...pass, lines, score: scoreAnalysis(analyzeOcr(lines, null)) };
}

/**
 * Распознавание локальным tesseract.
 *
 * Этикетку часто снимают сбоку, и тогда надписи лежат под углом: обычный
 * распознаватель такой текст не берёт. Поэтому сначала оценивается наклон
 * текста и кадр поворачивается; дальше пробуется поворот на 90° больше и
 * исходный кадр. Из всех попыток выбирается та, где разбор удался лучше.
 *
 * Если GTIN так и не нашёлся, делается ещё один проход с разметкой
 * «разбросанного текста»: надписи на этикетке лежат отдельными кусками, и
 * обычная разметка их нередко пропускает, особенно когда на кадре есть
 * штрихкод — он тянет на себя всё внимание распознавателя.
 *
 * Всё уложено в бюджет времени: лучше показать то, что успело, чем ждать
 * минуту.
 */
async function runTesseractOcr(
  frame: ImageData,
  onProgress?: (progress: OcrProgress) => void,
): Promise<OcrLine[]> {
  const worker = await getWorker(onProgress);
  const deadline = Date.now() + OCR_BUDGET_MS;
  const angle = estimateTextAngle(frame);
  const angles: number[] = [];
  if (angle && angle.weight >= 0.2) {
    angles.push(angle.degrees);
    angles.push((angle.degrees + 90) % 180);
  }
  angles.push(0);

  let best: OcrPass | null = null;
  for (const degrees of angles) {
    if (Date.now() > deadline) break;
    const pass = await runPass(worker, frame, degrees, '3' as PSM, onProgress);
    if (!best || pass.score > best.score) best = pass;
    // GTIN и серийный номер найдены — лучше уже некуда.
    if (best.score >= 160) break;
  }
  if (!best) return [];

  if (best.score < 100 && Date.now() < deadline) {
    // Запасной проход — на том же повороте, что и удачный: строки обоих
    // проходов должны быть в одних координатах, иначе они не склеятся.
    const extra = await runPass(worker, frame, best.transform.degrees, '11' as PSM, onProgress);
    if (extra.lines.length) {
      best = {
        ...best,
        lines: mergeLines(best.lines, extra.lines, frame.height / 20),
        rotatedBoxes: [...best.rotatedBoxes, ...extra.rotatedBoxes],
      };
    }
  }

  // Тонкий проход: строки с данными перечитываются в полном разрешении.
  // Делается один раз — для поворота, который уже выбран.
  if (Date.now() < deadline) {
    best = await refinePass(worker, frame, best, deadline, onProgress);
  }
  return best.lines;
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
