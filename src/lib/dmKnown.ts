/**
 * Известная часть кода: что ввёл пользователь и какие из этого кодовые слова.
 *
 * Здесь нет пикселей и сетки — только работа с подсказками: из введённого
 * GTIN, серийного номера и серии собираются варианты известной части кода,
 * по которым потом калибруется сетка символа.
 */

import {
  dataHeight,
  dataWidth,
  PAD,
  symbolPosition,
  visitMatrix,
  type SymbolInfo,
} from './dm';
import { encodeHighLevel } from './dmEncode';
import { encodeAscii } from './gs1';
import { containsSimilar, snCandidates } from './ocrSimilar';
import type { RecoveryHints } from './dmTypes';

/** Слова ASCII-режима для цифр: пары 130+nn, непарный хвост — одиночный символ. */
export function digitWords(digits: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i + 1 < digits.length) {
    out.push(130 + Number(digits.slice(i, i + 2)));
    i += 2;
  }
  if (i < digits.length) out.push(digits.charCodeAt(i) - 0x1f);
  return out;
}

/**
 * Варианты кодовых слов для введённого GTIN: сам GTIN, GTIN с парой «01»
 * (AI 01), с FNC1 в начале или без него.
 */
export function gtinVariants(gtin: string): number[][] {
  const digits = gtin.replace(/\D/g, '');
  if (digits.length < 8) return [];
  const body = digitWords(digits);
  const withAi = [131, ...body];
  return [body, withAi, [232, ...body], [232, ...withAi]];
}

/**
 * Проверяет, что введённые значения есть в восстановленном тексте.
 *
 * GTIN подтверждается точно: он состоит из цифр, и в коде он один.
 *
 * Серийный номер подтверждается мягко: в нём встречаются символы, которые
 * одинаково выглядят («l» и «1», «O» и «0»), и такая ошибка не видна глазом.
 * Если найденный в коде номер отличается от введённого только похожими
 * символами — это тот же номер, просто с опечаткой.
 */
export function checkHints(
  text: string,
  hints?: RecoveryHints,
): { gtin: boolean; sn: boolean; snExact?: boolean } {
  const gtin = hints?.gtin ? hints.gtin.replace(/\D/g, '') : '';
  const sn = hints?.sn?.trim() ?? '';
  const exact = sn.length >= 2 ? text.includes(sn) : false;
  const soft = sn.length >= 2 && !exact ? containsSimilar(text, sn) : false;
  return {
    gtin: gtin.length >= 8 ? text.includes(gtin) : false,
    sn: exact || soft,
    snExact: exact || sn.length < 2,
  };
}

/** AI с фиксированной длиной значения: после них разделитель GS не нужен. */
const FIXED_LENGTH_AI = new Set(['00', '01', '02', '11', '13', '15', '17', '20', '30', '37']);

/** Вариант известной части кода: её текст и кодовые слова. */
export interface PrefixVariant {
  /** Текст известной части — как он записан в коде. */
  text: string;
  /** Кодовые слова известной части. */
  codewords: number[];
}

/** Перестановки полей — порядок дополнительных полей в коде неизвестен. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

/**
 * Варианты кодовых слов известной части кода (по полям этикетки).
 * Различаются составом и порядком дополнительных полей.
 * Разделитель GS ставится после полей переменной длины — как в кодах «Честного знака».
 *
 * `typos` — подставлять ли варианты серийного номера с заменой на похожий
 * символ. Основной заход идёт без них: если номер введён верно, никакой
 * перебор не нужен, а лишние варианты стоят времени. Варианты с опечатками
 * проверяются вторым заходом — когда основной не сошёлся.
 */
export function prefixVariants(hints: RecoveryHints, typos = false): PrefixVariant[] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints.sn?.trim() ?? '';
  if (gtin.length < 8) return [];

  const optional: { ai: string; value: string }[] = [];
  if (hints.series?.trim()) optional.push({ ai: '10', value: hints.series.trim() });
  // Даты с этикетки в код не подставляются: в коде их может не быть, а день
  // на этикетке всё равно неизвестен. Даты — только сверка (см. gs1Check).

  const variants: PrefixVariant[] = [];
  const seen = new Set<string>();
  /**
   * Наборы известной части.
   *
   * Серийный номер пробуется и как введён, и с заменой на похожий символ:
   * опечатка в «l» вместо «1» иначе не даст приложению восстановить код.
   */
  const snList = sn.length < 2 ? [''] : typos ? snCandidates(sn, 8).slice(1) : [sn];
  for (const snValue of snList) {
    const required: { ai: string; value: string }[] = [{ ai: '01', value: gtin }];
    if (snValue) required.push({ ai: '21', value: snValue });
    // Подмножества дополнительных полей: не все поля есть в каждом коде.
    for (let mask = 0; mask < 1 << optional.length; mask += 1) {
      const chosen = optional.filter((_, i) => mask & (1 << i));
      for (const order of permutations(chosen)) {
        const list = [...required, ...order];
        let text = '';
        let previousVariable = false;
        for (const part of list) {
          if (previousVariable) text += '\x1d';
          text += part.ai + part.value;
          previousVariable = !FIXED_LENGTH_AI.has(part.ai);
        }
        if (seen.has(text)) continue;
        seen.add(text);
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
        const encoded = encodeHighLevel(bytes, { gs1: true, mode: 'ascii', separator: 'gs' });
        variants.push({ text, codewords: encoded.codewords });
      }
    }
  }
  // Сначала варианты с большим числом полей: чем длиннее известная часть,
  // тем короче неизвестный хвост — тем меньше слов нужно стереть.
  variants.sort((a, b) => b.codewords.length - a.codewords.length);
  return variants;
}

/** Слово заполнения randomize253 по ISO 16022 (позиция — с единицы). */
function randomize253Word(index: number): number {
  const pseudoRandom = ((149 * (index + 1)) % 253) + 1;
  const temp = PAD + pseudoRandom;
  return temp <= 254 ? temp : temp - 254;
}

/**
 * Где начинается заполнение символа: ищем PAD (129) и следующие за ним слова
 * randomize253. Самое длинное совпадение — вероятное начало заполнения.
 */
export function findPaddingStart(codewords: number[], from: number, capacity: number): number {
  let best = -1;
  let bestRun = 0;
  for (let i = from; i < capacity; i += 1) {
    if (codewords[i] !== PAD) continue;
    let run = 1;
    while (i + run < capacity && codewords[i + run] === randomize253Word(i + run)) run += 1;
    if (run > bestRun) {
      bestRun = run;
      best = i;
    }
  }
  return bestRun >= 2 ? best : -1;
}

/** Где в принятом потоке начинается известная часть и насколько она совпала. */
export function matchPrefix(
  codewords: number[],
  prefix: number[],
): { position: number; ratio: number } {
  let best = { position: 0, ratio: 0 };
  for (let p = 0; p + prefix.length <= codewords.length; p += 1) {
    let same = 0;
    for (let i = 0; i < prefix.length; i += 1) {
      if (codewords[p + i] === prefix[i]) same += 1;
    }
    const ratio = same / prefix.length;
    if (ratio > best.ratio) best = { position: p, ratio };
  }
  return best;
}

/**
 * Кодовые слова известной части кода — по ним калибруется сетка.
 * Варианты отличаются составом и порядком полей: код на фото может
 * содержать (10) до или после (21).
 */
export function knownPrefixVariants(hints: RecoveryHints): number[][] {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  if (gtin.length < 8) return [];
  const sn = hints.sn?.trim() ?? '';
  const series = hints.series?.trim() ?? '';
  // Серийный номер с опечаткой в похожем символе («l» вместо «1») не
  // совпадёт с кодом буква в букву, а сетка по нему не откалибруется. Поэтому
  // берём и такие варианты — их немного, а выигрыш в случае опечатки
  // большой.
  const snList = sn.length >= 2 ? snCandidates(sn, 4) : [''];
  const texts: string[] = [`01${gtin}`];
  for (const variant of snList) texts.push(`01${gtin}21${variant}`);
  if (series) texts.push(`01${gtin}10${series}`);
  if (series) {
    for (const variant of snList) texts.push(`01${gtin}10${series}21${variant}`);
  }
  const out: number[][] = [];
  for (const text of texts) {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    out.push(encodeAscii(bytes, { fnc1First: true }));
  }
  return out;
}

/** Позиции модулей первых слов кода в области данных. */
export function prefixProbes(si: SymbolInfo, count: number): [number, number][][] {
  const groups = visitMatrix(dataHeight(si), dataWidth(si));
  return groups
    .slice(0, count)
    .map((group) => group.map(([r, c]) => symbolPosition(si, r, c)));
}
