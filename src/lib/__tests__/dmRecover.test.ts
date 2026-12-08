import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildSymbolFromStream, bySize } from '../dm';
import { recoverSymbol, type Frame, type SymbolCorners } from '../dmRecover';

const GS = String.fromCharCode(0x1d);
const EXPECTED = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;
/** GTIN-14 из содержимого кода: 04660153658471. */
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

/** Портит указанные кодовые слова потока. */
function damageWords(indexes: number[]): number[][] {
  const words = [...stream];
  for (const i of indexes) words[i] = words[i] ^ 0x5a;
  return buildSymbolFromStream(words, si).matrix;
}

describe('Восстановление кода по углам символа', () => {
  it('читает чистый символ', () => {
    const { frame, corners } = render(matrix);
    const recovered = recoverSymbol(frame, corners);
    expect(recovered?.text).toBe(EXPECTED);
    expect(recovered?.gs1).toBe(true);
    expect(recovered?.size).toBe(36);
    expect(recovered?.errors).toBe(0);
    expect(recovered?.mode).toBe('decoded');
  });

  it('исправляет повреждённые модули', () => {
    for (const count of [10, 20]) {
      const { frame, corners } = render(corrupt(count));
      const recovered = recoverSymbol(frame, corners);
      expect(recovered?.text).toBe(EXPECTED);
      expect(recovered?.errors).toBeGreaterThan(0);
    }
  });

  it('восстанавливает код по введённому GTIN, когда ошибок больше предела RS', () => {
    // Портим слова GTIN (после FNC1) и ещё 15 слов — всего 23, обычный RS не справится.
    const broken = damageWords([1, 2, 3, 4, 5, 6, 7, 8, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34]);
    const { frame, corners } = render(broken);

    const withHints = recoverSymbol(frame, corners, { gtin: GTIN });
    expect(withHints?.text).toBe(EXPECTED);
    expect(withHints?.confirmed.gtin).toBe(true);
  });

  it('подставляет введённый GTIN вместо испорченных слов', () => {
    // Испорчены только слова GTIN — 8 слов, обычный RS их исправит, но текст
    // должен совпасть с заданным GTIN из подсказки.
    const broken = damageWords([1, 2, 3, 4, 5, 6, 7, 8]);
    const { frame, corners } = render(broken);
    const recovered = recoverSymbol(frame, corners, { gtin: GTIN });
    expect(recovered?.text).toBe(EXPECTED);
    expect(recovered?.confirmed.gtin).toBe(true);
  });

  it('не выдумывает код, если символ разрушен', () => {
    // Больше 21 повреждённого кодового слова — Reed-Solomon уже не справиться.
    const { frame, corners } = render(corrupt(250));
    expect(recoverSymbol(frame, corners)).toBeNull();
  });
});
