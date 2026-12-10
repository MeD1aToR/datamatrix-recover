/**
 * Хук починки символа: считает в отдельном потоке, показывает состояние.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { ModuleRef } from '../lib/dmRepair';
import type { RecoveredCode, RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import type { RepairDone, RepairRequest } from '../platform/workers/repair.worker';

/** Состояние починки. */
export interface RepairState {
  /** Идёт ли починка. */
  running: boolean;
  /** Восстановленный код. */
  code: RecoveredCode | null;
  /** Почему не восстановили. */
  problems: string[];
}

const INITIAL: RepairState = { running: false, code: null, problems: [] };

export function useRepair() {
  const [state, setState] = useState<RepairState>(INITIAL);
  const workerRef = useRef<Worker | null>(null);

  // Воркер закрывается при размонтировании — иначе он живёт до перезагрузки.
  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const cancel = useCallback(() => {
    workerRef.current?.terminate();
    workerRef.current = null;
    setState((prev) => ({ ...prev, running: false }));
  }, []);

  const start = useCallback(
    (
      imageData: ImageData,
      corners: SymbolCorners,
      size: number,
      marked: ModuleRef[],
      hints?: RecoveryHints,
    ): void => {
      workerRef.current?.terminate();
      setState({ ...INITIAL, running: true });

      const worker = new Worker(new URL('../platform/workers/repair.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;

      worker.onmessage = (event: MessageEvent<RepairDone>) => {
        worker.terminate();
        workerRef.current = null;
        setState({ running: false, code: event.data.code, problems: event.data.problems });
      };
      worker.onerror = (event) => {
        worker.terminate();
        workerRef.current = null;
        setState({
          running: false,
          code: null,
          problems: [`Починка не удалась: ${event.message}`],
        });
      };

      // Копия пикселей: буфер передаётся воркеру и здесь больше не нужен.
      const buffer = imageData.data.slice().buffer;
      const request: RepairRequest = {
        type: 'start',
        data: buffer,
        width: imageData.width,
        height: imageData.height,
        corners,
        size,
        hints,
        marked,
      };
      try {
        worker.postMessage(request, [buffer]);
      } catch (e) {
        // Задание не ушло: починка не должна висеть в состоянии «идёт».
        worker.terminate();
        workerRef.current = null;
        setState({
          running: false,
          code: null,
          problems: [`Починка не удалась: ${(e as Error).message}`],
        });
      }
    },
    [],
  );

  return { state, start, cancel };
}
