import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  buildSymbolFromStream,
  bySize,
  codewordsFromBitMatrix,
  dataHeight,
  dataWidth,
  symbolPosition,
  visitMatrix,
  wordModulesOf,
} from '../dm';
import { paddingConsistent } from '../dmLayout';
import {
  erasureOrder,
  moduleProbabilities,
  softDecode,
  wordConfidences,
  wordsFromProbabilities,
} from '../dmSoft';
import { otsu } from '../pixels';

const stream = [...readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url))];
const si = bySize(36);
const SIZE = 36;
const { matrix } = buildSymbolFromStream(stream, si);

/** Значения ячеек сетки по матрице символа: тёмный модуль — 20, светлый — 235. */
function valuesOf(source: number[][]): Float64Array {
  const size = source.length;
  const values = new Float64Array(size * size);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      values[row * size + col] = source[row][col] ? 20 : 235;
    }
  }
  return values;
}

/** Кодовые слова по значениям ячеек — как это делает бинаризация. */
function readWords(values: Float64Array, size: number): number[] {
  const threshold = otsu(values);
  const matrix: number[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < size; col += 1) line.push(values[row * size + col] < threshold ? 1 : 0);
    matrix.push(line);
  }
  return codewordsFromBitMatrix(matrix, si);
}

/** Замыливает модули указанных слов: вместо чёрного и белого — серый. */
function blurWords(indexes: number[]): Float64Array {
  const values = valuesOf(matrix);
  const groups = visitMatrix(dataHeight(si), dataWidth(si));
  for (const index of indexes) {
    const group = groups[index];
    if (!group) continue;
    for (const [r, c] of group) {
      const [row, col] = symbolPosition(si, r, c);
      values[row * SIZE + col] = 128;
    }
  }
  return values;
}

describe('Мягкое чтение символа', () => {
  it('уверенно читает чёткий модуль и сомневается на размытом', () => {
    const values = blurWords([10, 11, 12]);
    const probs = moduleProbabilities(values, 36, otsu(values));
    const modules = wordModulesOf(si);
    const [row, col] = modules[0][0];
    expect(probs[row * 36 + col]).toBeGreaterThan(0.9);
    const [blurRow, blurCol] = modules[10][0];
    expect(probs[blurRow * 36 + blurCol]).toBeCloseTo(0.5, 1);
  });

  it('считает слово с размытым модулем менее уверенным', () => {
    const clean = wordConfidences(si, moduleProbabilities(valuesOf(matrix), 36, otsu(valuesOf(matrix))), 36);
    const blurred = wordConfidences(si, moduleProbabilities(blurWords([10]), 36, otsu(blurWords([10]))), 36);
    expect(blurred[10].confidence).toBeLessThan(clean[10].confidence);
    expect(clean[10].confidence).toBeGreaterThan(0.9);
  });

  it('ставит неуверенные слова в начало порядка стирания и не трогает защищённые', () => {
    const values = blurWords([10, 25, 40]);
    const confidences = wordConfidences(si, moduleProbabilities(values, 36, otsu(values)), 36);
    const order = erasureOrder(confidences, [25]);
    expect(order).not.toContain(25);
    // Размытые слова ожидаемо в начале, чистые — в конце.
    expect(order.indexOf(10)).toBeLessThan(order.indexOf(0));
    expect(order.indexOf(40)).toBeLessThan(order.indexOf(0));
    expect(confidences[10].expectedErrors).toBeGreaterThan(confidences[0].expectedErrors);
  });

  it('читает кодовые слова по вероятностям модулей', () => {
    const values = valuesOf(matrix);
    const words = wordsFromProbabilities(si, moduleProbabilities(values, 36, otsu(values)), 36);
    expect(words).toEqual(stream);
  });

  it('восстанавливает размытые слова по вероятностям и Reed-Solomon', () => {
    // Размыты слова хвоста: бинарное чтение их теряет, мягкое — стирает
    // и достраивает по контрольным словам.
    const damaged = [30, 31, 32, 33, 34, 35, 36, 37];
    const values = blurWords(damaged);
    const received = readWords(values, 36);
    const probs = moduleProbabilities(values, 36, otsu(values));

    const candidates = softDecode(si, received, probs, 36, {});
    expect(candidates.length).toBeGreaterThan(0);
    const best = candidates[0];
    expect(best.data).toEqual(stream.slice(0, si.dataCapacity));
    // Заполнение символа должно сойтись — это независимая проверка решения.
    expect(paddingConsistent(best.data, si.dataCapacity)).toBe(true);
  });

  it('не выдаёт решение, если стёрто больше слов, чем выдерживает ECC', () => {
    const damaged = Array.from({ length: 42 }, (_, i) => 20 + i);
    const values = blurWords(damaged);
    const received = readWords(values, 36);
    const probs = moduleProbabilities(values, 36, otsu(values));
    const candidates = softDecode(si, received, probs, 36, {});
    const correct = candidates.filter((c) => c.data.every((w, i) => w === stream[i]));
    expect(correct).toHaveLength(0);
  });

  it('проверяет заполнение символа: верное — сходится, сбитое — нет', () => {
    expect(paddingConsistent(stream.slice(0, si.dataCapacity), si.dataCapacity)).toBe(true);
    const broken = [...stream.slice(0, si.dataCapacity)];
    broken[si.dataCapacity - 1] = (broken[si.dataCapacity - 1] + 7) % 256;
    expect(paddingConsistent(broken, si.dataCapacity)).toBe(false);
  });
});
