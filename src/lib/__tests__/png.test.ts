import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';

import { buildSymbol, bySize } from '../dm';
import { encodePng, encodePngCompressed } from '../png';
import { matrixToPngBlob, modulePixelSize } from '../render';

interface Chunk {
  type: string;
  data: Uint8Array;
}

/** Разбор PNG на чанки — для проверки структуры файла. */
function readChunks(png: Uint8Array): Chunk[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  let offset = 8; // сигнатура
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(png[offset + 4], png[offset + 5], png[offset + 6], png[offset + 7]);
    chunks.push({ type, data: png.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return chunks;
}

/** Вид на данные чанка с учётом смещения внутри буфера. */
function viewOf(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/** Пиксели серой картинки из распакованного потока IDAT (фильтр None). */
function grayFromIdat(png: Uint8Array, width: number, height: number): Uint8Array {
  const idat = readChunks(png).filter((c) => c.type === 'IDAT');
  const raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c.data))));
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width + 1);
    expect(raw[rowStart]).toBe(0); // фильтр None
    out.set(raw.subarray(rowStart + 1, rowStart + 1 + width), y * width);
  }
  return out;
}

describe('Экспорт PNG', () => {
  const matrix = buildSymbol([1, 2, 3, 4, 5], bySize(12));

  it('считает пиксели на модуль от мм и dpi', () => {
    // 0,5 мм при 600 dpi = 11,8 px; 1 мм при 203 dpi = 8 px.
    expect(modulePixelSize({ moduleMm: 0.5, dpi: 600 })).toBe(12);
    expect(modulePixelSize({ moduleMm: 1, dpi: 203 })).toBe(8);
    expect(modulePixelSize({ moduleMm: 0.25, dpi: 600 })).toBe(6);
  });

  it('пишет валидный PNG с физическим разрешением', () => {
    const png = encodePng({ width: 4, height: 3, ppm: 23622, gray: new Uint8Array(12).fill(255) });
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = readChunks(png);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'IEND']);
    const view = viewOf(chunks[0].data);
    expect(view.getUint32(0)).toBe(4);
    expect(view.getUint32(4)).toBe(3);
    expect(chunks[0].data[8]).toBe(8); // 8 бит на канал
    expect(chunks[0].data[9]).toBe(0); // серая картинка
    const phys = viewOf(chunks[1].data);
    expect(phys.getUint32(0)).toBe(23622); // пикселей на метр
    expect(phys.getUint32(4)).toBe(23622);
    expect(chunks[1].data[8]).toBe(1); // единицы — метры
  });

  it('картинка без сжатия совпадает с исходной яркостью', () => {
    const gray = new Uint8Array([0, 128, 255, 64, 32, 16, 8, 4, 2, 1, 0, 0]);
    const png = encodePng({ width: 4, height: 3, ppm: 1000, gray });
    expect([...grayFromIdat(png, 4, 3)]).toEqual([...gray]);
  });

  it('сжатая версия распаковывается в ту же картинку', async () => {
    const gray = new Uint8Array(12).map((_, i) => (i % 3) * 100);
    const png = await encodePngCompressed({ width: 4, height: 3, ppm: 1000, gray });
    expect([...grayFromIdat(png, 4, 3)]).toEqual([...gray]);
  });

  it('символ рисуется в PNG нужного размера и совпадает с матрицей', async () => {
    const modulePx = modulePixelSize({ moduleMm: 0.5, dpi: 600 });
    const quiet = 4;
    const blob = await matrixToPngBlob(matrix, { moduleMm: 0.5, quiet, dpi: 600 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const side = (matrix.length + 2 * quiet) * modulePx;
    const ihdr = readChunks(bytes).find((c) => c.type === 'IHDR');
    expect(ihdr).toBeDefined();
    const view = viewOf(ihdr!.data);
    expect(view.getUint32(0)).toBe(side);
    expect(view.getUint32(4)).toBe(side);

    const gray = grayFromIdat(bytes, side, side);
    // Тихие поля — белые.
    expect(gray[0]).toBe(255);
    expect(gray[side * side - 1]).toBe(255);
    // Каждый модуль символа — как в матрице.
    for (let r = 0; r < matrix.length; r += 1) {
      for (let c = 0; c < matrix.length; c += 1) {
        const x = (c + quiet) * modulePx + Math.floor(modulePx / 2);
        const y = (r + quiet) * modulePx + Math.floor(modulePx / 2);
        expect(gray[y * side + x]).toBe(matrix[r][c] === 1 ? 0 : 255);
      }
    }
  });
});
