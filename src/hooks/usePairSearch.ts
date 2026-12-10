/**
 * Хук восстановления по двум кадрам: запускает перебор в отдельном потоке,
 * показывает прогресс и умеет прерывать поиск.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveredCode, RecoveryHints } from '../lib/dmRecover';
import type {
  PairHypothesis,
  PairSearchDone,
  PairSearchFrame,
  PairSearchProgress,
  PairSearchRequest,
} from '../platform/workers/pairSearch.worker';

/** Состояние восстановления по паре. */
export interface PairSearchState {
  /** Идёт ли перебор. */
  running: boolean;
  /** Текущий прогресс перебора. */
  progress: PairSearchProgress | null;
  /** Найденный код. */
  code: RecoveredCode | null;
  /** Почему не нашли. */
  problems: string[];
  /** Сколько слов восстановленного кода совпало с кадром-источником. */
  agreement?: { words: number; total: number };
  /** Поиск прерван пользователем. */
  cancelled: boolean;
}

/** Настройки запуска. */
export interface PairSearchRunOptions {
  /** Гипотезы о положении символа: проверяются по порядку. */
  hypotheses: PairHypothesis[];
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Максимум расхождений в зоне контрольных слов, при котором перебор идёт. */
  maxSpots?: number;
  /** Ограничение по времени на весь поиск, мс. */
  timeLimitMs?: number;
}

const INITIAL: PairSearchState = {
  running: false,
  progress: null,
  code: null,
  problems: [],
  cancelled: false,
};

export function usePairSearch() {
  const [state, setState] = useState<PairSearchState>(INITIAL);
  const workerRef = useRef<Worker | null>(null);

  // Воркер закрывается при размонтировании — иначе он живёт до перезагрузки.
  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const cancel = useCallback(() => {
    workerRef.current?.postMessage({ type: 'cancel' });
    workerRef.current?.terminate();
    workerRef.current = null;
    setState((prev) => ({ ...prev, running: false, cancelled: true }));
  }, []);

  const start = useCallback(
    (frames: PairSearchFrame[], options: PairSearchRunOptions): void => {
      workerRef.current?.terminate();
      setState({ ...INITIAL, running: true });

      const worker = new Worker(new URL('../platform/workers/pairSearch.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;

      worker.onmessage = (event: MessageEvent<PairSearchProgress | PairSearchDone>) => {
        const message = event.data;
        if (message.type === 'progress') {
          setState((prev) => ({ ...prev, progress: message }));
          return;
        }
        worker.terminate();
        workerRef.current = null;
        setState((prev) => ({
          ...prev,
          running: false,
          code: message.code,
          problems: message.problems,
          agreement: message.agreement,
          cancelled: message.cancelled === true,
        }));
      };
      worker.onerror = (event) => {
        worker.terminate();
        workerRef.current = null;
        setState((prev) => ({
          ...prev,
          running: false,
          problems: [`Восстановление по двум кадрам не удалось: ${event.message}`],
        }));
      };

      // Копия пикселей: буфер передаётся воркеру и здесь больше не нужен.
      const buffers = frames.map((frame) => frame.data.slice(0));
      const request: PairSearchRequest = {
        type: 'start',
        frames: frames.map((frame, index) => ({
          ...frame,
          data: buffers[index],
        })),
        ...options,
      };
      try {
        worker.postMessage(request, buffers);
      } catch (e) {
        // Задание не ушло: поиск не должен висеть в состоянии «идёт».
        worker.terminate();
        workerRef.current = null;
        setState((prev) => ({
          ...prev,
          running: false,
          problems: [`Восстановление по двум кадрам не удалось: ${(e as Error).message}`],
        }));
      }
    },
    [],
  );

  return { state, start, cancel };
}
