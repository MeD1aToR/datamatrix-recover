/**
 * Восстановление с подстановкой известного контекста.
 *
 * Известная часть кода (GTIN, серийный номер, ключ подписи) и детерминированное
 * заполнение символа подставляются как достоверные и защищаются от правок —
 * тогда всё усилие Reed-Solomon тратится на неизвестный крипто-хвост, а не на
 * известную часть.
 *
 * Порядок работы (по спецификации владельца):
 * 1. Собираем карту известных байт: префикс кода и заполнение символа.
 *    Префикс кодируется нашим же энкодером — ASCII или C40, как в самом коде.
 * 2. Перезаписываем известные байты и убираем их из множества стёртых слов.
 * 3. Смотрим, сколько осталось неизвестных слов:
 *    - не больше 42 — детерминированное восстановление, без перебора;
 *    - 42 + k — гибридный перебор: k байт подбирается по значению,
 *      остальные 42 стираются, Reed-Solomon проверяет результат.
 *
 * Что именно стирать, решает подозрительность слова:
 *  - слово, прочитанное как недопустимый для Base64, точно испорчено — стираем;
 *  - слово, чьи модули лежат в смазанном месте, — по вероятности;
 *  - слово с низкой уверенностью (модуль на границе) — по вероятности.
 *
 * Числа для символа 36x36: 86 кодовых слов данных и 42 контрольных, стереть
 * можно не больше 42 слов (иначе Reed-Solomon отказывается работать).
 */

import { padCodewords, wordModulesOf, type SymbolInfo } from './dm';
import { contentProblems } from './dmContent';
import { decodeHighLevel } from './dmDecode';
import { base64Codewords, layoutVariants, paddingScore } from './dmLayout';
import { localLevels } from './dmLocal';
import { moduleProbabilities, wordConfidences } from './dmSoft';
import { reedSolomonDecodeWithErasures } from './rs';
import { otsu } from './pixels';
import type { RecoveredCode, RecoveryHints } from './dmRecover';

/** Настройки восстановления с подстановкой контекста. */
export interface ContextOptions {
  /** Максимум стёртых слов (по умолчанию — число контрольных слов). */
  maxErasures?: number;
  /**
   * Сколько байт перебирать по значению, когда стёртых слов больше лимита ECC:
   * одно слово — 256 вариантов, два — уже 65536.
   */
  guessLimit?: number;
  /** Сколько вариантов раскладки содержимого перебирать. */
  layouts?: number;
  /** Сколько гипотез начала заполнения символа проверять. */
  pads?: number;
}

/** Что получилось. */
export interface ContextResult {
  code: RecoveredCode | null;
  problems: string[];
}

/**
 * Подозрительность слова: больше — вероятнее, что слово испорчено.
 *
 * Для слов подписи важна граница алфавита: подпись записана в Base64, и
 * слово, которого в Base64 быть не может, прочитано точно неверно.
 */
function suspicionOf(word: number, confidence: number, base64: Set<number>, damaged: boolean): number {
  if (!base64.has(word)) return 3;
  if (damaged) return 2;
  return 1 - confidence;
}

/**
 * Слова, чьи модули лежат в смазанном месте.
 *
 * Место считается смазанным, если локальный размах между бумагой и чернилами
 * заметно меньше общего: там модули сливаются, и слово почти наверняка
 * прочитано неверно — даже если выглядит уверенным.
 */
function damagedWords(
  values: Float64Array,
  size: number,
  si: SymbolInfo,
  confidences: { confidence: number }[],
): Set<number> {
  const { paper, ink } = localLevels(values, size);
  const spans: number[] = [];
  for (let i = 0; i < paper.length; i += 1) spans.push(paper[i] - ink[i]);
  const sorted = [...spans].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 1;
  const limit = Math.max(1, median * 0.55);

  const out = new Set<number>();
  for (let w = 0; w < confidences.length; w += 1) {
    const group = wordModules(si, w);
    if (!group) continue;
    for (const [row, col] of group) {
      if (spans[row * size + col] < limit) {
        out.add(w);
        break;
      }
    }
  }
  return out;
}

/** Модули кодового слова (кэш не нужен — вызывается редко). */
function wordModules(si: SymbolInfo, word: number): [number, number][] | null {
  const modules = wordModulesOf(si);
  return modules[word] ?? null;
}

/**
 * Восстановление с подстановкой известного контекста.
 *
 * Возвращает полный код, если он восстановился; иначе — частичный (известная
 * часть подтверждена) или ничего.
 */
export function recoverByContext(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
  values: Float64Array,
  options: ContextOptions = {},
): ContextResult {
  const {
    maxErasures = si.rsBlockError,
    guessLimit = 1,
    layouts = 4,
    pads = 4,
  } = options;
  const problems: string[] = [];
  /** Частичный результат: известная часть подтверждена, подпись — нет. */
  let partialFound: RecoveredCode | null = null;

  const probs = moduleProbabilities(values, size, otsu(values));
  const confidences = wordConfidences(si, probs, size);
  const base64 = base64Codewords();
  const damaged = damagedWords(values, size, si, confidences);

  for (const layout of layoutVariants(hints).slice(0, layouts)) {
    const knownCount = layout.words.length;
    // Известные слова: подставляются как достоверные и защищаются от правок.
    const patched = [...codewords];
    const protectedWords: number[] = [];
    /** Позиции неизвестных слов внутри известной части (ключ подписи). */
    const certain: number[] = [];
    for (let i = 0; i < knownCount; i += 1) {
      const word = layout.words[i];
      if (word === null) {
        certain.push(i);
        continue;
      }
      patched[i] = word;
      protectedWords.push(i);
    }

    // Гипотезы начала заполнения символа: заполнение детерминировано, и
    // настоящее начало выдаёт себя совпадением последовательности со
    // считанными словами.
    const starts = paddingStarts(codewords, si, knownCount).slice(0, pads);

    for (const start of starts) {
      // Заполнение символа детерминировано — подставляем и защищаем.
      const fill = padCodewords(new Array(start).fill(0), si.dataCapacity).slice(start);
      for (let i = 0; i < fill.length; i += 1) patched[start + i] = fill[i];
      for (let i = start; i < si.dataCapacity; i += 1) protectedWords.push(i);

      // Неизвестные слова: ключ подписи и сама подпись.
      const unknown: number[] = [...certain];
      for (let i = knownCount; i < start; i += 1) unknown.push(i);

      // Порядок стирания: сначала самые подозрительные.
      const ranked = unknown
        .map((index) => ({
          index,
          suspicion: suspicionOf(
            codewords[index],
            confidences[index]?.confidence ?? 0,
            base64,
            damaged.has(index),
          ),
        }))
        .sort((a, b) => b.suspicion - a.suspicion);
      const order = ranked.map((item) => item.index);
      // Заведомо испорченные слова (прочитанные не как Base64 или смазанные)
      // нужно стереть обязательно — с них и начинается перебор.
      const broken = ranked.filter((item) => item.suspicion >= 2).length;

      // Попытки: стираем подозрительные слова, пока хватает бюджета ECC.
      // Каждое следующее стирание исправляет одно лишнее испорченное слово,
      // поэтому перебор идёт снизу вверх: сначала — только заведомо испорченные.
      const limit = Math.min(maxErasures, si.rsBlockError);
      const attempts: number[][] = [];
      for (let count = broken; count <= Math.min(limit, order.length); count += 1) {
        attempts.push(order.slice(0, count));
      }

      for (const erased of attempts) {
        const fixed = reedSolomonDecodeWithErasures(patched, si, erased, protectedWords);
        if (!fixed) continue;
        const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
        if (!decoded) continue;
        const found = contentProblems(decoded.text, hints);
        if (found.length) {
          if (!partialFound) {
            partialFound = partial(decoded.text, hints, size, fixed.errors, decoded.gs1);
          }
          if (!problems.length) problems.push(...found);
          continue;
        }
        return {
          code: {
            text: decoded.text,
            gs1: decoded.gs1,
            errors: fixed.errors,
            size,
            mode: 'structure',
            confirmed: { gtin: !!hints.gtin, sn: !!hints.sn },
          },
          problems: [],
        };
      }

      // Стирать больше нельзя, а код не восстановился: пробуем угадать
      // значение пограничных слов — по 256 вариантов, Reed-Solomon
      // проверит, какое из них подходит.
      const extra = order.length - limit;
      if (guessLimit > 0 && extra > 0 && extra <= guessLimit) {
        const guessed = guessValues(
          patched,
          si,
          order.slice(limit, limit + extra),
          order.slice(0, limit),
          protectedWords,
          hints,
          size,
        );
        if (guessed) return { code: guessed, problems: [] };
      }
    }
  }

  return { code: partialFound, problems: partialFound ? [] : problems };
}

/**
 * Гипотезы начала заполнения символа — от лучшей к худшей.
 *
 * Начало заполнения известно точно лишь в пределах нескольких слов: полезная
 * нагрузка занимает 77..81 слово из 86. Но заполнение детерминировано, и
 * настоящее начало выдаёт себя совпадением последовательности со считанными
 * словами — остальные места совпадают случайно.
 */
export function paddingStarts(codewords: number[], si: SymbolInfo, knownCount: number): number[] {
  const out: number[] = [];
  for (let start = knownCount; start < si.dataCapacity; start += 1) {
    out.push(start);
  }
  return out.sort(
    (a, b) => paddingScore(codewords, si.dataCapacity, b) - paddingScore(codewords, si.dataCapacity, a),
  );
}

/**
 * Перебор значений пограничных слов: по 256 вариантов на слово.
 *
 * Reed-Solomon служит проверкой: из всех вариантов подходит только один —
 * тот, при котором код сходится. Дальше проверяется структура GS1.
 */
function guessValues(
  patched: number[],
  si: SymbolInfo,
  guessed: number[],
  erased: number[],
  protectedWords: number[],
  hints: RecoveryHints,
  size: number,
): RecoveredCode | null {
  if (guessed.length === 1) {
    const word = guessed[0];
    for (let value = 0; value < 256; value += 1) {
      const trial = [...patched];
      trial[word] = value;
      const found = tryDecode(trial, si, erased, protectedWords, hints, size);
      if (found) return found;
    }
    return null;
  }
  if (guessed.length === 2) {
    for (let a = 0; a < 256; a += 1) {
      for (let b = 0; b < 256; b += 1) {
        const trial = [...patched];
        trial[guessed[0]] = a;
        trial[guessed[1]] = b;
        const found = tryDecode(trial, si, erased, protectedWords, hints, size);
        if (found) return found;
      }
    }
  }
  return null;
}

/** Попытка декодирования с проверкой структуры GS1. */
function tryDecode(
  codewords: number[],
  si: SymbolInfo,
  erased: number[],
  protectedWords: number[],
  hints: RecoveryHints,
  size: number,
): RecoveredCode | null {
  const fixed = reedSolomonDecodeWithErasures(codewords, si, erased, protectedWords);
  if (!fixed) return null;
  const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
  if (!decoded) return null;
  if (contentProblems(decoded.text, hints).length) return null;
  return {
    text: decoded.text,
    gs1: decoded.gs1,
    errors: fixed.errors,
    size,
    mode: 'structure',
    confirmed: { gtin: !!hints.gtin, sn: !!hints.sn },
  };
}

/**
 * Частичный результат: известная часть подтверждена, подпись — нет.
 * Возвращаем только известную часть: мусорный хвост в коде не нужен.
 */
function partial(
  text: string,
  hints: RecoveryHints,
  size: number,
  errors: number,
  gs1: boolean,
): RecoveredCode | null {
  const gtin = hints.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints.sn?.trim() ?? '';
  let cut = 0;
  if (gtin.length >= 8) {
    const at = text.indexOf(gtin);
    if (at < 0) return null;
    cut = at + gtin.length;
  }
  if (sn.length >= 2) {
    const at = text.indexOf(sn);
    if (at < 0) return null;
    cut = Math.max(cut, at + sn.length);
  }
  if (!cut) return null;
  const known = text.slice(0, cut);
  return {
    text: known,
    gs1,
    errors,
    size,
    mode: 'structure',
    confirmed: { gtin: gtin.length >= 8 && known.includes(gtin), sn: sn.length >= 2 && known.includes(sn) },
    partial: true,
    note:
      'GTIN и серийный номер подтверждены, криптографическая подпись не восстановлена — ' +
      'снимок повреждён (залитая печать или блик).',
  };
}
