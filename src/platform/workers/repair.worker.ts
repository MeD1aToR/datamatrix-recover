/// <reference lib="webworker" />

/**
 * Воркер починки символа.
 *
 * Починка считается долго: перебираются положения сетки, а для каждого — наборы
 * стёртых слов. Поэтому она вынесена в отдельный поток: интерфейс не замирает.
 */

import { repairSymbol, type ModuleRef } from '../../lib/dmRepair';
import type { Frame, RecoveredCode, RecoveryHints, SymbolCorners } from '../../lib/dmRecover';

/** Запрос на починку. */
export interface RepairRequest {
  type: 'start';
  /** Пиксели кадра RGBA. */
  data: ArrayBuffer;
  width: number;
  height: number;
  /** Углы символа на кадре. */
  corners: SymbolCorners;
  /** Размер символа в модулях. */
  size: number;
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Отмеченные человеком модули. */
  marked: ModuleRef[];
}

/** Ответ воркера: код восстановлен или нет. */
export interface RepairDone {
  type: 'done';
  code: RecoveredCode | null;
  problems: string[];
}

self.onmessage = (event: MessageEvent<RepairRequest>) => {
  const message = event.data;
  if (message.type !== 'start') return;
  const frame: Frame = {
    data: new Uint8ClampedArray(message.data),
    width: message.width,
    height: message.height,
  };
  const result = repairSymbol(frame, message.corners, message.size, {
    hints: message.hints,
    marked: message.marked,
  });
  const payload: RepairDone = { type: 'done', code: result.code, problems: result.problems };
  self.postMessage(payload);
};
