/**
 * Восстановление кода по двум кадрам одного символа.
 *
 * Зачем два кадра. На сильно размытом снимке портится не только содержимое,
 * но и зона контрольных слов: именно там ошибок больше всего, а проверить
 * содержимое без исправных контрольных слов нечем — Reed-Solomon не может
 * ни подтвердить хвост, ни достроить его.
 *
 * Поэтому берутся два кадра одного символа: снимок и его реставрация
 * (апскейл, восстановление с ИИ, другая бинаризация). В зоне контрольных
 * слов они расходятся там, где кадр повреждён; дальше перебираются варианты
 * этих расхождений, и решение принимает Reed-Solomon: он и есть проверка.
 *
 * Порядок работы:
 * 1. Каждый кадр пробуется прочитать сам по себе. Если кадр читается целиком,
 *    перебор не нужен — это и есть ответ (частый случай: реставрация читается,
 *    а снимок повреждён).
 * 2. Иначе сравниваются кадры: какой читается увереннее, из него берутся
 *    данные. Сравнение идёт на одном и том же диапазоне слов, иначе повреждённый
 *    снимок выигрывает за счёт более длинного «хвоста».
 * 3. Пробуются четыре базовые комбинации: данные из одного кадра, контрольные
 *    слова — из другого (или из того же). Часто достаточно одной из них.
 * 4. Если контрольные слова кадров расходятся — перебираются варианты
 *    расхождений, каждый проверяется Reed-Solomon и разбором содержимого.
 *
 * Проверка решения строгая: содержимое должно разобраться, в нём должны
 * быть GTIN и серийный номер (если введены) и криптографическая подпись.
 */

import { bySize, padCodewords, type SymbolInfo } from './dm';
import { contentProblems } from './dmContent';
import { decodeHighLevel } from './dmDecode';
import { knownPrefixVariants, type RecoveredCode, type RecoveryHints } from './dmRecover';
import { base64Codewords } from './dmLayout';
import { containsSimilar } from './ocrSimilar';
import { hasSignature } from './gs1Check';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';

/** Кадр, прочитанный в кодовые слова. */
export interface PairReading {
  /** Название кадра — для отчёта. */
  label: string;
  /** Размер символа в модулях. */
  size: number;
  /** Кодовые слова символа: данные и контрольные (128 слов для 36x36). */
  words: number[];
}

/** Настройки восстановления по паре. */
export interface PairOptions {
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Максимум расхождений в зоне контрольных слов, при котором перебор идёт. */
  maxSpots?: number;
  /** Ограничение по времени, мс. */
  timeLimitMs?: number;
  /** Отмена поиска. */
  isCancelled?: () => boolean;
  /** Прогресс перебора: сделано и всего комбинаций. */
  onProgress?: (done: number, total: number) => void;
}

/** Итог восстановления по паре кадров. */
export interface PairResult {
  /** Восстановленный код; null — восстановить не удалось. */
  code: RecoveredCode | null;
  /** Почему не удалось (пусто — удалось). */
  problems: string[];
  /** Сколько слов восстановленного кода совпало с кадром-источником. */
  agreement?: { words: number; total: number };
}

/**
 * Где в коде начинается заполнение, и насколько длинным оно оказалось.
 *
 * Заполнение детерминировано: первое слово — PAD (129), дальше randomize253.
 * Начало ищется по самой длинной совпадающей с заполнением отрезке: длина
 * сообщения отсюда известна, и значит известно, где кончается содержимое.
 *
 * Длина совпадения — признак надёжности кадра: заполнение либо читается, либо
 * нет. На размытом снимке его обычно нет вовсе.
 */
export function paddingInfo(words: number[], capacity: number): { start: number; run: number } {
  let best = capacity;
  let bestRun = 0;
  for (let start = 0; start <= capacity; start += 1) {
    const filler = padCodewords(new Array(start).fill(0), capacity);
    let run = 0;
    while (start + run < capacity && words[start + run] === filler[start + run]) run += 1;
    if (run > bestRun) {
      bestRun = run;
      best = start;
    }
  }
  return { start: best, run: bestRun };
}

/** Где в коде начинается заполнение. */
export function paddingStart(words: number[], capacity: number): number {
  return paddingInfo(words, capacity).start;
}

/** Сколько слов хвоста выглядят как Base64: по этому судим об уверенности кадра. */
function tailConfidence(words: number[], from: number, to: number): number {
  const base64 = base64Codewords();
  let valid = 0;
  for (let w = from; w < to; w += 1) if (base64.has(words[w])) valid += 1;
  return valid;
}

/**
 * Данные кадра: известная часть и заполнение подставляются как достоверные.
 *
 * Заполнение подставляется только если оно действительно читается (run > 0):
 * иначе можно затереть настоящие слова сообщения мусором.
 */
function buildData(
  words: number[],
  head: number[],
  capacity: number,
): { data: number[]; message: number } {
  const info = paddingInfo(words, capacity);
  const data = [...words.slice(0, capacity)];
  for (let w = 0; w < head.length && w < capacity; w += 1) data[w] = head[w];
  if (info.run > 0) {
    const filler = padCodewords(new Array(info.start).fill(0), capacity);
    for (let w = info.start; w < capacity; w += 1) data[w] = filler[w];
  }
  return { data, message: info.start };
}

/**
 * Читает код из кодовых слов: Reed-Solomon, разбор содержимого, проверка.
 *
 * null — код не читается: либо Reed-Solomon не сошёлся, либо содержимое не
 * разбирается, либо в нём нет подписи (без (92)/(93) код маркировки бесполезен).
 */
function decodeWords(
  words: number[],
  si: SymbolInfo,
  capacity: number,
  hints?: RecoveryHints,
): { text: string; gs1: boolean; errors: number } | null {
  const fixed = reedSolomonDecode([...words], si);
  if (!fixed) return null;
  const decoded = decodeHighLevel(fixed.codewords.slice(0, capacity));
  if (!decoded) return null;
  if (contentProblems(decoded.text, hints, si.dataCapacity).length) return null;
  if (!hasSignature(decoded.text)) return null;
  return { text: decoded.text, gs1: decoded.gs1, errors: fixed.errors };
}

/**
 * Стирает спорные слова и достраивает код по контрольным словам.
 *
 * Reed-Solomon умеет восстанавливать не только ошибки, но и стирания: слово,
 * значение которого неизвестно, можно стереть — и оно будет вычислено по
 * контрольным словам. Стираний допускается до 42 (столько контрольных слов).
 *
 * Это сильнее перебора: перебор угадывает верное значение из двух вариантов,
 * а стирание не гадает вовсе — оно доверяет контрольным словам. Именно это
 * нужно там, где кадры расходятся и в данных, и в контрольных словах: таких
 * расхождений может быть больше, чем Reed-Solomon исправляет как ошибки.
 *
 * Слова известной части (GTIN, серийный номер) стирать нельзя: их значение
 * достоверно, и если кадр их исказил, стирание потеряет верное значение.
 */
function repairByErasure(
  words: number[],
  erased: number[],
  si: SymbolInfo,
  capacity: number,
  hints?: RecoveryHints,
): { text: string; gs1: boolean; errors: number } | null {
  if (!erased.length || erased.length > si.errorCodewords) return null;
  const fixed = reedSolomonDecodeWithErasures(words, si, erased);
  if (!fixed) return null;
  const decoded = decodeHighLevel(fixed.codewords.slice(0, capacity));
  if (!decoded) return null;
  if (contentProblems(decoded.text, hints, si.dataCapacity).length) return null;
  if (!hasSignature(decoded.text)) return null;
  return { text: decoded.text, gs1: decoded.gs1, errors: fixed.errors };
}

/** Доверие к кадру: заполнение читается и хвост выглядит как Base64. */
interface Trust {
  /** Начало заполнения и длина совпадения с заполнением. */
  start: number;
  run: number;
  /** Доля base64-подобных слов в хвосте, 0..1. */
  share: number;
}

/**
 * Какому кадру верить.
 *
 * Сравнивать кадры надо на одном и том же диапазоне: у повреждённого снимка
 * заполнение обычно не читается, и его «хвост» оказывается длиннее, чем у
 * реставрации. Сравнение абсолютных чисел на разных длинах выбирало
 * испорченный кадр — и Reed-Solomon потом не мог починить данные.
 *
 * Первый признак — читается ли заполнение: оно детерминировано, и если оно
 * читается, кадру можно верить. Второй — доля base64-подобных слов в хвосте.
 */
function trustOf(words: number[], from: number, to: number): Trust {
  const info = paddingInfo(words, to);
  const share = to > from ? tailConfidence(words, from, to) / (to - from) : 0;
  return { start: info.start, run: info.run, share };
}

/** Итог восстановления по паре кадров. */
export interface PairChoice {
  primary: PairReading;
  other: PairReading;
  /** Доверие к кадрам — для отчёта. */
  trust: { first: Trust; second: Trust };
}

function choosePrimary(first: PairReading, second: PairReading, headLen: number, capacity: number): PairChoice {
  const infoA = paddingInfo(first.words, capacity);
  const infoB = paddingInfo(second.words, capacity);
  const to = Math.min(infoA.start, infoB.start);
  const from = Math.min(headLen, to);
  const trustFirst = trustOf(first.words, from, to);
  const trustSecond = trustOf(second.words, from, to);
  const scoreFirst = (trustFirst.run > 0 ? 1 : 0) + trustFirst.share;
  const scoreSecond = (trustSecond.run > 0 ? 1 : 0) + trustSecond.share;
  return {
    primary: scoreSecond > scoreFirst ? second : first,
    other: scoreSecond > scoreFirst ? first : second,
    trust: { first: trustFirst, second: trustSecond },
  };
}

/**
 * Восстановление кода по двум кадрам одного символа.
 */
export function recoverFromPair(
  readings: PairReading[],
  options: PairOptions = {},
): PairResult {
  const { hints, maxSpots = 18, timeLimitMs = 60_000, isCancelled, onProgress } = options;
  if (readings.length < 2) {
    return { code: null, problems: ['Нужны два кадра одного символа.'] };
  }
  const [first, second] = readings;
  if (first.size !== second.size) {
    return { code: null, problems: ['Кадры показывают символы разного размера.'] };
  }
  const si = bySize(first.size);
  const capacity = si.dataCapacity;
  if (first.words.length !== capacity + si.errorCodewords) {
    return { code: null, problems: ['Кадр прочитан не полностью: нет зоны контрольных слов.'] };
  }

  // Известная часть — по этикетке, если введена.
  const head = hints?.gtin
    ? [...knownPrefixVariants(hints)].sort((a, b) => b.length - a.length)[0]
    : [];

  /** Ответ из разобранного кода. */
  const answer = (
    found: { text: string; gs1: boolean; errors: number },
    source: PairReading,
    words: number[],
  ): PairResult => {
    let same = 0;
    for (let w = 0; w < capacity; w += 1) if (words[w] === source.words[w]) same += 1;
    return {
      code: {
        text: found.text,
        gs1: found.gs1,
        errors: found.errors,
        size: source.size,
        mode: 'pair',
        confirmed: {
          gtin: hints?.gtin ? found.text.includes(hints.gtin.replace(/\D/g, '')) : false,
          sn: hints?.sn ? containsSimilar(found.text, hints.sn.trim()) : false,
          snExact: hints?.sn ? found.text.includes(hints.sn.trim()) : true,
        },
      },
      problems: [],
      agreement: { words: same, total: capacity },
    };
  };

  // 1. Кадр, который читается сам по себе, — ответ: перебор не нужен.
  //    Частый случай: реставрация читается целиком, а снимок повреждён.
  for (const reading of readings) {
    const plain = decodeWords(reading.words, si, capacity, hints);
    if (plain) return answer(plain, reading, reading.words);
    const withHead = buildData(reading.words, head, capacity);
    const patched = decodeWords(
      [...withHead.data, ...reading.words.slice(capacity)],
      si,
      capacity,
      hints,
    );
    if (patched) return answer(patched, reading, reading.words);
  }

  // 2. Источник данных — тот кадр, которому больше верим.
  const choice = choosePrimary(first, second, head.length, capacity);
  const { primary, other } = choice;
  const dataA = buildData(first.words, head, capacity);
  const dataB = buildData(second.words, head, capacity);
  const dataPrimary = primary === first ? dataA.data : dataB.data;

  // 3. Базовые комбинации: данные из одного кадра, контрольные — из другого.
  const combos: { data: number[]; ecc: number[]; label: string }[] = [
    { data: dataA.data, ecc: first.words.slice(capacity), label: 'данные и контрольные — снимок' },
    { data: dataA.data, ecc: second.words.slice(capacity), label: 'данные — снимок, контрольные — второй кадр' },
    { data: dataB.data, ecc: first.words.slice(capacity), label: 'данные — второй кадр, контрольные — снимок' },
    { data: dataB.data, ecc: second.words.slice(capacity), label: 'данные и контрольные — второй кадр' },
  ];
  for (const combo of combos) {
    const found = decodeWords([...combo.data, ...combo.ecc], si, capacity, hints);
    if (found) return answer(found, primary, primary.words);
  }

  // 4. Спорные слова: там, где кадры расходятся, значение неизвестно —
  //    стираем их и достраиваем код по контрольным словам.
  const diffData: number[] = [];
  for (let w = 0; w < capacity; w += 1) {
    if (first.words[w] !== second.words[w]) diffData.push(w);
  }
  const diffEcc: number[] = [];
  for (let i = 0; i < si.errorCodewords; i += 1) {
    if (first.words[capacity + i] !== second.words[capacity + i]) diffEcc.push(capacity + i);
  }
  // Слова известной части не стираем: их значение достоверно, и стирание
  // потеряло бы верное значение из этикетки.
  const erasableData = diffData.filter((w) => w >= head.length);
  const baseWords = [...dataPrimary, ...primary.words.slice(capacity)];
  const otherWords = [
    ...(primary === first ? dataB.data : dataA.data),
    ...other.words.slice(capacity),
  ];
  const erasureVariants: { words: number[]; erased: number[] }[] = [
    { words: baseWords, erased: [...erasableData, ...diffEcc] },
    { words: baseWords, erased: erasableData },
    { words: baseWords, erased: diffEcc },
    { words: otherWords, erased: [...erasableData, ...diffEcc] },
    { words: otherWords, erased: erasableData },
    { words: otherWords, erased: diffEcc },
  ];
  for (const variant of erasureVariants) {
    const found = repairByErasure(variant.words, variant.erased, si, capacity, hints);
    if (found) return answer(found, primary, primary.words);
  }

  // 5. Зона контрольных слов: где кадры расходятся — там кадр повреждён.
  const eccPrimary = primary.words.slice(capacity);
  const eccOther = other.words.slice(capacity);
  const spots: number[] = [];
  for (let i = 0; i < eccPrimary.length; i += 1) {
    if (eccPrimary[i] !== eccOther[i]) spots.push(i);
  }
  const dataDiff = diffData.length;

  if (spots.length > maxSpots) {
    return {
      code: null,
      problems: [
        `Кадры расходятся в ${dataDiff} словах данных и ${spots.length} контрольных словах — ` +
          `перебор получился бы слишком большой (${2 ** spots.length} вариантов). ` +
          'Проверьте, что второй кадр снят с того же места и что углы символа указаны точно.',
      ],
    };
  }

  const total = 2 ** spots.length;
  const words = [...dataPrimary, ...eccPrimary];
  const startedAt = Date.now();
  let done = 0;
  onProgress?.(done, total);

  for (let mask = 0; mask < total; mask += 1) {
    if (isCancelled?.()) return { code: null, problems: ['Перебор прерван.'] };
    if (Date.now() - startedAt > timeLimitMs) {
      return { code: null, problems: ['Перебор не уложился в отведённое время.'] };
    }
    for (let bit = 0; bit < spots.length; bit += 1) {
      words[capacity + spots[bit]] =
        (mask & (1 << bit)) === 0 ? eccPrimary[spots[bit]] : eccOther[spots[bit]];
    }
    done += 1;
    const fixed = reedSolomonDecode(words, si);
    if (!fixed) {
      if (done % 256 === 0) onProgress?.(done, total);
      continue;
    }
    const decoded = decodeHighLevel(fixed.codewords.slice(0, capacity));
    if (!decoded) continue;
    if (contentProblems(decoded.text, hints, si.dataCapacity).length) continue;
    if (!hasSignature(decoded.text)) continue;
    return answer(
      { text: decoded.text, gs1: decoded.gs1, errors: fixed.errors },
      primary,
      primary.words,
    );
  }
  onProgress?.(done, total);
  return {
    code: null,
    problems: [
      `Перебор ${total} вариантов контрольных слов не дал решения: ` +
        `кадры расходятся в ${dataDiff} словах данных и ${spots.length} контрольных словах, ` +
        'а Reed-Solomon столько не исправляет.',
    ],
  };
}
