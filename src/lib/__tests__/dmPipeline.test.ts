import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize } from '../dm';
import { recoverPipeline, recoverSymbolReport } from '../dmPipeline';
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

/** Портит count модулей в области данных (L-шаблон не трогаем). */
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

describe('Конвейер восстановления', () => {
  it('читает чистый символ обычным чтением и оставляет след по стадиям', () => {
    const { frame, corners } = render(matrix);
    const report = recoverPipeline(frame, corners);
    expect(report.code?.text).toBe(EXPECTED);
    expect(report.code?.mode).toBe('decoded');
    expect(report.stages).toHaveLength(1);
    expect(report.stages[0].name).toBe('plain');
    expect(report.stages[0].outcome).toBe('code');
    expect(report.stages[0].tried).toBeGreaterThan(0);
    expect(report.ms).toBeGreaterThanOrEqual(0);
  });

  it('идёт по стадиям по порядку и каждую измеряет', () => {
    // Символ сильно повреждён: полный код не восстановить — след должен
    // показать весь порядок проб и время каждой стадии.
    const { frame, corners } = render(corrupt(250));
    const report = recoverPipeline(frame, corners, { gtin: GTIN, sn: '000006JLIGQDQ' });
    // Без криптографической подписи код не выдаётся — даже если известная
    // часть подтвердилась.
    expect(report.code).toBeNull();
    expect(report.code?.text).not.toBe(EXPECTED);
    const names = report.stages.map((stage) => stage.name);
    expect(names).toContain('plain');
    expect(names).toContain('structure');
    expect(names).toContain('soft');
    expect(names.indexOf('plain')).toBeLessThan(names.indexOf('structure'));
    expect(names.indexOf('structure')).toBeLessThan(names.indexOf('soft'));
    for (const stage of report.stages) {
      expect(stage.ms).toBeGreaterThanOrEqual(0);
      expect(stage.title.length).toBeGreaterThan(0);
    }
  });

  it('разрушенный символ без подсказок не превращается в правдоподобный код', () => {
    const { frame, corners } = render(corrupt(250));
    const report = recoverSymbolReport(frame, corners);
    expect(report.code).toBeNull();
    expect(report.problems.length).toBeGreaterThan(0);
  });
});
