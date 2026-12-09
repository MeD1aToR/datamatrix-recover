/**
 * Конвейер восстановления по двум кадрам.
 *
 * Ядро восстановления (dmPair.ts) работает с кодовыми словами. Здесь — часть
 * от пикселей до кодовых слов: где в кадре стоит символ, как снять сетку и
 * как перенести положение символа с одного кадра на другой.
 *
 * Второй кадр нужен потому, что на сильно размытом снимке портится зона
 * контрольных слов, и проверить содержимое без них нечем. Второй источник
 * (реставрация, апскейл, другая бинаризация) даёт второе мнение о том, какие
 * контрольные слова верны, а какие повреждены.
 */

import { bySize, codewordsFromBitMatrix } from './dm';
import { detectCandidatesBySize } from './dmDetect';
import {
  calibratePhase,
  readingsForValues,
  sampleGrid,
  windowRadius,
  type Frame,
  type RecoveryHints,
  type SymbolCorners,
} from './dmRecover';
import { recoverFromPair, type PairReading, type PairResult } from './dmPair';
import { luma } from './pixels';
import { reedSolomonDecode } from './rs';

/** Кадр для восстановления по паре. */
export interface PairFrameInput {
  /** Название кадра — для отчёта. */
  label: string;
  /** Пиксели кадра. */
  frame: Frame;
  /** Углы символа; если не заданы — переносятся с первого кадра. */
  corners?: SymbolCorners;
}

/** Настройки восстановления по паре кадров. */
export interface PairFramesOptions {
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Размер символа в модулях. */
  size: number;
  /** Углы символа на первом кадре. */
  corners: SymbolCorners;
  /** Максимум расхождений в зоне контрольных слов, при котором перебор идёт. */
  maxSpots?: number;
  /** Ограничение по времени, мс. */
  timeLimitMs?: number;
  /** Отмена перебора. */
  isCancelled?: () => boolean;
  /** Прогресс перебора: сделано и всего комбинаций. */
  onProgress?: (done: number, total: number) => void;
}

/** Размеры кадра — для переноса углов. */
export interface FrameSize {
  width: number;
  height: number;
}

/**
 * Переносит углы символа с одного кадра на другой.
 *
 * Перенос возможен, только если кадры сняты с одного и того же места и
 * отличаются только масштабом: пропорции сторон должны совпадать. Иначе
 * возвращается null — положение символа на таком кадре надо искать заново.
 */
export function scaleCorners(
  corners: SymbolCorners,
  from: FrameSize,
  to: FrameSize,
): SymbolCorners | null {
  const ratioX = to.width / from.width;
  const ratioY = to.height / from.height;
  if (!(ratioX > 0) || !(ratioY > 0)) return null;
  // Расхождение пропорций больше 3 % — это другой снимок, а не другой масштаб.
  if (Math.abs(ratioX / ratioY - 1) > 0.03) return null;
  const point = (p: { x: number; y: number }) => ({ x: p.x * ratioX, y: p.y * ratioY });
  return {
    topLeft: point(corners.topLeft),
    topRight: point(corners.topRight),
    bottomRight: point(corners.bottomRight),
    bottomLeft: point(corners.bottomLeft),
  };
}

/**
 * Углы по крупному тёмному блоку кадра.
 *
 * Чистый символ (реставрация, скриншот, картинка из интернета) — это тёмный
 * квадрат на светлом фоне, и его границы находятся прямо. Детектор на таких
 * картинках часто промахивается: он ищет сетки мелких модулей, а модуль
 * чистого символа крупный.
 */
function darkBoxCorners(frame: Frame): SymbolCorners | null {
  let sum = 0;
  const count = frame.width * frame.height;
  for (let i = 0; i < count; i += 1) sum += luma(frame.data, i * 4);
  const threshold = (sum / count) * 0.8;
  let minX = frame.width;
  let minY = frame.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < frame.height; y += 1) {
    for (let x = 0; x < frame.width; x += 1) {
      if (luma(frame.data, (y * frame.width + x) * 4) >= threshold) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return {
    topLeft: { x: minX, y: minY },
    topRight: { x: maxX + 1, y: minY },
    bottomRight: { x: maxX + 1, y: maxY + 1 },
    bottomLeft: { x: minX, y: maxY + 1 },
  };
}

/** Читается ли символ по этим углам: Reed-Solomon должен сойтись. */
function readsCleanly(frame: Frame, corners: SymbolCorners, size: number): boolean {
  const si = bySize(size);
  try {
    const words = readFrameWords(frame, corners, size);
    return reedSolomonDecode(words, si) !== null;
  } catch {
    return false;
  }
}

/**
 * Ищет символ на кадре, когда положение перенести нельзя.
 *
 * Второй кадр часто снят иначе (другой ракурс, обрезка, другой размер), и
 * требовать от человека ручную разметку — лишняя работа. Пути проверяются
 * по одному правилу: нашлись углы, по которым код реально читается.
 */
export function detectCorners(frame: Frame, size: number): SymbolCorners | null {
  // Чистый символ: границы тёмного блока.
  const box = darkBoxCorners(frame);
  if (box && readsCleanly(frame, box, size)) return box;

  // Свой детектор: кандидаты проверяются тем же правилом.
  for (const [candidateSize, candidates] of detectCandidatesBySize(frame, [size], { budgetMs: 2000 })) {
    if (candidateSize !== size) continue;
    for (const candidate of candidates.slice(0, 12)) {
      if (readsCleanly(frame, candidate.corners, size)) return candidate.corners;
    }
  }
  return null;
}

/**
 * Читает кадр в кодовые слова символа.
 *
 * Сетка ставится по углам, сдвиг подбирается по известной части кода, а
 * ширина окна локальных уровней выбирается та, при которой известная часть
 * читается лучше всего.
 */
export function readFrameWords(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): number[] {
  const si = bySize(size);
  const phase = calibratePhase(frame, corners, size, hints);
  const values = sampleGrid(
    frame,
    corners,
    size,
    phase.du,
    phase.dv,
    windowRadius(corners, size),
  );
  const readings = readingsForValues(values, size, hints);
  const best = readings[0];
  return codewordsFromBitMatrix(best.matrix, si);
}

/**
 * Восстановление кода по двум кадрам одного символа.
 *
 * Положение символа берётся с первого кадра; на второй оно переносится по
 * масштабу (если кадры отличаются только размером) или берётся из настроек.
 */
export function recoverFromPairFrames(
  inputs: PairFrameInput[],
  options: PairFramesOptions,
): PairResult {
  if (inputs.length < 2) {
    return { code: null, problems: ['Нужны два кадра одного символа.'] };
  }
  const { size, corners, hints } = options;
  const first = inputs[0];
  const readings: PairReading[] = [];
  for (const item of inputs) {
    // Положение символа: свои углы, перенос по масштабу или поиск детектором.
    const itemCorners =
      item.corners ??
      scaleCorners(corners, first.frame, item.frame) ??
      detectCorners(item.frame, size);
    if (!itemCorners) {
      return {
        code: null,
        problems: [
          `Кадр «${item.label}» снят в другом ракурсе — положение символа на нём ` +
            'не переносится автоматически, и детектор не нашёл символ. ' +
            'Укажите углы символа вручную.',
        ],
      };
    }
    readings.push({
      label: item.label,
      size,
      words: readFrameWords(item.frame, itemCorners, size, hints),
    });
  }
  return recoverFromPair(readings, {
    hints,
    maxSpots: options.maxSpots,
    timeLimitMs: options.timeLimitMs,
    isCancelled: options.isCancelled,
    onProgress: options.onProgress,
  });
}
