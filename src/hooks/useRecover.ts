/**
 * Хук восстановления: тяжёлые операции идут в отдельном потоке.
 *
 * Задания выполняются по очереди в одном воркере: так результат одной работы
 * можно использовать в следующей — сначала найти размер символа, потом по
 * нему открыть починку.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoverDone, RecoverJob, RecoverResult } from '../platform/workers/recover.worker';

/** Состояние восстановления. */
export interface RecoverState {
  /** Идёт ли работа. */
  running: boolean;
  /** Что считается сейчас. */
  kind: RecoverJob['kind'] | null;
  /** Результат последней операции. */
  result: RecoverResult | null;
  /** Почему не получилось. */
  problems: string[];
}

const INITIAL: RecoverState = { running: false, kind: null, result: null, problems: [] };

/** Задание в очереди воркера. */
interface Pending {
  job: RecoverJob;
  resolve: (result: RecoverResult | null) => void;
}

/** Буферы задания: они передаются воркеру, а не копируются. */
function buffersOf(job: RecoverJob): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  if (job.kind === 'sizes') {
    for (const frame of job.frames) out.push(frame.data);
  } else if (job.kind === 'pairPrep') {
    out.push(job.first.data);
    if (job.second) out.push(job.second.data);
  } else {
    out.push(job.data);
  }
  return out;
}

export function useRecover() {
  const [state, setState] = useState<RecoverState>(INITIAL);
  const workerRef = useRef<Worker | null>(null);
  const queueRef = useRef<Pending[]>([]);
  const activeRef = useRef<Pending | null>(null);

  /** Задание выполнено: результат получает и состояние, и вызвавший. */
  const finish = useCallback(
    (pending: Pending, result: RecoverResult | null, problems: string[]) => {
      setState({ running: false, kind: pending.job.kind, result, problems });
      pending.resolve(result);
    },
    [],
  );

  /** Отменяет все ожидающие задания. */
  const dropAll = useCallback(() => {
    const active = activeRef.current;
    activeRef.current = null;
    active?.resolve(null);
    while (queueRef.current.length) {
      queueRef.current.shift()?.resolve(null);
    }
  }, []);

  /** Воркер создаётся при первом задании и живёт до размонтирования. */
  const ensureWorker = useCallback((): Worker => {
    if (workerRef.current) return workerRef.current;
    const worker = new Worker(new URL('../platform/workers/recover.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<RecoverDone>) => {
      const message = event.data;
      const pending = activeRef.current;
      activeRef.current = null;
      if (!pending) return;
      finish(pending, message.result, message.problems);

      // Следующее задание из очереди.
      const next = queueRef.current.shift();
      if (!next) return;
      activeRef.current = next;
      worker.postMessage(next.job, buffersOf(next.job));
    };

    worker.onerror = (event) => {
      const pending = activeRef.current;
      activeRef.current = null;
      worker.terminate();
      workerRef.current = null;
      if (pending) finish(pending, null, [`Восстановление не удалось: ${event.message}`]);
      dropAll();
    };

    workerRef.current = worker;
    return worker;
  }, [dropAll, finish]);

  // Воркер закрывается при размонтировании — иначе он живёт до перезагрузки.
  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
      dropAll();
    };
  }, [dropAll]);

  const cancel = useCallback(() => {
    workerRef.current?.terminate();
    workerRef.current = null;
    dropAll();
    setState((prev) => ({ ...prev, running: false }));
  }, [dropAll]);

  /** Ставит задание в очередь и ждёт его результат. */
  const run = useCallback(
    (job: RecoverJob): Promise<RecoverResult | null> => {
      setState((prev) => ({ ...prev, running: true, kind: job.kind, result: null, problems: [] }));
      return new Promise<RecoverResult | null>((resolve) => {
        const pending: Pending = { job, resolve };
        if (activeRef.current) {
          queueRef.current.push(pending);
          return;
        }
        activeRef.current = pending;
        ensureWorker().postMessage(job, buffersOf(job));
      });
    },
    [ensureWorker],
  );

  return { state, run, cancel };
}
