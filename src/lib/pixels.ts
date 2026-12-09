/**
 * Пиксельные помощники: яркость, бинаризация, типы кадра.
 * Общие для dmRecover.ts (восстановление) и dmDetect.ts (поиск символа).
 */

export interface Point {
  x: number;
  y: number;
}

export interface SymbolCorners {
  topLeft: Point;
  topRight: Point;
  bottomRight: Point;
  bottomLeft: Point;
}

/**
 * Точка клика по холсту в пикселях кадра.
 *
 * Изображение вписано в поле холста по object-fit: contain, поэтому поле может
 * быть шире картинки: по краям остаётся пустое место, и клик по нему не должен
 * считаться попаданием в кадр. Отступы и масштаб учитываются здесь — без них
 * точки встают не под курсором.
 *
 * null — клик мимо изображения.
 */
export function canvasPoint(
  canvas: HTMLCanvasElement,
  rect: DOMRect,
  clientX: number,
  clientY: number,
): Point | null {
  if (!rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  if (!scale) return null;
  const offsetX = (rect.width - canvas.width * scale) / 2;
  const offsetY = (rect.height - canvas.height * scale) / 2;
  const x = (clientX - rect.left - offsetX) / scale;
  const y = (clientY - rect.top - offsetY) / scale;
  if (x < 0 || y < 0 || x > canvas.width || y > canvas.height) return null;
  return { x, y };
}

/** Растр кадра: достаточно data/width/height. */
export interface Frame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Яркость пикселя. */
export function luma(data: Uint8ClampedArray, index: number): number {
  return 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
}

/**
 * Порог по гистограмме (Otsu) — середина между средними двух классов.
 * Такой порог работает и на чисто чёрно-белом изображении (середина 0 и 255).
 */
export function otsu(values: Float64Array): number {
  const hist = new Uint32Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, Math.round(v)))] += 1;
  const total = values.length;
  if (!total) return 128;
  let sum = 0;
  for (let t = 0; t < 256; t += 1) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let bestVar = -1;
  let bestMid = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = (wB * wF * (mB - mF) ** 2) / (total * total);
    if (between > bestVar) {
      bestVar = between;
      bestMid = (mB + mF) / 2;
    }
  }
  return bestMid;
}

/** Бинарный образ кадра: 1 — тёмный пиксель. */
export interface Binary {
  /** 1 — тёмный пиксель, 0 — светлый. */
  dark: Uint8Array;
  width: number;
  height: number;
  /** Порог яркости, по которому делили. */
  threshold: number;
}

/**
 * Локальная бинаризация: порог по среднему и разбросу в окне.
 *
 * Общий порог на весь кадр не годится: в кадре бывает и светлая этикетка,
 * и тёмная тень под ней, и порог уезжает — на фото с тёмным углом весь кадр
 * становится «тёмным» (порог упирается в 255), и символ в нём не виден совсем.
 *
 * Локальный порог (среднее минус доля разброса) работает на любом снимке:
 * у каждого места кадра свои бумага и свои чернила.
 *
 * Окно — по размеру модуля (несколько модулей): слишком широкое окно съедает
 * разницу между бумагой и чернилами, слишком узкое — шумит.
 */
export function binarizeAdaptive(frame: Frame, windowPx = 25, k = 0.3): Binary {
  const { width, height, data } = frame;
  const win = Math.max(3, Math.min(windowPx, Math.min(width, height)));
  const half = win >> 1;

  const plane = new Float32Array(width * height);
  for (let i = 0; i < plane.length; i += 1) plane[i] = luma(data, i * 4);

  // Сколько пикселей входит в окно по горизонтали (не зависит от строки).
  const cols = new Int32Array(width);
  for (let x = 0; x < width; x += 1) {
    cols[x] = Math.min(width - 1, x + half) - Math.max(0, x - half) + 1;
  }

  const rowSum = new Float32Array(width);
  const rowSq = new Float32Array(width);
  // Кольцевой буфер сумм по строкам: в нём лежат последние win строк.
  const ringSum = new Float32Array(win * width);
  const ringSq = new Float32Array(win * width);
  const colSum = new Float32Array(width);
  const colSq = new Float32Array(width);
  const dark = new Uint8Array(width * height);
  let thresholdSum = 0;
  let thresholdCount = 0;

  for (let y = 0; y < height; y += 1) {
    const base = y * width;
    let sum = 0;
    let sumSq = 0;
    const first = Math.min(half, width - 1);
    for (let x = 0; x <= first; x += 1) {
      const value = plane[base + x];
      sum += value;
      sumSq += value * value;
    }
    for (let x = 0; x < width; x += 1) {
      rowSum[x] = sum;
      rowSq[x] = sumSq;
      const add = x + half + 1;
      if (add < width) {
        const value = plane[base + add];
        sum += value;
        sumSq += value * value;
      }
      const drop = x - half;
      if (drop >= 0) {
        const value = plane[base + drop];
        sum -= value;
        sumSq -= value * value;
      }
    }

    // Переносим строку в кольцевой буфер и пересчитываем вертикальные суммы.
    const slot = (y % win) * width;
    for (let x = 0; x < width; x += 1) {
      colSum[x] += rowSum[x] - ringSum[slot + x];
      colSq[x] += rowSq[x] - ringSq[slot + x];
      ringSum[slot + x] = rowSum[x];
      ringSq[slot + x] = rowSq[x];
    }

    // Строка out готова, когда прочитаны строки out-half..out+half.
    const out = y - half;
    if (out < 0) continue;
    const rows = y + 1 - Math.max(0, y - 2 * half);
    for (let x = 0; x < width; x += 1) {
      const count = rows * cols[x];
      const mean = colSum[x] / count;
      const variance = Math.max(0, colSq[x] / count - mean * mean);
      const threshold = mean - k * Math.sqrt(variance);
      const value = plane[out * width + x];
      dark[out * width + x] = value < threshold ? 1 : 0;
      thresholdSum += threshold;
      thresholdCount += 1;
    }
  }

  return { dark, width, height, threshold: thresholdCount ? thresholdSum / thresholdCount : 128 };
}

/** Бинаризация кадра по порогу Оцу. */
export function binarize(frame: Frame): Binary {
  const { width, height } = frame;
  const values = new Float64Array(width * height);
  for (let i = 0; i < values.length; i += 1) values[i] = luma(frame.data, i * 4);
  const threshold = otsu(values);
  const dark = new Uint8Array(width * height);
  for (let i = 0; i < dark.length; i += 1) dark[i] = values[i] < threshold ? 1 : 0;
  return { dark, width, height, threshold };
}

/**
 * Гомография: 4 точки «куда» -> 4 точки «откуда».
 * Нужна, чтобы символ на фото снять с учётом перспективы.
 */
function homography(src: Point[], dst: Point[]): number[] | null {
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const n = 8;
  for (let i = 0; i < n; i += 1) {
    let pivot = i;
    for (let r = i + 1; r < n; r += 1) {
      if (Math.abs(a[r][i]) > Math.abs(a[pivot][i])) pivot = r;
    }
    if (Math.abs(a[pivot][i]) < 1e-12) return null;
    [a[i], a[pivot]] = [a[pivot], a[i]];
    [b[i], b[pivot]] = [b[pivot], b[i]];
    const div = a[i][i];
    for (let c = i; c < n; c += 1) a[i][c] /= div;
    b[i] /= div;
    for (let r = 0; r < n; r += 1) {
      if (r === i) continue;
      const factor = a[r][i];
      if (!factor) continue;
      for (let c = i; c < n; c += 1) a[r][c] -= factor * a[i][c];
      b[r] -= factor * b[i];
    }
  }
  return [...b, 1];
}

const projectorCache = new WeakMap<SymbolCorners, (u: number, v: number) => [number, number]>();

/**
 * Проекция из системы координат символа (0..1) в пиксели кадра.
 * Считает гомографию — символ на фото снят с перспективой.
 */
export function project(corners: SymbolCorners): (u: number, v: number) => [number, number] {
  const cached = projectorCache.get(corners);
  if (cached) return cached;
  const h = homography(
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft],
  );
  const projector = h
    ? (u: number, v: number): [number, number] => {
        const d = h[6] * u + h[7] * v + h[8];
        if (!d) return [corners.topLeft.x, corners.topLeft.y];
        return [(h[0] * u + h[1] * v + h[2]) / d, (h[3] * u + h[4] * v + h[5]) / d];
      }
    : (u: number, v: number): [number, number] => pointAtFlat(corners, u, v);
  projectorCache.set(corners, projector);
  return projector;
}

/** Билинейная интерполяция по четырём углам — запасной вариант. */
function pointAtFlat(corners: SymbolCorners, u: number, v: number): [number, number] {
  const { topLeft: tl, topRight: tr, bottomLeft: bl, bottomRight: br } = corners;
  const topX = tl.x + (tr.x - tl.x) * u;
  const topY = tl.y + (tr.y - tl.y) * u;
  const botX = bl.x + (br.x - bl.x) * u;
  const botY = bl.y + (br.y - bl.y) * u;
  return [topX + (botX - topX) * v, topY + (botY - topY) * v];
}

/** Точка внутри четырёхугольника по параметрам u (вправо) и v (вниз). */
export function pointAt(corners: SymbolCorners, u: number, v: number): [number, number] {
  return project(corners)(u, v);
}

/**
 * Фрагмент кадра с символом: прямоугольник по четырём углам, с запасом и увеличением.
 *
 * Для починки показывается не весь снимок, а только кусок с символом: на полной
 * фотографии один модуль — несколько пикселей, повреждённое место не разглядеть.
 */
export interface SymbolView {
  /** Левый край фрагмента в пикселях кадра. */
  x: number;
  /** Верхний край фрагмента в пикселях кадра. */
  y: number;
  /** Ширина фрагмента в пикселях кадра. */
  width: number;
  /** Высота фрагмента в пикселях кадра. */
  height: number;
  /** Во сколько раз фрагмент увеличен. */
  zoom: number;
}

/** Запас вокруг углов символа, в модулях. */
const VIEW_PAD_MODULES = 1.5;

/** Ширина, к которой растягивается фрагмент, пикселей холста. */
const VIEW_TARGET_WIDTH = 1200;

/** Предел увеличения: дальше пиксели кадра не дают деталей. */
const VIEW_MAX_ZOOM = 4;

/**
 * Фрагмент кадра с символом по указанным углам.
 *
 * Прямоугольник берётся по четырём углам с небольшим запасом, чтобы был виден
 * весь символ вместе с рамкой. Увеличение подбирается так, чтобы фрагмент занял
 * всю ширину холста, но не растягивался бесконечно.
 */
export function symbolView(
  corners: SymbolCorners,
  moduleSize: number,
  frameWidth: number,
  frameHeight: number,
): SymbolView {
  const points = [
    pointAt(corners, 0, 0),
    pointAt(corners, 1, 0),
    pointAt(corners, 1, 1),
    pointAt(corners, 0, 1),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const pad = moduleSize * VIEW_PAD_MODULES;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(frameWidth, maxX + pad);
  maxY = Math.min(frameHeight, maxY + pad);
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const zoom = Math.min(VIEW_MAX_ZOOM, Math.max(1, VIEW_TARGET_WIDTH / width));
  return { x: minX, y: minY, width, height, zoom };
}

/** Средняя яркость в окне вокруг точки. */
export function sampleAt(frame: Frame, x: number, y: number, win: number): number {
  let sum = 0;
  let count = 0;
  const cx = Math.round(x);
  const cy = Math.round(y);
  for (let dy = -win; dy <= win; dy += 1) {
    for (let dx = -win; dx <= win; dx += 1) {
      const px = cx + dx;
      const py = cy + dy;
      if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) continue;
      sum += luma(frame.data, (py * frame.width + px) * 4);
      count += 1;
    }
  }
  return count ? sum / count : 255;
}
