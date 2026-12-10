/// <reference lib="webworker" />

/**
 * Воркер восстановления по двум кадрам.
 *
 * Перебор вариантов контрольных слов идёт долго (десятки тысяч комбинаций),
 * поэтому он вынесен в отдельный поток: интерфейс не замирает, пользователь
 * видит прогресс и может прервать поиск.
 */

import { recoverFromPairFrames, type PairFrameInput } from '../../lib/dmPairFrames';
import type { Frame, RecoveredCode, RecoveryHints, SymbolCorners } from '../../lib/dmRecover';

/** Кадр в запросе. */
export interface PairSearchFrame {
  label: string;
  /** Пиксели кадра RGBA. */
  data: ArrayBuffer;
  width: number;
  height: number;
  /** Углы символа на этом кадре; если не заданы — переносятся с первого. */
  corners?: SymbolCorners;
}

/** Гипотеза о положении символа на кадре. */
export interface PairHypothesis {
  /** Размер символа в модулях. */
  size: number;
  /** Углы символа на первом кадре. */
  corners: SymbolCorners;
  /** Откуда взята гипотеза — для отчёта. */
  source?: string;
}

/** Запрос на восстановление по паре. */
export interface PairSearchRequest {
  type: 'start';
  frames: PairSearchFrame[];
  /** Гипотезы о положении символа: проверяются по порядку. */
  hypotheses: PairHypothesis[];
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Максимум расхождений в зоне контрольных слов, при котором перебор идёт. */
  maxSpots?: number;
  /** Ограничение по времени на весь поиск, мс. */
  timeLimitMs?: number;
}

/** Сообщение воркера: прогресс перебора. */
export interface PairSearchProgress {
  type: 'progress';
  done: number;
  total: number;
}

/** Сообщение воркера: восстановление закончено. */
export interface PairSearchDone {
  type: 'done';
  code: RecoveredCode | null;
  problems: string[];
  /** Сколько слов восстановленного кода совпало с кадром-источником. */
  agreement?: { words: number; total: number };
  /** Поиск прерван пользователем. */
  cancelled?: boolean;
}

export type PairSearchMessage = PairSearchProgress | PairSearchDone;

/** Признак отмены: сообщение приходит между шагами перебора. */
let cancelled = false;

self.onmessage = (event: MessageEvent<PairSearchRequest | { type: 'cancel' }>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    cancelled = true;
    return;
  }
  if (message.type !== 'start') return;

  cancelled = false;
  const frames: PairFrameInput[] = message.frames.map((item) => {
    const frame: Frame = {
      data: new Uint8ClampedArray(item.data),
      width: item.width,
      height: item.height,
    };
    return { label: item.label, frame, corners: item.corners };
  });

  const post = (payload: PairSearchMessage): void => {
    (self as unknown as Worker).postMessage(payload);
  };

  try {
    const deadline = Date.now() + (message.timeLimitMs ?? 120_000);
    const problems: string[] = [];
    for (const hypothesis of message.hypotheses) {
      if (cancelled) break;
      if (Date.now() > deadline) {
        problems.push('Время поиска вышло.');
        break;
      }
      const result = recoverFromPairFrames(frames, {
        size: hypothesis.size,
        corners: hypothesis.corners,
        hints: message.hints,
        maxSpots: message.maxSpots,
        timeLimitMs: Math.max(1000, deadline - Date.now()),
        isCancelled: () => cancelled,
        onProgress: (done, total) => post({ type: 'progress', done, total }),
      });
      if (result.code) {
        post({
          type: 'done',
          code: result.code,
          problems: [],
          agreement: result.agreement,
          cancelled,
        });
        return;
      }
      problems.push(...result.problems);
    }
    post({
      type: 'done',
      code: null,
      problems: problems.length
        ? problems
        : ['По двум кадрам код не восстановился: повреждений больше, чем выдерживает Reed-Solomon.'],
      cancelled,
    });
  } catch (error) {
    post({
      type: 'done',
      code: null,
      problems: [`Восстановление по двум кадрам прервано ошибкой: ${(error as Error).message}`],
      cancelled: true,
    });
  }
};
