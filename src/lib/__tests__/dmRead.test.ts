import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize, encodeEcc200, padCodewords } from '../dm';
import { matrixFromNorm, normalizeGrid } from '../dmLocal';
import { calibratePhase, matrixForValues, sampleGrid, windowRadius } from '../dmRecover';
import type { Frame, SymbolCorners } from '../dmRecover';
import { encodeAscii } from '../gs1';

const MODULE_PX = 6;
const QUIET = 4;
const HINTS = { gtin: '04680020187712', sn: '00000KC0HRVGZ' };

/** Текст, которому соответствует синтетический символ. */
const TEXT = '01046800201877122100000KC0HRVGZ';

/** Символ 36x36 с содержимым, совпадающим с подсказками. */
function sampleSymbol(): { matrix: number[][]; frame: Frame; corners: SymbolCorners } {
  const si = bySize(36);
  const bytes = new Uint8Array(TEXT.length);
  for (let i = 0; i < TEXT.length; i += 1) bytes[i] = TEXT.charCodeAt(i);
  const data = padCodewords(encodeAscii(bytes, { fnc1First: true }), si.dataCapacity);
  const { matrix } = buildSymbolFromStream(encodeEcc200(data, si), si);
  const n = matrix.length;
  const side = (n + 2 * QUIET) * MODULE_PX;
  const data8 = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (!matrix[r][c]) continue;
      for (let y = 0; y < MODULE_PX; y += 1) {
        for (let x = 0; x < MODULE_PX; x += 1) {
          const i = ((QUIET + r) * MODULE_PX + y) * side * 4 + ((QUIET + c) * MODULE_PX + x) * 4;
          data8[i] = 0;
          data8[i + 1] = 0;
          data8[i + 2] = 0;
        }
      }
    }
  }
  const left = QUIET * MODULE_PX;
  const right = (QUIET + n) * MODULE_PX;
  return {
    matrix,
    frame: { data: data8, width: side, height: side },
    corners: {
      topLeft: { x: left, y: left },
      topRight: { x: right, y: left },
      bottomLeft: { x: left, y: right },
      bottomRight: { x: right, y: right },
    },
  };
}

/** Размытие по Гауссу: имитация расфокусировки. */
function blur(frame: Frame, sigma: number): Frame {
  const { width, height, data } = frame;
  const radius = Math.max(1, Math.round(sigma * 2));
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -radius; dx <= radius; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          sum += data[(yy * width + xx) * 4];
          count += 1;
        }
      }
      const value = count ? sum / count : 255;
      const i = (y * width + x) * 4;
      out[i] = value;
      out[i + 1] = value;
      out[i + 2] = value;
      out[i + 3] = 255;
    }
  }
  return { data: out, width, height };
}

/** Кадр с перепадом освещения: верхняя часть светлее, нижняя темнее. */
function gradientFrame(frame: Frame): Frame {
  const data = new Uint8ClampedArray(frame.data);
  for (let y = 0; y < frame.height; y += 1) {
    const factor = 0.5 + (0.5 * y) / frame.height;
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

/** Сколько модулей прочитано неверно по сравнению с истинным символом. */
function diffModules(read: number[][], symbol: number[][]): number {
  let diff = 0;
  for (let row = 0; row < 36; row += 1) {
    for (let col = 0; col < 36; col += 1) {
      if (read[row][col] !== symbol[row][col]) diff += 1;
    }
  }
  return diff;
}

describe('Чтение сетки повреждённого символа', () => {
  it('узкое окно локальных уровней читает размытый символ точнее широкого', () => {
    const { matrix: symbol, frame, corners } = sampleSymbol();
    const shot = gradientFrame(blur(frame, 2.2));
    const values = sampleGrid(shot, corners, 36, 0, 0, windowRadius(corners, 36));

    const narrow = matrixForValues(values, 36, HINTS).matrix;
    const wide = matrixFromNorm(normalizeGrid(values, 36, 3), 36);

    const narrowDiff = diffModules(narrow, symbol);
    const wideDiff = diffModules(wide, symbol);
    // Узкое окно не шире размытия: в широком окне соседние модули попадают
    // в оценку «бумаги» и «чернил», и уровни сближаются.
    expect(narrowDiff).toBeLessThan(wideDiff);
  });

  it('известная часть кода читается с долей ошибок в несколько процентов', () => {
    const { frame, corners } = sampleSymbol();
    const shot = gradientFrame(blur(frame, 2.2));
    const values = sampleGrid(shot, corners, 36, 0, 0, windowRadius(corners, 36));
    const reading = matrixForValues(values, 36, HINTS);
    expect(reading.errorRate).not.toBeNull();
    expect(reading.errorRate!).toBeLessThan(0.1);
  });

  it('сдвиг сетки подбирается по известной части кода', () => {
    const { frame, corners } = sampleSymbol();
    const shot = gradientFrame(blur(frame, 2.2));
    // Сетка смещена на четверть модуля: модули читаются между своими местами.
    const shifted: SymbolCorners = {
      topLeft: { x: corners.topLeft.x + 1.5, y: corners.topLeft.y },
      topRight: { x: corners.topRight.x + 1.5, y: corners.topRight.y },
      bottomRight: { x: corners.bottomRight.x + 1.5, y: corners.bottomRight.y },
      bottomLeft: { x: corners.bottomLeft.x + 1.5, y: corners.bottomLeft.y },
    };
    const phase = calibratePhase(shot, shifted, 36, HINTS);
    const win = windowRadius(shifted, 36);
    const straight = sampleGrid(shot, shifted, 36, 0, 0, win);
    const calibrated = sampleGrid(shot, shifted, 36, phase.du, phase.dv, win);
    const before = matrixForValues(straight, 36, HINTS).errorRate!;
    const after = matrixForValues(calibrated, 36, HINTS).errorRate!;
    expect(after).toBeLessThan(before);
  });
});
