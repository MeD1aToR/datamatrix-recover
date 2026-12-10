/**
 * Поиск символа Data Matrix в кадре.
 *
 * zxing-cpp находит символ только по целому finder-шаблону (сплошной
 * «L»-угол). На фото этикетки угол закрыт грязью — сканер не находит
 * код вообще, и восстановление не запускается.
 *
 * Свой детектор:
 * 1. находит угол finder-шаблона как пересечение отрезков;
 * 2. идёт вдоль сплошных краёв и находит их направление и длину
 *    (на фото символ повёрнут и снят с перспективы);
 * 3. подбирает размер символа по известной структуре;
 * 4. подгоняет углы под структуру — так снимается перспектива.
 */

import { bySize, symbolWidth, type SymbolInfo } from './dm';
import { scoreCells, structureCells } from './dmScore';
import {
  binarize,
  binarizeAdaptive,
  luma,
  project,
  type Binary,
  type Frame,
  type Point,
  type SymbolCorners,
} from './pixels';

/** Квадратные размеры символов Data Matrix ECC200. */
const SIZES = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40, 44, 48, 52];

/**
 * Все квадратные размеры символа Data Matrix — для выбора размера вручную.
 *
 * В маркировке «Честного знака» встречаются разные: 36×36 у МДЛП, 32×32 у
 * лекарств, 22×22 у БАД. Размер не угадать — он показан списком.
 */
export const SYMBOL_SIZES_ALL = SIZES;

/** Минимальная длина отрезка, чтобы он считался краем символа (пиксели). */
const MIN_EDGE = 12;

/**
 * Минимальная длина сплошного бега в направлении оси, по которому ищется угол
 * finder-шаблона: в строгом режиме — как у края, в свободном — короче.
 *
 * Угол сплошной полосы шириной в один модуль виден по осям только коротким
 * отрезком: у повёрнутого на 45° символа это всего несколько пикселей.
 */
const MIN_RUN_STRICT = MIN_EDGE;
const MIN_RUN_LOOSE = 5;

/** Оценка ниже которой сетка не считается символом. */
const MIN_SCORE = 0.5;

/** Насколько ищем направление края от оси (± градусы). */
const ANGLE_STEPS = 91;
const ANGLE_MAX = 45;

/**
 * Сколько светлых пикселей подряд пропускаем на краю (грязь, размыв).
 *
 * На размытом снимке сплошной край finder-шаблона распадается на куски,
 * и обход обрывается на первом же разрыве — край выходит втрое короче
 * настоящего, и размер символа определяется неверно.
 */
const MAX_GAP_STRICT = 3;
const MAX_GAP_LOOSE = 10;

/**
 * Режим поиска символа.
 *
 * Строгий — как раньше: угол finder-шаблона ищется по длинным бегам, край
 * обходится без больших разрывов, бинаризация общая. На ровном снимке так
 * надёжнее, а гипотез выходит мало — их можно перебрать.
 *
 * Свободный — для трудных снимков: бег короче (у повёрнутого на 45° символа
 * полоса шириной в модуль видна по осям лишь несколькими пикселями), разрывы
 * на краю терпимые, порог локальный, а две полосы finder-шаблона не могут
 * совпасть. Гипотез выходит много, поэтому отбирать их приходится по известной
 * части кода, а не по структуре символа.
 */
export interface DetectOptions {
  /** Свободный режим: короткие беги, большие разрывы, локальный порог. */
  loose?: boolean;
}

/** Насколько ищем углы при подгонке под перспективу (пиксели). */
const FIT_RANGE = 40;
const FIT_STEP = 4;

export interface DetectedSymbol {
  /** Углы символа в его собственной системе координат. */
  corners: SymbolCorners;
  /** Размер символа в модулях. */
  size: number;
  /** Размер модуля в пикселях. */
  modulePx: number;
  /** Доля совпадения со структурой символа (0..1). */
  score: number;
}

/** Сетка-кандидат: углы символа и оценка. */
export interface Grid {
  corners: SymbolCorners;
  size: number;
  score: number;
}

/** Отрезки тёмных пикселей в четырёх направлениях. */
interface Runs {
  right: Uint16Array;
  left: Uint16Array;
  down: Uint16Array;
  up: Uint16Array;
}

function computeRuns(dark: Uint8Array, w: number, h: number): Runs {
  const right = new Uint16Array(w * h);
  const left = new Uint16Array(w * h);
  const down = new Uint16Array(w * h);
  const up = new Uint16Array(w * h);
  for (let y = 0; y < h; y += 1) {
    let run = 0;
    for (let x = w - 1; x >= 0; x -= 1) {
      run = dark[y * w + x] ? run + 1 : 0;
      right[y * w + x] = run;
    }
    run = 0;
    for (let x = 0; x < w; x += 1) {
      run = dark[y * w + x] ? run + 1 : 0;
      left[y * w + x] = run;
    }
  }
  for (let x = 0; x < w; x += 1) {
    let run = 0;
    for (let y = h - 1; y >= 0; y -= 1) {
      run = dark[y * w + x] ? run + 1 : 0;
      down[y * w + x] = run;
    }
    run = 0;
    for (let y = 0; y < h; y += 1) {
      run = dark[y * w + x] ? run + 1 : 0;
      up[y * w + x] = run;
    }
  }
  return { right, left, down, up };
}

/**
 * Угол finder-шаблона: начало горизонтального и вертикального отрезков.
 * kind — куда идут края: 0 — вправо и вниз, 1 — влево и вниз,
 * 2 — вправо и вверх, 3 — влево и вверх.
 */
interface Corner {
  x: number;
  y: number;
  kind: number;
}

function findCorners(
  runs: Runs,
  dark: Uint8Array,
  w: number,
  h: number,
  minRun: number,
): Corner[] {
  const out: Corner[] = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!dark[i]) continue;
      const r = runs.right[i];
      const l = runs.left[i];
      const d = runs.down[i];
      const u = runs.up[i];
      // Угол — начало обоих отрезков (или их конец — по ориентации).
      // Из-за наклона символа начало может отличаться на пару пикселей.
      if (l <= 3 && u <= 3 && r >= minRun && d >= minRun) {
        out.push({ x: x - l + 1, y: y - u + 1, kind: 0 });
      }
      if (r <= 3 && u <= 3 && l >= minRun && d >= minRun) {
        out.push({ x: x + r - 1, y: y - u + 1, kind: 1 });
      }
      if (l <= 3 && d <= 3 && r >= minRun && u >= minRun) {
        out.push({ x: x - l + 1, y: y + d - 1, kind: 2 });
      }
      if (r <= 3 && d <= 3 && l >= minRun && u >= minRun) {
        out.push({ x: x + r - 1, y: y + d - 1, kind: 3 });
      }
    }
  }
  return out;
}

/** Край символа: направление и длина. */
interface Edge {
  /** Единичный вектор направления. */
  dir: Point;
  /** Длина края в пикселях. */
  len: number;
}

/** Совпадают ли направления (с точностью до 15°). */
function sameDirection(a: Point, b: Point): boolean {
  const lenA = Math.hypot(a.x, a.y);
  const lenB = Math.hypot(b.x, b.y);
  if (!lenA || !lenB) return false;
  const cos = (a.x * b.x + a.y * b.y) / (lenA * lenB);
  return cos > Math.cos((15 * Math.PI) / 180);
}

/**
 * Идём от угла вдоль сплошного края: перебираем направления около оси
 * и берём самое длинное. Так край находится даже при наклоне символа.
 *
 * exclude — направление, которое брать нельзя: у finder-шаблона две
 * перпендикулярные полосы, и при повороте символа на 45° обе попадают
 * в один диапазон поиска — без запрета обе полосы оказываются одной
 * и той же, и символ вырождается в отрезок.
 */
function walkEdge(
  dark: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  axisX: number,
  axisY: number,
  maxGap: number,
  exclude?: Point,
): Edge | null {
  const found: Edge[] = [];
  for (let step = -ANGLE_STEPS; step <= ANGLE_STEPS; step += 1) {
    const deg = (step * ANGLE_MAX) / ANGLE_STEPS;
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = axisX * cos - axisY * sin;
    const dy = axisX * sin + axisY * cos;
    let x = x0;
    let y = y0;
    let gap = 0;
    let length = 0;
    for (let step2 = 1; step2 <= 400; step2 += 1) {
      x += dx;
      y += dy;
      const px = Math.round(x);
      const py = Math.round(y);
      if (px < 0 || py < 0 || px >= w || py >= h) break;
      if (dark[py * w + px]) {
        gap = 0;
        length = step2;
      } else {
        gap += 1;
        if (gap > maxGap) break;
      }
    }
    if (length >= MIN_EDGE) found.push({ dir: { x: dx, y: dy }, len: length });
  }
  found.sort((a, b) => b.len - a.len);
  for (const edge of found) {
    if (!exclude || !sameDirection(edge.dir, exclude)) return edge;
  }
  return null;
}

/**
 * Углы символа по углу finder-шаблона и направлениям краёв.
 * kind 0 — сплошные края идут вправо и вниз (угол кадра в левом-верхнем).
 */
function cornersFrom(
  corner: Corner,
  horizontal: Edge,
  vertical: Edge,
  lengthH: number,
  lengthV: number,
): SymbolCorners {
  const bottomLeft = { x: corner.x, y: corner.y };
  let up: Point;
  let right: Point;
  switch (corner.kind) {
    case 0:
      up = horizontal.dir;
      right = vertical.dir;
      break;
    case 1:
      up = vertical.dir;
      right = horizontal.dir;
      break;
    case 2:
      up = vertical.dir;
      right = horizontal.dir;
      break;
    default:
      up = horizontal.dir;
      right = vertical.dir;
      break;
  }
  const topLeft = {
    x: bottomLeft.x + up.x * lengthH,
    y: bottomLeft.y + up.y * lengthH,
  };
  const bottomRight = {
    x: bottomLeft.x + right.x * lengthV,
    y: bottomLeft.y + right.y * lengthV,
  };
  return {
    topLeft,
    bottomLeft,
    bottomRight,
    topRight: {
      x: topLeft.x + (bottomRight.x - bottomLeft.x),
      y: topLeft.y + (bottomRight.y - bottomLeft.y),
    },
  };
}

/** Яркость кадра: считаем один раз на весь поиск. */
function lumaPlane(frame: Frame): Float32Array {
  const out = new Float32Array(frame.width * frame.height);
  for (let i = 0; i < out.length; i += 1) out[i] = luma(frame.data, i * 4);
  return out;
}

/** Буфер под яркости ячеек структуры: переиспользуется, чтобы не мусорить в куче. */
const scoreBuffer = new Float64Array(1024);

/** Оценка углов по структуре символа (0..1). */
function scoreOf(
  plane: Float32Array,
  frame: Frame,
  corners: SymbolCorners,
  si: SymbolInfo,
  modulePx: number,
): number {
  const n = symbolWidth(si);
  const cells = structureCells(si);
  const win = Math.max(1, Math.round(modulePx * 0.22));
  const project_ = project(corners);
  const values = scoreBuffer;
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    const [x, y] = project_((cell.col + 0.5) / n, (cell.row + 0.5) / n);
    const px = Math.round(x);
    const py = Math.round(y);
    let sum = 0;
    let count = 0;
    for (let dy = -win; dy <= win; dy += 1) {
      for (let dx = -win; dx <= win; dx += 1) {
        const sx = px + dx;
        const sy = py + dy;
        if (sx < 0 || sy < 0 || sx >= frame.width || sy >= frame.height) continue;
        sum += plane[sy * frame.width + sx];
        count += 1;
      }
    }
    values[i] = count ? sum / count : 255;
  }
  return scoreCells(values, cells);
}

/** Средняя длина стороны символа в пикселях. */
function sideLength(corners: SymbolCorners): number {
  const d = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
  return (
    (d(corners.topLeft, corners.topRight) +
      d(corners.topLeft, corners.bottomLeft) +
      d(corners.topRight, corners.bottomRight) +
      d(corners.bottomLeft, corners.bottomRight)) /
    4
  );
}

/** Убирает углы, найденные рядом друг с другом. */
function dedupeCorners(corners: Corner[]): Corner[] {
  const out: Corner[] = [];
  for (const corner of corners) {
    const near = out.find(
      (other) =>
        Math.abs(other.x - corner.x) <= 4 &&
        Math.abs(other.y - corner.y) <= 4 &&
        other.kind === corner.kind,
    );
    if (near) continue;
    out.push(corner);
  }
  return out;
}

/**
 * Ищет символ Data Matrix в кадре.
 * null — символ не найден.
 */
export function detectSymbol(frame: Frame): DetectedSymbol | null {
  const candidates = detectCandidates(frame, 24);
  let best: Grid | null = null;
  // Подгонка углов (перспектива) — только для лучших кандидатов.
  for (const candidate of candidates) {
    const fitted = fitCorners(frame, candidate.grid);
    if (!best || fitted.score > best.score) best = fitted;
  }
  if (!best || best.score < MIN_SCORE) return null;
  return {
    corners: best.corners,
    size: best.size,
    modulePx: sideLength(best.corners) / best.size,
    score: best.score,
  };
}

/** Кандидат: сетка и её оценка. */
export interface SymbolCandidate {
  grid: Grid;
  score: number;
}

/**
 * Кандидаты сетки, отсортированные по оценке структуры.
 * Нужен для отладки: видно, что именно нашлось на фото.
 *
 * budgetMs — ограничение по времени: на шумном кадре углов тысячи, и полный
 * перебор не нужен — глубокий поиск идёт по самым правдоподобным.
 */
export function detectCandidates(
  frame: Frame,
  limit = 5,
  budgetMs = 0,
  options: DetectOptions = {},
): SymbolCandidate[] {
  const loose = options.loose === true;
  const minRun = loose ? MIN_RUN_LOOSE : MIN_RUN_STRICT;
  const maxGap = loose ? MAX_GAP_LOOSE : MAX_GAP_STRICT;
  const { dark, width, height } = loose ? binarizeAdaptive(frame) : binarize(frame);
  const runs = computeRuns(dark, width, height);
  const plane = lumaPlane(frame);
  const found: SymbolCandidate[] = [];
  const startedAt = Date.now();

  for (const corner of dedupeCorners(findCorners(runs, dark, width, height, minRun))) {
    if (budgetMs && Date.now() - startedAt > budgetMs) break;
    const horizontal = walkEdge(
      dark,
      width,
      height,
      corner.x,
      corner.y,
      corner.kind === 1 || corner.kind === 3 ? -1 : 1,
      0,
      maxGap,
    );
    const vertical = walkEdge(
      dark,
      width,
      height,
      corner.x,
      corner.y,
      0,
      corner.kind === 2 || corner.kind === 3 ? -1 : 1,
      maxGap,
      // Вторая полоса finder-шаблона перпендикулярна первой: при повороте
      // символа на 45° обе попадают в один диапазон поиска, и без запрета
      // символ вырождается в отрезок.
      loose ? horizontal?.dir : undefined,
    );
    if (!horizontal || !vertical) continue;
    // Один край может быть закрыт грязью — тогда длину берём у другого.
    const lengthH = horizontal.len;
    const lengthV = vertical.len < horizontal.len * 0.6 ? horizontal.len : vertical.len;

    for (const size of SIZES) {
      const si = bySize(size);
      const module = Math.max(lengthH, lengthV) / size;
      if (module < 1.5 || module > 10) continue;
      const corners = cornersFrom(corner, horizontal, vertical, lengthH, lengthV);
      const score = scoreOf(plane, frame, corners, si, module);
      found.push({ grid: { corners, size, score }, score });
    }
  }

  found.sort((a, b) => b.score - a.score);
  return found.slice(0, limit);
}

/**
 * Подгонка углов под структуру символа: снимает перспективу
 * и небольшие неточности положения.
 */
export function fitCorners(frame: Frame, grid: Grid): Grid {
  const si = bySize(grid.size);
  const plane = lumaPlane(frame);
  const module = sideLength(grid.corners) / grid.size;
  let corners = grid.corners;
  // Оценку считаем заново: сетка могла прийти из быстрой подгонки,
  // где мерили по бинарному образу, — метрики должны быть одни.
  let score = scoreOf(plane, frame, corners, si, module);

  // 1. Ищем нижний правый угол: верхний левый и нижний левый уже найдены.
  const bl = corners.bottomLeft;
  const tl = corners.topLeft;
  let best = corners;
  for (const candidate of around(corners.bottomRight, FIT_RANGE, FIT_STEP)) {
    const trial: SymbolCorners = {
      topLeft: tl,
      bottomLeft: bl,
      bottomRight: candidate,
      topRight: {
        x: tl.x + (candidate.x - bl.x),
        y: tl.y + (candidate.y - bl.y),
      },
    };
    const trialScore = scoreOf(plane, frame, trial, si, module);
    if (trialScore > score) {
      score = trialScore;
      best = trial;
    }
  }
  corners = best;

  // 2. Ищем верхний правый угол.
  best = corners;
  for (const candidate of around(corners.topRight, FIT_RANGE, FIT_STEP)) {
    const trial: SymbolCorners = { ...corners, topRight: candidate };
    const trialScore = scoreOf(plane, frame, trial, si, module);
    if (trialScore > score) {
      score = trialScore;
      best = trial;
    }
  }
  corners = best;

  // 3. Локальное уточнение всех четырёх углов.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const key of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const) {
      for (const dx of [-2, -1, 0, 1, 2]) {
        for (const dy of [-2, -1, 0, 1, 2]) {
          const current = corners[key];
          const trial: SymbolCorners = {
            ...corners,
            [key]: { x: current.x + dx, y: current.y + dy },
          };
          const trialScore = scoreOf(plane, frame, trial, si, module);
          if (trialScore > score) {
            score = trialScore;
            corners = trial;
          }
        }
      }
    }
  }

  return { corners, size: grid.size, score };
}

/**
 * Оценка углов по бинарному образу кадра.
 * Выборка — один пиксель в центре модуля, проекция билинейная (без гомографии).
 * Грубая оценка: нужна скорость, а не точность.
 */
function scoreOfFast(
  dark: Uint8Array,
  w: number,
  h: number,
  corners: SymbolCorners,
  si: SymbolInfo,
): number {
  const n = symbolWidth(si);
  const cells = structureCells(si);
  const tl = corners.topLeft;
  const tr = corners.topRight;
  const bl = corners.bottomLeft;
  const br = corners.bottomRight;
  const values = scoreBuffer;
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    const u = (cell.col + 0.5) / n;
    const v = (cell.row + 0.5) / n;
    const x =
      (1 - u) * (1 - v) * tl.x + u * (1 - v) * tr.x + u * v * br.x + (1 - u) * v * bl.x;
    const y =
      (1 - u) * (1 - v) * tl.y + u * (1 - v) * tr.y + u * v * br.y + (1 - u) * v * bl.y;
    const px = Math.round(x);
    const py = Math.round(y);
    values[i] = px < 0 || py < 0 || px >= w || py >= h ? 255 : dark[py * w + px] ? 0 : 255;
  }
  return scoreCells(values, cells);
}

/** Шаг крупного поиска углов при быстрой подгонке. */
const FIT_STEP_FAST = 8;

/**
 * Быстрая подгонка углов под перспективу: крупная сетка + бинарная оценка.
 * Нужна, чтобы перебрать сотни гипотез детектора за секунду, а не за минуты.
 * Точный результат даёт fitCorners — его результат используется как есть.
 *
 * binary — бинарный образ кадра; если не передан, считается здесь
 * (считать его на каждый кандидат слишком дорого).
 */
export function fitCornersFast(frame: Frame, grid: Grid, binary?: Binary): Grid {
  const { dark, width, height } = binary ?? binarize(frame);
  const si = bySize(grid.size);
  let corners = grid.corners;
  let score = scoreOfFast(dark, width, height, corners, si);

  const better = (trial: SymbolCorners): boolean => {
    const trialScore = scoreOfFast(dark, width, height, trial, si);
    if (trialScore <= score) return false;
    score = trialScore;
    corners = trial;
    return true;
  };

  // 1. Нижний правый угол.
  for (const candidate of around(corners.bottomRight, FIT_RANGE, FIT_STEP_FAST)) {
    const trial: SymbolCorners = {
      topLeft: corners.topLeft,
      bottomLeft: corners.bottomLeft,
      bottomRight: candidate,
      topRight: {
        x: corners.topLeft.x + (candidate.x - corners.bottomLeft.x),
        y: corners.topLeft.y + (candidate.y - corners.bottomLeft.y),
      },
    };
    better(trial);
  }

  // 2. Верхний правый угол.
  for (const candidate of around(corners.topRight, FIT_RANGE, FIT_STEP_FAST)) {
    better({ ...corners, topRight: candidate });
  }

  // 3. Локальная доводка всех четырёх углов.
  for (const key of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const) {
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        const current = corners[key];
        better({ ...corners, [key]: { x: current.x + dx, y: current.y + dy } });
      }
    }
  }

  return { corners, size: grid.size, score };
}

/** Кандидат с подогнанными углами. */
export interface FittedCandidate {
  corners: SymbolCorners;
  size: number;
  score: number;
  /** Размер модуля в пикселях. */
  modulePx: number;
}

/**
 * Приоритет размеров символа: 36x36 — основной для МДЛП «Честного знака»,
 * 32x32 — для лекарственных препаратов, 22x22 — для БАД.
 *
 * Остальные размеры проверяются следом, если основной не подошёл. Порядок
 * важен: перебор идёт по sizes сверху вниз, и размер, который стоит в хвосте,
 * до глубокого поиска может не дойти вовсе.
 */
export const SIZE_PRIORITY = [36, 32, 22, 26, 44, 24, 40, 48, 20, 52, 18, 16, 14, 12, 10];

/** Прямоугольник кадра, в котором, скорее всего, стоит символ. */
export interface SymbolZone {
  /** Левый край зоны в пикселях кадра. */
  x: number;
  /** Верхний край зоны в пикселях кадра. */
  y: number;
  /** Ширина зоны в пикселях кадра. */
  width: number;
  /** Высота зоны в пикселях кадра. */
  height: number;
}

/**
 * Зона кадра, где, скорее всего, стоит символ.
 *
 * Нужна ручной разметке углов: показывать человеку весь снимок неудобно —
 * код занимает на нём малую часть, и кликать по его углам приходится
 * приглядываясь. Зона и есть предположение, где искать.
 *
 * Берётся лучшая гипотеза детектора; если символ не найден вовсе, берётся
 * самый тёмный блок кадра — на снимке этикетки это обычно и есть код.
 */
export function symbolZone(frame: Frame): SymbolZone {
  let best: { zone: SymbolZone; score: number } | null = null;
  for (const [, candidates] of detectCandidatesBySize(frame, SIZE_PRIORITY, {
    budgetMs: 1500,
    fit: 'none',
  })) {
    for (const candidate of candidates) {
      if (best && candidate.score <= best.score) continue;
      best = { zone: zoneOfCorners(candidate.corners), score: candidate.score };
    }
  }
  if (best) return best.zone;

  // Символ не найден: показываем самый тёмный блок кадра.
  const box = darkestBlock(frame);
  if (box) return box;
  return { x: 0, y: 0, width: frame.width, height: frame.height };
}

/** Прямоугольник, описанный четырьмя углами символа. */
function zoneOfCorners(corners: SymbolCorners): SymbolZone {
  const points = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/**
 * Самый тёмный блок кадра: грубый поиск символа, когда детектор не справился.
 *
 * Ищется область, где много тёмных пикселей подряд: у кода это сплошной
 * finder-шаблон, у остального — нет.
 */
function darkestBlock(frame: Frame): SymbolZone | null {
  const threshold = 110;
  const step = Math.max(1, Math.round(Math.min(frame.width, frame.height) / 240));
  let best: { zone: SymbolZone; dark: number } | null = null;
  const cell = Math.max(8, Math.round(Math.min(frame.width, frame.height) / 24));
  for (let y = 0; y + cell < frame.height; y += cell) {
    for (let x = 0; x + cell < frame.width; x += cell) {
      let dark = 0;
      for (let yy = y; yy < y + cell; yy += step) {
        for (let xx = x; xx < x + cell; xx += step) {
          const index = (yy * frame.width + xx) * 4;
          if (luma(frame.data, index) < threshold) dark += 1;
        }
      }
      if (!best || dark > best.dark) {
        best = { zone: { x, y, width: cell, height: cell }, dark };
      }
    }
  }
  if (!best || best.dark < 8) return null;
  // Запас вокруг блока: символ шире тёмного пятна в несколько раз.
  const pad = best.zone.width;
  return {
    x: Math.max(0, best.zone.x - pad),
    y: Math.max(0, best.zone.y - pad),
    width: Math.min(frame.width, best.zone.width + pad * 2),
    height: Math.min(frame.height, best.zone.height + pad * 2),
  };
}

/** Символ целиком помещается в кадр (с допуском в пару пикселей). */
function insideFrame(corners: SymbolCorners, frame: Frame): boolean {
  const pad = 4;
  return (
    corners.topLeft.x > -pad &&
    corners.topLeft.y > -pad &&
    corners.bottomRight.x < frame.width + pad &&
    corners.bottomRight.y < frame.height + pad
  );
}

export interface SizeCandidatesOptions {
  /** Бюджет времени на один размер символа, мс. */
  budgetMs?: number;
  /** Допуск квадратности finder-краёв (0..1). */
  squareness?: number;
  /** Допустимый размер модуля, px. */
  moduleRange?: [number, number];
  /**
   * Подгонка углов. «structure» — по структуре символа (быстро, но на
   * повреждённом снимке ненадёжно). «none» — без подгонки: геометрию потом
   * уточняют по известной части кода, это дешевле и точнее.
   */
  fit?: 'structure' | 'none';
  /** Свободный режим детектора: короткие беги, большие разрывы, локальный порог. */
  loose?: boolean;
  /**
   * Сколько лучших гипотез подгонять по структуре. Остальные остаются как есть:
   * подгонка дорогая, а в глубоком поиске гипотезы отбираются по известной
   * части кода, а не по структуре.
   */
  fitTop?: number;
  /**
   * Общий край времени (Date.now): перебор останавливается, когда он пройден.
   *
   * Без него бюджет на один размер умножается на число размеров, и поиск
   * символа не укладывается в отведённое время.
   */
  deadline?: number;
}

/**
 * Кандидаты символа с подогнанными углами, по размерам символа.
 *
 * Сырой счёт детектора обманчив: на замазанном коде настоящий символ
 * оценивается хуже случайных сеток. Поэтому углы доводятся по структуре
 * (finder и timing-паттерны) — после подгонки настоящий символ выходит
 * на первое место.
 *
 * Размеры перебираются в заданном порядке: сначала 36x36 (основной для
 * МДЛП «Честного знака»), остальные — только если нужный не нашёлся.
 * Перебор ленивый: размер считается только когда до него дошла очередь.
 */
export function* detectCandidatesBySize(
  frame: Frame,
  sizes: number[],
  options: SizeCandidatesOptions = {},
): Generator<[number, FittedCandidate[]]> {
  const { budgetMs = 1200, squareness = 0.15, moduleRange = [2, 12], fit = 'structure', loose = false, fitTop = 0, deadline = 0 } = options;
  const all = detectCandidates(frame, Number.MAX_SAFE_INTEGER, 0, { loose });
  const binary = loose ? binarizeAdaptive(frame) : binarize(frame);
  const raw = new Map<number, SymbolCandidate[]>();
  for (const candidate of all) {
    const list = raw.get(candidate.grid.size);
    if (list) list.push(candidate);
    else raw.set(candidate.grid.size, [candidate]);
  }

  for (const size of sizes) {
    // Общий край времени: размеры перебираются по очереди, и без него на
    // поздних размерах время уже кончится.
    if (deadline && Date.now() > deadline) return;
    const list = raw.get(size);
    if (!list) continue;
    const started = Date.now();
    const fitted: FittedCandidate[] = [];
    let fittedCount = 0;
    for (const candidate of list) {
      // Без ограничения числа подгонок бюджет обрывает перебор: как раньше.
      if (fit === 'structure' && fitTop <= 0 && Date.now() - started > budgetMs) break;
      if (!insideFrame(candidate.grid.corners, frame)) continue;
      const shape = shapeOf(candidate.grid.corners);
      // Символ квадратный: края finder-шаблона должны быть одной длины.
      if (shape.square > squareness) continue;
      if (shape.module < moduleRange[0] || shape.module > moduleRange[1]) continue;
      const skipped =
        fit === 'none' ||
        (fitTop > 0 && fittedCount >= fitTop) ||
        (fitTop > 0 && Date.now() - started > budgetMs);
      if (skipped) {
        // Без подгонки: геометрию потом уточняют по известной части кода.
        fitted.push({
          corners: candidate.grid.corners,
          size,
          score: candidate.score,
          modulePx: shape.module,
        });
        continue;
      }
      const fast = fitCornersFast(frame, candidate.grid, binary);
      fittedCount += 1;
      fitted.push({
        corners: fast.corners,
        size,
        score: fast.score,
        modulePx: sideLength(fast.corners) / size,
      });
    }
    fitted.sort((a, b) => b.score - a.score);
    if (fitted.length) yield [size, fitted];
  }
}

/** Форма символа по углам: длина краёв finder-шаблона и размер модуля. */
function shapeOf(corners: SymbolCorners): { square: number; module: number } {
  const h = Math.hypot(
    corners.topLeft.x - corners.bottomLeft.x,
    corners.topLeft.y - corners.bottomLeft.y,
  );
  const v = Math.hypot(
    corners.bottomLeft.x - corners.bottomRight.x,
    corners.bottomLeft.y - corners.bottomRight.y,
  );
  const longest = Math.max(h, v);
  return {
    square: longest ? Math.abs(h - v) / longest : 1,
    module: longest / 36,
  };
}

/** Точки вокруг заданной: сетка с шагом. */
function around(center: Point, range: number, step: number): Point[] {
  const out: Point[] = [];
  for (let dx = -range; dx <= range; dx += step) {
    for (let dy = -range; dy <= range; dy += step) {
      out.push({ x: center.x + dx, y: center.y + dy });
    }
  }
  return out;
}
