import { describe, expect, it } from 'vitest';

import type { RecoverJob } from '../src/app/recoverJobs';
import { transferableJob } from '../src/platform/workerTransfer';

/**
 * Передача кадра в воркер.
 *
 * Буфер, ушедший в воркер, отсоединяется: браузер запрещает использовать его
 * дальше, а вторая отправка того же буфера отклоняется с «ArrayBuffer at
 * index 0 is already detached». На этом стоял полный прогон по указанным
 * углам: первый этап отправлял кадр воркеру, второй отправлял тот же кадр
 * снова — и падал, после чего приложение замирало.
 *
 * `structuredClone` с переносом буферов ведёт себя как отправка в воркер:
 * переданный буфер отсоединяется, а повторная отправка отклоняется.
 */
describe('передача кадра в воркер', () => {
  const corners = {
    topLeft: { x: 0, y: 0 },
    topRight: { x: 100, y: 0 },
    bottomRight: { x: 100, y: 100 },
    bottomLeft: { x: 0, y: 100 },
  };

  const job = (data: ArrayBuffer): RecoverJob => ({
    kind: 'corners',
    data,
    width: 10,
    height: 10,
    corners,
  });

  it('буфер вызывающего остаётся целым после отправки', () => {
    const source = new ArrayBuffer(400);
    const { job: sent, buffers } = transferableJob(job(source));

    structuredClone(sent, { transfer: buffers });

    // Раньше здесь ноль: буфер вызывающего уезжал в воркер вместе с кадром.
    expect(source.byteLength).toBe(400);
  });

  it('один и тот же кадр можно отправить дважды', () => {
    const source = new ArrayBuffer(400);
    const first = transferableJob(job(source));
    structuredClone(first.job, { transfer: first.buffers });

    // Второй этап прогона отправляет тот же кадр: он обязан уйти.
    const second = transferableJob(job(source));
    expect(second.buffers[0].byteLength).toBe(400);
    expect(second.buffers[0]).not.toBe(first.buffers[0]);
    expect(() => structuredClone(second.job, { transfer: second.buffers })).not.toThrow();
  });

  it('в задании остаются все исходные поля', () => {
    const source = new ArrayBuffer(400);
    const { job: sent, buffers } = transferableJob(job(source));

    expect(sent.kind).toBe('corners');
    if (sent.kind !== 'corners') throw new Error('ожидалось задание по углам');
    expect(sent.width).toBe(10);
    expect(sent.height).toBe(10);
    expect(sent.corners).toBe(corners);
    expect(sent.data).toBe(buffers[0]);
    expect(sent.data).not.toBe(source);
  });
});
