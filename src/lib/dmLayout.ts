/**
 * Раскладка содержимого кода маркировки.
 *
 * Длины сегментов известны заранее: FNC1, «01»+GTIN, «21»+серийный номер,
 * «10»+серия, «91»+ключ подписи, «92»/«93»+подпись и заполнение символа.
 * Поэтому границы зоны подписи и положение заполнения вычисляются точно,
 * а не подбираются перебором по содержимому.
 *
 * Заполнение символа детерминировано (ISO/IEC 16022: PAD + псевдослучайная
 * последовательность 253) — значит, слова заполнения известны наверняка и
 * не тратят ресурс коррекции Reed-Solomon.
 */

import { PAD, padCodewords } from './dm';
import { encodeAscii } from './gs1';

/** AI, под которым лежит криптографическая подпись. */
export type SignatureAi = '92' | '93';

/** Подсказки, нужные для построения раскладки. */
export interface LayoutHints {
  /** GTIN: 13 или 14 цифр. */
  gtin?: string;
  /** Серийный номер. */
  sn?: string;
  /** Серия (номер партии). */
  series?: string;
}

/** Раскладка содержимого кода. */
export interface Layout {
  /** Кодовые слова до начала подписи: значение известно либо null (ключ подписи). */
  words: (number | null)[];
  /** AI, под которым лежит подпись. */
  ai: SignatureAi;
  /** Описание раскладки — для отчёта о неудаче. */
  label: string;
}

/** Кодовое слово FNC1 — признак режима GS1 в первой позиции. */
const FNC1 = 232;

/** Разделитель групп (GS). */
const GS_WORD = 30;

/** Сколько слов может занимать ключ подписи AI (91): 2, 3 или 4. */
const KEY_WORD_COUNTS = [3, 2, 4];

/** Алфавит Base64 — им записана криптографическая подпись. */
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Кодовые слова ASCII-текста: пара цифр -> одно слово, остальное -> по символу. */
export function asciiWords(text: string): number[] {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return encodeAscii(bytes, { fnc1First: false });
}

/**
 * Варианты раскладки содержимого.
 *
 * Порядок — от самого вероятного к самому редкому: сначала ключ подписи (91)
 * и подпись в теге 92 (как в кодах «Честного знака»), затем варианты без
 * ключа и с тегом 93 (так кодируют лекарственные препараты). Поле (10)
 * с серией партии добавляется последним: в коде его может не быть.
 */
export function layoutVariants(hints: LayoutHints): Layout[] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  if (gtin.length < 8) return [];
  const sn = hints.sn?.trim() ?? '';
  const series = hints.series?.trim() ?? '';

  const head: number[] = [FNC1, ...asciiWords(`01${gtin}`)];
  const out: Layout[] = [];

  for (const withBatch of [false, true]) {
    if (withBatch && series.length < 2) continue;
    for (const withSeparator of [true, false]) {
      // Разделитель ставится после поля переменной длины, перед следующей
      // группой. Но в части кодов его нет — поэтому перебираем оба варианта.
      const gs = withSeparator ? [GS_WORD] : [];
      const serial: number[] = sn.length >= 2 ? [...asciiWords(`21${sn}`), ...gs] : [];
      const batch: number[] = withBatch ? [...asciiWords(`10${series}`), ...gs] : [];
      for (const ai of ['92', '93'] as SignatureAi[]) {
        for (const keyWords of [...KEY_WORD_COUNTS, 0]) {
          const key: (number | null)[] = [];
          if (keyWords) {
            key.push(...asciiWords('91'), ...new Array<number | null>(keyWords).fill(null), ...gs);
          }
          out.push({
            words: [...head, ...serial, ...batch, ...key, ...asciiWords(ai)],
            ai,
            label:
              `${withBatch ? 'с серией (10), ' : ''}${withSeparator ? '' : 'без разделителя, '}` +
              (keyWords
                ? `ключ подписи (91) из ${keyWords} слов, подпись в теге (${ai})`
                : `подпись в теге (${ai}) без ключа подписи`),
          });
        }
      }
    }
  }
  return out;
}

/** Допустимые кодовые слова символа Base64 в ASCII-режиме. */
export function base64Codewords(): Set<number> {
  const out = new Set<number>();
  for (const ch of BASE64_CHARS) out.add(ch.charCodeAt(0) + 1);
  // Пара цифр тоже допустима: обе цифры есть в алфавите Base64.
  for (let value = 0; value < 100; value += 1) out.add(130 + value);
  return out;
}

/**
 * Кодовое слово заполнения символа на позиции `index` (0-based).
 *
 * ISO 16022: первое свободное слово — PAD (129), дальше псевдослучайная
 * последовательность 253. Значение зависит от позиции, поэтому заполнение
 * известно заранее — до того, как символ прочитан.
 */
export function paddingWord(index: number): number {
  const pseudoRandom = ((149 * (index + 1)) % 253) + 1;
  const temp = PAD + pseudoRandom;
  return temp <= 254 ? temp : temp - 254;
}

/**
 * Сходится ли заполнение символа с ISO 16022.
 *
 * Заполнение детерминировано: сразу после содержимого идёт PAD, дальше
 * псевдослучайная последовательность. Настоящий код проверяется этим точно,
 * а мусорное решение — нет: Reed-Solomon «чинит» размытый символ до
 * правдоподобного текста, но текст занимает меньше места, чем символ, и
 * вместо заполнения там оказываются случайные числа.
 *
 * Отсюда же видна длина крипто-хвоста: он обязан дотягивать содержимое до
 * начала заполнения, иначе символ меньше нужного.
 *
 * `words` — сколько кодовых слов заняло содержимое.
 */
export function paddingFits(data: number[], words: number, capacity: number): boolean {
  if (words < 0 || words > capacity) return false;
  // Содержимое заняло символ целиком — заполнять нечего.
  if (words === capacity) return true;
  if (data[words] !== PAD) return false;
  for (let i = words + 1; i < capacity; i += 1) {
    if (data[i] !== paddingWord(i)) return false;
  }
  return true;
}

/**
 * Кандидат на начало заполнения символа. */
export interface PaddingCandidate {
  /** Индекс первого слова заполнения. */
  start: number;
  /** Сколько слов заполнения совпало со считанными. */
  matches: number;
}

/**
 * Сколько слов заполнения совпало со считанными.
 *
 * Заполнение детерминировано, поэтому настоящее начало выдаёт себя
 * совпадением последовательности со считанными словами; остальные места
 * совпадают случайно (вероятность ~1/256 на слово).
 */
export function paddingScore(codewords: number[], capacity: number, start: number): number {
  const expected = padCodewords(new Array(start).fill(0), capacity).slice(start);
  let matches = 0;
  for (let i = 0; i < expected.length; i += 1) {
    if (codewords[start + i] === expected[i]) matches += 1;
  }
  return matches;
}

/**
 * Сходится ли заполнение символа: PAD в начале заполнения и дальше
 * псевдослучайная последовательность 253.
 *
 * Заполнение детерминировано, поэтому у верного решения оно совпадает
 * слово в слово. Это независимая от содержимого проверка: мусорное
 * решение, похожее на правдоподобный код, её не проходит.
 */
export function paddingConsistent(codewords: number[], capacity: number): boolean {
  const expected = padCodewords([], capacity);
  for (let start = capacity - 1; start >= 0; start -= 1) {
    if (codewords[start] !== PAD) continue;
    let ok = true;
    for (let i = start + 1; i < capacity; i += 1) {
      if (codewords[i] !== expected[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Сколько слов может занимать подпись из `chars` символов Base64.
 *
 * Слово держит одну букву или пару цифр, поэтому символов не меньше, чем слов,
 * и не больше, чем вдвое. Пары цифр в Base64 встречаются редко, поэтому
 * берём верхнюю часть диапазона.
 */
export function tailWordCounts(chars: number): number[] {
  const min = Math.ceil(chars * 0.85);
  const out: number[] = [];
  for (let words = min; words <= chars; words += 1) out.push(words);
  return out;
}
