import { describe, expect, it } from 'vitest';

import { averageFrames } from '../preprocess';
import { decodeErrorHint } from '../scan';
import type { ReadResult } from 'zxing-wasm/reader';

function makeResult(error: string): ReadResult {
  return { error } as unknown as ReadResult;
}

describe('Подсказки по ошибкам декодирования', () => {
  it('без ошибки подсказки нет', () => {
    expect(decodeErrorHint(makeResult(''))).toBeNull();
  });

  it('ошибка контрольной суммы — подсказка про фокус', () => {
    const hint = decodeErrorHint(makeResult('Checksum error'));
    expect(hint).toContain('контрольная сумма');
    expect(hint).toContain('фокус');
  });

  it('ошибка формата — подсказка про ровный кадр', () => {
    expect(decodeErrorHint(makeResult('Format error'))).toContain('ровный кадр');
  });

  it('неизвестная ошибка показывается как есть', () => {
    expect(decodeErrorHint(makeResult('Что-то ещё'))).toContain('Что-то ещё');
  });
});

describe('Усреднение кадров', () => {
  /** ImageData в Node нет — собираем такой же объект вручную. */
  function frame(pixels: number[]): ImageData {
    return {
      data: Uint8ClampedArray.from(pixels),
      width: pixels.length / 4,
      height: 1,
    } as ImageData;
  }

  it('гасит разницу между кадрами', () => {
    const a = frame([0, 0, 0, 255, 100, 100, 100, 255]);
    const b = frame([20, 20, 20, 255, 140, 140, 140, 255]);

    const avg = averageFrames([a, b]);
    expect(avg.data[0]).toBe(10);
    expect(avg.data[4]).toBe(120);
    expect(avg.data[7]).toBe(255);
  });

  it('один кадр возвращается как есть', () => {
    const a = frame([7, 8, 9, 255]);
    expect(averageFrames([a])).toBe(a);
  });
});
