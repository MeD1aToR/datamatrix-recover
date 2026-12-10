/// <reference lib="webworker" />

/**
 * Воркер восстановления.
 *
 * Тяжёлые операции — чтение кадра, восстановление по подсказкам, по указанным
 * углам, подбор размера символа — идут здесь. Главный поток занят только
 * отрисовкой, поэтому интерфейс не замирает, а кнопка показывает, что идёт
 * работа.
 *
 * Сама работа лежит в `app/recoverJobs.ts`; воркер только принимает задания и
 * отдаёт результат.
 */

import { runRecoverJob, type RecoverJob, type RecoverResult } from '../../app/recoverJobs';

/** Ответ воркера: задание выполнено. */
export interface RecoverDone {
  type: 'done';
  kind: RecoverJob['kind'];
  result: RecoverResult | null;
  problems: string[];
}

export type { RecoverJob, RecoverResult } from '../../app/recoverJobs';

self.onmessage = async (event: MessageEvent<RecoverJob>) => {
  const job = event.data;
  const post = (payload: RecoverDone): void => {
    (self as unknown as Worker).postMessage(payload);
  };
  // Декодеру нужен wasm-модуль, а адрес приходит из главного потока: без него
  // читать нечем, и об этом лучше сказать прямо.
  const needsDecoder =
    job.kind === 'read' || job.kind === 'hints' || (job.kind === 'pairPrep' && !job.corners);
  if (needsDecoder && !job.wasmUrl) {
    post({
      type: 'done',
      kind: job.kind,
      result: null,
      problems: ['Не передан адрес модуля декодера: чтение невозможно.'],
    });
    return;
  }
  try {
    const result = await runRecoverJob(job);
    post({ type: 'done', kind: job.kind, result, problems: [] });
  } catch (error) {
    post({
      type: 'done',
      kind: job.kind,
      result: null,
      problems: [`Восстановление не удалось: ${(error as Error).message}`],
    });
  }
};
