import { describe, expect, it } from 'vitest';

import { bySize, buildSymbolFromStream } from '../dm';
import { matrixRuns } from '../render';
import { matrixToZpl } from '../zpl';
import { readFileSync } from 'node:fs';

const stream = Array.from(
  readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url)),
);

describe('Экспорт ZPL', () => {
  const { matrix } = buildSymbolFromStream(stream, bySize(36));

  it('рисует каждый тёмный отрезок отдельной командой ^GB', () => {
    const zpl = matrixToZpl(matrix, { moduleMm: 0.5, quiet: 4, dpi: 203 });
    const commands = zpl.match(/\^GB/g) ?? [];
    expect(commands.length).toBe(matrixRuns(matrix).length);
  });

  it('считает точки принтера по его разрешению', () => {
    // 0,5 мм при 203 dpi = 4 точки, при 300 dpi = 6 точек.
    expect(matrixToZpl(matrix, { moduleMm: 0.5, dpi: 203 })).toContain('^GB4,4,4,,0');
    expect(matrixToZpl(matrix, { moduleMm: 0.5, dpi: 300 })).toContain('^GB6,6,6,,0');
  });

  it('размер символа с тихим полем совпадает с расчётом', () => {
    const zpl = matrixToZpl(matrix, { moduleMm: 0.5, quiet: 4, dpi: 203 });
    const boxes = [...zpl.matchAll(/\^FO(\d+),(\d+)\^GB(\d+),(\d+),/g)].map((m) => ({
      x: Number(m[1]),
      y: Number(m[2]),
      w: Number(m[3]),
      h: Number(m[4]),
    }));
    expect(boxes.length).toBeGreaterThan(0);
    const right = Math.max(...boxes.map((b) => b.x + b.w));
    const bottom = Math.max(...boxes.map((b) => b.y + b.h));
    // 36 модулей + 4 модуля тихого поля с каждой стороны = 44 модуля по 4 точки = 176 точек.
    expect(right).toBe(176);
    expect(bottom).toBe(176);
    // Отступ этикетки 2 мм = 16 точек + тихое поле 4 модуля = 16 точек.
    expect(Math.min(...boxes.map((b) => b.x))).toBe(32);
    expect(Math.min(...boxes.map((b) => b.y))).toBe(32);
  });

  it('обрамляет команду этикетки', () => {
    const zpl = matrixToZpl(matrix, { moduleMm: 0.5 });
    expect(zpl.startsWith('^XA')).toBe(true);
    expect(zpl.trimEnd().endsWith('^XZ')).toBe(true);
    expect(zpl).toMatch(/\^PW\d+/);
    expect(zpl).toMatch(/\^LL\d+/);
  });

  it('не использует ^BX — символ рисуется принтером как точки', () => {
    // ^BX заставил бы принтер кодировать данные самому (прямоугольный DMRE без FNC1).
    expect(matrixToZpl(matrix, { moduleMm: 0.5 })).not.toContain('^BX');
  });

  it('добавляет читаемую строку, если она задана', () => {
    const zpl = matrixToZpl(matrix, { moduleMm: 0.5, caption: '(01)04660153658471 (21)ABC' });
    expect(zpl).toContain('^FD(01)04660153658471 (21)ABC^FS');
  });
});
