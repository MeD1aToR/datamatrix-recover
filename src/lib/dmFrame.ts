/**
 * Рабочий кадр: символ, вырезанный из снимка, выправленный и увеличенный.
 *
 * Зачем. Снимок — это вся этикетка, а код занимает на ней малую часть: у БАД
 * 22×22 модуля на фото 960×1280, то есть на модуль приходится четыре пикселя.
 * Такой символ читается с трудом, и чем дальше код от камеры, тем хуже.
 *
 * Поэтому, как только положение символа известно — детектор его нашёл или
 * человек указал углы, — приложение вырезает символ, выпрямляет перспективу и
 * увеличивает его. Дальше вся работа идёт на этом кадре: модуль становится
 * крупным, сетка встаёт точнее, а человек на экране видит именно тот символ,
 * над которым работает приложение.
 *
 * Выпрямление — по гомографии: те же четыре угла, что и при чтении, только
 * наоборот. Поэтому кадр и сетка не расходятся: модуль на выпрямленном кадре
 * лежит ровно там, где его ищет считыватель.
 */

import { pointAt, type Frame, type SymbolCorners } from './pixels';

/** Во сколько раз символ увеличивается относительно снимка. */
const ENLARGEMENT = 3;

/** Минимальный размер модуля в рабочем кадре, px: меньше — сетку не поставить. */
const MIN_MODULE_PX = 8;

/** Максимальный размер модуля в рабочем кадре, px: дальше деталей нет. */
const MAX_MODULE_PX = 24;

/** Предел стороны рабочего кадра, px. */
const MAX_SIDE_PX = 800;

/** Настройки адаптации кадра. */
export interface AdaptOptions {
  /** Минимальный размер модуля в кадре, px. */
  minModulePx?: number;
  /** Максимальный размер модуля в кадре, px. */
  maxModulePx?: number;
  /** Предел стороны кадра, px. */
  maxSidePx?: number;
}

/** Кадр, буфер которого можно отдать ImageData без лишних копий. */
export interface ImageFrame extends Frame {
  data: Uint8ClampedArray<ArrayBuffer>;
}

/** Рабочий кадр: символ отдельно от снимка. */
export interface WorkingFrame {
  /** Кадр с выпрямленным символом. */
  frame: ImageFrame;
  /** Углы символа в новом кадре: квад во весь кадр. */
  corners: SymbolCorners;
  /** Во сколько раз символ увеличен относительно снимка. */
  scale: number;
  /** Сколько пикселей на модуль в новом кадре. */
  modulePx: number;
}

/**
 * Средняя длина стороны символа на снимке, px.
 *
 * Перспектива делает стороны разными, поэтому берётся среднее по четырём.
 */
export function symbolSidePx(corners: SymbolCorners): number {
  const d = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
    Math.hypot(a.x - b.x, a.y - b.y);
  return (
    (d(corners.topLeft, corners.topRight) +
      d(corners.topLeft, corners.bottomLeft) +
      d(corners.topRight, corners.bottomRight) +
      d(corners.bottomLeft, corners.bottomRight)) /
    4
  );
}

/**
 * Билинейная выборка цвета кадра.
 *
 * Кадр цветной, и цвет в починке не важен, но человек смотрит на картинку:
 * оставлять её цветной значит видеть то же, что на снимке.
 */
function sampleColor(
  frame: Frame,
  x: number,
  y: number,
  out: Uint8ClampedArray,
  offset: number,
): void {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  for (let channel = 0; channel < 3; channel += 1) {
    let sum = 0;
    for (const [dx, dy, weight] of [
      [0, 0, (1 - fx) * (1 - fy)],
      [1, 0, fx * (1 - fy)],
      [0, 1, (1 - fx) * fy],
      [1, 1, fx * fy],
    ] as [number, number, number][]) {
      const px = x0 + dx;
      const py = y0 + dy;
      const cx = px < 0 ? 0 : px >= frame.width ? frame.width - 1 : px;
      const cy = py < 0 ? 0 : py >= frame.height ? frame.height - 1 : py;
      sum += frame.data[(cy * frame.width + cx) * 4 + channel] * weight;
    }
    out[offset + channel] = sum;
  }
  out[offset + 3] = 255;
}

/**
 * Готовит рабочий кадр по указанному положению символа.
 *
 * Символ выпрямляется по перспективе и увеличивается так, чтобы модуль
 * занимал достаточно пикселей. Углы в новом кадре — углы самого кадра: дальше
 * сетка ложится ровно, без подгонки.
 */
export function adaptFrame(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  options: AdaptOptions = {},
): WorkingFrame {
  const {
    minModulePx = MIN_MODULE_PX,
    maxModulePx = MAX_MODULE_PX,
    maxSidePx = MAX_SIDE_PX,
  } = options;

  const onPhoto = symbolSidePx(corners) / size;
  // Модуль должен стать крупным, но не больше, чем позволяет сторона кадра.
  const wanted = Math.max(minModulePx, Math.round(onPhoto * ENLARGEMENT));
  const modulePx = Math.max(1, Math.min(maxModulePx, wanted, Math.floor(maxSidePx / size)));
  const side = modulePx * size;

  const data = new Uint8ClampedArray(new ArrayBuffer(side * side * 4));
  for (let y = 0; y < side; y += 1) {
    const v = (y + 0.5) / side;
    for (let x = 0; x < side; x += 1) {
      const u = (x + 0.5) / side;
      const [sx, sy] = pointAt(corners, u, v);
      sampleColor(frame, sx, sy, data, (y * side + x) * 4);
    }
  }

  const adapted: ImageFrame = { data, width: side, height: side };
  return {
    frame: adapted,
    corners: {
      topLeft: { x: 0, y: 0 },
      topRight: { x: side, y: 0 },
      bottomRight: { x: side, y: side },
      bottomLeft: { x: 0, y: side },
    },
    scale: modulePx / Math.max(0.5, onPhoto),
    modulePx,
  };
}
