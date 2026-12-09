/**
 * Компенсация размытия снимка.
 *
 * Размытое фото — это свёртка с PSF камеры: модули в 6 px на фотографии
 * сливаются, и половина символа превращается в кашу. Обратная фильтрация
 * возвращает резкость, но нужную величину размытия заранее никто не знает.
 *
 * Поэтому величина подбирается по самому коду: у настоящей сетки после
 * компенсации размытия связь с известной частью кода (с GTIN и SN) самая
 * сильная. Приложение перебирает варианты и оставляет тот, при котором
 * известная часть читается лучше всего.
 *
 * Форма фильтра — шарпенинг по размытию: из кадра вычитается размытая копия,
 * разница добавляется обратно. Это устойчивая форма обратной фильтрации:
 * шум усиливается вместе с резкостью, но не выбрасывается в бесконечность.
 */

import { luma, type Frame } from './pixels';

/** Ядро гауссова размытия: веса по расстоянию от центра. */
function gaussianKernel(sigma: number): Float64Array {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) {
    const value = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = value;
    sum += value;
  }
  for (let i = 0; i < kernel.length; i += 1) kernel[i] /= sum;
  return kernel;
}

/** Размытие по Гауссу: сначала по строкам, потом по столбцам. */
function blurPlane(plane: Float32Array, width: number, height: number, sigma: number): Float32Array {
  const kernel = gaussianKernel(sigma);
  const radius = (kernel.length - 1) / 2;
  const tmp = new Float32Array(plane.length);
  const out = new Float32Array(plane.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let k = -radius; k <= radius; k += 1) {
        const xx = x + k;
        if (xx < 0 || xx >= width) continue;
        sum += plane[row + xx] * kernel[k + radius];
      }
      tmp[row + x] = sum;
    }
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let k = -radius; k <= radius; k += 1) {
        const yy = y + k;
        if (yy < 0 || yy >= height) continue;
        sum += tmp[yy * width + x] * kernel[k + radius];
      }
      out[y * width + x] = sum;
    }
  }
  return out;
}

/**
 * Кадр с компенсированным размытием.
 *
 * sigma — ширина размытия в пикселях, amount — насколько сильно
 * возвращается резкость. При sigma = 0 или amount = 0 кадр не меняется.
 */
export function sharpen(frame: Frame, sigma: number, amount: number): Frame {
  if (sigma <= 0 || amount <= 0) return frame;
  const { width, height, data } = frame;
  const count = width * height;
  const plane = new Float32Array(count);
  for (let i = 0; i < count; i += 1) plane[i] = luma(data, i * 4);
  const blurred = blurPlane(plane, width, height, sigma);
  const out = new Uint8ClampedArray(data.length);
  out.set(data);
  for (let i = 0; i < count; i += 1) {
    // Разница добавляется к цвету канала: яркость меняется, оттенок остаётся.
    const delta = amount * (plane[i] - blurred[i]);
    for (let c = 0; c < 3; c += 1) {
      const index = i * 4 + c;
      out[index] = data[index] + delta;
    }
  }
  return { data: out, width, height };
}

/**
 * Варианты компенсации размытия: от лёгкого к сильному.
 *
 * Подбираются по известной части кода, поэтому сами значения не важны —
 * важно, что вариантов достаточно и они перекрывают типичные случаи:
 * лёгкий смаз от движения и сильный от расфокусировки.
 *
 * Силу блюра задаёт sigma (в пикселях), amount — насколько сильно
 * возвращается резкость. Величина в пикселях зависит от масштаба снимка,
 * поэтому набор широкий: при sigma больше модуля фронт размыт настолько,
 * что без компенсации половина символа не читается.
 */
export const SHARPEN_SETTINGS: { sigma: number; amount: number }[] = [
  { sigma: 0, amount: 0 },
  { sigma: 1.2, amount: 0.9 },
  { sigma: 2, amount: 1.5 },
  { sigma: 3, amount: 2.4 },
  { sigma: 4, amount: 3.4 },
  { sigma: 4.6, amount: 4.6 },
  { sigma: 5.2, amount: 6 },
];
