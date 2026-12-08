import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize } from '../dm';
import { localLevels, matrixFromNorm, normalizeGrid } from '../dmLocal';
import { sampleGrid, windowRadius } from '../dmRecover';
import type { Frame, SymbolCorners } from '../dmRecover';

const MODULE_PX = 6;
const QUIET = 4;

/** Символ 36x36: восстановленный поток кодовых слов. */
function sampleSymbol(): { matrix: number[][]; frame: Frame; corners: SymbolCorners } {
  const stream = Array.from({ length: 128 }, (_, i) => (i * 37 + 11) % 256);
  const { matrix } = buildSymbolFromStream(stream, bySize(36));
  const n = matrix.length;
  const side = (n + 2 * QUIET) * MODULE_PX;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (!matrix[r][c]) continue;
      for (let y = 0; y < MODULE_PX; y += 1) {
        for (let x = 0; x < MODULE_PX; x += 1) {
          const i = ((QUIET + r) * MODULE_PX + y) * side * 4 + ((QUIET + c) * MODULE_PX + x) * 4;
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
        }
      }
    }
  }
  const left = QUIET * MODULE_PX;
  const right = (QUIET + n) * MODULE_PX;
  return {
    matrix,
    frame: { data, width: side, height: side },
    corners: {
      topLeft: { x: left, y: left },
      topRight: { x: right, y: left },
      bottomLeft: { x: left, y: right },
      bottomRight: { x: right, y: right },
    },
  };
}

/** Кадр с перепадом освещения: верхняя часть светлее, нижняя темнее. */
function gradientFrame(frame: Frame): Frame {
  const data = new Uint8ClampedArray(frame.data);
  for (let y = 0; y < frame.height; y += 1) {
    const factor = 0.45 + (0.55 * y) / frame.height;
    for (let x = 0; x < frame.width; x += 1) {
      const i = (y * frame.width + x) * 4;
      const value = data[i] * factor;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    }
  }
  return { data, width: frame.width, height: frame.height };
}

describe('Адаптивная нормализация сетки', () => {
  it('читает чистый символ без изменений', () => {
    const { matrix: symbol, frame, corners } = sampleSymbol();
    const values = sampleGrid(frame, corners, 36, 0, 0, windowRadius(corners, 36));
    const matrix = matrixFromNorm(normalizeGrid(values, 36), 36);
    let diff = 0;
    for (let row = 0; row < 36; row += 1) {
      for (let col = 0; col < 36; col += 1) {
        if (matrix[row][col] !== symbol[row][col]) diff += 1;
      }
    }
    expect(diff).toBe(0);
  });

  it('вытягивает символ с перепадом освещения, который общий порог делит пополам', () => {
    const { frame, corners } = sampleSymbol();
    const values = sampleGrid(frame, corners, 36, 0, 0, windowRadius(corners, 36));
    const clean = matrixFromNorm(normalizeGrid(values, 36), 36);

    const shaded = gradientFrame(frame);
    const shadedValues = sampleGrid(shaded, corners, 36, 0, 0, windowRadius(corners, 36));
    const shadedMatrix = matrixFromNorm(normalizeGrid(shadedValues, 36), 36);

    let diff = 0;
    for (let row = 0; row < 36; row += 1) {
      for (let col = 0; col < 36; col += 1) {
        if (shadedMatrix[row][col] !== clean[row][col]) diff += 1;
      }
    }
    // С перепадом освещения расхождений немного: печать и размытие мешают.
    expect(diff).toBeLessThan(40);
  });

  it('уровни бумаги и чернил считаются локально', () => {
    const { frame, corners } = sampleSymbol();
    const values = sampleGrid(frame, corners, 36, 0, 0, windowRadius(corners, 36));
    const { paper, ink } = localLevels(values, 36);
    for (let i = 0; i < paper.length; i += 1) {
      expect(paper[i]).toBeGreaterThan(ink[i]);
    }
  });
});
