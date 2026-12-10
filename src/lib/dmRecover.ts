/**
 * Восстановление кода, который zxing-cpp прочитать не смог.
 *
 * zxing-cpp при ошибке контрольной суммы не отдаёт содержимое, но отдаёт
 * положение символа. По углам снимаем матрицу сами, исправляем ошибки
 * Reed-Solomon (rs.ts) и разбираем данные (dmDecode.ts).
 *
 * Здесь собраны сами способы восстановления и фасад: прежние имена
 * переэкспортируются, чтобы остальной проект не менял импорты.
 * Раскладка по ответственностям:
 *   dmTypes.ts — общий контракт (подсказки и результат),
 *   dmGrid.ts  — работа с сеткой символа,
 *   dmKnown.ts — известная часть кода.
 */

import {
  bySize,
  codewordsFromBitMatrix,
  padCodewords,
  wordModulesOf,
  type SymbolInfo,
} from './dm';
import { contentFailure, contentProblems, paddingProblem } from './dmContent';
import { recoverByContext } from './dmContext';
import { decodeHighLevel } from './dmDecode';
import { base64Codewords, layoutVariants, paddingConsistent, paddingScore, tailWordCounts } from './dmLayout';
import { otsu, type Frame, type SymbolCorners } from './pixels';
import { containsSimilar } from './ocrSimilar';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';
import { erasureOrder, moduleProbabilities, softDecode, wordConfidences } from './dmSoft';
import {
  checkHints,
  findPaddingStart,
  gtinVariants,
  matchPrefix,
  prefixVariants,
  type PrefixVariant,
} from './dmKnown';
import {
  collectCandidates,
  decodeMatrix,
  matrixFromValues,
  readMatrix,
  sampleGrid,
  windowRadius,
} from './dmGrid';
import type { RecoveryHints, RecoveredCode } from './dmTypes';

// Фасад: прежние публичные имена доступны отсюда, поэтому остальной проект
// не меняет импорты. Порядок — алфавитный, чтобы искать было проще.
export { calibrateByKnown } from './dmGrid';
export { calibratePhase } from './dmGrid';
export { collectCandidates } from './dmGrid';
export { decodeMatrix } from './dmGrid';
export { gridScore } from './dmGrid';
export { MAX_CANDIDATES } from './dmGrid';
export { matrixForValues } from './dmGrid';
export { matrixFromValues } from './dmGrid';
export { prefixMismatch } from './dmGrid';
export { readGrid } from './dmGrid';
export { readMatrix } from './dmGrid';
export { readingsForValues } from './dmGrid';
export { readableSizes } from './dmGrid';
export { sampleGrid } from './dmGrid';
export { spreadPerSize } from './dmGrid';
export { topPerSize } from './dmGrid';
export { windowRadius } from './dmGrid';
export type { GridCandidate } from './dmGrid';
export type { GridReading } from './dmGrid';
export type { RadiusReading } from './dmGrid';

export { digitWords } from './dmKnown';
export { knownPrefixVariants } from './dmKnown';
export { prefixProbes } from './dmKnown';

export type { Frame, Point, SymbolCorners } from './dmTypes';
export type { RecoveredCode, RecoveryHints } from './dmTypes';

export { wordModulesOf } from './dm';

/** Подробности по одному варианту сетки — для отладки. */
export interface ProbeResult {
  size: number;
  du: number;
  dv: number;
  /** Доля совпадения со структурой символа. */
  score: number;
  /** Сколько слов исправил Reed-Solomon (null — не справился). */
  errors: number | null;
  /** Текст, если разбор данных удался. */
  text: string | null;
}

/**
 * Отладочная проверка: что за варианты сетки находятся по углам и что с ними выходит.
 */
export function probeSymbol(frame: Frame, corners: SymbolCorners, limit = 8): ProbeResult[] {
  const out: ProbeResult[] = [];
  for (const candidate of collectCandidates(frame, corners).slice(0, limit)) {
    const matrix = readMatrix(frame, corners, candidate.size, candidate.du, candidate.dv);
    const decoded = decodeMatrix(matrix, candidate.size);
    out.push({
      size: candidate.size,
      du: candidate.du,
      dv: candidate.dv,
      score: candidate.score,
      errors: decoded ? decoded.errors : null,
      text: decoded ? decoded.text : null,
    });
  }
  return out;
}

/**
 * Частичное восстановление не выдаётся: без криптографической подписи
 * (92)/(93) содержимое бесполезно. Вместо кода возвращаем честное объяснение
 * (см. contentFailure в dmContent.ts).
 */

/**
 * Структурное восстановление: известная часть кода подставляется как достоверная,
 * неизвестный хвост (91)/(92) помечается стёртым, и Reed-Solomon вычисляет хвост
 * точно — без знания криптоалгоритма.
 *
 * Длина хвоста неизвестна, но заполнение после него детерминировано (PAD + randomize253),
 * поэтому длину можно перебрать: верная даёт согласованное решение ECC.
 */
function recoverByStructure(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  // Сначала серийный номер как введён: если он верный, никакой перебор не
  // нужен, и время не тратится впустую. Если не сошлось — проверяются
  // варианты с опечатками («l» вместо «1» и подобное): опечатка в номере не
  // должна оставлять код невосстановимым.
  for (const typos of [false, true]) {
    for (const variant of prefixVariants(hints, typos)) {
      const outcome = recoverByStructureVariant(variant, codewords, si, size, hints);
      if (outcome.code) return outcome;
      if (outcome.problems.length && !problems.length) problems.push(...outcome.problems);
    }
  }
  return { code: null, problems };
}

/**
 * Структурное восстановление по одному варианту известной части кода.
 *
 * Длина неизвестного хвоста перебирается, и для каждой длины Reed-Solomon
 * считает хвост заново — это самая дорогая часть восстановления, поэтому
 * вариантов известной части должно быть немного.
 */
function recoverByStructureVariant(
  variant: PrefixVariant,
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  const match = matchPrefix(codewords, variant.codewords);
  if (match.ratio < 0.4) return { code: null, problems };
  const start = match.position + variant.codewords.length;
  const known = variant.codewords.map((_, i) => match.position + i);
  const maxLength = Math.min(si.rsBlockError, si.dataCapacity - start);
  if (maxLength < 1) return { code: null, problems };

  // Длины хвоста: сначала самая вероятная (по началу заполнения), потом остальные.
  const lengths: number[] = [];
  const padding = findPaddingStart(codewords, start, si.dataCapacity);
  if (padding > start) lengths.push(padding - start);
  for (let length = 1; length <= maxLength; length += 1) {
    if (length === padding - start) continue;
    lengths.push(length);
  }

  for (const length of lengths) {
    if (length > maxLength) continue;
    const tailStart = start + length;

    const patched = [...codewords];
    for (let i = 0; i < variant.codewords.length; i += 1) {
      patched[match.position + i] = variant.codewords[i];
    }
    // Заполнение после хвоста: PAD в первой свободной позиции, дальше randomize253.
    const filler = padCodewords(new Array(tailStart).fill(0), si.dataCapacity);
    for (let i = tailStart; i < si.dataCapacity; i += 1) patched[i] = filler[i];

    const erased: number[] = [];
    for (let k = 0; k < length; k += 1) erased.push(start + k);

    // Защищаем от правок и известную часть, и заполнение: и то, и другое
    // известно точно, а иначе Reed-Solomon «поправит» их и текст станет мусорным.
    const protectedWords = [...known];
    for (let i = tailStart; i < si.dataCapacity; i += 1) protectedWords.push(i);

    const fixed = reedSolomonDecodeWithErasures(patched, si, erased, protectedWords);
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    if (!decoded) continue;
    // Известная часть должна стоять в тексте — иначе это не наш вариант.
    if (!containsSimilar(decoded.text, variant.text)) continue;
    const found = contentProblems(decoded.text, hints, si.dataCapacity);
    if (found.length) {
      // Подпись не восстановилась — код не выдаём, но продолжаем перебор:
      // на другой длине хвоста решение может сойтись полностью.
      if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
      continue;
    }
    return {
      code: {
        text: decoded.text,
        gs1: decoded.gs1,
        errors: fixed.errors,
        size,
        mode: 'structure',
        confirmed: checkHints(decoded.text, hints),
      },
      problems: [],
    };
  }
  return { code: null, problems };
}
/**
 * Восстановление по известной раскладке содержимого.
 *
 * Известные слова подставляются как достоверные и защищаются от правок,
 * слова подписи с нарушенным алфавитом Base64 стираются, заполнение
 * символа вычисляется точно. Reed-Solomon достраивает ключ подписи,
 * подпись и исправляет оставшиеся ошибки.
 */
function recoverByLayout(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints,
  values: Float64Array,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  // Порядок стирания — по мягкой уверенности слов: сначала те, где ошибка
  // вероятнее всего.
  const probs = moduleProbabilities(values, size, otsu(values));
  const ranking = erasureOrder(wordConfidences(si, probs, size));
  const base64 = base64Codewords();
  /** Подпись: 44 символа Base64 (32 байта) или 88 (64 байта). */
  const tailCounts = [...tailWordCounts(44), ...tailWordCounts(88)].sort((a, b) => b - a);
  /** Сколько слов подписи не похоже на Base64 — для честного отчёта. */
  let worstTail = 0;

  for (const layout of layoutVariants(hints)) {
    const knownCount = layout.words.length;
    const base = [...codewords];
    const knownPositions: number[] = [];
    for (let i = 0; i < layout.words.length; i += 1) {
      const word = layout.words[i];
      if (word === null) continue;
      base[i] = word;
      knownPositions.push(i);
    }

    // Начало заполнения выводится из известной длины подписи: длина сегмента
    // известна, поэтому вариантов немного, и отбирает их Reed-Solomon.
    const starts = tailCounts
      .map((count) => knownCount + count)
      .filter((start) => start <= si.dataCapacity)
      .sort(
        (a, b) =>
          paddingScore(codewords, si.dataCapacity, b) -
          paddingScore(codewords, si.dataCapacity, a),
      );

    for (const start of starts) {
      // Заполнение символа известно точно — подставляем и защищаем.
      const trial = [...base];
      const fill = padCodewords(new Array(start).fill(0), si.dataCapacity).slice(start);
      for (let i = 0; i < fill.length; i += 1) trial[start + i] = fill[i];
      const protectedWords = [...knownPositions];
      for (let i = start; i < si.dataCapacity; i += 1) protectedWords.push(i);

      // Стирания: ключ подписи (его значение неизвестно) и слова подписи,
      // не похожие на Base64 — по снимку они почти наверняка испорчены.
      const certain: number[] = [];
      for (let i = 0; i < knownCount; i += 1) {
        if (layout.words[i] === null) certain.push(i);
      }
      const tailWords: number[] = [];
      for (let i = knownCount; i < start; i += 1) tailWords.push(i);
      const junkTail = tailWords.filter((word) => !base64.has(trial[word]));
      const uncertain = ranking.filter(
        (word) =>
          !protectedWords.includes(word) &&
          !certain.includes(word) &&
          !junkTail.includes(word),
      );
      worstTail = Math.max(worstTail, junkTail.length);

      // Два способа стирания. Сначала точечный: стираем явно испорченные слова
      // и самые подозрительные по картинке — так подпись восстанавливается
      // целиком, когда контрольные слова целы. Сплошной (весь хвост) — запасной
      // вариант для сильно залитых снимков, где хвост не читается вовсе.
      const plans: number[][] = [];
      for (const extra of [0, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 36, 40]) {
        plans.push([...certain, ...junkTail, ...uncertain.slice(0, extra)]);
      }
      const wholeTail = [...certain];
      for (const word of tailWords) {
        if (wholeTail.length >= 41) break;
        wholeTail.push(word);
      }
      plans.push(wholeTail);

      for (const erased of plans) {
        if (erased.length > 41) continue;
        const fixed = reedSolomonDecodeWithErasures(trial, si, erased, protectedWords);
        if (!fixed) continue;
        const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
        if (!decoded) continue;
        const found = contentProblems(decoded.text, hints, si.dataCapacity);
        if (found.length) {
          // Подпись не восстановилась — код не выдаём, перебор продолжаем.
          if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
          continue;
        }
        return {
          code: {
            text: decoded.text,
            gs1: decoded.gs1,
            errors: fixed.errors,
            size,
            mode: 'structure',
            confirmed: checkHints(decoded.text, hints),
          },
          problems: [],
        };
      }
    }
  }

  if (!problems.length && worstTail > 35) {
    problems.push(
      `Крипто-хвост повреждён в ${worstTail} словах — подпись не восстановить. ` +
        'Остальное содержимое можно сверить с этикеткой.',
    );
  }
  return { code: null, problems };
}

/**
 * Мягкое восстановление: у каждого модуля есть вероятность, а не только
 * «тёмный/светлый».
 *
 * Стираются наименее уверенные слова, Reed-Solomon исправляет остальное,
 * а решение проверяется дважды: по снимку (мягкая правдоподобность) и по
 * заполнению символа (оно детерминировано и мусорному решению не поддаётся).
 *
 * Вариант с подставленной известной частью (GTIN и серийный номер) самый
 * сильный: известная часть защищается от правок, и всё оставшееся усилие
 * Reed-Solomon тратится на крипто-хвост — именно его и не хватает при
 * залитом снимке.
 */
function recoverBySoft(
  codewords: number[],
  si: SymbolInfo,
  size: number,
  hints: RecoveryHints | undefined,
  values: Float64Array,
): { code: RecoveredCode | null; problems: string[] } {
  const problems: string[] = [];
  const probs = moduleProbabilities(values, size, otsu(values));

  /** Варианты: сначала с подставленной известной частью, потом без неё. */
  const setups: { received: number[]; protected: number[] }[] = [];
  if (hints?.gtin) {
    // Сначала серийный номер как введён, потом — варианты с опечатками:
    // опечатка в номере не должна оставлять код невосстановимым.
    for (const typos of [false, true]) {
      for (const variant of prefixVariants(hints, typos)) {
        const match = matchPrefix(codewords, variant.codewords);
        if (match.ratio < 0.5) continue;
        const patched = [...codewords];
        for (let i = 0; i < variant.codewords.length; i += 1) {
          patched[match.position + i] = variant.codewords[i];
        }
        setups.push({
          received: patched,
          protected: variant.codewords.map((_, i) => match.position + i),
        });
      }
    }
  }
  setups.push({ received: [...codewords], protected: [] });

  for (const setup of setups) {
    // Сначала — с защитой подставленных слов. Если не сошлось, пробуем без
    // защиты: подставленное слово может быть неверным (опечатка в
    // серийном номере), и тогда Reed-Solomon его исправит, а содержимое
    // всё равно будет проверено по введённым данным.
    const candidates = [
      ...softDecode(si, setup.received, probs, size, {
        protectedWords: setup.protected,
      }),
      ...softDecode(si, setup.received, probs, size),
    ];
    for (const candidate of candidates) {
      const decoded = decodeHighLevel(candidate.data);
      if (!decoded) continue;
      const found = contentProblems(decoded.text, hints, si.dataCapacity);
      if (found.length) {
        if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
        continue;
      }
      // Заполнение символа детерминировано: если оно не сходится, решение
      // неверное, даже когда содержимое выглядит правдоподобно.
      if (!paddingConsistent(candidate.data, si.dataCapacity)) continue;
      return {
        code: {
          text: decoded.text,
          gs1: decoded.gs1,
          errors: candidate.errors,
          size,
          mode: 'soft',
          confirmed: checkHints(decoded.text, hints),
        },
        problems: [],
      };
    }
  }
  return { code: null, problems };
}

/**
 * Пытается прочитать матрицу: сначала обычным декодированием, затем по
 * стёртым словам, затем с подсказками пользователя (GTIN/SN).
 */
export function readMatrixWithHints(
  matrix: number[][],
  size: number,
  values: Float64Array,
  hints?: RecoveryHints,
  stage: 'plain' | 'structure' | 'hints' | 'erasures' | 'soft' = 'plain',
): { code: RecoveredCode | null; problems: string[] } {
  const si = bySize(size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const problems: string[] = [];

  if (stage === 'plain') {
    const plain = decodeMatrix(matrix, size);
    if (!plain) return { code: null, problems };
    // Содержимое проверяется по общим правилам: код маркировки без подписи
    // и с неверной длиной хвоста — не код.
    const found = contentProblems(plain.text, hints, si.dataCapacity);
    if (found.length) {
      problems.push(...contentFailure(plain.text, hints, found));
      return { code: null, problems };
    }
    // Заполнение символа детерминировано: мусорный хвост, который занимает
    // меньше места, чем символ, такой последовательности не достаётся.
    const issue = paddingProblem(plain.words, plain.data, si.dataCapacity);
    if (issue) {
      problems.push(issue);
      return { code: null, problems };
    }
    return {
      code: {
        text: plain.text,
        gs1: plain.gs1,
        errors: plain.errors,
        size,
        mode: 'decoded',
        confirmed: checkHints(plain.text, hints),
      },
      problems: [],
    };
  }

  if (stage === 'structure') {
    if (!hints?.gtin) return { code: null, problems };
    // Сначала раскладка с точными длинами сегментов, затем — подбор длины хвоста,
    // затем — подстановка известного контекста с мягкой оценкой повреждений.
    const attempts = [
      () => recoverByLayout(codewords, si, size, hints, values),
      () => recoverByContext(codewords, si, size, hints, values),
      () => recoverByStructure(codewords, si, size, hints),
    ];
    for (const attempt of attempts) {
      const result = attempt();
      if (result.code) return result;
      if (result.problems.length && !problems.length) problems.push(...result.problems);
    }
    return { code: null, problems };
  }

  if (stage === 'soft') {
    return recoverBySoft(codewords, si, size, hints, values);
  }

  const suspects = suspectWords(codewords, si, values, size);

  // Подсказка: слова GTIN известны точно — подставляем их и защищаем от правок.
  // Пробуем раньше стираний: с подсказкой результат строго проверяется.
  if (stage === 'hints') {
    if (!hints?.gtin) return { code: null, problems };
    const variants = gtinVariants(hints.gtin);
    for (const variant of variants) {
      for (let pos = 0; pos + variant.length <= si.dataCapacity; pos += 1) {
        const patched = [...codewords];
        for (let i = 0; i < variant.length; i += 1) patched[pos + i] = variant[i];
        const known = variant.map((_, i) => pos + i);

        const tries: number[][] = [[], ...[8, 16, 24, 32].map((k) => suspects.slice(0, k))];
        for (const erased of tries) {
          const fixed = reedSolomonDecodeWithErasures(patched, si, erased, known);
          if (!fixed) continue;
          const data = fixed.codewords.slice(0, si.dataCapacity);
          const decoded = decodeHighLevel(data);
          if (!decoded) continue;
          const found = contentProblems(decoded.text, hints, si.dataCapacity);
          if (found.length) {
            if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
            continue;
          }
          // Заполнение символа детерминировано: если хвост короче, чем должен
          // быть, — это не код маркировки, а мусорное решение.
          const issue = paddingProblem(decoded.words, data, si.dataCapacity);
          if (issue) {
            if (!problems.length) problems.push(issue);
            continue;
          }
          return {
            code: {
              text: decoded.text,
              gs1: decoded.gs1,
              errors: fixed.errors,
              size,
              mode: 'hints',
              confirmed: checkHints(decoded.text, hints),
            },
            problems: [],
          };
        }
      }
    }
    return { code: null, problems };
  }

  // Стирания: чем больше слов помечаем, тем больше ошибок RS осилит.
  for (const count of [4, 8, 12, 16, 20, 24, 28, 32, 36, 40]) {
    const fixed = reedSolomonDecodeWithErasures(codewords, si, suspects.slice(0, count));
    if (!fixed) continue;
    const data = fixed.codewords.slice(0, si.dataCapacity);
    const decoded = decodeHighLevel(data);
    if (!decoded) continue;
    const found = contentProblems(decoded.text, hints, si.dataCapacity);
    if (found.length) {
      if (!problems.length) problems.push(...contentFailure(decoded.text, hints, found));
      continue;
    }
    // Заполнение символа детерминировано: мусорный хвост сразу виден.
    const issue = paddingProblem(decoded.words, data, si.dataCapacity);
    if (issue) {
      if (!problems.length) problems.push(issue);
      continue;
    }
    return {
      code: {
        text: decoded.text,
        gs1: decoded.gs1,
        errors: fixed.errors,
        size,
        mode: 'erasures',
        confirmed: checkHints(decoded.text, hints),
      },
      problems: [],
    };
  }

  return { code: null, problems };
}

/**
 * Символы, которые не могут быть в ASCII-режиме: в мусоре они встречаются
 * чаще всего, поэтому такие слова первыми идут в стёртые.
 */
function isJunkByte(value: number): boolean {
  if (value === 0 || value === 128) return true;
  if (value >= 230 && value <= 237) return true;
  if (value >= 242 && value <= 253) return true;
  return value === 255;
}

/**
 * Оценивает кодовые слова: чем больше признаков повреждения, тем выше оценка.
 * Учитываем мусорные байты, размытые модули и выбросы яркости (грязь, блик).
 */
function suspectWords(
  codewords: number[],
  si: SymbolInfo,
  values: Float64Array,
  size: number,
): number[] {
  const modules = wordModulesOf(si);

  // Уровни тёмного и светлого — по всем ячейкам сетки.
  const threshold = otsu(values);
  let darkSum = 0;
  let darkCount = 0;
  let lightSum = 0;
  let lightCount = 0;
  for (const v of values) {
    if (v < threshold) {
      darkSum += v;
      darkCount += 1;
    } else {
      lightSum += v;
      lightCount += 1;
    }
  }
  const darkLevel = darkCount ? darkSum / darkCount : 0;
  const lightLevel = lightCount ? lightSum / lightCount : 255;
  const span = Math.max(1, lightLevel - darkLevel);

  const scored: { index: number; score: number }[] = [];
  for (let w = 0; w < codewords.length; w += 1) {
    const group = modules[w];
    if (!group) continue;
    let score = 0;
    if (isJunkByte(codewords[w])) score += 4;
    for (const [row, col] of group) {
      const value = values[row * size + col];
      const distance = Math.abs(value - threshold);
      if (distance < span * 0.18) score += 1; // модуль на границе — смазано
      else if (value > lightLevel + span * 0.35 || value < darkLevel - span * 0.35) score += 1;
    }
    scored.push({ index: w, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.index);
}

/** Диагностика одной сетки: сколько слов нужно стереть, чтобы прошёл RS. */
export interface GridDiagnostics {
  size: number;
  du: number;
  dv: number;
  /** Сколько кодовых слов в символе. */
  codewords: number;
  /** Сколько слов выглядят повреждёнными. */
  suspect: number;
  /** Прошёл ли обычный RS без стираний, и сколько ошибок исправлено. */
  plainErrors: number | null;
  /** Минимальное число стёртых слов, при котором RS проходит (null — не проходит). */
  minErasures: number | null;
  /** Ошибок исправлено при этом числе стираний. */
  errors: number | null;
  /** Текст кода (null — RS прошёл, но данные не разобрались). */
  text: string | null;
}

/**
 * Измеряет, чего не хватает сетке: обычное декодирование, затем перебор
 * числа стёртых слов (от самых подозрительных) до первого успеха RS.
 */
export function diagnoseGrid(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  du: number,
  dv: number,
): GridDiagnostics {
  const si = bySize(size);
  const values = sampleGrid(frame, corners, size, du, dv, windowRadius(corners, size));
  const matrix = matrixFromValues(values, size);
  const codewords = codewordsFromBitMatrix(matrix, si);
  const plain = reedSolomonDecode(codewords, si);
  const suspects = suspectWords(codewords, si, values, size);

  let minErasures: number | null = null;
  let errors: number | null = null;
  let text: string | null = null;
  const limit = Math.min(suspects.length, si.dataCapacity);
  for (let k = 0; k <= limit; k += 1) {
    const fixed = reedSolomonDecodeWithErasures(codewords, si, suspects.slice(0, k));
    if (!fixed) continue;
    const decoded = decodeHighLevel(fixed.codewords.slice(0, si.dataCapacity));
    minErasures = k;
    errors = fixed.errors;
    text = decoded ? decoded.text : null;
    break;
  }

  return {
    size,
    du,
    dv,
    codewords: codewords.length,
    suspect: suspects.length,
    plainErrors: plain ? plain.errors : null,
    minErasures,
    errors,
    text,
  };
}
