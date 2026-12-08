import { readFileSync } from 'node:fs';

import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { describe, expect, it } from 'vitest';

import { buildSymbol, bySize, smallestSizeFor } from '../dm';
import { encodeHighLevel, type EncodeMode } from '../dmEncode';
import { gs1ToBytes, parseGs1Notation } from '../gs1';

const CONTENT_GS1 =
  '(01)04660153658471(21)000006JLIGQDQ(91)EE11(92)DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=';
const CONTENT_MARK = '(01)18901148200521(21)B63217WWC7ZVC(91)EE11(92)L54c2akorz7Da1GAw4WwYL7ll/1XPH4KiQUv3uPejzU=';
const GS = String.fromCharCode(0x1d);

const wasmBinary = readFileSync(
  new URL('../../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
);

prepareZXingModule({
  overrides: {
    instantiateWasm(
      imports: WebAssembly.Imports,
      successCallback: (module: WebAssembly.Instance) => void,
    ) {
      WebAssembly.instantiate(wasmBinary, imports).then(({ instance }) =>
        successCallback(instance),
      );
      return {};
    },
  },
});

interface RawImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

function matrixToRawImage(matrix: number[][], modulePx = 4, quiet = 4): RawImage {
  const n = matrix.length;
  const side = (n + 2 * quiet) * modulePx;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (!matrix[r][c]) continue;
      for (let y = 0; y < modulePx; y += 1) {
        for (let x = 0; x < modulePx; x += 1) {
          const px = (quiet + c) * modulePx + x;
          const py = (quiet + r) * modulePx + y;
          const idx = (py * side + px) * 4;
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
        }
      }
    }
  }
  return { data, width: side, height: side };
}

async function decode(matrix: number[][]): Promise<{ id: string; text: string }> {
  const results = await readBarcodes(matrixToRawImage(matrix) as unknown as ImageData, {
    formats: ['DataMatrix'],
    textMode: 'Plain',
    tryHarder: true,
  });
  const r = results[0];
  return { id: r?.symbologyIdentifier ?? '', text: r?.text ?? '' };
}

function build(notation: string, mode: EncodeMode = 'auto') {
  const bytes = gs1ToBytes(parseGs1Notation(notation));
  const encoded = encodeHighLevel(bytes, { gs1: true, mode });
  const size = smallestSizeFor(encoded.codewords.length);
  return { bytes, encoded, size, matrix: buildSymbol(encoded.codewords, bySize(size)) };
}

describe('Высокоуровневое кодирование (ISO 16022)', () => {
  it('GS1-код читается как ]d2 с тем же содержимым', async () => {
    const { matrix } = build(CONTENT_GS1);
    const { id, text } = await decode(matrix);
    expect(id).toBe(']d2');
    expect(text).toBe(
      `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`,
    );
  });

  it('код с (91)/(92) читается как ]d2 и не теряет разделители', async () => {
    const { matrix } = build(CONTENT_MARK);
    const { id, text } = await decode(matrix);
    expect(id).toBe(']d2');
    expect(text).toBe(
      `011890114820052121B63217WWC7ZVC${GS}91EE11${GS}92L54c2akorz7Da1GAw4WwYL7ll/1XPH4KiQUv3uPejzU=`,
    );
  });

  it.each(['ascii'] as EncodeMode[])('принудительный режим %s даёт то же содержимое', async (mode) => {
    const { matrix } = build(CONTENT_MARK, mode);
    const { id, text } = await decode(matrix);
    expect(id).toBe(']d2');
    expect(text).toBe(
      `011890114820052121B63217WWC7ZVC${GS}91EE11${GS}92L54c2akorz7Da1GAw4WwYL7ll/1XPH4KiQUv3uPejzU=`,
    );
  });

  it('разделители групп кодируются символом GS (30) — как в исходном коде', () => {
    const { encoded } = build(CONTENT_MARK, 'ascii');
    // FNC1 в первой позиции, разделители — обычным символом GS.
    expect(encoded.codewords[0]).toBe(232);
    expect(encoded.codewords.filter((c) => c === 30).length).toBe(2);
    expect(encoded.codewords.filter((c) => c === 232).length).toBe(1);
  });

  it('с разделителем FNC1 группы разделяются кодовым словом 232', () => {
    const bytes = gs1ToBytes(parseGs1Notation(CONTENT_MARK));
    const encoded = encodeHighLevel(bytes, { gs1: true, mode: 'ascii', separator: 'fnc1' });
    expect(encoded.codewords.filter((c) => c === 232).length).toBe(3);
    expect(encoded.codewords.filter((c) => c === 30).length).toBe(0);
  });

  it('ASCII-режим с разделителями GS повторяет поток исходного кода', () => {
    const stream = Array.from(
      readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url)),
    );
    const { encoded } = build(CONTENT_GS1, 'ascii');
    // Первые 70 слов исходного потока — данные, дальше идёт заполнение по ISO 16022.
    expect(encoded.codewords).toEqual(stream.slice(0, 70));
  });

  it('авто-режим даёт не больше кодовых слов, чем ASCII', () => {
    const { bytes } = build(CONTENT_MARK, 'ascii');
    const auto = encodeHighLevel(bytes, { gs1: true, mode: 'auto' });
    const ascii = encodeHighLevel(bytes, { gs1: true, mode: 'ascii' });
    expect(auto.codewords.length).toBeLessThanOrEqual(ascii.codewords.length);
  });

  it('короткий код помещается в маленький символ', () => {
    const { size } = build('(01)04660153658471(21)000006JLIGQDQ');
    expect(size).toBeLessThanOrEqual(26);
  });
});
