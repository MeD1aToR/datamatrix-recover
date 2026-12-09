/**
 * Конвейер восстановления по двум кадрам: перенос положения символа и весь
 * путь от пикселей до кода.
 *
 * Образцы реальных фото лежат вне репозитория (D:/_TEMP) — если их нет,
 * проверка на фото молча пропускается, а синтетические тесты идут всегда.
 */

import { existsSync, readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { decodePng } from '../../../tools/png';
import { recoverFromPairFrames, scaleCorners } from '../dmPairFrames';
import type { Frame, SymbolCorners } from '../pixels';

const SAMPLES = 'D:/_TEMP/dm-samples';
const PREVIEW = 'D:/_TEMP/dm-preview';

const HINTS = { gtin: '04680020187712', sn: '00000KC0HRVGZ' };
const SIZE = 36;

/** Углы символа на фото 4. */
const QUAD: SymbolCorners = {
  topLeft: { x: 472.5, y: 689 },
  topRight: { x: 910, y: 689.5 },
  bottomRight: { x: 909, y: 1119 },
  bottomLeft: { x: 468.5, y: 1120 },
};

/** Подтверждённый код фото 4. */
const EXPECTED = `01046800201877122100000KC0HRVGZ${String.fromCharCode(0x1d)}91EE11${String.fromCharCode(
  0x1d,
)}92B0xNBurpuL56nk9CAXgjYwteRHehP32+2FTlMLqw4YE=`;

function loadFrame(path: string): Frame {
  const png = decodePng(readFileSync(path));
  const count = png.width * png.height;
  const data = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i += 1) {
    data[i * 4] = png.gray[i];
    data[i * 4 + 1] = png.gray[i];
    data[i * 4 + 2] = png.gray[i];
    data[i * 4 + 3] = 255;
  }
  return { data, width: png.width, height: png.height };
}

it('углы символа переносятся на кадр другого размера', () => {
  const doubled = scaleCorners(QUAD, { width: 1440, height: 1920 }, { width: 2880, height: 3840 });
  expect(doubled).not.toBeNull();
  expect(doubled!.topLeft.x).toBeCloseTo(945, 6);
  expect(doubled!.topLeft.y).toBeCloseTo(1378, 6);
  expect(doubled!.bottomRight.x).toBeCloseTo(1818, 6);
  expect(doubled!.bottomRight.y).toBeCloseTo(2238, 6);
});

it('на кадре, снятом иначе, положение символа не переносится', () => {
  const other = scaleCorners(QUAD, { width: 1440, height: 1920 }, { width: 1920, height: 1440 });
  expect(other).toBeNull();
});

it('фото 4: по снимку и реставрации код восстанавливается', () => {
  const original = `${SAMPLES}/user4_sharp.png`;
  const restored = `${PREVIEW}/p4_ai.png`;
  if (!existsSync(original) || !existsSync(restored)) {
    console.log('образцы фото 4 недоступны — проверка пропущена');
    return;
  }
  const result = recoverFromPairFrames(
    [
      { label: 'снимок', frame: loadFrame(original) },
      { label: 'реставрация', frame: loadFrame(restored) },
    ],
    { size: SIZE, corners: QUAD, hints: HINTS, timeLimitMs: 120_000 },
  );
  expect(result.problems.join(' ')).toBe('');
  expect(result.code).not.toBeNull();
  expect(result.code!.text).toBe(EXPECTED);
  expect(result.code!.mode).toBe('pair');
});
