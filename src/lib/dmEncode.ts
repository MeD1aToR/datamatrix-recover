/**
 * Высокоуровневое кодирование Data Matrix (ISO/IEC 16022, приложение P).
 * Порт ZXing-Java (HighLevelEncoder + C40/Text/X12/Base256Encoder).
 *
 * Режимы: ASCII, C40, Text, X12, Base256. EDIFACT не поддержан — он не умеет
 * FNC1 в первой позиции, а для GS1 он и не нужен.
 *
 * Важное для GS1: FNC1 (232) в первой позиции — признак режима GS1 (идентификатор
 * ]d2). Разделитель групп кодируется либо символом GS (30) — как в кодах
 * «Честного знака», — либо кодовым словом FNC1 (232) по GS1 General Specifications.
 */

/** Режимы кодирования — номера как в ZXing. */
export const ASCII_ENCODATION = 0;
export const C40_ENCODATION = 1;
export const TEXT_ENCODATION = 2;
export const X12_ENCODATION = 3;
export const BASE256_ENCODATION = 5;

export type EncodeMode = 'auto' | 'ascii' | 'c40' | 'text' | 'x12' | 'base256';

/**
 * Как кодируется разделитель групп (GS, 0x1D) в GS1-режиме.
 * - 'gs' — обычным символом GS, кодовое слово 30: так закодированы коды
 *   «Честного знака», и только так символ совпадает с исходным.
 * - 'fnc1' — кодовым словом FNC1 (232) по GS1 General Specifications.
 */
export type SeparatorMode = 'gs' | 'fnc1';

export const MODE_NAMES: Record<EncodeMode, string> = {
  auto: 'авто',
  ascii: 'ASCII',
  c40: 'C40',
  text: 'Text',
  x12: 'X12',
  base256: 'Base256',
};

const LATCH_TO_C40 = 230;
const LATCH_TO_BASE256 = 231;
const FNC1 = 232;
const UPPER_SHIFT = 235;
const LATCH_TO_ANSIX12 = 238;
const LATCH_TO_TEXT = 239;
const C40_UNLATCH = 254;

const GS = 0x1d;

/** Контекст кодирования: позиция в сообщении, накопленные кодовые слова. */
class Context {
  readonly msg: Uint8Array;
  readonly gs1: boolean;
  readonly separator: SeparatorMode;
  pos = 0;
  codewords: number[] = [];
  newEncoding = -1;

  constructor(msg: Uint8Array, gs1: boolean, separator: SeparatorMode) {
    this.msg = msg;
    this.gs1 = gs1;
    this.separator = separator;
  }

  get current(): number {
    return this.msg[this.pos];
  }

  get hasMore(): boolean {
    return this.pos < this.msg.length;
  }

  get remaining(): number {
    return this.msg.length - this.pos;
  }

  /** GS при gs1=true — это разделитель групп: FNC1 или обычный символ GS. */
  isFnc1(c: number): boolean {
    return this.gs1 && this.separator === 'fnc1' && c === GS;
  }

  writeCodeword(cw: number): void {
    this.codewords.push(cw);
  }

  signalEncoderChange(encoding: number): void {
    this.newEncoding = encoding;
  }

  resetEncoderSignal(): void {
    this.newEncoding = -1;
  }
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isExtendedASCII(c: number): boolean {
  return c >= 128 && c <= 255;
}

function isNativeC40(c: number): boolean {
  return c === 0x20 || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a);
}

function isNativeText(c: number): boolean {
  return c === 0x20 || (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a);
}

function isX12TermSep(c: number): boolean {
  return c === 0x0d || c === 0x2a || c === 0x3e;
}

function isNativeX12(c: number): boolean {
  return isX12TermSep(c) || c === 0x20 || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a);
}

/**
 * Тест «заглядывания вперёд» из ISO 16022 (шаг K приложения P): выбирает режим,
 * который даст меньше всего кодовых слов.
 */
function lookAheadTest(
  msg: Uint8Array,
  startpos: number,
  currentMode: number,
  gs1: boolean,
  separator: SeparatorMode,
): number {
  if (currentMode === X12_ENCODATION) {
    const endpos = Math.min(startpos + 3, msg.length);
    for (let i = startpos; i < endpos; i += 1) {
      if (!isNativeX12(msg[i])) return ASCII_ENCODATION;
    }
  }
  return lookAheadTestIntern(msg, startpos, currentMode, gs1, separator);
}

function lookAheadTestIntern(
  msg: Uint8Array,
  startpos: number,
  currentMode: number,
  gs1: boolean,
  separator: SeparatorMode,
): number {
  if (startpos >= msg.length) return currentMode;

  // Индексы счётчиков: ASCII, C40, TEXT, X12, Base256 (EDIFACT не поддержан).
  const A = 0;
  const C = 1;
  const T = 2;
  const X = 3;
  const B = 4;
  const MODE_OF = [ASCII_ENCODATION, C40_ENCODATION, TEXT_ENCODATION, X12_ENCODATION, BASE256_ENCODATION];

  const charCounts = [0, 0, 0, 0, 0];
  if (currentMode === ASCII_ENCODATION) {
    charCounts[A] = 0;
    charCounts[C] = 1;
    charCounts[T] = 1;
    charCounts[X] = 1;
    charCounts[B] = 1.25;
  } else {
    charCounts[A] = 1;
    charCounts[C] = 2;
    charCounts[T] = 2;
    charCounts[X] = 2;
    charCounts[B] = 2.25;
    charCounts[MODE_OF.indexOf(currentMode)] = 0;
  }

  const mins = [0, 0, 0, 0, 0];
  const intCharCounts = [0, 0, 0, 0, 0];
  let charsProcessed = 0;

  const findMinimums = (): number => {
    let min = Number.MAX_SAFE_INTEGER;
    mins.fill(0);
    for (let i = 0; i < 5; i += 1) {
      const current = intCharCounts[i] = Math.ceil(charCounts[i]);
      if (min > current) {
        min = current;
        mins.fill(0);
      }
      if (min === current) mins[i] += 1;
    }
    return min;
  };
  const minOf = (...values: number[]): number => Math.min(...values);

  for (;;) {
    if (startpos + charsProcessed === msg.length) {
      mins.fill(0);
      intCharCounts.fill(0);
      const min = findMinimums();
      let minCount = 0;
      for (let i = 0; i < 5; i += 1) minCount += mins[i];

      if (intCharCounts[A] === min) return ASCII_ENCODATION;
      if (minCount === 1) {
        if (mins[B] > 0) return BASE256_ENCODATION;
        if (mins[T] > 0) return TEXT_ENCODATION;
        if (mins[X] > 0) return X12_ENCODATION;
      }
      return C40_ENCODATION;
    }

    const c = msg[startpos + charsProcessed];
    charsProcessed += 1;

    // шаг L
    if (isDigit(c)) {
      charCounts[A] += 0.5;
    } else if (isExtendedASCII(c)) {
      charCounts[A] = Math.ceil(charCounts[A]);
      charCounts[A] += 2;
    } else {
      charCounts[A] = Math.ceil(charCounts[A]);
      charCounts[A] += 1;
    }

    // шаг M
    if (isNativeC40(c)) charCounts[C] += 2 / 3;
    else if (isExtendedASCII(c)) charCounts[C] += 8 / 3;
    else charCounts[C] += 4 / 3;

    // шаг N
    if (isNativeText(c)) charCounts[T] += 2 / 3;
    else if (isExtendedASCII(c)) charCounts[T] += 8 / 3;
    else charCounts[T] += 4 / 3;

    // шаг O
    if (isNativeX12(c)) charCounts[X] += 2 / 3;
    else if (isExtendedASCII(c)) charCounts[X] += 13 / 3;
    else charCounts[X] += 10 / 3;

    // шаг Q: FNC1 в Base256 стоит 4 кодовых слова, обычный символ GS — одно.
    charCounts[B] += gs1 && separator === 'fnc1' && c === GS ? 4 : 1;

    // шаг R
    if (charsProcessed >= 4) {
      mins.fill(0);
      intCharCounts.fill(0);
      findMinimums();

      if (
        intCharCounts[A] <
        minOf(intCharCounts[B], intCharCounts[C], intCharCounts[T], intCharCounts[X])
      ) {
        return ASCII_ENCODATION;
      }
      if (
        intCharCounts[B] < intCharCounts[A] ||
        intCharCounts[B] + 1 < minOf(intCharCounts[C], intCharCounts[T], intCharCounts[X])
      ) {
        return BASE256_ENCODATION;
      }
      if (
        intCharCounts[T] + 1 <
        minOf(intCharCounts[B], intCharCounts[C], intCharCounts[X], intCharCounts[A])
      ) {
        return TEXT_ENCODATION;
      }
      if (
        intCharCounts[X] + 1 <
        minOf(intCharCounts[B], intCharCounts[C], intCharCounts[T], intCharCounts[A])
      ) {
        return X12_ENCODATION;
      }
      if (
        intCharCounts[C] + 1 <
        minOf(intCharCounts[A], intCharCounts[B], intCharCounts[T], intCharCounts[X])
      ) {
        if (intCharCounts[C] < intCharCounts[X]) return C40_ENCODATION;
        if (intCharCounts[C] === intCharCounts[X]) {
          let p = startpos + charsProcessed + 1;
          while (p < msg.length) {
            const tc = msg[p];
            if (isX12TermSep(tc)) return X12_ENCODATION;
            if (!isNativeX12(tc)) break;
            p += 1;
          }
          return C40_ENCODATION;
        }
      }
    }
  }
}

/** Сколько цифр подряд начинается с позиции. */
function consecutiveDigitCount(msg: Uint8Array, startpos: number): number {
  let idx = startpos;
  while (idx < msg.length && isDigit(msg[idx])) idx += 1;
  return idx - startpos;
}

// ------------------------------------------------------------------ ASCII

function encodeAscii(ctx: Context): void {
  const n = consecutiveDigitCount(ctx.msg, ctx.pos);
  if (n >= 2) {
    ctx.writeCodeword(130 + (ctx.msg[ctx.pos] - 48) * 10 + (ctx.msg[ctx.pos + 1] - 48));
    ctx.pos += 2;
    return;
  }

  const c = ctx.current;
  let newMode = lookAheadTest(ctx.msg, ctx.pos, ASCII_ENCODATION, ctx.gs1, ctx.separator);
  // X12 умеет не все символы: если текущий символ ему не по зубам — остаёмся в ASCII,
  // иначе кодирование зациклится (ASCII -> X12 -> ASCII -> ...).
  if (newMode === X12_ENCODATION && !isNativeX12(c)) newMode = ASCII_ENCODATION;
  if (ctx.isFnc1(c) && newMode !== C40_ENCODATION && newMode !== TEXT_ENCODATION) {
    // Base256, X12 и ASCII кодируют FNC1 кодовым словом 232.
    ctx.writeCodeword(FNC1);
    ctx.pos += 1;
    return;
  }
  if (newMode !== ASCII_ENCODATION) {
    switch (newMode) {
      case BASE256_ENCODATION:
        ctx.writeCodeword(LATCH_TO_BASE256);
        ctx.signalEncoderChange(BASE256_ENCODATION);
        return;
      case C40_ENCODATION:
        ctx.writeCodeword(LATCH_TO_C40);
        ctx.signalEncoderChange(C40_ENCODATION);
        return;
      case X12_ENCODATION:
        ctx.writeCodeword(LATCH_TO_ANSIX12);
        ctx.signalEncoderChange(X12_ENCODATION);
        break;
      case TEXT_ENCODATION:
        ctx.writeCodeword(LATCH_TO_TEXT);
        ctx.signalEncoderChange(TEXT_ENCODATION);
        break;
      default:
        throw new Error(`недопустимый режим: ${newMode}`);
    }
  } else if (isExtendedASCII(c)) {
    ctx.writeCodeword(UPPER_SHIFT);
    ctx.writeCodeword(c - 128 + 1);
    ctx.pos += 1;
  } else {
    ctx.writeCodeword(c + 1);
    ctx.pos += 1;
  }
}

// ------------------------------------------------------------------- C40 / Text

/** Код символа в C40-наборе: 0 — shift 1, 1 — shift 2, 2 — shift 3, 3 — пробел, 4..13 — цифры, 14..39 — буквы. */
function c40Value(c: number): number {
  if (c === 0x20) return 3;
  if (c >= 0x30 && c <= 0x39) return c - 48 + 4;
  if (c >= 0x41 && c <= 0x5a) return c - 65 + 14;
  return -1;
}

function textValue(c: number): number {
  if (c === 0x20) return 3;
  if (c >= 0x30 && c <= 0x39) return c - 48 + 4;
  if (c >= 0x61 && c <= 0x7a) return c - 97 + 14;
  return -1;
}

/** C40: три значения -> два кодовых слова. */
function tripletToCodewords(v1: number, v2: number, v3: number): [number, number] {
  const v = 1600 * v1 + 40 * v2 + v3 + 1;
  return [Math.floor(v / 256), v % 256];
}

function encodeC40Char(c: number, sb: number[], mode: number): number {
  if (mode === TEXT_ENCODATION) {
    const tv = textValue(c);
    if (tv >= 0) {
      sb.push(tv);
      return 1;
    }
  } else {
    const cv = c40Value(c);
    if (cv >= 0) {
      sb.push(cv);
      return 1;
    }
  }

  if (c < 0x20) {
    sb.push(0, c); // shift 1
    return 2;
  }
  if (mode === TEXT_ENCODATION) {
    if (c <= 0x2f) {
      sb.push(1, c - 33); // shift 2
      return 2;
    }
    if (c <= 0x40) {
      sb.push(1, c - 58 + 15);
      return 2;
    }
    if (c >= 0x5b && c <= 0x5f) {
      sb.push(1, c - 91 + 22);
      return 2;
    }
    if (c === 0x60) {
      sb.push(2, 0); // shift 3
      return 2;
    }
    if (c <= 0x5a) {
      sb.push(2, c - 65 + 1);
      return 2;
    }
    sb.push(2, c - 123 + 27);
    return 2;
  }
  if (c <= 0x2f) {
    sb.push(1, c - 33);
    return 2;
  }
  if (c <= 0x40) {
    sb.push(1, c - 58 + 15);
    return 2;
  }
  if (c <= 0x5f) {
    sb.push(1, c - 91 + 22);
    return 2;
  }
  sb.push(2, c - 96);
  return 2;
}

/** FNC1 (разделитель GS) в C40/Text: shift 2 set, значение 27 — FNC1 в наборе 2. */
function encodeC40Fnc1(sb: number[]): number {
  sb.push(1, 27);
  return 2;
}

function writeTriplet(ctx: Context, buffer: number[]): void {
  const [cw1, cw2] = tripletToCodewords(buffer[0], buffer[1], buffer[2]);
  ctx.writeCodeword(cw1);
  ctx.writeCodeword(cw2);
  buffer.splice(0, 3);
}

/**
 * Кодирование C40/Text: символы копятся по три, при смене режима — возврат в ASCII.
 * Порядок — как в ZXing: откат последнего символа, если тройка неполная.
 */
function encodeC40Like(ctx: Context, mode: number): void {
  const buffer: number[] = [];
  let lastCharSize = 0;

  while (ctx.hasMore) {
    const c = ctx.current;
    ctx.pos += 1;

    if (ctx.isFnc1(c)) {
      lastCharSize = encodeC40Fnc1(buffer);
    } else {
      lastCharSize = encodeC40Char(c, buffer, mode);
    }

    if (!ctx.hasMore) {
      // не оставляем неполную тройку в конце: последний символ уходит в ASCII
      const removed: number[] = [];
      if (buffer.length % 3 === 2) {
        lastCharSize = backtrackOne(ctx, buffer, removed, lastCharSize);
      }
      while (buffer.length % 3 === 1) {
        lastCharSize = backtrackOne(ctx, buffer, removed, lastCharSize);
      }
      break;
    }

    if (buffer.length % 3 === 0) {
      const newMode = lookAheadTest(ctx.msg, ctx.pos, mode, ctx.gs1, ctx.separator);
      if (newMode !== mode) {
        ctx.signalEncoderChange(ASCII_ENCODATION);
        break;
      }
    }
  }

  handleEodC40(ctx, buffer);
}

/** Откат последнего символа: он будет закодирован заново (в ASCII). */
function backtrackOne(
  ctx: Context,
  buffer: number[],
  removed: number[],
  lastCharSize: number,
): number {
  const count = buffer.length;
  buffer.splice(count - lastCharSize, lastCharSize);
  ctx.pos -= 1;
  const c = ctx.current;
  return encodeC40Char(c, removed, C40_ENCODATION);
}

/** Конец данных в C40/Text: дописываем триплеты и unlatch. */
function handleEodC40(ctx: Context, buffer: number[]): void {
  const rest = buffer.length % 3;
  while (buffer.length >= 3) writeTriplet(ctx, buffer);

  if (rest === 2) {
    buffer.push(0); // shift 1
    writeTriplet(ctx, buffer);
    if (ctx.hasMore) ctx.writeCodeword(C40_UNLATCH);
  } else if (rest === 1) {
    if (ctx.hasMore) ctx.writeCodeword(C40_UNLATCH);
    ctx.pos -= 1;
  } else if (ctx.hasMore) {
    ctx.writeCodeword(C40_UNLATCH);
  }
  ctx.signalEncoderChange(ASCII_ENCODATION);
}

// -------------------------------------------------------------------- X12

function x12Value(c: number): number {
  if (c === 0x0d) return 0;
  if (c === 0x2a) return 1;
  if (c === 0x3e) return 2;
  if (c === 0x20) return 3;
  if (c >= 0x30 && c <= 0x39) return c - 48 + 4;
  if (c >= 0x41 && c <= 0x5a) return c - 65 + 14;
  return -1;
}

function encodeX12(ctx: Context, forced = false): void {
  const buffer: number[] = [];
  while (ctx.hasMore) {
    const c = ctx.current;
    ctx.pos += 1;
    if (ctx.isFnc1(c)) {
      // X12 не умеет FNC1 — возвращаемся в ASCII.
      ctx.pos -= 1;
      ctx.signalEncoderChange(ASCII_ENCODATION);
      break;
    }
    const v = x12Value(c);
    if (v < 0) {
      ctx.pos -= 1;
      ctx.signalEncoderChange(ASCII_ENCODATION);
      break;
    }
    buffer.push(v);

    if (forced) continue;
    if (buffer.length % 3 === 0) {
      writeTriplet(ctx, buffer);
      const newMode = lookAheadTest(ctx.msg, ctx.pos, X12_ENCODATION, ctx.gs1, ctx.separator);
      if (newMode !== X12_ENCODATION) {
        ctx.signalEncoderChange(ASCII_ENCODATION);
        break;
      }
    }
  }

  if (!forced) {
    const count = buffer.length;
    ctx.pos -= count;
    if (ctx.remaining > 1) ctx.writeCodeword(C40_UNLATCH);
    if (ctx.newEncoding < 0) ctx.signalEncoderChange(ASCII_ENCODATION);
    return;
  }

  // принудительный режим: остаток — shift 1 + значение
  const rest = buffer.length % 3;
  if (rest === 2) {
    buffer.push(0);
    while (buffer.length >= 3) writeTriplet(ctx, buffer);
  } else if (rest === 1) {
    ctx.pos -= 1;
  }
  while (buffer.length >= 3) writeTriplet(ctx, buffer);
}

// ----------------------------------------------------------------- Base256

function randomize255State(value: number, codewordPosition: number): number {
  const pseudoRandom = ((149 * codewordPosition) % 255) + 1;
  const temp = value + pseudoRandom;
  return temp <= 255 ? temp : temp - 256;
}

function encodeBase256(ctx: Context, forced = false): void {
  const buffer: number[] = [0];
  while (ctx.hasMore) {
    const c = ctx.current;
    if (ctx.isFnc1(c)) {
      // Base256 не умеет FNC1 — возвращаемся в ASCII.
      ctx.signalEncoderChange(ASCII_ENCODATION);
      break;
    }
    buffer.push(c);
    ctx.pos += 1;

    if (forced) continue;
    const newMode = lookAheadTest(ctx.msg, ctx.pos, BASE256_ENCODATION, ctx.gs1, ctx.separator);
    if (newMode !== BASE256_ENCODATION) {
      ctx.signalEncoderChange(ASCII_ENCODATION);
      break;
    }
  }

  const dataCount = buffer.length - 1;
  if (dataCount === 0) return;
  if (dataCount <= 249) {
    buffer[0] = dataCount;
  } else if (dataCount <= 1555) {
    buffer[0] = Math.floor(dataCount / 250) + 249;
    buffer.splice(1, 0, dataCount % 250);
  } else {
    throw new Error(`длина сообщения вне допустимого диапазона: ${dataCount}`);
  }
  for (const value of buffer) {
    ctx.writeCodeword(randomize255State(value, ctx.codewords.length + 1));
  }
}

// ------------------------------------------------------------------- сборка

export interface EncodeResult {
  /** Кодовые слова данных (без padding). */
  codewords: number[];
  /** Режимы кодирования, встретившиеся в символе, в порядке появления. */
  modes: number[];
  /** Имя основного режима. */
  modeName: string;
}

const MODE_BY_NAME: Record<Exclude<EncodeMode, 'auto'>, number> = {
  ascii: ASCII_ENCODATION,
  c40: C40_ENCODATION,
  text: TEXT_ENCODATION,
  x12: X12_ENCODATION,
  base256: BASE256_ENCODATION,
};

/** Режимы, которые можно форсировать: остальные работают только через авто-выбор. */
export const FORCED_MODES: EncodeMode[] = ['ascii', 'base256'];

export interface EncodeOptions {
  /** Режим GS1: FNC1 в первой позиции. По умолчанию true. */
  gs1?: boolean;
  /** Режим кодирования; 'auto' выбирает по ISO 16022. */
  mode?: EncodeMode;
  /**
   * Разделитель групп: 'gs' — символом GS (30), как в кодах «Честного знака»,
   * 'fnc1' — кодовым словом FNC1 (232) по GS1 General Specifications.
   * По умолчанию 'gs' — только так символ совпадает с исходным кодом.
   */
  separator?: SeparatorMode;
}

/**
 * Кодирует сообщение в кодовые слова Data Matrix.
 * При mode='auto' режим выбирается по ISO 16022 (шаг K приложения P).
 */
export function encodeHighLevel(data: Uint8Array, options: EncodeOptions = {}): EncodeResult {
  const { gs1 = true, mode = 'auto', separator = 'gs' } = options;
  const ctx = new Context(data, gs1, separator);

  if (gs1) {
    ctx.writeCodeword(FNC1);
    // ведущий разделитель после FNC1 не нужен
    if (ctx.hasMore && ctx.current === GS) ctx.pos += 1;
  }

  const modes: number[] = [];
  const noteMode = (m: number): void => {
    if (modes[modes.length - 1] !== m) modes.push(m);
  };

  if (mode !== 'auto') {
    if (!FORCED_MODES.includes(mode)) {
      throw new Error(`режим ${mode} доступен только через авто-выбор`);
    }
    const forcedMode = MODE_BY_NAME[mode];
    noteMode(forcedMode);
    encodeForced(ctx, forcedMode);
    return { codewords: ctx.codewords, modes, modeName: MODE_NAMES[mode] };
  }

  let current = ASCII_ENCODATION;
  noteMode(current);
  let iterations = 0;
  const trace: string[] = [];

  while (ctx.hasMore) {
    const posBefore = ctx.pos;
    const modeBefore = current;
    switch (current) {
      case ASCII_ENCODATION:
        encodeAscii(ctx);
        break;
      case C40_ENCODATION:
      case TEXT_ENCODATION:
        encodeC40Like(ctx, current);
        break;
      case X12_ENCODATION:
        encodeX12(ctx);
        break;
      case BASE256_ENCODATION:
        encodeBase256(ctx);
        break;
      default:
        throw new Error(`недопустимый режим: ${current}`);
    }
    if (ctx.newEncoding >= 0) {
      current = ctx.newEncoding;
      ctx.resetEncoderSignal();
      noteMode(current);
    }
    trace.push(`${ctx.pos}:${modeName(current)}`);
    if (trace.length > 40) trace.shift();
    if (ctx.pos === posBefore && current === modeBefore) {
      throw new Error(
        `кодирование застряло на позиции ${ctx.pos} в режиме ${modeName(current)}; ` +
          `шаги: ${trace.slice(-16).join(' ')}`,
      );
    }
    iterations += 1;
    if (iterations > 100000) {
      throw new Error(`слишком много переключений режима (позиция ${ctx.pos})`);
    }
  }

  return { codewords: ctx.codewords, modes, modeName: modes.map(modeName).join(' + ') };
}

/**
 * Принудительный режим: всё сообщение кодируется одним режимом, без переключений.
 * Поддерживаются ASCII и Base256; остальные режимы — только через авто-выбор.
 */
function encodeForced(ctx: Context, mode: number): void {
  if (mode === ASCII_ENCODATION) {
    while (ctx.hasMore) {
      const n = consecutiveDigitCount(ctx.msg, ctx.pos);
      if (n >= 2) {
        ctx.writeCodeword(130 + (ctx.msg[ctx.pos] - 48) * 10 + (ctx.msg[ctx.pos + 1] - 48));
        ctx.pos += 2;
        continue;
      }
      const c = ctx.current;
      if (ctx.isFnc1(c)) {
        ctx.writeCodeword(FNC1);
      } else if (isExtendedASCII(c)) {
        ctx.writeCodeword(UPPER_SHIFT);
        ctx.writeCodeword(c - 128 + 1);
      } else {
        ctx.writeCodeword(c + 1);
      }
      ctx.pos += 1;
    }
    return;
  }

  if (mode === BASE256_ENCODATION) {
    ctx.writeCodeword(LATCH_TO_BASE256);
    const buffer: number[] = [0];
    while (ctx.hasMore) {
      buffer.push(ctx.current);
      ctx.pos += 1;
    }
    const dataCount = buffer.length - 1;
    if (dataCount <= 249) {
      buffer[0] = dataCount;
    } else {
      buffer[0] = Math.floor(dataCount / 250) + 249;
      buffer.splice(1, 0, dataCount % 250);
    }
    for (const value of buffer) {
      ctx.writeCodeword(randomize255State(value, ctx.codewords.length + 1));
    }
    return;
  }

  throw new Error(`принудительный режим ${modeName(mode)} не поддерживается`);
}

export function modeName(mode: number): string {
  switch (mode) {
    case ASCII_ENCODATION:
      return 'ASCII';
    case C40_ENCODATION:
      return 'C40';
    case TEXT_ENCODATION:
      return 'Text';
    case X12_ENCODATION:
      return 'X12';
    case BASE256_ENCODATION:
      return 'Base256';
    default:
      return 'неизвестно';
  }
}
