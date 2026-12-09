import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize } from '../dm';
import { recoverFromPositions } from '../scan';
import type { Frame, SymbolCorners } from '../dmRecover';

const GS = String.fromCharCode(0x1d);
const EXPECTED = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;
const HINTS = { gtin: '04660153658471', sn: '000006JLIGQDQ' };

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

describe('Поиск кода по найденным положениям символа', () => {
  it('полное восстановление важнее частичного: поиск продолжается', async () => {
    // Первое положение — сильно повреждённый символ: восстанавливается только
    // известная часть. Второе — целый символ: должен победить полный код.
    const broken = render(corrupt(250));
    const clean = render(matrix);

    const outcome = await recoverFromPositions(
      [
        { position: broken.corners, imageData: broken.frame as unknown as ImageData },
        { position: clean.corners, imageData: clean.frame as unknown as ImageData },
      ],
      HINTS,
    );

    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.text).toBe(EXPECTED);
  });

  it('без криптографической подписи результатом не считается', async () => {
    const broken = render(corrupt(250));
    const outcome = await recoverFromPositions(
      [{ position: broken.corners, imageData: broken.frame as unknown as ImageData }],
      HINTS,
    );
    // Частичный результат кодом не считается: без (92)/(93) содержимое бесполезно.
    expect(outcome.result).toBeNull();
    // И причина объясняется: либо прочитанное нечитаемо, либо подпись не восстановить.
    expect(outcome.problems.join(' ')).toMatch(/подпись|нечитаем|неточно/i);
  });
});
