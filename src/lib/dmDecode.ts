/**
 * Высокоуровневый декодер Data Matrix: кодовые слова -> текст (ISO/IEC 16022).
 * Обратная операция к dmEncode.ts.
 *
 * Нужен для «восстановительного» чтения: если zxing-cpp не смог исправить ошибки,
 * кодовые слова достаём сами, правим Reed-Solomon (rs.ts) и разбираем здесь.
 */

const FNC1 = 232;
const UPPER_SHIFT = 235;
const ECI = 241;
const PAD = 129;

export interface DecodedData {
  /** Текст кода; разделитель групп — символ GS (0x1D). */
  text: string;
  /** FNC1 в первой позиции — режим GS1. */
  gs1: boolean;
}

/** Набор shift 2 (одинаков для C40 и Text): !"#$%&'()*+,-./:;<=>?@[\]^_ */
const SHIFT2 = '!"#$%&\'()*+,-./:;<=>?@[\\]^_';
/** Набор shift 3 для C40: `ABCDEFGHIJKLMNOPQRSTUVWXYZ{|}~ и DEL. */
const SHIFT3_C40 = '`ABCDEFGHIJKLMNOPQRSTUVWXYZ{|}~\u007f';
/** Набор shift 3 для Text: `abcdefghijklmnopqrstuvwxyz{|}~ и DEL. */
const SHIFT3_TEXT = '`abcdefghijklmnopqrstuvwxyz{|}~\u007f';

/** Base 256: снятие псевдослучайного сдвига ISO 16022. */
function unrandomize255(value: number, position: number): number {
  const pseudoRandom = ((149 * position) % 255) + 1;
  const temp = value - pseudoRandom;
  return temp >= 0 ? temp : temp + 256;
}

interface State {
  out: string;
  pos: number;
  gs1: boolean;
}

/** ASCII-режим: кодовые слова -> символы. Возвращает новый режим или null. */
function decodeAscii(st: State, words: number[]): number | null {
  let upperShift = false;
  while (st.pos < words.length) {
    const cw = words[st.pos];
    st.pos += 1;

    if (cw === PAD) return null; // конец данных

    if (cw >= 1 && cw <= 128) {
      let value = cw;
      if (upperShift) {
        value += 128;
        upperShift = false;
      }
      st.out += String.fromCharCode(value - 1);
      continue;
    }

    if (cw >= 130 && cw <= 229) {
      // Цифровая пара: 130 + 00..99 (ISO/IEC 16022, п. 5.2.3).
      const pair = cw - 130;
      st.out += String.fromCharCode(48 + Math.floor(pair / 10)) + String.fromCharCode(48 + (pair % 10));
      continue;
    }

    switch (cw) {
      case FNC1:
        // FNC1 в первой позиции — признак режима GS1, а не разделитель.
        if (st.pos === 1 && st.out === '') st.gs1 = true;
        else st.out += '\x1d';
        break;
      case 233:
      case 234:
        break; // Structured Append
      case UPPER_SHIFT:
        upperShift = true;
        break;
      case 236:
      case 237:
        break; // Macro 05 / 06
      case ECI: {
        // 1..6 байт: номер кодировки. Саму кодировку не разбираем.
        if (st.pos >= words.length) return null;
        const first = words[st.pos];
        st.pos += 1;
        const count = first <= 98 ? first - 1 : first - 140;
        if (count < 1 || count > 6) return null;
        st.pos += count;
        break;
      }
      case 230:
        return decodeC40Like(st, words, false);
      case 239:
        return decodeC40Like(st, words, true);
      case 238:
        return null; // X12 не поддержан
      case 240:
        return null; // EDIFACT не поддержан
      case 231:
        return decodeBase256(st, words);
      case 254:
        break; // Unlatch / зарезервировано
      default:
        return null;
    }
  }
  return null;
}

/** C40 / Text: три кодовых слова -> три значения по 6 бит. */
function decodeC40Like(st: State, words: number[], textMode: boolean): number | null {
  const shift3 = textMode ? SHIFT3_TEXT : SHIFT3_C40;
  let pendingShift = 0;

  const readValue = (value: number): void => {
    if (pendingShift === 1) {
      pendingShift = 0;
      st.out += String.fromCharCode(value); // shift 1: управляющий символ
      return;
    }
    if (pendingShift === 2) {
      pendingShift = 0;
      if (value <= SHIFT2.length - 1) st.out += SHIFT2[value];
      else if (value === 27) st.out += '\x1d'; // FNC1
      else return;
      return;
    }
    if (pendingShift === 3) {
      pendingShift = 0;
      st.out += shift3[value] ?? '';
      return;
    }

    if (value === 0) pendingShift = 1;
    else if (value === 1) pendingShift = 2;
    else if (value === 2) pendingShift = 3;
    else if (value === 3) st.out += ' ';
    else if (value <= 13) st.out += String.fromCharCode(48 + value - 4);
    else if (value <= 39) st.out += String.fromCharCode((textMode ? 97 : 65) + value - 14);
    else return; // 40..63 не поддержаны
  };

  let bits = 0;
  let count = 0;
  while (st.pos < words.length) {
    const cw = words[st.pos];
    st.pos += 1;
    if (cw === 254) return 0; // unlatch -> обратно в ASCII
    bits = (bits << 8) | cw;
    count += 1;
    if (count === 3) {
      for (let i = 0; i < 3; i += 1) readValue((bits >> (12 - 6 * i)) & 0x3f);
      bits = 0;
      count = 0;
    }
  }
  return null;
}

/** Base 256: длина и данные со снятием псевдослучайного сдвига. */
function decodeBase256(st: State, words: number[]): number | null {
  if (st.pos >= words.length) return null;
  // Позиции как в кодировщике: latch = 1, длина = 2, данные = 3, 4, ...
  const position = st.pos + 1;
  const d1 = unrandomize255(words[st.pos], position);
  st.pos += 1;

  let count: number;
  if (d1 === 0) {
    count = words.length - st.pos;
  } else if (d1 < 250) {
    count = d1;
  } else {
    if (st.pos >= words.length) return null;
    const d2 = unrandomize255(words[st.pos], position + 1);
    st.pos += 1;
    count = 250 * (d1 - 249) + d2;
  }
  if (count < 0) return null;

  let text = '';
  for (let i = 0; i < count; i += 1) {
    if (st.pos >= words.length) return null;
    text += String.fromCharCode(unrandomize255(words[st.pos], position + 1 + i));
    st.pos += 1;
  }
  st.out += text;
  return 0;
}

/**
 * Разбирает кодовые слова данных в текст.
 * null — режим не поддержан или данные повреждены.
 */
export function decodeHighLevel(codewords: number[]): DecodedData | null {
  const st: State = { out: '', pos: 0, gs1: false };
  let mode: number | null = 0;

  while (mode !== null && st.pos < codewords.length) {
    if (mode === 0) mode = decodeAscii(st, codewords);
    else mode = decodeAscii(st, codewords); // C40/Base256 возвращают 0 -> дальше ASCII
  }

  if (!st.out) return null;
  return { text: st.out, gs1: st.gs1 };
}
