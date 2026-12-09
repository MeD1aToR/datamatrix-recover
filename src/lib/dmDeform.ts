/**
 * Нелинейная сетка символа.
 *
 * Детектор и доводка работают с квадом: четырьмя углами, из которых модули
 * берутся билинейной интерполяцией. Это верно только для плоского символа.
 *
 * На настоящей фотографии символ обычно изогнут: этикетка лежит на неровной
 * поверхности, кадр снят с наклоном, плёнка или пластик смазаны. Тогда квад
 * — плоская фигура, а символ — нет: половина модулей читается со сдвигом и
 * ошибки копятся в одну сторону. Модель «квад» такую деформацию не видит
 * вовсе, и символ не читается, хотя снимок вполне пригодный.
 *
 * Поэтому сетка описывается девятью узлами (3x3 по символу), а модули
 * берутся из них билинейной интерполяцией. Девять узлов — это и гладко
 * (деформация плавная), и достаточно (линейная деформация уже учтена
 * поворотом квада).
 *
 * Узлы доводятся по известной части кода: у настоящей сетки известное
 * начало кода читается верно. Метрика — корреляция Пирсона (см. dmPrefix):
 * доля совпавших битов почти нечувствительна к сдвигу на пол-модуля и
 * доводка останавливается не там.
 */

import { bySize } from './dm';
import { prefixBits, prefixGridAgreement } from './dmPrefix';
import { structureCells } from './dmScore';
import { sampleAt, type Frame, type Point, type SymbolCorners } from './pixels';
import type { RecoveryHints } from './dmRecover';

/** Узлы сетки 3x3: 9 точек, порядок — по строкам (v), внутри по столбцам (u). */
export type GridNodes = Point[];

/** Количество узлов сетки. */
export const NODE_COUNT = 9;

/** Промежуточная точка отрезка. */
function middle(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Узлы сетки по четырём углам квада.
 *
 * Углы остаются узлами, средние точки по сторонам — серединами сторон,
 * центр — центром квада.
 */
export function nodesFromCorners(corners: SymbolCorners): GridNodes {
  const { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl } = corners;
  const top = middle(tl, tr);
  const bottom = middle(bl, br);
  const left = middle(tl, bl);
  const right = middle(tr, br);
  const center = middle(middle(tl, br), middle(tr, bl));
  return [
    tl,
    top,
    tr,
    left,
    center,
    right,
    bl,
    bottom,
    br,
  ];
}

/**
 * Точка внутри символа по узлам: билинейная интерполяция по сетке 3x3.
 *
 * u — вправо, v — вниз (как у квада).
 */
export function pointAtNodes(nodes: GridNodes, u: number, v: number): [number, number] {
  const cu = Math.min(0.999999, Math.max(0, u)) * 2;
  const cv = Math.min(0.999999, Math.max(0, v)) * 2;
  const i0 = Math.floor(cu);
  const j0 = Math.floor(cv);
  const fu = cu - i0;
  const fv = cv - j0;
  const node = (i: number, j: number): Point => nodes[j * 3 + i];
  const blend = (a: Point, b: Point, t: number): Point => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  const topRow = blend(node(i0, j0), node(i0 + 1, j0), fu);
  const bottomRow = blend(node(i0, j0 + 1), node(i0 + 1, j0 + 1), fu);
  const point = blend(topRow, bottomRow, fv);
  return [point.x, point.y];
}

/**
 * Снимает сетку значений по узлам: как sampleGrid, но с деформированной сеткой.
 */
export function sampleNodesGrid(
  frame: Frame,
  nodes: GridNodes,
  size: number,
  win: number,
): Float64Array {
  const values = new Float64Array(size * size);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const [x, y] = pointAtNodes(nodes, (col + 0.5) / size, (row + 0.5) / size);
      values[row * size + col] = sampleAt(frame, x, y, win);
    }
  }
  return values;
}

/** Размер модуля в пикселях — по стороне квада. */
export function moduleSize(corners: SymbolCorners, size: number): number {
  return (
    Math.hypot(
      corners.topRight.x - corners.topLeft.x,
      corners.topRight.y - corners.topLeft.y,
    ) / size
  );
}

/**
 * Совпадение структуры символа с деформированной сеткой.
 *
 * Finder- и timing-паттерны не зависят от данных, поэтому структура —
 * независимая проверка деформации: известная часть кода подгоняется под
 * себя, а структура показывает, что сетка не уехала.
 */
function structureByNodes(
  frame: Frame,
  nodes: GridNodes,
  size: number,
  win: number,
): number {
  const cells = structureCells(bySize(size));
  if (!cells.length) return 0;
  const values = new Float64Array(cells.length);
  const expected = new Float64Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    const [x, y] = pointAtNodes(nodes, (cell.col + 0.5) / size, (cell.row + 0.5) / size);
    values[i] = sampleAt(frame, x, y, win);
    expected[i] = cell.dark ? 0 : 1;
  }
  return correlation(values, expected);
}

/** Корреляция Пирсона двух наборов значений. */
function correlation(values: ArrayLike<number>, expected: ArrayLike<number>): number {
  const n = values.length;
  if (n < 4) return 0;
  let sumV = 0;
  let sumE = 0;
  for (let i = 0; i < n; i += 1) {
    sumV += values[i];
    sumE += expected[i];
  }
  const meanV = sumV / n;
  const meanE = sumE / n;
  let cov = 0;
  let varV = 0;
  let varE = 0;
  for (let i = 0; i < n; i += 1) {
    const dv = values[i] - meanV;
    const de = expected[i] - meanE;
    cov += dv * de;
    varV += dv * dv;
    varE += de * de;
  }
  if (!varV || !varE) return 0;
  return cov / Math.sqrt(varV * varE);
}

/**
 * Доводка узлов сетки по известной части кода и по структуре символа.
 *
 * Спуск идёт по смещениям узлов: шаг уменьшается, пока настройка даёт
 * выигрыш. Смещение ограничено половиной модуля — иначе сетка «уходит» под
 * известную часть и портит остальной символ.
 */
export function fitNodesByKnown(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints: RecoveryHints,
): { nodes: GridNodes; agreement: number } {
  const bits = prefixBits(size, hints);
  const module = moduleSize(corners, size);
  const win = Math.max(1, Math.round(module * 0.22));
  const limit = Math.max(1, module * 0.6);

  const score = (nodes: GridNodes): number => {
    const values = sampleNodesGrid(frame, nodes, size, win);
    const prefix = bits.length ? prefixGridAgreement(values, size, bits) : 0;
    return prefix + 0.5 * structureByNodes(frame, nodes, size, win);
  };

  let nodes = nodesFromCorners(corners);
  let best = score(nodes);
  if (!bits.length) return { nodes, agreement: best };

  const offsets = new Array(NODE_COUNT * 2).fill(0);
  for (const step of [module * 0.4, module * 0.2, module * 0.1]) {
    let moved = true;
    let guard = 0;
    while (moved && guard < 8) {
      moved = false;
      guard += 1;
      for (let i = 0; i < NODE_COUNT; i += 1) {
        for (const axis of [0, 1]) {
          for (const delta of [step, -step]) {
            const slot = i * 2 + axis;
            if (Math.abs(offsets[slot] + delta) > limit) continue;
            offsets[slot] += delta;
            const trial = nodes.map((node, index) => ({
              x: node.x + offsets[index * 2],
              y: node.y + offsets[index * 2 + 1],
            }));
            const value = score(trial);
            if (value > best + 1e-9) {
              best = value;
              nodes = trial;
              moved = true;
            } else {
              offsets[slot] -= delta;
            }
          }
        }
      }
    }
  }
  return { nodes, agreement: best };
}
