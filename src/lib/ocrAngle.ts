/**
 * Наклон текста на снимке и поворот кадра.
 *
 * Этикетку часто снимают сбоку, и тогда надписи лежат под углом. Обычный
 * распознаватель такой текст не берёт: он ждёт строки, идущие горизонтально.
 * Поэтому перед распознаванием кадр поворачивается на угол, под которым
 * лежат строки текста.
 *
 * Угол ищется по направлению перепадов яркости. Внутри строки яркость
 * меняется мало, а на краях букв — резко, и перепады направлены вдоль строк.
 * По преобладающему направлению перепадов и определяется наклон.
 */

/** Насколько приложение уверено в оценке наклона. */
export interface AngleEstimate {
  /** Угол строк текста, градусы 0..180. */
  degrees: number;
  /** Доля перепадов, приходящихся на главное направление, 0..1. */
  weight: number;
}

/** Градации серого из пикселя. */
function gray(data: Uint8ClampedArray, index: number): number {
  return data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
}

/**
 * Оценивает наклон строк текста на кадре.
 *
 * Возвращает null, если кадр слишком мал или перепадов слишком мало, чтобы
 * судить о направлении.
 */
export function estimateTextAngle(frame: ImageData): AngleEstimate | null {
  const { width, height, data } = frame;
  if (width < 64 || height < 64) return null;
  // Шаг по пикселям: на большом снимке полный проход не нужен, направление
  // перепадов от шага не зависит.
  const step = Math.max(1, Math.round(Math.max(width, height) / 600));
  const buckets = new Float64Array(180);
  let total = 0;
  for (let y = step; y < height - step; y += step) {
    for (let x = step; x < width - step; x += step) {
      const row = y * width;
      const gx = gray(data, (row + x + step) * 4) - gray(data, (row + x - step) * 4);
      const gy = gray(data, ((y + step) * width + x) * 4) - gray(data, ((y - step) * width + x) * 4);
      const strength = Math.abs(gx) + Math.abs(gy);
      if (strength < 60) continue;
      let angle = (Math.atan2(gy, gx) * 180) / Math.PI;
      if (angle < 0) angle += 180;
      const bucket = Math.min(179, Math.round(angle));
      buckets[bucket] += strength;
      total += strength;
    }
  }
  if (!total) return null;
  // Сглаживаем: главное направление размазано на несколько соседних углов.
  const smooth = new Float64Array(180);
  for (let i = 0; i < 180; i += 1) {
    let sum = 0;
    for (let k = -4; k <= 4; k += 1) sum += buckets[(i + k + 180) % 180];
    smooth[i] = sum;
  }
  let best = 0;
  for (let i = 1; i < 180; i += 1) {
    if (smooth[i] > smooth[best]) best = i;
  }
  // Уверенность: во сколько раз главное направление лучше среднего.
  const mean = total / 180;
  const weight = mean > 0 ? Math.min(1, smooth[best] / (mean * 12)) : 0;
  return { degrees: best, weight };
}

/** Прямоугольник в пикселях. */
export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Как кадр готовился к распознаванию.
 *
 * Распознаватель работает не с исходным снимком, а с уменьшенной и
 * повёрнутой копией, и рамки найденных строк приходят в её координатах.
 * Без этого описания рамки на снимке встали бы мимо: и масштаб другой, и
 * угол другой. С ним рамку можно перенести обратно на исходный снимок.
 */
export interface OcrTransform {
  /** Поворот кадра, градусы. */
  degrees: number;
  /** Размеры подготовленного (уменьшенного) кадра. */
  preparedWidth: number;
  preparedHeight: number;
  /** Размеры кадра после поворота. */
  rotatedWidth: number;
  rotatedHeight: number;
  /** Размеры исходного снимка. */
  sourceWidth: number;
  sourceHeight: number;
}

/**
 * Переносит прямоугольник из подготовленного кадра в повёрнутый.
 *
 * Подготовленный кадр уменьшен, поэтому рамка из него сначала растягивается
 * до размеров повёрнутого.
 */
export function boxToRotated(box: PixelBox, transform: OcrTransform): PixelBox {
  const scaleX = transform.rotatedWidth / Math.max(1, transform.preparedWidth);
  const scaleY = transform.rotatedHeight / Math.max(1, transform.preparedHeight);
  return {
    x: box.x * scaleX,
    y: box.y * scaleY,
    width: box.width * scaleX,
    height: box.height * scaleY,
  };
}

/**
 * Снимает поворот: прямоугольник в повёрнутом кадре переносится в
 * координаты исходного снимка.
 *
 * После обратного поворота прямоугольник перестаёт быть прямоугольным,
 * поэтому берётся рамка, охватывающая его углы.
 */
export function unrotateBox(box: PixelBox, transform: OcrTransform): PixelBox {
  const corners = [
    { x: box.x, y: box.y },
    { x: box.x + box.width, y: box.y },
    { x: box.x, y: box.y + box.height },
    { x: box.x + box.width, y: box.y + box.height },
  ];

  // Обратный поворот: кадр поворачивали на -degrees, значит возвращаем на
  // +degrees вокруг центров кадров.
  const radians = (-transform.degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const rotatedCenterX = transform.rotatedWidth / 2;
  const rotatedCenterY = transform.rotatedHeight / 2;
  const sourceCenterX = transform.sourceWidth / 2;
  const sourceCenterY = transform.sourceHeight / 2;

  const turned = corners.map((point) => {
    const dx = point.x - rotatedCenterX;
    const dy = point.y - rotatedCenterY;
    return {
      x: sourceCenterX + (cos * dx + sin * dy),
      y: sourceCenterY + (-sin * dx + cos * dy),
    };
  });

  const xs = turned.map((point) => point.x);
  const ys = turned.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Возвращает прямоугольник в координаты исходного снимка.
 *
 * Двигается в обратную сторону: сначала масштаб (подготовленный кадр
 * уменьшен), потом поворот (обратный).
 */
export function boxToSource(box: PixelBox, transform: OcrTransform): PixelBox {
  return unrotateBox(boxToRotated(box, transform), transform);
}

/**
 * Поворачивает кадр на заданный угол.
 *
 * Фон заливается белым: распознаватель плохо работает с прозрачностью.
 */
export function rotateFrame(frame: ImageData, degrees: number): ImageData {
  const radians = (-degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const width = frame.width;
  const height = frame.height;
  const outWidth = Math.max(1, Math.ceil(Math.abs(width * cos) + Math.abs(height * sin)));
  const outHeight = Math.max(1, Math.ceil(Math.abs(width * sin) + Math.abs(height * cos)));

  const source = document.createElement('canvas');
  source.width = width;
  source.height = height;
  source.getContext('2d')?.putImageData(frame, 0, 0);

  const target = document.createElement('canvas');
  target.width = outWidth;
  target.height = outHeight;
  const ctx = target.getContext('2d');
  if (!ctx) return frame;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outWidth, outHeight);
  ctx.translate(outWidth / 2, outHeight / 2);
  ctx.rotate(radians);
  ctx.drawImage(source, -width / 2, -height / 2);
  return ctx.getImageData(0, 0, outWidth, outHeight);
}
