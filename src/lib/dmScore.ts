/**
 * Оценка снятой сетки по известной структуре символа Data Matrix.
 *
 * Сравниваются только finder- и timing-паттерны (сплошные края и
 * чередующиеся модули) — данные символа не проверяются: они могут быть
 * повреждены, и это не мешает найти символ.
 */

import { symbolStructure, symbolWidth, type SymbolInfo } from './dm';

/** Ячейка структуры символа: положение и ожидаемый цвет. */
export interface StructureCell {
  row: number;
  col: number;
  /** true — модуль должен быть тёмным. */
  dark: boolean;
}

const cellsCache = new Map<number, StructureCell[]>();

/** Ячейки finder- и timing-паттернов символа. */
export function structureCells(si: SymbolInfo): StructureCell[] {
  const key = symbolWidth(si);
  let value = cellsCache.get(key);
  if (!value) {
    const structure = symbolStructure(si);
    value = [];
    for (let row = 0; row < structure.length; row += 1) {
      for (let col = 0; col < structure[row].length; col += 1) {
        const expected = structure[row][col];
        if (expected === null) continue;
        value.push({ row, col, dark: expected === 1 });
      }
    }
    cellsCache.set(key, value);
  }
  return value;
}

/**
 * Доля совпадения снятой сетки с известной структурой символа (0..1).
 * values — яркость ячеек в порядке structureCells().
 */
export function scoreCells(values: ArrayLike<number>, cells: StructureCell[]): number {
  if (!cells.length || values.length < cells.length) return 0;
  let darkSum = 0;
  let darkCount = 0;
  let lightSum = 0;
  let lightCount = 0;
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i].dark) {
      darkSum += values[i];
      darkCount += 1;
    } else {
      lightSum += values[i];
      lightCount += 1;
    }
  }
  if (!darkCount || !lightCount) return 0;
  const darkMean = darkSum / darkCount;
  const lightMean = lightSum / lightCount;
  if (darkMean >= lightMean) return 0;
  const threshold = (darkMean + lightMean) / 2;
  let matched = 0;
  for (let i = 0; i < cells.length; i += 1) {
    const isDark = values[i] < threshold ? 1 : 0;
    if (isDark === (cells[i].dark ? 1 : 0)) matched += 1;
  }
  return matched / cells.length;
}

/**
 * Доля совпадения снятой сетки с известной структурой символа (0..1).
 * sample(row, col) — яркость в ячейке сетки.
 */
export function scoreStructure(
  sample: (row: number, col: number) => number,
  si: SymbolInfo,
): number {
  const cells = structureCells(si);
  const values = cells.map((cell) => sample(cell.row, cell.col));
  return scoreCells(values, cells);
}
