/**
 * Data Matrix ECC200 — кодек: размещение битов по ISO 16022 и коррекция Reed-Solomon.
 * Порт zxing-cpp (DMBitLayout, DMECEncoder). Проверен побайтово на эталоне 36x36:
 * sha1(матрица) = 611ecfacec58f684ca9897b44b7a46dc724f637d, тёмных модулей 712.
 */

export interface SymbolInfo {
  rectangular: boolean;
  dataCapacity: number;
  errorCodewords: number;
  blockW: number;
  blockH: number;
  regions: number;
  rsBlockData: number;
  rsBlockError: number;
}

function sym(
  rectangular: boolean,
  dataCapacity: number,
  errorCodewords: number,
  blockW: number,
  blockH: number,
  regions: number,
  rsBlockData = -1,
  rsBlockError = -1,
): SymbolInfo {
  return {
    rectangular,
    dataCapacity,
    errorCodewords,
    blockW,
    blockH,
    regions,
    rsBlockData: rsBlockData < 0 ? dataCapacity : rsBlockData,
    rsBlockError: rsBlockError < 0 ? errorCodewords : rsBlockError,
  };
}

/** Порядок символов Data Matrix ECC200 (ISO 16022), квадратные и прямоугольные. */
export const SYMBOLS: SymbolInfo[] = [
  sym(false, 3, 5, 8, 8, 1),
  sym(false, 5, 7, 10, 10, 1),
  sym(true, 5, 7, 16, 6, 1),
  sym(false, 8, 10, 12, 12, 1),
  sym(true, 10, 11, 14, 6, 2),
  sym(false, 12, 12, 14, 14, 1),
  sym(true, 16, 14, 24, 10, 1),
  sym(false, 18, 14, 16, 16, 1),
  sym(false, 22, 18, 18, 18, 1),
  sym(true, 22, 18, 16, 10, 2),
  sym(false, 30, 20, 20, 20, 1),
  sym(true, 32, 24, 16, 14, 2),
  sym(false, 36, 24, 22, 22, 1),
  sym(false, 44, 28, 24, 24, 1),
  sym(true, 49, 28, 22, 14, 2),
  sym(false, 62, 36, 14, 14, 4),
  sym(false, 86, 42, 16, 16, 4),
  sym(false, 114, 48, 18, 18, 4),
  sym(false, 144, 56, 20, 20, 4),
  sym(false, 174, 68, 22, 22, 4),
  sym(false, 204, 84, 24, 24, 4, 102, 42),
  sym(false, 280, 112, 14, 14, 16, 140, 56),
  sym(false, 368, 144, 16, 16, 16, 92, 36),
  sym(false, 456, 192, 18, 18, 16, 114, 48),
  sym(false, 576, 224, 20, 20, 16, 144, 56),
  sym(false, 696, 272, 22, 22, 16, 174, 68),
  sym(false, 816, 336, 24, 24, 16, 136, 56),
  sym(false, 1050, 408, 18, 18, 36, 175, 68),
  sym(false, 1304, 496, 20, 20, 36, 163, 62),
  sym(false, 1558, 620, 22, 22, 36, -1, 62),
];

const REGIONS_PER_AXIS: Record<number, number> = { 1: 1, 2: 2, 4: 2, 16: 4, 36: 6 };

export function regionsPerAxis(si: SymbolInfo): number {
  const v = REGIONS_PER_AXIS[si.regions];
  if (v === undefined) throw new Error(`неизвестное число регионов: ${si.regions}`);
  return v;
}

export function dataWidth(si: SymbolInfo): number {
  return regionsPerAxis(si) * si.blockW;
}

export function dataHeight(si: SymbolInfo): number {
  return regionsPerAxis(si) * si.blockH;
}

export function symbolWidth(si: SymbolInfo): number {
  return dataWidth(si) + regionsPerAxis(si) * 2;
}

export function symbolHeight(si: SymbolInfo): number {
  return dataHeight(si) + regionsPerAxis(si) * 2;
}

export function codewordCount(si: SymbolInfo): number {
  return si.dataCapacity + si.errorCodewords;
}

/** Квадратный символ по размеру стороны (10..52). */
export function bySize(size: number): SymbolInfo {
  const found = SYMBOLS.find(
    (s) => !s.rectangular && symbolWidth(s) === size && symbolHeight(s) === size,
  );
  if (!found) throw new Error(`нет квадратного символа Data Matrix ${size}x${size}`);
  return found;
}

/** Минимальный квадратный символ, вмещающий указанное число кодовых слов данных. */
export function smallestSizeFor(codewords: number): number {
  for (const s of SYMBOLS) {
    if (s.rectangular) continue;
    const size = symbolWidth(s);
    if (s.dataCapacity >= codewords && size >= 10) return size;
  }
  throw new Error(`${codewords} кодовых слов не помещаются ни в один квадратный символ`);
}

// ---------------------------------------------------------------------- GF(256)

const LOG = [
  0, 255, 1, 240, 2, 225, 241, 53, 3, 38, 226, 133, 242, 43, 54, 210,
  4, 195, 39, 114, 227, 106, 134, 28, 243, 140, 44, 23, 55, 118, 211, 234,
  5, 219, 196, 96, 40, 222, 115, 103, 228, 78, 107, 125, 135, 8, 29, 162,
  244, 186, 141, 180, 45, 99, 24, 49, 56, 13, 119, 153, 212, 199, 235, 91,
  6, 76, 220, 217, 197, 11, 97, 184, 41, 36, 223, 253, 116, 138, 104, 193,
  229, 86, 79, 171, 108, 165, 126, 145, 136, 34, 9, 74, 30, 32, 163, 84,
  245, 173, 187, 204, 142, 81, 181, 190, 46, 88, 100, 159, 25, 231, 50, 207,
  57, 147, 14, 67, 120, 128, 154, 248, 213, 167, 200, 63, 236, 110, 92, 176,
  7, 161, 77, 124, 221, 102, 218, 95, 198, 90, 12, 152, 98, 48, 185, 179,
  42, 209, 37, 132, 224, 52, 254, 239, 117, 233, 139, 22, 105, 27, 194, 113,
  230, 206, 87, 158, 80, 189, 172, 203, 109, 175, 166, 62, 127, 247, 146, 66,
  137, 192, 35, 252, 10, 183, 75, 216, 31, 83, 33, 73, 164, 144, 85, 170,
  246, 65, 174, 61, 188, 202, 205, 157, 143, 169, 82, 72, 182, 215, 191, 251,
  47, 178, 89, 151, 101, 94, 160, 123, 26, 112, 232, 21, 51, 238, 208, 131,
  58, 69, 148, 18, 15, 16, 68, 17, 121, 149, 129, 19, 155, 59, 249, 70,
  214, 250, 168, 71, 201, 156, 64, 60, 237, 130, 111, 20, 93, 122, 177, 150,
];

const ALOG = [
  1, 2, 4, 8, 16, 32, 64, 128, 45, 90, 180, 69, 138, 57, 114, 228,
  229, 231, 227, 235, 251, 219, 155, 27, 54, 108, 216, 157, 23, 46, 92, 184,
  93, 186, 89, 178, 73, 146, 9, 18, 36, 72, 144, 13, 26, 52, 104, 208,
  141, 55, 110, 220, 149, 7, 14, 28, 56, 112, 224, 237, 247, 195, 171, 123,
  246, 193, 175, 115, 230, 225, 239, 243, 203, 187, 91, 182, 65, 130, 41, 82,
  164, 101, 202, 185, 95, 190, 81, 162, 105, 210, 137, 63, 126, 252, 213, 135,
  35, 70, 140, 53, 106, 212, 133, 39, 78, 156, 21, 42, 84, 168, 125, 250,
  217, 159, 19, 38, 76, 152, 29, 58, 116, 232, 253, 215, 131, 43, 86, 172,
  117, 234, 249, 223, 147, 11, 22, 44, 88, 176, 77, 154, 25, 50, 100, 200,
  189, 87, 174, 113, 226, 233, 255, 211, 139, 59, 118, 236, 245, 199, 163, 107,
  214, 129, 47, 94, 188, 85, 170, 121, 242, 201, 191, 83, 166, 97, 194, 169,
  127, 254, 209, 143, 51, 102, 204, 181, 71, 142, 49, 98, 196, 165, 103, 206,
  177, 79, 158, 17, 34, 68, 136, 61, 122, 244, 197, 167, 99, 198, 161, 111,
  222, 145, 15, 30, 60, 120, 240, 205, 183, 67, 134, 33, 66, 132, 37, 74,
  148, 5, 10, 20, 40, 80, 160, 109, 218, 153, 31, 62, 124, 248, 221, 151,
  3, 6, 12, 24, 48, 96, 192, 173, 119, 238, 241, 207, 179, 75, 150, 1,
];

/** Умножение в поле GF(256), полином 0x12D, генератор на базе α¹. */
export function gmul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return ALOG[(LOG[a] + LOG[b]) % 255];
}

/** α^n в поле GF(256) (n может быть отрицательным). */
export function gexp(n: number): number {
  return ALOG[((n % 255) + 255) % 255];
}

/** Обратный элемент в поле GF(256). */
export function ginv(a: number): number {
  if (a === 0) return 0;
  return ALOG[(255 - LOG[a]) % 255];
}

/** Порождающие полиномы для длин ECC (5..62). */
const FACTORS: number[][] = [
  [228, 48, 15, 111, 62],
  [23, 68, 144, 134, 240, 92, 254],
  [28, 24, 185, 166, 223, 248, 116, 255, 110, 61],
  [175, 138, 205, 12, 194, 168, 39, 245, 60, 97, 120],
  [41, 153, 158, 91, 61, 42, 142, 213, 97, 178, 100, 242],
  [156, 97, 192, 252, 95, 9, 157, 119, 138, 45, 18, 186, 83, 185],
  [83, 195, 100, 39, 188, 75, 66, 61, 241, 213, 109, 129, 94, 254, 225, 48, 90, 188],
  [15, 195, 244, 9, 233, 71, 168, 2, 188, 160, 153, 145, 253, 79, 108, 82, 27, 174, 186, 172],
  [52, 190, 88, 205, 109, 39, 176, 21, 155, 197, 251, 223, 155, 21, 5, 172, 254, 124, 12, 181,
    184, 96, 50, 193],
  [211, 231, 43, 97, 71, 96, 103, 174, 37, 151, 170, 53, 75, 34, 249, 121, 17, 138, 110, 213,
    141, 136, 120, 151, 233, 168, 93, 255],
  [245, 127, 242, 218, 130, 250, 162, 181, 102, 120, 84, 179, 220, 251, 80, 182, 229, 18, 2, 4,
    68, 33, 101, 137, 95, 119, 115, 44, 175, 184, 59, 25, 225, 98, 81, 112],
  [77, 193, 137, 31, 19, 38, 22, 153, 247, 105, 122, 2, 245, 133, 242, 8, 175, 95, 100, 9, 167,
    105, 214, 111, 57, 121, 21, 1, 253, 57, 54, 101, 248, 202, 69, 50, 150, 177, 226, 5, 9, 5],
  [245, 132, 172, 223, 96, 32, 117, 22, 238, 133, 238, 231, 205, 188, 237, 87, 191, 106, 16, 147,
    118, 23, 37, 90, 170, 205, 131, 88, 120, 100, 66, 138, 186, 240, 82, 44, 176, 87, 187, 147,
    160, 175, 69, 213, 92, 253, 225, 19],
  [175, 9, 223, 238, 12, 17, 220, 208, 100, 29, 175, 170, 230, 192, 215, 235, 150, 159, 36, 223,
    38, 200, 132, 54, 228, 146, 218, 234, 117, 203, 29, 232, 144, 238, 22, 150, 201, 117, 62, 207,
    164, 13, 137, 245, 127, 67, 247, 28, 155, 43, 203, 107, 233, 53, 143, 46],
  [242, 93, 169, 50, 144, 210, 39, 118, 202, 188, 201, 189, 143, 108, 196, 37, 185, 112, 134, 230,
    245, 63, 197, 190, 250, 106, 185, 221, 175, 64, 114, 71, 161, 44, 147, 6, 27, 218, 51, 63, 87,
    10, 40, 130, 188, 17, 163, 31, 176, 170, 4, 107, 232, 7, 94, 166, 224, 124, 86, 47, 11, 204],
  [220, 228, 173, 89, 251, 149, 159, 56, 89, 33, 147, 244, 154, 36, 73, 127, 213, 136, 248, 180,
    234, 197, 158, 177, 68, 122, 93, 213, 15, 160, 227, 236, 66, 139, 153, 185, 202, 167, 179, 25,
    220, 232, 96, 210, 231, 136, 223, 239, 181, 241, 59, 52, 172, 25, 49, 232, 211, 189, 64, 54,
    108, 153, 132, 63, 96, 103, 82, 186],
];

function createEccBlock(
  data: number[],
  codeOffset: number,
  codeLength: number,
  eccOffset: number,
  eccLength: number,
  stride: number,
): void {
  const poly = FACTORS.find((p) => p.length === eccLength);
  if (!poly) throw new Error(`нет порождающего полинома для ${eccLength} кодовых слов ECC`);
  const ecc = new Array<number>(eccLength).fill(0);
  for (let i = 0; i < codeLength; i += 1) {
    const m = ecc[eccLength - 1] ^ data[codeOffset + i * stride];
    for (let k = eccLength - 1; k > 0; k -= 1) {
      ecc[k] = ecc[k - 1] ^ gmul(m, poly[k]);
    }
    ecc[0] = gmul(m, poly[0]);
  }
  for (let i = 0; i < eccLength; i += 1) {
    data[eccOffset + i * stride] = ecc[eccLength - 1 - i];
  }
}

/** Возвращает поток кодовых слов: данные + ECC. */
export function encodeEcc200(codewords: number[], si: SymbolInfo): number[] {
  const data = [...codewords];
  if (data.length !== si.dataCapacity) {
    throw new Error(`ожидалось ${si.dataCapacity} кодовых слов данных, получено ${data.length}`);
  }
  data.push(...new Array<number>(si.errorCodewords).fill(0));
  const blocks = si.dataCapacity / si.rsBlockData;
  if (blocks === 1) {
    createEccBlock(data, 0, si.dataCapacity, si.dataCapacity, si.errorCodewords, 1);
  } else {
    for (let b = 0; b < blocks; b += 1) {
      createEccBlock(
        data,
        b,
        si.dataCapacity / blocks,
        si.dataCapacity + b,
        si.rsBlockError,
        blocks,
      );
    }
  }
  return data;
}

// ------------------------------------------------------------------- размещение

const CORNER1: [number, number][] = [[-1, 0], [-1, 1], [-1, 2], [0, -2], [0, -1], [1, -1], [2, -1], [3, -1]];
const CORNER2: [number, number][] = [[-3, 0], [-2, 0], [-1, 0], [0, -4], [0, -3], [0, -2], [0, -1], [1, -1]];
const CORNER3: [number, number][] = [[-1, 0], [-1, -1], [0, -3], [0, -2], [0, -1], [1, -3], [1, -2], [1, -1]];
const CORNER4: [number, number][] = [[-3, 0], [-2, 0], [-1, 0], [0, -2], [0, -1], [1, -1], [2, -1], [3, -1]];
const UTAH_DELTA: [number, number][] = [[-2, -2], [-2, -1], [-1, -2], [-1, -1], [-1, 0], [0, -2], [0, -1], [0, 0]];

/** Группы по 8 позиций в порядке размещения ISO 16022 (DMBitLayout). */
export function visitMatrix(numRows: number, numCols: number): [number, number][][] {
  const visited = new Set<string>();
  const groups: [number, number][][] = [];

  const clamp = (i: number, mx: number): number => (i < 0 ? i + mx : i);

  const corner = (arr: [number, number][]): [number, number][] => {
    const res = arr.map(([r, c]) => [clamp(r, numRows), clamp(c, numCols)] as [number, number]);
    for (const [r, c] of res) visited.add(`${c},${r}`);
    return res;
  };

  const utah = (row: number, col: number): [number, number][] => {
    const res: [number, number][] = [];
    for (const [dr, dc] of UTAH_DELTA) {
      let r = row + dr;
      let c = col + dc;
      if (r < 0) {
        r += numRows;
        c += 4 - ((numRows + 4) % 8);
      }
      if (c < 0) {
        c += numCols;
        r += 4 - ((numCols + 4) % 8);
      }
      if (r >= numRows) r -= numRows;
      res.push([r, c]);
    }
    for (const [r, c] of res) visited.add(`${c},${r}`);
    return res;
  };

  let row = 4;
  let col = 0;
  for (;;) {
    if (row === numRows && col === 0) {
      groups.push(corner(CORNER1));
    } else if (row === numRows - 2 && col === 0 && numCols % 4 !== 0) {
      groups.push(corner(CORNER2));
    } else if (row === numRows + 4 && col === 2 && numCols % 8 === 0) {
      groups.push(corner(CORNER3));
    } else if (row === numRows - 2 && col === 0 && numCols % 8 === 4) {
      groups.push(corner(CORNER4));
    }

    for (;;) {
      if (row < numRows && col >= 0 && !visited.has(`${col},${row}`)) {
        groups.push(utah(row, col));
      }
      row -= 2;
      col += 2;
      if (!(row >= 0 && col < numCols)) break;
    }
    row += 1;
    col += 3;

    for (;;) {
      if (row >= 0 && col < numCols && !visited.has(`${col},${row}`)) {
        groups.push(utah(row, col));
      }
      row += 2;
      col -= 2;
      if (!(row < numRows && col >= 0)) break;
    }
    row += 3;
    col += 1;

    if (!(row < numRows || col < numCols)) break;
  }

  return groups;
}

/** Разворачивает поток кодовых слов в матрицу области данных (-1 = не задано). */
export function bitMatrixFromCodewords(
  codewords: number[],
  width: number,
  height: number,
): number[][] | null {
  const res: number[][] = Array.from({ length: height }, () => new Array<number>(width).fill(-1));
  const groups = visitMatrix(height, width);
  if (codewords.length !== groups.length) return null;
  groups.forEach((group, gi) => {
    const value = codewords[gi];
    group.forEach(([r, c], bit) => {
      res[r][c] = (value & (1 << (7 - bit))) !== 0 ? 1 : 0;
    });
  });
  if (res[height - 1][width - 1] < 0) {
    res[height - 1][width - 1] = 1;
    res[height - 2][width - 2] = 1;
  }
  return res;
}

/** Обратная операция: матрица области данных -> кодовые слова. */
export function codewordsFromBitMatrix(matrix: number[][], si: SymbolInfo): number[] {
  const dw = dataWidth(si);
  const dh = dataHeight(si);
  const bits: number[][] = [];
  for (let y = 0; y < dh; y += 1) {
    const row: number[] = [];
    for (let x = 0; x < dw; x += 1) {
      row.push(matrix[y + 1 + Math.floor(y / si.blockH) * 2][x + 1 + Math.floor(x / si.blockW) * 2]);
    }
    bits.push(row);
  }
  const out: number[] = [];
  for (const group of visitMatrix(dh, dw)) {
    let v = 0;
    for (const [r, c] of group) {
      v = (v << 1) | (bits[r][c] ? 1 : 0);
    }
    out.push(v);
  }
  return out;
}

/** Собирает полный символ: область данных -> символ с полями и указателями. */
export function encodeLowLevel(placementMatrix: number[][], si: SymbolInfo): number[][] {
  const matrix: number[][] = Array.from({ length: symbolHeight(si) }, () =>
    new Array<number>(symbolWidth(si)).fill(0),
  );
  let matrixY = 0;
  for (let y = 0; y < dataHeight(si); y += 1) {
    if (y % si.blockH === 0) {
      for (let x = 0; x < symbolWidth(si); x += 1) {
        matrix[matrixY][x] = x % 2 === 0 ? 1 : 0;
      }
      matrixY += 1;
    }
    let matrixX = 0;
    for (let x = 0; x < dataWidth(si); x += 1) {
      if (x % si.blockW === 0) {
        matrix[matrixY][matrixX] = 1;
        matrixX += 1;
      }
      matrix[matrixY][matrixX] = placementMatrix[y][x] === 1 ? 1 : 0;
      matrixX += 1;
      if (x % si.blockW === si.blockW - 1) {
        matrix[matrixY][matrixX] = y % 2 === 0 ? 1 : 0;
        matrixX += 1;
      }
    }
    matrixY += 1;
    if (y % si.blockH === si.blockH - 1) {
      for (let x = 0; x < symbolWidth(si); x += 1) {
        matrix[matrixY][x] = 1;
      }
      matrixY += 1;
    }
  }
  return matrix;
}

/**
 * Известная структура символа: finder- и timing-паттерны.
 * 1 — тёмный модуль, 0 — светлый, null — область данных.
 * По этой структуре выравнивается сетка при съёмке матрицы с фото.
 */
export function symbolStructure(si: SymbolInfo): (number | null)[][] {
  const height = symbolHeight(si);
  const width = symbolWidth(si);
  const out: (number | null)[][] = Array.from({ length: height }, () =>
    new Array<number | null>(width).fill(null),
  );
  let matrixY = 0;
  for (let y = 0; y < dataHeight(si); y += 1) {
    if (y % si.blockH === 0) {
      for (let x = 0; x < width; x += 1) out[matrixY][x] = x % 2 === 0 ? 1 : 0;
      matrixY += 1;
    }
    let matrixX = 0;
    for (let x = 0; x < dataWidth(si); x += 1) {
      if (x % si.blockW === 0) {
        out[matrixY][matrixX] = 1;
        matrixX += 1;
      }
      out[matrixY][matrixX] = null;
      matrixX += 1;
      if (x % si.blockW === si.blockW - 1) {
        out[matrixY][matrixX] = y % 2 === 0 ? 1 : 0;
        matrixX += 1;
      }
    }
    matrixY += 1;
    if (y % si.blockH === si.blockH - 1) {
      for (let x = 0; x < width; x += 1) out[matrixY][x] = 1;
      matrixY += 1;
    }
  }
  return out;
}

/** Позиция модуля области данных в полном символе. */
export function symbolPosition(si: SymbolInfo, y: number, x: number): [number, number] {
  return [y + 1 + Math.floor(y / si.blockH) * 2, x + 1 + Math.floor(x / si.blockW) * 2];
}

/** Кэш: модули каждого кодового слова в полном символе. */
const wordModulesCache = new Map<number, [number, number][][]>();

/**
 * Модули каждого кодового слова символа (по размещению ISO 16022).
 *
 * Порядок совпадает с потоком кодовых слов: сначала данные, потом ECC.
 * Нужен мягкому чтению: по этим координатам у каждого модуля известна
 * вероятность, а значит и уверенность в каждом кодовом слове.
 */
export function wordModulesOf(si: SymbolInfo): [number, number][][] {
  const key = symbolWidth(si);
  let value = wordModulesCache.get(key);
  if (!value) {
    value = visitMatrix(dataHeight(si), dataWidth(si)).map((group) =>
      group.map(([r, c]) => symbolPosition(si, r, c)),
    );
    wordModulesCache.set(key, value);
  }
  return value;
}

/** Кодовое слово заполнения (PAD) ISO 16022. */
export const PAD = 129;

/**
 * Заполнение свободных кодовых слов по ISO 16022: первый — PAD (129),
 * остальные — псевдослучайная последовательность 253.
 */
export function padCodewords(codewords: number[], capacity: number): number[] {
  const out = [...codewords];
  if (out.length < capacity) out.push(PAD);
  while (out.length < capacity) {
    const position = out.length + 1;
    const pseudoRandom = ((149 * position) % 253) + 1;
    const temp = PAD + pseudoRandom;
    out.push(temp <= 254 ? temp : temp - 254);
  }
  return out;
}

/** Полный символ по кодовым словам данных; недостающие заполняются по ISO 16022 (PAD + randomize253). */
export function buildSymbol(dataCodewords: number[], si: SymbolInfo): number[][] {
  if (dataCodewords.length > si.dataCapacity) {
    throw new Error(
      `${dataCodewords.length} кодовых слов не помещаются в символ ${symbolWidth(si)}x${symbolHeight(si)} ` +
        `(ёмкость ${si.dataCapacity})`,
    );
  }
  const data = padCodewords(dataCodewords, si.dataCapacity);
  const stream = encodeEcc200(data, si);
  const pm = bitMatrixFromCodewords(stream, dataWidth(si), dataHeight(si));
  if (!pm) throw new Error('поток кодовых слов не помещается в сетку размещения');
  return encodeLowLevel(pm, si);
}

/** Символ по готовому потоку кодовых слов (данные [+ ECC]). */
export function buildSymbolFromStream(
  stream: number[],
  si: SymbolInfo,
): { matrix: number[][]; notes: string[] } {
  const notes: string[] = [];
  let full: number[];
  if (stream.length === codewordCount(si)) {
    const data = stream.slice(0, si.dataCapacity);
    const ecc = stream.slice(si.dataCapacity);
    const mine = encodeEcc200([...data], si).slice(si.dataCapacity);
    if (mine.some((v, i) => v !== ecc[i])) {
      notes.push('ECC из потока не совпадает с пересчитанным — используется ECC из потока');
    }
    full = stream;
  } else if (stream.length === si.dataCapacity) {
    full = encodeEcc200([...stream], si);
    notes.push('в потоке только данные — ECC рассчитан заново');
  } else {
    throw new Error(
      `поток из ${stream.length} кодовых слов не подходит для ${symbolWidth(si)}x${symbolHeight(si)}: ` +
        `ожидалось ${si.dataCapacity} (данные) или ${codewordCount(si)} (данные+ECC)`,
    );
  }
  const pm = bitMatrixFromCodewords(full, dataWidth(si), dataHeight(si));
  if (!pm) throw new Error('поток не помещается в сетку размещения');
  return { matrix: encodeLowLevel(pm, si), notes };
}
