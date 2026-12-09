/**
 * Предобработка фото перед распознаванием: выравнивание освещения, контраст,
 * резкость, адаптивный порог. Это не восстановление размытого кода —
 * классическая деконволюция машину не читает.
 */

/** Буфер яркости: один байт на пиксель (0..255). */
export type Gray = number[];

/** Градации серого (0..255) из RGBA. */
export function toGrayscale(imageData: ImageData): Gray {
  const { data, width, height } = imageData;
  const gray: Gray = new Array<number>(width * height);
  for (let i = 0, p = 0; p < gray.length; i += 4, p += 1) {
    // Формула ZXing (RGBToLum) — как у самого декодера.
    gray[p] = (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) | 0;
  }
  return gray;
}

function grayToImageData(gray: Gray, width: number, height: number): ImageData {
  // Картинка собирается вручную, без конструктора ImageData: его нет ни в
  // воркере, ни в Node, а нужен только доступ к пикселям.
  const out = new Uint8ClampedArray(gray.length * 4);
  for (let p = 0, i = 0; p < gray.length; p += 1, i += 4) {
    const v = gray[p];
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = 255;
  }
  return { data: out, width, height } as ImageData;
}

/** Растяжение контраста по перцентилям — убирает «серую пелену» плохого освещения. */
export function contrastStretch(gray: Gray, lowPercentile = 2, highPercentile = 98): Gray {
  const histogram = new Array<number>(256).fill(0);
  for (let i = 0; i < gray.length; i += 1) histogram[gray[i]] += 1;
  const total = gray.length;
  const lowTarget = (total * lowPercentile) / 100;
  const highTarget = (total * highPercentile) / 100;
  let acc = 0;
  let low = 0;
  let high = 255;
  for (let v = 0; v < 256; v += 1) {
    acc += histogram[v];
    if (acc >= lowTarget) {
      low = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v += 1) {
    acc += histogram[v];
    if (acc >= highTarget) {
      high = v;
      break;
    }
  }
  if (high <= low) return gray;
  const scale = 255 / (high - low);
  const out: Gray = new Array<number>(gray.length);
  for (let i = 0; i < gray.length; i += 1) {
    const v = (gray[i] - low) * scale;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

/** Нерезкость по маске (unsharp mask): вычитает размытую копию и усиливает разницу. */
export function unsharpMask(
  gray: Gray,
  width: number,
  height: number,
  amount = 1.2,
  radius = 1,
): Gray {
  const blurred = boxBlur(gray, width, height, radius);
  const out: Gray = new Array<number>(gray.length);
  for (let i = 0; i < gray.length; i += 1) {
    const v = gray[i] + (gray[i] - blurred[i]) * amount;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

/** Быстрое приближение гауссова размытия: три прохода box blur. */
export function boxBlur(gray: Gray, width: number, height: number, radius: number): Gray {
  let src = gray;
  let dst: Gray = new Array<number>(gray.length).fill(0);
  for (let pass = 0; pass < 3; pass += 1) {
    dst = boxBlurHorizontal(src, width, height, radius);
    src = boxBlurVertical(dst, width, height, radius);
  }
  return src;
}

function boxBlurHorizontal(src: Gray, width: number, height: number, radius: number): Gray {
  const out: Gray = new Array<number>(src.length).fill(0);
  const window = radius * 2 + 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let k = -radius; k <= radius; k += 1) sum += src[row + clamp(k, 0, width - 1)];
    for (let x = 0; x < width; x += 1) {
      out[row + x] = (sum / window) | 0;
      const add = src[row + clamp(x + radius + 1, 0, width - 1)];
      const sub = src[row + clamp(x - radius, 0, width - 1)];
      sum += add - sub;
    }
  }
  return out;
}

function boxBlurVertical(src: Gray, width: number, height: number, radius: number): Gray {
  const out: Gray = new Array<number>(src.length).fill(0);
  const window = radius * 2 + 1;
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let k = -radius; k <= radius; k += 1) sum += src[clamp(k, 0, height - 1) * width + x];
    for (let y = 0; y < height; y += 1) {
      out[y * width + x] = (sum / window) | 0;
      const add = src[clamp(y + radius + 1, 0, height - 1) * width + x];
      const sub = src[clamp(y - radius, 0, height - 1) * width + x];
      sum += add - sub;
    }
  }
  return out;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Адаптивный порог Сауволы: локальный порог с учётом отклонения. Работает на градиентной подложке. */
export function adaptiveThreshold(
  gray: Gray,
  width: number,
  height: number,
  windowSize = 25,
  k = 0.2,
): Gray {
  const r = Math.max(1, windowSize >> 1);
  // Интегральные изображения: сумма и сумма квадратов.
  const integral = new Float64Array((width + 1) * (height + 1));
  const integralSq = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    let rowSumSq = 0;
    for (let x = 0; x < width; x += 1) {
      const v = gray[y * width + x];
      rowSum += v;
      rowSumSq += v * v;
      const i = (y + 1) * (width + 1) + (x + 1);
      integral[i] = integral[i - (width + 1)] + rowSum;
      integralSq[i] = integralSq[i - (width + 1)] + rowSumSq;
    }
  }
  const out: Gray = new Array<number>(gray.length).fill(0);
  const R = 128;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const i1 = (y1 + 1) * (width + 1) + (x1 + 1);
      const i0 = (y1 + 1) * (width + 1) + x0;
      const i3 = y0 * (width + 1) + (x1 + 1);
      const i2 = y0 * (width + 1) + x0;
      const sum = integral[i1] - integral[i0] - integral[i3] + integral[i2];
      const sumSq = integralSq[i1] - integralSq[i0] - integralSq[i3] + integralSq[i2];
      const mean = sum / area;
      const variance = Math.max(0, sumSq / area - mean * mean);
      const stddev = Math.sqrt(variance);
      const threshold = mean * (1 + k * (stddev / R - 1));
      out[y * width + x] = gray[y * width + x] > threshold ? 255 : 0;
    }
  }
  return out;
}

/** Резкость: дисперсия вейвлета Лапласиана. Малое значение — кадр размыт. */
export function estimateSharpness(imageData: ImageData): number {
  const gray = toGrayscale(imageData);
  const { width, height } = imageData;
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
      sum += lap;
      sumSq += lap * lap;
      count += 1;
    }
  }
  const mean = sum / count;
  return sumSq / count - mean * mean;
}

export interface EnhancedVariant {
  label: string;
  imageData: ImageData;
}

/** Улучшенные варианты кадра — от мягкой коррекции к жёсткой бинаризации. */
export function enhanceVariants(imageData: ImageData): EnhancedVariant[] {
  const { width, height } = imageData;
  const gray = toGrayscale(imageData);
  const variants: EnhancedVariant[] = [];

  const stretched = contrastStretch(gray);
  variants.push({
    label: 'контраст',
    imageData: grayToImageData(stretched, width, height),
  });

  const sharpened = unsharpMask(stretched, width, height, 1.2, 1);
  variants.push({
    label: 'контраст + резкость',
    imageData: grayToImageData(sharpened, width, height),
  });

  variants.push({
    label: 'адаптивный порог',
    imageData: grayToImageData(adaptiveThreshold(stretched, width, height, 25, 0.2), width, height),
  });

  variants.push({
    label: 'адаптивный порог (мелкое окно)',
    imageData: grayToImageData(adaptiveThreshold(stretched, width, height, 15, 0.3), width, height),
  });

  return variants;
}

/**
 * Усреднение нескольких кадров одинакового размера: гасит зерно и мерцание бликов.
 * Работает и в Node: ImageData-подобный объект собирается вручную.
 */
export function averageFrames(frames: ImageData[]): ImageData {
  if (!frames.length) throw new Error('нет кадров для усреднения');
  const [first] = frames;
  if (frames.length === 1) return first;

  const out = {
    data: new Uint8ClampedArray(first.data.length),
    width: first.width,
    height: first.height,
  } as ImageData;
  const d = out.data;
  const n = frames.length;
  for (let i = 0; i < d.length; i += 4) {
    let r = 0;
    let g = 0;
    let b = 0;
    for (const frame of frames) {
      r += frame.data[i];
      g += frame.data[i + 1];
      b += frame.data[i + 2];
    }
    d[i] = r / n;
    d[i + 1] = g / n;
    d[i + 2] = b / n;
    d[i + 3] = 255;
  }
  return out;
}
