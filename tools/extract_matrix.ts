/**
 * Восстановление матрицы Data Matrix из фотографии и сверка с эталоном.
 * Запуск: node --experimental-strip-types tools/extract_matrix.ts <файл.png> [N]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bySize, buildSymbolFromStream } from '../src/lib/dm.ts';
import { decodePng, matrixToPng } from './png.ts';

const file = process.argv[2];
if (!file) throw new Error('нужен путь к PNG');
const n = Number(process.argv[3] || 36);

const image = decodePng(readFileSync(file));
const { width, height, gray } = image;

function otsu(): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t += 1) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const between = (wB / total) * (wF / total) * (sumB / wB - (sum - sumB) / wF) ** 2;
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

const threshold = otsu();
const bin = new Uint8Array(width * height);
for (let i = 0; i < gray.length; i += 1) bin[i] = gray[i] <= threshold ? 1 : 0;

let minX = width;
let maxX = -1;
let minY = height;
let maxY = -1;
for (let y = 0; y < height; y += 1) {
  for (let x = 0; x < width; x += 1) {
    if (!bin[y * width + x]) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
}
console.log(`порог ${threshold}, границы x ${minX}..${maxX}, y ${minY}..${maxY}`);

/** Доля тёмных пикселей в столбце. */
function colRatio(x: number, y0: number, y1: number): number {
  let dark = 0;
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    count += 1;
    if (bin[y * width + x]) dark += 1;
  }
  return count ? dark / count : 0;
}

/** Доля тёмных пикселей в строке. */
function rowRatio(y: number, x0: number, x1: number): number {
  let dark = 0;
  let count = 0;
  for (let x = x0; x <= x1; x += 1) {
    count += 1;
    if (bin[y * width + x]) dark += 1;
  }
  return count ? dark / count : 0;
}

// Нижняя граница символа: строка, тёмная почти целиком.
let yBottom = maxY;
for (let y = maxY; y >= minY; y -= 1) {
  if (rowRatio(y, minX, maxX) >= 0.9) {
    yBottom = y;
    break;
  }
}
// Левая граница символа: столбец, тёмный почти целиком.
let xLeft = minX;
for (let x = minX; x <= maxX; x += 1) {
  if (colRatio(x, minY, yBottom) >= 0.9) {
    xLeft = x;
    break;
  }
}
const xRight = maxX;
console.log(`левая граница ${xLeft}, правая ${xRight}, низ ${yBottom}, верх ${minY}`);

// Границы по колонкам: верхняя и нижняя точка тёмного в каждой колонке.
const tops: { x: number; y: number }[] = [];
const bottoms: { x: number; y: number }[] = [];
for (let x = xLeft; x <= xRight; x += 1) {
  let top = -1;
  let bottom = -1;
  for (let y = minY; y <= yBottom; y += 1) {
    if (bin[y * width + x]) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top >= 0) {
    tops.push({ x, y: top });
    bottoms.push({ x, y: bottom });
  }
}

/** Линейная регрессия y = a*x + b. */
function fit(points: { x: number; y: number }[]): [number, number] {
  const m = points.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  points.forEach((p) => {
    sx += p.x;
    sy += p.y;
    sxx += p.x * p.x;
    sxy += p.x * p.y;
  });
  const denom = m * sxx - sx * sx;
  const a = denom ? (m * sxy - sx * sy) / denom : 0;
  return [a, (sy - a * sx) / m];
}

const [bottomA, bottomB] = fit(bottoms);
const heights = bottoms.map((b) => b.y - (tops[bottoms.indexOf(b)].y));
heights.sort((a, b) => a - b);
const symbolHeightPx = heights[Math.floor(heights.length / 2)];
console.log(`наклон нижней границы: ${bottomA.toFixed(4)} px/px, медиана высоты ${symbolHeightPx} px`);

/** Снимает матрицу n x n: по нижней границе (линейная) и постоянной высоте. */
function extract(): number[][] {
  const matrix: number[][] = [];
  const win = Math.max(2, Math.round(((xRight - xLeft + 1) / n) * 0.2));
  for (let row = 0; row < n; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < n; col += 1) {
      const u = (col + 0.5) / n;
      const v = (row + 0.5) / n;
      const x = xLeft + u * (xRight - xLeft);
      const yBot = bottomA * x + bottomB;
      const y = yBot - symbolHeightPx * (1 - v);
      let sum = 0;
      let count = 0;
      for (let dy = -win; dy <= win; dy += 1) {
        for (let dx = -win; dx <= win; dx += 1) {
          const px = Math.round(x) + dx;
          const py = Math.round(y) + dy;
          if (px < 0 || py < 0 || px >= width || py >= height) continue;
          sum += gray[py * width + px];
          count += 1;
        }
      }
      line.push(count && sum / count < 128 ? 1 : 0);
    }
    matrix.push(line);
  }
  return matrix;
}

const matrix = extract();
const stream = [...readFileSync(new URL('../src/lib/__tests__/fixtures/restored_stream.bin', import.meta.url))];
const { matrix: ref } = buildSymbolFromStream(stream, bySize(n));

let diff = 0;
const diffRows: number[] = [];
for (let r = 0; r < n; r += 1) {
  let rowDiff = 0;
  for (let c = 0; c < n; c += 1) if (matrix[r][c] !== ref[r][c]) rowDiff += 1;
  if (rowDiff) diffRows.push(r);
  diff += rowDiff;
}
console.log(`отличий от эталона: ${diff} из ${n * n} модулей (строки: ${diffRows.join(',') || 'нет'})`);
console.log(`sha1(восстановленной): ${createHash('sha1').update(matrix.map((r) => r.join('')).join('\n')).digest('hex')}`);
console.log(`sha1(эталона):         ${createHash('sha1').update(ref.map((r) => r.join('')).join('\n')).digest('hex')}`);

const outDir = fileURLToPath(new URL('../.tmp-dm/', import.meta.url));
mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}extracted.png`, matrixToPng(matrix, 8, 4));
console.log('сохранено: .tmp-dm/extracted.png');
