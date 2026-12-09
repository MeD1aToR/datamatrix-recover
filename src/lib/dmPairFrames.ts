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
    const itemCorners = item.corners ?? scaleCorners(corners, first.frame, item.frame);
    if (!itemCorners) {
      return {
        code: null,
        problems: [
          `Кадр «${item.label}» снят в другом ракурсе — положение символа на нём ` +
            'не переносится автоматически. Укажите углы символа вручную.',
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
