import { readFileSync } from 'node:fs';

import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { describe, expect, it } from 'vitest';

import { buildSymbol, buildSymbolFromStream, bySize, smallestSizeFor } from '../dm';
import { encodeAscii, gs1ToBytes, parseGs1Notation } from '../gs1';

const CONTENT_GS1 =
  '(01)04660153658471(21)000006JLIGQDQ(91)EE11(92)DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=';
const GS = String.fromCharCode(0x1d);
const EXPECTED_TEXT = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

// zxing-cpp в Node: wasm подгружаем из файла.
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

/** Матрица -> RGBA (тот же растр, что делает canvas в браузере). */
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

describe('Генератор → zxing-cpp (сквозная проверка)', () => {
  it('символ читается как GS1 (]d2) с тем же содержимым', async () => {
    const elements = parseGs1Notation(CONTENT_GS1);
    const bytes = gs1ToBytes(elements);
    const codewords = encodeAscii(bytes, { fnc1First: true });
    const size = smallestSizeFor(codewords.length);
    const matrix = buildSymbol(codewords, bySize(size));
    const image = matrixToRawImage(matrix);

    const results = await readBarcodes(image as unknown as ImageData, {
      formats: ['DataMatrix'],
      textMode: 'Plain',
      tryHarder: true,
    });

    expect(results.length).toBeGreaterThan(0);
    const result = results[0];
    expect(result.error).toBeFalsy();
    expect(result.format).toBe('DataMatrix');
    // FNC1 в первой позиции — обязательное условие режима GS1.
    expect(result.symbologyIdentifier).toBe(']d2');
    expect(result.contentType).toBe('GS1');
    expect(result.text).toBe(EXPECTED_TEXT);
  });

  it('символ 36×36 из эталонного потока читается как GS1', async () => {
    const stream = Array.from(
      readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url)),
    );
    const { matrix } = buildSymbolFromStream(stream, bySize(36));
    const image = matrixToRawImage(matrix);

    const results = await readBarcodes(image as unknown as ImageData, {
      formats: ['DataMatrix'],
      textMode: 'Plain',
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].symbologyIdentifier).toBe(']d2');
    expect(results[0].text).toBe(EXPECTED_TEXT);
  });

  it('тот же символ с разделителями FNC1 (232) читается так же', async () => {
    const elements = parseGs1Notation(CONTENT_GS1);
    const bytes = gs1ToBytes(elements);
    const codewords = encodeAscii(bytes, { fnc1First: true, fnc1Separators: true });
    const matrix = buildSymbol(codewords, bySize(smallestSizeFor(codewords.length)));
    const image = matrixToRawImage(matrix);

    const results = await readBarcodes(image as unknown as ImageData, {
      formats: ['DataMatrix'],
      textMode: 'Plain',
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].symbologyIdentifier).toBe(']d2');
    expect(results[0].text).toBe(EXPECTED_TEXT);
  });
});
