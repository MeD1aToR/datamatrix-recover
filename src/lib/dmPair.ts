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
 * Что делается:
 * 1. оба кадра читаются в кодовые слова (128 слов: 86 данных и 42 ECC);
 * 2. известная часть кода (GTIN и серийный номер) подставляется точно;
 * 3. хвост берётся из того кадра, где он читается увереннее (больше слов
 *    похоже на Base64);
 * 4. заполнение символа вычисляется точно — оно детерминировано;
 * 5. перебираются расхождения контрольных слов двух кадров, и каждый вариант
 *    проверяется Reed-Solomon и разбором содержимого.
 *
 * Проверка решения строгая: содержимое должно разобраться, в нём должны
 * быть GTIN и серийный номер (если введены) и криптографическая подпись.
 */

import { bySize, padCodewords } from './dm';
import { contentProblems } from './dmContent';
import { decodeHighLevel } from './dmDecode';
import { knownPrefixVariants, type RecoveredCode, type RecoveryHints } from './dmRecover';
import { base64Codewords } from './dmLayout';
import { reedSolomonDecode } from './rs';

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
 * Где в коде начинается заполнение символа.
 *
 * Заполнение детерминировано: первое слово — PAD (129), дальше randomize253.
 * Начало ищется по самой длинной совпадающей с заполнением отрезке: длина
 * сообщения отсюда известна, и значит известно, где кончается содержимое.
 */
export function paddingStart(words: number[], capacity: number): number {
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
  return best;
}

/** Сколько слов хвоста выглядят как Base64: по этому судим об уверенности кадра. */
function tailConfidence(words: number[], from: number, to: number): number {
  const base64 = base64Codewords();
  let valid = 0;
  for (let w = from; w < to; w += 1) if (base64.has(words[w])) valid += 1;
  return valid;
}

/**
 * Диапазон хвоста: слова между концом известной части и началом заполнения.
 *
 * Заполнение не годится для оценки уверенности: в нём Base64-подобных слов
 * нет по определению, и оба кадра дадут по нулю — а выбрать надо лучший.
 */
function tailRange(
  words: number[],
  capacity: number,
  headLen: number,
): { from: number; to: number; valid: number } {
  const to = paddingStart(words, capacity);
  const from = Math.min(headLen, to);
  const valid = tailConfidence(words, from, to);
  if (valid > 0) return { from, to, valid };
  // Подсказок нет или хвост пуст: оцениваем уверенность по всей зоне данных.
  const whole = tailConfidence(words, 0, to);
  return { from: 0, to, valid: whole };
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

  // Источник данных — тот, где хвост читается увереннее.
  const rangeA = tailRange(first.words, capacity, head.length);
  const rangeB = tailRange(second.words, capacity, head.length);
  const primary = rangeB.valid >= rangeA.valid ? second : first;
  const other = primary === first ? second : first;

  // Заполнение вычисляется точно: оно детерминировано и не зависит от данных.
  const message = paddingStart(primary.words, capacity);
  const filler = padCodewords(new Array(message).fill(0), capacity);

  const data = [...primary.words.slice(0, capacity)];
  for (let w = 0; w < head.length; w += 1) data[w] = head[w];
  for (let w = message; w < capacity; w += 1) data[w] = filler[w];

  // Зона контрольных слов: где кадры расходятся — там кадр повреждён.
  const eccPrimary = primary.words.slice(capacity);
  const eccOther = other.words.slice(capacity);
  const spots: number[] = [];
  for (let i = 0; i < eccPrimary.length; i += 1) {
    if (eccPrimary[i] !== eccOther[i]) spots.push(i);
  }
  if (spots.length > maxSpots) {
    return {
      code: null,
      problems: [
        `Кадры расходятся в ${spots.length} контрольных словах — перебор получился бы слишком большой. ` +
          'Проверьте, что второй кадр снят с того же места и что углы символа указаны точно.',
      ],
    };
  }

  const total = 2 ** spots.length;
  const words = [...data, ...eccPrimary];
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
    const fixedData = fixed.codewords.slice(0, capacity);
    const decoded = decodeHighLevel(fixedData);
    if (!decoded) continue;
    const found = contentProblems(decoded.text, hints);
    if (found.length) continue;
    // Согласие с кадром: сколько слов восстановленного кода совпало с тем,
    // что прочитано из кадра-источника.
    let same = 0;
    for (let w = 0; w < capacity; w += 1) {
      if (fixedData[w] === primary.words[w]) same += 1;
    }
    return {
      code: {
        text: decoded.text,
        gs1: decoded.gs1,
        errors: fixed.errors,
        size: primary.size,
        mode: 'pair',
        confirmed: {
          gtin: hints?.gtin ? decoded.text.includes(hints.gtin.replace(/\D/g, '')) : false,
          sn: hints?.sn ? decoded.text.includes(hints.sn.trim()) : false,
        },
      },
      problems: [],
      agreement: { words: same, total: capacity },
    };
  }
  onProgress?.(done, total);
  return {
    code: null,
    problems: [
      `Перебор ${total} вариантов контрольных слов не дал решения: ` +
        'код на кадре повреждён сильнее, чем позволяет Reed-Solomon.',
    ],
  };
}
