/**
 * Передача кадра в воркер.
 *
 * Буфер, переданный в воркер, отсоединяется: после отправки им нельзя
 * пользоваться, а вторая отправка того же буфера браузер отклоняет —
 * «ArrayBuffer at index 0 is already detached». Поэтому воркеру всегда уходит
 * свежая копия, а буфер вызывающего остаётся целым: один и тот же кадр можно
 * отправлять сколько угодно раз — например, сначала читать символ по углам,
 * а потом восстанавливать его по подсказкам.
 */

import type { RecoverJob } from '../app/recoverJobs';

/** Задание и его буферы, готовые к передаче в воркер. */
export interface TransferableJob {
  /** Задание, в котором буферы заменены на свежие копии. */
  job: RecoverJob;
  /** Копии буферов: их-то и нужно передать воркеру. */
  buffers: ArrayBuffer[];
}

/**
 * Готовит задание к отправке в воркер.
 *
 * Копия делается одна на каждый буфер задания: она и уходит в воркер, а
 * исходный буфер остаётся целым и может быть использован снова.
 */
export function transferableJob(job: RecoverJob): TransferableJob {
  const buffers: ArrayBuffer[] = [];
  const copy = (data: ArrayBuffer): ArrayBuffer => {
    const slice = data.slice(0);
    buffers.push(slice);
    return slice;
  };

  if (job.kind === 'sizes') {
    return {
      job: { ...job, frames: job.frames.map((frame) => ({ ...frame, data: copy(frame.data) })) },
      buffers,
    };
  }
  if (job.kind === 'pairPrep') {
    const next: RecoverJob = {
      ...job,
      first: { ...job.first, data: copy(job.first.data) },
      second: job.second ? { ...job.second, data: copy(job.second.data) } : undefined,
    };
    return { job: next, buffers };
  }
  return { job: { ...job, data: copy(job.data) }, buffers };
}
