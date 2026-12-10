/**
 * Хук восстановления: тяжёлые операции идут в отдельном потоке.
 *
 * Задания выполняются по очереди в одном воркере: так результат одной работы
 * можно использовать в следующей — сначала найти размер символа, потом по
 * нему открыть починку.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoverDone, RecoverJob, RecoverResult } from '../platform/workers/recover.worker';
import { transferableJob } from '../platform/workerTransfer';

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

export function useRecover() {
  const [state, setState] = useState<RecoverState>(INITIAL);
  const workerRef = useRef<Worker | null>(null);
  const queueRef = useRef<Pending[]>([]);
  const activeRef = useRef<Pending | null>(null);
  /** Продолжение очереди: воркер зовёт его, когда пришёл ответ. */
  const pumpRef = useRef<() => void>(() => {});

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
  const createWorker = useCallback((): Worker => {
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
      pumpRef.current();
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

  /** Отправляет задание в воркер. Неудача отправки не должна вводить в тупик. */
  const send = useCallback(
    (pending: Pending): boolean => {
      try {
        const worker = workerRef.current ?? createWorker();
        const { job, buffers } = transferableJob(pending.job);
        worker.postMessage(job, buffers);
        return true;
      } catch (e) {
        // Задание не ушло — ждать ответа по нему бессмысленно. Освобождаем
        // место и сообщаем о неудаче, иначе очередь встанет и приложение
        // перестанет реагировать совсем.
        if (activeRef.current === pending) activeRef.current = null;
        finish(pending, null, [`Восстановление не удалось: ${(e as Error).message}`]);
        return false;
      }
    },
    [createWorker, finish],
  );

  /** Берёт следующее задание из очереди: после неудачи очередь продолжается. */
  const advance = useCallback(() => {
    const next = queueRef.current.shift();
    if (!next) return;
    activeRef.current = next;
    if (!send(next)) advance();
  }, [send]);

  // Воркер зовёт продолжение очереди; ссылка обновляется на каждом рендере.
  useEffect(() => {
    pumpRef.current = advance;
  }, [advance]);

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
        if (send(pending)) return;
        // Отправка не вышла: очередь не должна остаться стоять.
        advance();
      });
    },
    [advance, send],
  );

  return { state, run, cancel };
}
