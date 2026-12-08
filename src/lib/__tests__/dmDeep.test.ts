import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize } from '../dm';
import {
  calibrateGrid,
  deepUnitCount,
  estimateEta,
  prefixMatch,
  runDeepSearch,
  shiftGrid,
} from '../dmDeep';
import { sampleGrid, windowRadius } from '../dmRecover';
import type { Frame, SymbolCorners } from '../dmRecover';

const GS = String.fromCharCode(0x1d);
const EXPECTED = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;
const GTIN = '04660153658471';

const stream = [...readFileSync(new URL('./fixtures/restored_stream.bin', import.meta.url))];
const si = bySize(36);
const { matrix } = buildSymbolFromStream(stream, si);

const MODULE_PX = 6;
const QUIET = 4;

/** Рендерит матрицу в кадр; corners — внешние углы символа. */
function render(m: number[][]): { frame: Frame; corners: SymbolCorners } {
  const n = m.length;
  const side = (n + 2 * QUIET) * MODULE_PX;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (!m[r][c]) continue;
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
    frame: { data, width: side, height: side },
    corners: {
      topLeft: { x: left, y: left },
      topRight: { x: right, y: left },
      bottomLeft: { x: left, y: right },
      bottomRight: { x: right, y: right },
    },
  };
}

/** Портит count модулей в области данных. */
function corrupt(count: number): number[][] {
  const copy = matrix.map((row) => [...row]);
  const inner = copy.length - 4;
  for (let i = 0; i < count; i += 1) {
    const k = (i * 37) % (inner * inner);
    const r = 2 + Math.floor(k / inner);
    const c = 2 + (k % inner);
    copy[r][c] = copy[r][c] === 1 ? 0 : 1;
  }
  return copy;
}

describe('Глубокий поиск', () => {
  it('сетка сдвигов покрывает половину модуля в обе стороны', () => {
    const shifts = shiftGrid(0.25);
    expect(shifts[0]).toBe(-0.5);
    expect(shifts[shifts.length - 1]).toBe(0.5);
    expect(shifts).toHaveLength(5);
  });

  it('оценка времени считается по сделанному', () => {
    expect(estimateEta(0, 10, 100)).toBeNull();
    expect(estimateEta(10, 10, 100)).toBeNull();
    expect(estimateEta(5, 10, 100)).toBe(100);
  });

  it('считает объём разведки', () => {
    const counts = new Map([[36, 5]]);
    expect(deepUnitCount([36], 2, [0, 1, 2], counts)).toBe(2 * 9);
  });

  it('узнаёт известное начало кода в сетке', () => {
    const { frame, corners } = render(matrix);
    const values = sampleGrid(frame, corners, 36, 0, 0, windowRadius(corners, 36));
    expect(prefixMatch(values, 36, si, { gtin: GTIN })).toBeGreaterThan(0.95);
  });

  it('доводит сетку по известному началу кода', () => {
    const { frame, corners } = render(matrix);
    const grid = {
      size: 36,
      du: 0.1,
      dv: -0.05,
      score: 1,
      corners,
      prefix: 0,
    };
    const calibrated = calibrateGrid(frame, grid, { gtin: GTIN });
    const before = prefixMatch(
      sampleGrid(frame, corners, 36, grid.du, grid.dv, windowRadius(corners, 36)),
      36,
      si,
      { gtin: GTIN },
    );
    const after = prefixMatch(
      sampleGrid(frame, corners, 36, calibrated.du, calibrated.dv, windowRadius(corners, 36)),
      36,
      si,
      { gtin: GTIN },
    );
    expect(after).toBeGreaterThanOrEqual(before);
  });

  it('находит код на повреждённом символе', () => {
    const { frame } = render(corrupt(20));
    const result = runDeepSearch(frame, { gtin: GTIN }, {
      sizes: [36],
      hypotheses: 2,
      step: 0.25,
      deep: 4,
    });
    expect(result.code?.text).toBe(EXPECTED);
  });
});
