/**
 * Восстановление кода по двум кадрам одного символа.
 *
 * Механика проверяется на настоящем символе: берём подтверждённый код,
 * строим его кодовые слова и портим их по-разному в двух «кадрах» —
 * как это делает размытый снимок и его реставрация.
 *
 * Отдельно проверяется честность: когда повреждений больше, чем выдерживает
 * Reed-Solomon, код не выдаётся — вместо него объяснение.
 */

import { expect, it } from 'vitest';

import { bySize, encodeEcc200, padCodewords } from '../dm';
import { knownPrefixVariants } from '../dmRecover';
import { encodeAscii, GS } from '../gs1';
import { paddingStart, recoverFromPair } from '../dmPair';

/** Подтверждённый код фото 4 — эталон для проверки. */
const CODE = `01046800201877122100000KC0HRVGZ${String.fromCharCode(GS)}91EE11${String.fromCharCode(
  GS,
)}92B0xNBurpuL56nk9CAXgjYwteRHehP32+2FTlMLqw4YE=`;

const HINTS = { gtin: '04680020187712', sn: '00000KC0HRVGZ' };
const SIZE = 36;

/** Полный поток кодовых слов символа: данные с заполнением и ECC. */
function symbolStream(): number[] {
  const si = bySize(SIZE);
  const bytes = Uint8Array.from([...CODE].map((ch) => ch.charCodeAt(0)));
  const data = [232, ...encodeAscii(bytes, { fnc1First: false })];
  return encodeEcc200(padCodewords(data, si.dataCapacity), si);
}

/** Кадр с испорченными словами: значение меняется на гарантированно другое. */
function damaged(stream: number[], positions: number[], salt: number): number[] {
  const out = [...stream];
  positions.forEach((p, i) => {
    out[p] = stream[p] ^ (((salt + i * 7) % 255) + 1);
  });
  return out;
}

/** Известная часть кода — по подсказкам, как это делает приложение. */
function knownHead(): number[] {
  return [...knownPrefixVariants(HINTS)].sort((a, b) => b.length - a.length)[0];
}

it('по двум кадрам с разными повреждениями код восстанавливается', () => {
  const si = bySize(SIZE);
  const capacity = si.dataCapacity;
  const stream = symbolStream();
  const head = knownHead();
  const message = paddingStart(stream, capacity);

  // Хвост: от конца известной части до начала заполнения.
  const tail: number[] = [];
  for (let w = head.length; w < message; w += 1) tail.push(w);
  expect(tail.length).toBeGreaterThan(20);

  // Хвост портим одинаково в обоих кадрах (снимок и реставрация повреждены
  // в одном и том же месте), а контрольные слова — по-разному: именно по их
  // расхождению перебор и понимает, где кадр врёт.
  const brokenTail = tail.slice(0, 20);
  const eccA = [0, 2, 4, 6, 8].map((i) => capacity + i);
  const eccB = [1, 3, 5, 7, 9].map((i) => capacity + i);
  const frameA = damaged(stream, [...brokenTail, ...eccA], 3);
  const frameB = damaged(stream, [...brokenTail, ...eccB], 11);

  const result = recoverFromPair(
    [
      { label: 'снимок', size: SIZE, words: frameA },
      { label: 'реставрация', size: SIZE, words: frameB },
    ],
    { hints: HINTS },
  );

  expect(result.problems.join(' ')).toBe('');
  expect(result.code).not.toBeNull();
  expect(result.code!.text).toBe(CODE);
  expect(result.code!.mode).toBe('pair');
  expect(result.code!.confirmed.gtin).toBe(true);
  expect(result.code!.confirmed.sn).toBe(true);
});

it('код не выдаётся, если повреждений больше, чем выдерживает Reed-Solomon', () => {
  const si = bySize(SIZE);
  const capacity = si.dataCapacity;
  const stream = symbolStream();
  const head = knownHead();
  const message = paddingStart(stream, capacity);

  // Портим хвост целиком и больше: Reed-Solomon такое не вытягивает.
  const tail: number[] = [];
  for (let w = head.length; w < message; w += 1) tail.push(w);
  const both = damaged(stream, [...tail, capacity, capacity + 1], 5);

  const result = recoverFromPair(
    [
      { label: 'снимок', size: SIZE, words: both },
      { label: 'реставрация', size: SIZE, words: [...both] },
    ],
    { hints: HINTS },
  );

  expect(result.code).toBeNull();
  expect(result.problems.length).toBeGreaterThan(0);
});

it('кадры разного размера и неполный кадр отвергаются с объяснением', () => {
  const stream = symbolStream();
  const bad = recoverFromPair(
    [
      { label: 'снимок', size: SIZE, words: stream },
      { label: 'реставрация', size: 32, words: stream.slice(0, 100) },
    ],
    { hints: HINTS },
  );
  expect(bad.code).toBeNull();
  expect(bad.problems.join(' ')).toMatch(/разного размера|не полностью/);
});
