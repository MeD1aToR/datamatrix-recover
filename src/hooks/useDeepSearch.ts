/**
 * Хук глубокого поиска: запускает перебор в отдельном потоке, показывает
 * прогресс с оценкой времени и умеет прерывать поиск.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { DeepProgress } from '../lib/dmDeep';
import type { RecoveredCode, RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import type {
  DeepSearchDone,
  DeepSearchProgress,
  DeepSearchRequest,
} from '../platform/workers/deepSearch.worker';

/** Состояние глубокого поиска. */
export interface DeepSearchState {
  /** Идёт ли поиск. */
  running: boolean;
  /** Текущий прогресс. */
  progress: DeepProgress | null;
  /** Найденный код. */
  code: RecoveredCode | null;
  /** Почему не нашли. */
  problems: string[];
  /** Поиск прерван пользователем. */
  cancelled: boolean;
}

/** Настройки поиска. */
export interface DeepSearchRunOptions {
  /** Шаг сетки в фазе разведки, в модулях. */
  step?: number;
  /** Сколько гипотез детектора проверять на каждый размер. */
  hypotheses?: number;
  /** Сколько лучших сеток разбирать. */
  deep?: number;
  /** Ограничение по времени, мс. */
  timeLimitMs?: number;
  /**
   * Углы, указанные человеком.
   *
   * С ними поиск идёт по сетке, построенной из углов: человек указывает место
   * один раз, а приложение перебирает вокруг него размеры и повороты.
   */
  corners?: SymbolCorners;
}

const INITIAL: DeepSearchState = {
  running: false,
  progress: null,
  code: null,
  problems: [],
  cancelled: false,
};

export function useDeepSearch() {
  const [state, setState] = useState<DeepSearchState>(INITIAL);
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
    (
      imageData: ImageData,
      hints?: RecoveryHints,
      options: DeepSearchRunOptions = {},
    ): void => {
      workerRef.current?.terminate();
      setState({ ...INITIAL, running: true });

      const worker = new Worker(new URL('../platform/workers/deepSearch.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;

      worker.onmessage = (event: MessageEvent<DeepSearchProgress | DeepSearchDone>) => {
        const message = event.data;
        if (message.type === 'progress') {
          setState((prev) => ({ ...prev, progress: message.progress }));
          return;
        }
        worker.terminate();
        workerRef.current = null;
        setState((prev) => ({
          ...prev,
          running: false,
          code: message.code,
          problems: message.problems,
          cancelled: message.cancelled === true,
        }));
      };
      worker.onerror = (event) => {
        worker.terminate();
        workerRef.current = null;
        setState((prev) => ({
          ...prev,
          running: false,
          problems: [`Глубокий поиск не удался: ${event.message}`],
        }));
      };

      // Копия пикселей: буфер передаётся воркеру и здесь больше не нужен.
      const buffer = imageData.data.slice().buffer;
      const request: DeepSearchRequest = {
        type: 'start',
        data: buffer,
        width: imageData.width,
        height: imageData.height,
        hints,
        ...options,
      };
      try {
        worker.postMessage(request, [buffer]);
      } catch (e) {
        // Задание не ушло: поиск не должен висеть в состоянии «идёт».
        worker.terminate();
        workerRef.current = null;
        setState({
          ...INITIAL,
          problems: [`Глубокий поиск не удался: ${(e as Error).message}`],
        });
      }
    },
    [],
  );

  return { state, start, cancel };
}
