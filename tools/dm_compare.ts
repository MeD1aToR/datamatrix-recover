/**
 * Диагностика генератора: наш кодер против эталонного writer zxing-cpp (gs1, forceSquare).
 * Запуск: node --experimental-strip-types tools/dm_compare.ts
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import { prepareZXingModule as prepareReader, readBarcodes } from 'zxing-wasm/reader';
import { prepareZXingModule as prepareWriter, writeBarcode } from 'zxing-wasm/writer';

import { buildSymbol, bySize, codewordsFromBitMatrix, smallestSizeFor } from '../src/lib/dm.ts';
import { encodeAscii, gs1ToBytes, parseGs1Notation } from '../src/lib/gs1.ts';
import { encodeHighLevel } from '../src/lib/dmEncode.ts';

const NOTATION =
  '(01)18901148200521(21)B63217WWC7ZVC(91)EE11(92)L54c2akorz7Da1GAw4WwYL7ll/1XPH4KiQUv3uPejzU=';

const wasmDir = fileURLToPath(new URL('../node_modules/zxing-wasm/dist/', import.meta.url));

// В Node emscripten не умеет fetch(file:) — отдаём wasm байтами.
const readerWasm = readFileSync(`${wasmDir}reader/zxing_reader.wasm`);
const writerWasm = readFileSync(`${wasmDir}writer/zxing_writer.wasm`);

prepareReader({
  overrides: {
    wasmBinary: readerWasm.buffer.slice(
      readerWasm.byteOffset,
      readerWasm.byteOffset + readerWasm.byteLength,
    ) as ArrayBuffer,
  },
});
prepareWriter({
  overrides: {
    wasmBinary: writerWasm.buffer.slice(
      writerWasm.byteOffset,
      writerWasm.byteOffset + writerWasm.byteLength,
    ) as ArrayBuffer,
  },
});

function sha1(matrix: number[][]): string {
  const bits = matrix.map((row) => row.join('')).join('');
  return createHash('sha1').update(bits).digest('hex');
}

/** Матрица 0/1 -> ImageData-подобный объект (модуль 4 px, тихое поле 4 модуля). */
function toImageData(matrix: number[][], module = 4, quiet = 4): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const size = matrix.length;
  const side = (size + quiet * 2) * module;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (matrix[y][x] !== 1) continue;
      for (let dy = 0; dy < module; dy += 1) {
        for (let dx = 0; dx < module; dx += 1) {
          const px = (quiet + x) * module + dx;
          const py = (quiet + y) * module + dy;
          const i = (py * side + px) * 4;
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
          data[i + 3] = 255;
        }
      }
    }
  }
  return { data, width: side, height: side };
}

const elements = parseGs1Notation(NOTATION);
const bytes = gs1ToBytes(elements);

console.log('=== содержимое ===');
console.log('байт данных (GS1):', bytes.length);
console.log('байты:', Array.from(bytes).map((b) => (b === 0x1d ? 'GS' : String.fromCharCode(b))).join(' '));

// --- наш кодер: только ASCII-режим
const cw = encodeAscii(bytes, { fnc1First: true, fnc1Separators: false });
const ourSize = smallestSizeFor(cw.length);
const ourMatrix = buildSymbol(cw, bySize(ourSize));

console.log('\n=== наш кодер (ASCII) ===');
console.log('кодовых слов:', cw.length);
console.log('символ:', `${ourSize}x${ourSize}`);
console.log('sha1:', sha1(ourMatrix));

const ourRead = await readBarcodes(toImageData(ourMatrix) as unknown as ImageData, {
  formats: ['DataMatrix'],
  textMode: 'Escaped',
});
console.log(
  'декод:',
  ourRead.map((r) => `${r.symbologyIdentifier} err=${r.error || 'нет'} ${JSON.stringify(r.text)}`).join(' | '),
);

// --- эталон: writer zxing-cpp с gs1
const ref = await writeBarcode(bytes, {
  format: 'DataMatrix',
  options: 'gs1,forceSquare',
  scale: 1,
  addQuietZones: false,
});
console.log('\n=== эталон zxing-cpp writer (gs1, forceSquare) ===');
console.log('размер символа:', `${ref.symbol.width}x${ref.symbol.height}`);
console.log('ошибка writer:', ref.error || 'нет');

const refMatrix: number[][] = [];
for (let y = 0; y < ref.symbol.height; y += 1) {
  const row: number[] = [];
  for (let x = 0; x < ref.symbol.width; x += 1) {
    row.push(ref.symbol.data[y * ref.symbol.width + x] > 127 ? 0 : 1);
  }
  refMatrix.push(row);
}
console.log('sha1:', sha1(refMatrix));

const refRead = await readBarcodes(toImageData(refMatrix) as unknown as ImageData, {
  formats: ['DataMatrix'],
  textMode: 'Escaped',
});
console.log(
  'декод:',
  refRead.map((r) => `${r.symbologyIdentifier} err=${r.error || 'нет'} ${JSON.stringify(r.text)}`).join(' | '),
);

console.log('\n=== вывод ===');
console.log(
  ourSize === ref.symbol.width
    ? `размеры совпали (${ourSize}) — расходится содержимое/матрица`
    : `размеры РАЗНЫЕ: наш ${ourSize}x${ourSize}, эталон ${ref.symbol.width}x${ref.symbol.height}`,
);

// --- кодовые слова обоих символов
const si = bySize(ref.symbol.width);
const refWords = codewordsFromBitMatrix(refMatrix, si);
const ourWords = codewordsFromBitMatrix(ourMatrix, si);

console.log('\n=== кодовые слова (только данные) ===');
const show = (w: number[]) =>
  w
    .slice(0, si.dataCapacity)
    .map((v) => (v === 232 ? 'FNC1' : v === 30 ? 'GS' : v === 129 ? 'PAD' : String(v)))
    .join(' ');
console.log('наш   :', show(ourWords));
console.log('эталон:', show(refWords));

const diffs: number[] = [];
for (let i = 0; i < si.dataCapacity; i += 1) {
  if (ourWords[i] !== refWords[i]) diffs.push(i);
}
console.log('\nрасхождений в данных:', diffs.length, 'позиции:', diffs.join(', '));
if (diffs.length) {
  const first = diffs[0];
  console.log(
    `первое расхождение @${first}: наш ${ourWords[first]} (${ourWords[first] === 30 ? 'GS' : ourWords[first] === 232 ? 'FNC1' : ''}), ` +
      `эталон ${refWords[first]} (${refWords[first] === 30 ? 'GS' : refWords[first] === 232 ? 'FNC1' : ''})`,
  );
}

// --- PNG для визуального сравнения с оригиналом
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function matrixToPng(matrix: number[][], modulePx: number, quiet: number): Buffer {
  const n = matrix.length;
  const side = (n + 2 * quiet) * modulePx;
  const raw = Buffer.alloc((side + 1) * side);
  let p = 0;
  for (let y = 0; y < side; y += 1) {
    raw[p] = 0;
    p += 1;
    const row = Math.floor(y / modulePx) - quiet;
    for (let x = 0; x < side; x += 1) {
      const col = Math.floor(x / modulePx) - quiet;
      const dark = row >= 0 && row < n && col >= 0 && col < n && matrix[row][col] === 1;
      raw[p] = dark ? 0 : 255;
      p += 1;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const OUT = fileURLToPath(new URL('../.tmp-dm/', import.meta.url));
mkdirSync(OUT, { recursive: true });

// вариант с FNC1-разделителями вместо GS (старый ASCII-энкодер)
const cwFnc1 = encodeAscii(bytes, { fnc1First: true, fnc1Separators: true });
const fnc1Matrix = buildSymbol(cwFnc1, bySize(smallestSizeFor(cwFnc1.length)));

// --- новый высокоуровневый кодировщик (ISO 16022, приложение P)
const enc = encodeHighLevel(bytes, { gs1: true, mode: 'auto' });
const newSize = smallestSizeFor(enc.codewords.length);
const newMatrix = buildSymbol(enc.codewords, bySize(newSize));
const newRead = await readBarcodes(toImageData(newMatrix) as unknown as ImageData, {
  formats: ['DataMatrix'],
  textMode: 'Escaped',
});
console.log('\n=== новый кодировщик (auto, GS1) ===');
console.log('режим:', enc.modeName, '| кодовых слов:', enc.codewords.length);
console.log('символ:', `${newSize}x${newSize}`);
console.log(
  'декод:',
  newRead.map((r) => `${r.symbologyIdentifier} err=${r.error || 'нет'} ${JSON.stringify(r.text)}`).join(' | '),
);
console.log('первые слова:', enc.codewords.slice(0, 24).join(' '));

// ASCII-режим нового кодировщика против старого ASCII-энкодера
const encAscii = encodeHighLevel(bytes, { gs1: true, mode: 'ascii' });
console.log(
  '\nASCII-режим: новый',
  encAscii.codewords.length,
  'слов, старый',
  cw.length,
  '— совпадает:',
  JSON.stringify(encAscii.codewords) === JSON.stringify(cw),
);

writeFileSync(`${OUT}ours_ascii_gs.png`, matrixToPng(ourMatrix, 10, 4));
writeFileSync(`${OUT}ours_ascii_fnc1.png`, matrixToPng(fnc1Matrix, 10, 4));
writeFileSync(`${OUT}ref_zxingcpp_x12.png`, matrixToPng(refMatrix, 10, 4));
writeFileSync(`${OUT}new_auto.png`, matrixToPng(newMatrix, 10, 4));
console.log('\nPNG записаны в .tmp-dm/');
