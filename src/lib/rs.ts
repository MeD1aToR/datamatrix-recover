/**
 * Исправление ошибок Reed-Solomon для кодов Data Matrix ECC200 (ISO/IEC 16022).
 *
 * Схема: поле GF(256) с полиномом 0x12D, корни генератора α¹…αⁿ.
 * Алгоритм: синдромы -> Берлекамп-Мэсси -> поиск корней (Чен) -> величины ошибок (Форни).
 *
 * Нужен там, где zxing-cpp сдался: он при ошибке контрольной суммы не отдаёт содержимое
 * кода, а наш декодер может исправить до errorCodewords/2 повреждённых слов.
 */

import { gexp, ginv, gmul } from './dm';

export interface RsSymbol {
  /** Сколько кодовых слов данных в символе. */
  dataCapacity: number;
  /** Сколько слов ECC в одном блоке. */
  rsBlockError: number;
  /** Сколько слов данных в одном блоке. */
  rsBlockData: number;
}

export interface RsDecodeResult {
  /** Исправленный поток кодовых слов. */
  codewords: number[];
  /** Сколько слов исправлено. */
  errors: number;
}

/** Значение полинома (коэффициенты от старшего к младшему) в точке x. */
function evalPoly(poly: number[], x: number): number {
  let sum = poly[0] ?? 0;
  for (let i = 1; i < poly.length; i += 1) sum = gmul(sum, x) ^ (poly[i] ?? 0);
  return sum;
}

/** Производная полинома в GF(2^m): коэффициенты при нечётных степенях. */
function derivative(poly: number[]): number[] {
  const out = new Array<number>(Math.max(1, poly.length - 1)).fill(0);
  for (let i = 1; i < poly.length; i += 1) {
    if (i % 2 === 1) out[i - 1] = poly[i];
  }
  return out;
}

/** Умножение полиномов с обрезкой по x^limit. */
function polyMulMod(a: number[], b: number[], limit: number): number[] {
  const out = new Array<number>(limit).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    if (!a[i]) continue;
    for (let j = 0; j < b.length && i + j < limit; j += 1) {
      out[i + j] ^= gmul(a[i], b[j]);
    }
  }
  return out;
}

/** Синдромы: S_i = r(α^(i+1)), i = 0..nsym-1. */
function syndromes(received: number[], nsym: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < nsym; i += 1) out.push(evalPoly(received, gexp(i + 1)));
  return out;
}

/** Алгоритм Берлекамп-Мэсси: полином локаторов ошибок (коэффициенты от младшего). */
function berlekampMassey(synd: number[]): number[] {
  let c = [1];
  let b = [1];
  let l = 0;
  let m = 1;
  let bb = 1;

  for (let n = 0; n < synd.length; n += 1) {
    let d = synd[n];
    for (let i = 1; i <= l; i += 1) d ^= gmul(c[i] ?? 0, synd[n - i]);
    if (d === 0) {
      m += 1;
      continue;
    }
    const scale = gmul(d, ginv(bb));
    const shifted = new Array<number>(c.length + m).fill(0);
    for (let i = 0; i < b.length; i += 1) shifted[i + m] = gmul(b[i], scale);
    const next = [...c];
    for (let i = 0; i < shifted.length; i += 1) next[i] = (next[i] ?? 0) ^ shifted[i];

    if (2 * l <= n) {
      b = c;
      bb = d;
      l = n + 1 - l;
      c = next;
      m = 1;
    } else {
      c = next;
      m += 1;
    }
  }
  return c;
}

/** Исправляет одно кодовое слово (данные + ECC). null — ошибок слишком много. */
function decodeBlock(received: number[], nsym: number): { words: number[]; errors: number } | null {
  const synd = syndromes(received, nsym);
  if (synd.every((v) => v === 0)) return { words: [...received], errors: 0 };

  const lambda = berlekampMassey(synd);
  const omega = polyMulMod(synd, lambda, nsym);
  const deriv = derivative(lambda);
  const n = received.length;

  const words = [...received];
  let errors = 0;

  for (let j = 0; j < n; j += 1) {
    // Слово j (слева) стоит при степени n-1-j => X = α^(n-1-j).
    const xInv = gexp(-(n - 1 - j));
    if (evalPoly([...lambda].reverse(), xInv) !== 0) continue;

    const omegaAt = evalPoly([...omega].reverse(), xInv);
    const derivAt = evalPoly([...deriv].reverse(), xInv);
    if (derivAt === 0) return null;

    words[j] ^= gmul(omegaAt, ginv(derivAt));
    errors += 1;
    if (errors > nsym / 2) return null;
  }

  // После исправления все синдромы должны обнулиться.
  if (syndromes(words, nsym).some((v) => v !== 0)) return null;
  return { words, errors };
}

/** Произведение полиномов без обрезки (от младших степеней). */
function polyMul(a: number[], b: number[]): number[] {
  const out = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    if (!a[i]) continue;
    for (let j = 0; j < b.length; j += 1) out[i + j] ^= gmul(a[i], b[j]);
  }
  return out;
}

/**
 * Полином локатора стираний: произведение (1 - X_j x) по стёртым позициям.
 * X_j = α^(n-1-j) — соответствие позиции слова и корня.
 */
function erasureLocator(n: number, erased: number[]): number[] {
  let c = [1];
  for (const j of erased) {
    const x = gexp(n - 1 - j);
    const next = new Array<number>(c.length + 1).fill(0);
    for (let i = 0; i < c.length; i += 1) {
      next[i] ^= c[i];
      next[i + 1] ^= gmul(x, c[i]);
    }
    c = next;
  }
  return c;
}

/**
 * Исправляет одно кодовое слово (данные + ECC) с известными стёртыми позициями.
 * Стирание — слово, значение которого неизвестно (закрыто грязью, размыто).
 * null — ошибок слишком много.
 */
function decodeBlockErasures(
  received: number[],
  nsym: number,
  erased: number[],
  protectedPositions: number[] = [],
): { words: number[]; errors: number } | null {
  const n = received.length;
  // Стираний может быть ровно nsym: тогда ошибок быть не может (2·0 + nsym ≤ nsym),
  // и величины восстанавливаются напрямую по локатору стираний.
  if (erased.length > nsym) return null;

  // Стирания считаем нулями: величина ошибки в них равна истинному значению.
  const words = [...received];
  for (const j of erased) words[j] = 0;

  const synd = syndromes(words, nsym);
  if (synd.every((v) => v === 0)) return { words: [...received], errors: 0 };

  const lambdaE = erasureLocator(n, erased);

  // Синдромы Форни: (S · Λ_e) mod x^nsym, дальше берём коэффициенты со степени E.
  const forney = polyMulMod(synd, lambdaE, nsym);
  const reduced = forney.slice(erased.length, nsym);
  // Стираний ровно столько, сколько контрольных слов: дополнительных ошибок
  // быть не может, локатор состоит только из локатора стираний.
  const lambdaErr = reduced.length === 0 ? [1] : berlekampMassey(reduced);
  const lambda = polyMul(lambdaErr, lambdaE);
  // Оценочная функция строится по полному локатору (ошибки + стирания),
  // иначе величины в стёртых позициях получаются неверными.
  const omega = polyMulMod(synd, lambda, nsym);
  const deriv = derivative(lambda);

  let errors = 0;
  for (let j = 0; j < n; j += 1) {
    const xInv = gexp(-(n - 1 - j));
    if (evalPoly([...lambda].reverse(), xInv) !== 0) continue;

    const omegaAt = evalPoly([...omega].reverse(), xInv);
    const derivAt = evalPoly([...deriv].reverse(), xInv);
    if (derivAt === 0) return null;

    const magnitude = gmul(omegaAt, ginv(derivAt));
    // Значение, известное заранее (например, GTIN из ручного ввода),
    // менять нельзя: если алгоритм его трогает — решения нет.
    if (magnitude !== 0 && protectedPositions.includes(j)) return null;

    words[j] ^= magnitude;
    errors += 1;
    // Допустимо: 2·(ошибок) - стёртых <= nsym, то есть E стираний плюс
    // (nsym - E)/2 обычных ошибок.
    if (2 * errors - erased.length > nsym) return null;
  }

  // После исправления все синдромы должны обнулиться.
  if (syndromes(words, nsym).some((v) => v !== 0)) return null;
  return { words, errors };
}

/**
 * Проверяет и исправляет поток кодовых слов символа (данные + ECC).
 * Возвращает null, если ошибок больше, чем можно исправить.
 */
export function reedSolomonDecode(
  codewords: number[],
  symbol: RsSymbol,
): RsDecodeResult | null {
  const { dataCapacity, rsBlockData, rsBlockError } = symbol;
  const blocks = Math.round(dataCapacity / rsBlockData);
  if (blocks < 1 || dataCapacity % rsBlockData !== 0) return null;

  const out = [...codewords];
  let errors = 0;

  for (let b = 0; b < blocks; b += 1) {
    const dataLen = dataCapacity / blocks;
    const block: number[] = [];
    for (let i = 0; i < dataLen; i += 1) block.push(codewords[b + i * blocks]);
    for (let i = 0; i < rsBlockError; i += 1) block.push(codewords[dataCapacity + b + i * blocks]);

    const fixed = decodeBlock(block, rsBlockError);
    if (!fixed) return null;

    for (let i = 0; i < dataLen; i += 1) out[b + i * blocks] = fixed.words[i];
    for (let i = 0; i < rsBlockError; i += 1) out[dataCapacity + b + i * blocks] = fixed.words[dataLen + i];
    errors += fixed.errors;
  }

  return { codewords: out, errors };
}

/**
 * То же, но с известными стёртыми позициями: их значения неизвестны
 * (закрыты грязью или размыты), поэтому ошибок исправляется больше.
 *
 * erasedPositions — индексы кодовых слов в потоке (данные и ECC вместе).
 */
export function reedSolomonDecodeWithErasures(
  codewords: number[],
  symbol: RsSymbol,
  erasedPositions: number[],
  protectedPositions: number[] = [],
): RsDecodeResult | null {
  const { dataCapacity, rsBlockData, rsBlockError } = symbol;
  const blocks = Math.round(dataCapacity / rsBlockData);
  if (blocks < 1 || dataCapacity % rsBlockData !== 0) return null;

  const out = [...codewords];
  let errors = 0;

  for (let b = 0; b < blocks; b += 1) {
    const dataLen = dataCapacity / blocks;
    const block: number[] = [];
    for (let i = 0; i < dataLen; i += 1) block.push(codewords[b + i * blocks]);
    for (let i = 0; i < rsBlockError; i += 1) block.push(codewords[dataCapacity + b + i * blocks]);

    // Позиции стираний переводим в индексы внутри блока.
    const erased: number[] = [];
    for (const pos of erasedPositions) {
      if (pos < dataLen) {
        if (pos % blocks === b) erased.push(Math.floor(pos / blocks));
      } else {
        const eccIndex = pos - dataCapacity;
        if (eccIndex >= 0 && eccIndex < rsBlockError && eccIndex % blocks === b) {
          erased.push(dataLen + Math.floor(eccIndex / blocks));
        }
      }
    }

    const known: number[] = [];
    for (const pos of protectedPositions) {
      if (pos < dataLen) {
        if (pos % blocks === b) known.push(Math.floor(pos / blocks));
      } else {
        const eccIndex = pos - dataCapacity;
        if (eccIndex >= 0 && eccIndex < rsBlockError && eccIndex % blocks === b) {
          known.push(dataLen + Math.floor(eccIndex / blocks));
        }
      }
    }

    const fixed = decodeBlockErasures(block, rsBlockError, erased, known);
    if (!fixed) return null;

    for (let i = 0; i < dataLen; i += 1) out[b + i * blocks] = fixed.words[i];
    for (let i = 0; i < rsBlockError; i += 1) out[dataCapacity + b + i * blocks] = fixed.words[dataLen + i];
    errors += fixed.errors + erased.length;
  }

  return { codewords: out, errors };
}
