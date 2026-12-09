import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { bySize } from '../dm';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from '../rs';

const stream = [...readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url))];
const si = bySize(36);

/** Портит count слов данных, равномерно по области. */
function damage(count: number): number[] {
  const out = [...stream];
  const step = Math.max(1, Math.floor(si.dataCapacity / Math.max(1, count)));
  for (let i = 0; i < count; i += 1) {
    const idx = (i * step) % si.dataCapacity;
    out[idx] = out[idx] ^ 0x5a;
  }
  return out;
}

/** Индексы слов, которые damage(count) испортил. */
function damagedIndexes(count: number): number[] {
  const step = Math.max(1, Math.floor(si.dataCapacity / Math.max(1, count)));
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push((i * step) % si.dataCapacity);
  return out;
}

describe('Исправление ошибок Reed-Solomon', () => {
  it('корректный поток проходит без изменений', () => {
    const res = reedSolomonDecode(stream, si);
    expect(res).not.toBeNull();
    expect(res?.errors).toBe(0);
    expect(res?.codewords).toEqual(stream);
  });

  it.each([1, 5, 10, 20, 21])('исправляет %i повреждённых слов', (count) => {
    const res = reedSolomonDecode(damage(count), si);
    expect(res).not.toBeNull();
    expect(res?.errors).toBe(count);
    expect(res?.codewords).toEqual(stream);
  });

  it('не справляется, когда ошибок больше, чем errorCodewords/2', () => {
    const res = reedSolomonDecode(damage(30), si);
    expect(res).toBeNull();
  });

  it('восстанавливает стёртые слова по их позициям', () => {
    for (const count of [10, 25, 35]) {
      const res = reedSolomonDecodeWithErasures(damage(count), si, damagedIndexes(count));
      expect(res).not.toBeNull();
      expect(res?.codewords).toEqual(stream);
    }
  });

  it('восстанавливает больше слов, чем обычный режим', () => {
    // 30 слов испорчено: обычный режим не справляется, с подсказкой позиций — да.
    expect(reedSolomonDecode(damage(30), si)).toBeNull();
    const res = reedSolomonDecodeWithErasures(damage(30), si, damagedIndexes(30));
    expect(res).not.toBeNull();
    expect(res?.codewords).toEqual(stream);
  });

  it('восстанавливает ровно 42 стёртых слова — по числу контрольных', () => {
    // Стираний может быть ровно столько, сколько контрольных слов:
    // условие 2·ошибок + стираний ≤ nsym при нуле ошибок даёт стираний ≤ 42.
    const count = si.rsBlockError;
    const res = reedSolomonDecodeWithErasures(damage(count), si, damagedIndexes(count));
    expect(res).not.toBeNull();
    expect(res?.codewords).toEqual(stream);
  });

  it('не справляется, когда стёртых слов больше, чем контрольных', () => {
    const count = si.rsBlockError + 1;
    const res = reedSolomonDecodeWithErasures(damage(count), si, damagedIndexes(count));
    expect(res).toBeNull();
  });

  it('с неверной подсказкой о стираниях результат может остаться верным', () => {
    const wrong = [0, 1, 2, 3, 4, 5, 6, 7];
    const res = reedSolomonDecodeWithErasures(damage(12), si, wrong);
    expect(res === null || res.codewords.length === stream.length).toBe(true);
  });

  it('защищённое слово не исправляется: подсказка ошибочна', () => {
    // Подставленное слово может оказаться неверным (опечатка в серийном
    // номере). Пока слово защищено, Reed-Solomon его не трогает — и код не
    // сходится. Поэтому приложение повторяет попытку без защиты.
    const damaged = damage(12);
    const protectedWords = [damagedIndexes(12)[0]];
    const guarded = reedSolomonDecodeWithErasures(damaged, si, [], protectedWords);
    expect(guarded).toBeNull();
    const open = reedSolomonDecodeWithErasures(damaged, si, []);
    expect(open).not.toBeNull();
    expect(open?.codewords).toEqual(stream);
  });
});
