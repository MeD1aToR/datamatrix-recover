/**
 * Рендерит эталонный символ Data Matrix в PNG прямо из TypeScript-кодера.
 *
 * Запуск:  node --experimental-strip-types tools/render_symbol.ts [выходной.png]
 */
import { deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

import { buildSymbolFromStream, bySize } from '../src/lib/dm.ts';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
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

/** Матрица -> PNG (8 бит, оттенки серого). */
function matrixToPng(matrix: number[][], modulePx: number, quiet: number): Buffer {
  const n = matrix.length;
  const side = (n + 2 * quiet) * modulePx;
  const raw = Buffer.alloc((side + 1) * side);
  let p = 0;
  for (let y = 0; y < side; y += 1) {
    raw[p] = 0; // фильтр строки: None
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
  ihdr[8] = 8; // бит на канал
  ihdr[9] = 0; // оттенки серого
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const stream = Array.from(
  readFileSync(new URL('../src/lib/__tests__/fixtures/restored_stream.bin', import.meta.url)),
);
const { matrix } = buildSymbolFromStream(stream, bySize(36));
const png = matrixToPng(matrix, 12, 4);
const out = process.argv[2] ?? 'datamatrix_reference_36x36.png';
writeFileSync(out, png);
console.log(`${out}: ${matrix.length}x${matrix.length} модулей, ${(png.length / 1024).toFixed(1)} КБ`);
