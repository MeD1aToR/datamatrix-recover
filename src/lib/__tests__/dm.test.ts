import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildSymbol,
  buildSymbolFromStream,
  bySize,
  codewordsFromBitMatrix,
  dataHeight,
  dataWidth,
  encodeEcc200,
  symbolHeight,
  symbolWidth,
} from '../dm';
import { CODEWORD_FNC1, encodeAscii, gs1ToBytes, parseGs1Notation } from '../gs1';

/** Эталон: GS1-строка исходной этикетки «Честного знака». */
const CONTENT_GS1 =
  '(01)04660153658471(21)000006JLIGQDQ(91)EE11(92)DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=';

/** Эталонная элементная строка (85 байт, разделитель GS = 0x1D). */
const GS1_BYTES_HEX =
  '3031303436363031353336353834373132313030303030364a4c49475144511d3931454531311d' +
  '3932446c7175695a4667424b324b7a5936683237783944456364336c576f5072613462766f764e592f7466626b3d';

/** sha1 матрицы 36x36 эталонного символа. */
const MATRIX_SHA1 = '611ecfacec58f684ca9897b44b7a46dc724f637d';
const MATRIX_INK = 712;

const stream = Array.from(
  readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url)),
);

function sha1Matrix(matrix: number[][]): string {
  const flat: number[] = [];
  for (const row of matrix) for (const v of row) flat.push(v ? 1 : 0);
  return createHash('sha1').update(Uint8Array.from(flat)).digest('hex');
}

describe('GS1: элементная строка', () => {
  it('собирает элементную строку байт в байт', () => {
    const elements = parseGs1Notation(CONTENT_GS1);
    const bytes = gs1ToBytes(elements);
    expect(bytes.length).toBe(85);
    expect(Buffer.from(bytes).toString('hex')).toBe(GS1_BYTES_HEX);
  });

  it('разбирает нотацию в группы AI', () => {
    const elements = parseGs1Notation(CONTENT_GS1);
    expect(elements.map((e) => e.ai)).toEqual(['01', '21', '91', '92']);
    expect(elements[0].value).toBe('04660153658471');
    expect(elements[1].value).toBe('000006JLIGQDQ');
    expect(elements[2].value).toBe('EE11');
    expect(elements[3].value).toBe('DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=');
  });
});

describe('ASCII-режим ISO 16022', () => {
  const bytes = gs1ToBytes(parseGs1Notation(CONTENT_GS1));

  it('даёт 70 кодовых слов с FNC1 в первой позиции', () => {
    const codewords = encodeAscii(bytes, { fnc1First: true });
    expect(codewords.length).toBe(70);
    expect(codewords[0]).toBe(CODEWORD_FNC1);
    expect(codewords.slice(1, 13)).toEqual([
      131, 134, 196, 131, 183, 195, 214, 201, 151, 130, 130, 136,
    ]);
  });

  it('совпадает с началом исходного потока кодовых слов', () => {
    const codewords = encodeAscii(bytes, { fnc1First: true });
    expect(codewords).toEqual(stream.slice(0, 70));
  });

  it('упаковывает одиночную цифру как «код + 1», а не как 130', () => {
    const codewords = encodeAscii(Uint8Array.from([0x37]), { fnc1First: false });
    expect(codewords).toEqual([0x37 + 1]);
  });

  it('перезапускает упаковку цифр в пары после разделителя', () => {
    // "12" + GS + "34": пары не склеиваются через разделитель.
    const codewords = encodeAscii(Uint8Array.from([0x31, 0x32, 0x1d, 0x33, 0x34]), {
      fnc1First: false,
    });
    expect(codewords).toEqual([130 + 12, 30, 130 + 34]);
  });
});

describe('Символ Data Matrix 36x36', () => {
  const si = bySize(36);

  it('имеет верную геометрию', () => {
    expect(symbolWidth(si)).toBe(36);
    expect(symbolHeight(si)).toBe(36);
    expect(dataWidth(si)).toBe(32);
    expect(dataHeight(si)).toBe(32);
    expect(si.dataCapacity).toBe(86);
    expect(si.errorCodewords).toBe(42);
  });

  it('воспроизводит эталонную матрицу бит в бит', () => {
    const { matrix, notes } = buildSymbolFromStream(stream, si);
    expect(notes).toEqual([]);
    expect(sha1Matrix(matrix)).toBe(MATRIX_SHA1);
    expect(matrix.flat().filter((v) => v === 1).length).toBe(MATRIX_INK);
  });

  it('пересчитывает ECC так же, как исходный кодировщик', () => {
    const recomputed = encodeEcc200(stream.slice(0, si.dataCapacity), si);
    expect(recomputed.slice(si.dataCapacity)).toEqual(stream.slice(si.dataCapacity));
  });

  it('разворачивает размещение обратно в те же кодовые слова', () => {
    const { matrix } = buildSymbolFromStream(stream, si);
    expect(codewordsFromBitMatrix(matrix, si)).toEqual(stream);
  });

  it('строит символ из кодовых слов с заполнением PAD', () => {
    const codewords = encodeAscii(gs1ToBytes(parseGs1Notation(CONTENT_GS1)), { fnc1First: true });
    const matrix = buildSymbol(codewords, si);
    expect(matrix.length).toBe(36);
    expect(matrix[0].length).toBe(36);
    // Первый модуль — «тёмная» полоса finder-паттерна.
    expect(matrix[0][0]).toBe(1);
    expect(matrix[0][1]).toBe(0);
  });

  it('подбирает минимальный квадратный символ под объём данных', () => {
    expect(bySize(10).dataCapacity).toBe(3);
    expect(bySize(36).dataCapacity).toBe(86);
  });
});
