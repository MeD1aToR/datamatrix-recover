/// <reference lib="webworker" />

/**
 * Воркер глубокого поиска.
 *
 * Перебор сеток идёт долго, поэтому он вынесен в отдельный поток: интерфейс
 * не замирает, а пользователь видит прогресс и может прервать поиск.
 */

import { runDeepSearch, type DeepProgress } from '../../lib/dmDeep';
import type { Frame, RecoveredCode, RecoveryHints, SymbolCorners } from '../../lib/dmRecover';

/** Запрос на поиск. */
export interface DeepSearchRequest {
  type: 'start';
  /** Пиксели кадра RGBA. */
  data: ArrayBuffer;
  width: number;
  height: number;
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /**
   * Углы, указанные человеком: если заданы, поиск идёт по сетке, построенной
   * из этих углов, а не по гипотезам детектора.
   */
  corners?: SymbolCorners;
  /** Шаг сетки в фазе разведки, в модулях. */
  step?: number;
  /** Сколько гипотез детектора проверять на каждый размер. */
  hypotheses?: number;
  /** Сколько лучших сеток разбирать. */
  deep?: number;
  /** Ограничение по времени, мс. */
  timeLimitMs?: number;
}

/** Сообщение воркера: прогресс поиска. */
export interface DeepSearchProgress {
  type: 'progress';
  progress: DeepProgress;
}

/** Сообщение воркера: поиск закончен. */
export interface DeepSearchDone {
  type: 'done';
  code: RecoveredCode | null;
  problems: string[];
  /** Поиск прерван пользователем. */
  cancelled?: boolean;
}

export type DeepSearchMessage = DeepSearchProgress | DeepSearchDone;

/** Признак отмены: сообщение приходит между шагами поиска. */
let cancelled = false;

self.onmessage = (event: MessageEvent<DeepSearchRequest | { type: 'cancel' }>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    cancelled = true;
    return;
  }
  if (message.type !== 'start') return;

  cancelled = false;
  const frame: Frame = {
    data: new Uint8ClampedArray(message.data),
    width: message.width,
    height: message.height,
  };

  const post = (payload: DeepSearchMessage): void => {
    (self as unknown as Worker).postMessage(payload);
  };

  try {
    const result = runDeepSearch(frame, message.hints, {
      step: message.step,
      hypotheses: message.hypotheses,
      deep: message.deep,
      timeLimitMs: message.timeLimitMs,
      corners: message.corners,
      isCancelled: () => cancelled,
      onProgress: (progress) => post({ type: 'progress', progress }),
    });
    post({ type: 'done', code: result.code, problems: result.problems, cancelled });
  } catch (error) {
    post({
      type: 'done',
      code: null,
      problems: [`Глубокий поиск прерван ошибкой: ${(error as Error).message}`],
      cancelled: true,
    });
  }
};
