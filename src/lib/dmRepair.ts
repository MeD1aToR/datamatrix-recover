/**
 * Починка символа вручную.
 *
 * Зачем. На сильно размытом снимке Reed-Solomon не хватает: повреждённых слов
 * больше, чем он исправляет. Но слова, которые человек видит как явно
 * неверные, назвать может — достаточно отметить на снимке несколько модулей.
 *
 * Как это работает.
 *  1. Символ читается в кодовые слова. На размытом снимке сетка стоит
 *     неоднозначно, поэтому читается не один раз, а набор вариантов: каждая
 *     сетка даёт свой поток слов.
 *  2. Слова, которые приложение считает повреждёнными, ранжируются: хвост — по
 *     алфавиту (значение не из Base64 — почти наверняка испорчено), зона ECC —
 *     по неуверенности модулей.
 *  3. Отмеченные человеком модули переводятся в слова: стирать слово целиком
 *     не нужно, достаточно одного его модуля.
 *  4. Для каждого варианта сетки стираются слова, отмеченные человеком, а
 *     остаток предела Reed-Solomon добирается подсказками приложения.
 *  5. Решение принимается только если содержимое разобралось, подпись (92)
 *     на месте, а GTIN совпал с указанным на этилотке.
 *
 * Проверка строгая: частичный результат без подписи кодом не считается.
 */

import { bySize, codewordsFromBitMatrix, padCodewords, wordModulesOf } from './dm';
import { contentProblems } from './dmContent';
import { decodeHighLevel } from './dmDecode';
import {
  calibratePhase,
  knownPrefixVariants,
  readingsForValues,
  sampleGrid,
  windowRadius,
  type Frame,
  type RecoveredCode,
  type RecoveryHints,
  type SymbolCorners,
} from './dmRecover';
import { normalizeGrid } from './dmLocal';
import { base64Codewords, paddingScore } from './dmLayout';
import { containsSimilar } from './ocrSimilar';
import { reedSolomonDecode, reedSolomonDecodeWithErasures } from './rs';

/** Модуль символа: строка и столбец. */
export type ModuleRef = [number, number];

/** Вариант прочтения символа: одна сетка, один поток кодовых слов. */
export interface RepairCandidate {
  /** Прочитанные кодовые слова (данные и контрольные). */
  words: number[];
  /** Уровни модулей: 0 — бумага, 1 — чернила. */
  norm: Float64Array;
  /** Доля неверных битов в известной части кода; null — подсказок нет. */
  errorRate: number | null;
  /** Связь матрицы со структурой символа: -1..1. */
  structure: number;
  /** Сдвиг сетки по горизонтали, в модулях. */
  du: number;
  /** Сдвиг сетки по вертикали, в модулях. */
  dv: number;
  /** Радиус окна локальных уровней. */
  radius: number;
}

/** План починки: что приложение предлагает стереть и что отметил человек. */
export interface RepairPlan {
  /** Размер символа в модулях. */
  size: number;
  /** Слова-подозреваемые, по убыванию подозрительности. */
  suspects: number[];
  /** Подозрительность модулей: 0 — уверенно, 1 — совсем не уверенно. */
  risk: Float64Array;
  /** Модули, в которых сервис не уверен: их и смотрит человек. */
  doubt: number[];
  /** Слова, отмеченные человеком. */
  marked: number[];
  /**
   * Модули, значение которых известно из введённых GTIN и SN.
   *
   * Их не нужно разглядывать на снимке: значение и так известно, и сомнения
   * там нет — приложение подставит введённое.
   */
  known: number[];
  /** Слова с известным значением: их заполняют, а не стирают. */
  knownWords: number[];
  /** Отмеченные человеком слова с известным значением. */
  knownMarked: number[];
  /** Сколько слов не сошлось при обычном чтении; null — код не читается вовсе. */
  errors: number | null;
  /** Сколько слов можно стереть: столько контрольных слов у символа. */
  erasable: number;
}

/**
 * Порог сомнения: модуль, чей уровень ближе к середине, чем на этот порог,
 * прочитан неуверенно. Такие места приложение подсвечивает жёлтым — там
 * нужна помощь человека.
 */
export const DOUBT_RISK = 0.35;

/** Настройки починки. */
export interface RepairOptions {
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Отмеченные человеком модули. */
  marked?: ModuleRef[];
}

/** Итог починки. */
export interface RepairResult {
  /** Восстановленный код; null — восстановить не удалось. */
  code: RecoveredCode | null;
  /** Почему не удалось (пусто — удалось). */
  problems: string[];
  /** План починки: подозрительные слова и отмеченные. */
  plan: RepairPlan;
}

/** Сколько вариантов сетки перебираем. */
const CANDIDATE_LIMIT = 96;

/**
 * Читает символ один раз — по найденному сдвигу сетки.
 *
 * Этого хватает для плана починки: подозрительные слова и подсветка мест на
 * снимке. Перебор сеток нужен только для самого восстановления.
 */
export function repairReadOnce(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): RepairCandidate {
  const si = bySize(size);
  const win = windowRadius(corners, size);
  const phase = calibratePhase(frame, corners, size, hints);
  const values = sampleGrid(frame, corners, size, phase.du, phase.dv, win);
  const reading = readingsForValues(values, size, hints)[0];
  return {
    words: codewordsFromBitMatrix(reading.matrix, si),
    norm: normalizeGrid(values, size, reading.radius),
    errorRate: reading.errorRate,
    structure: reading.structure,
    du: phase.du,
    dv: phase.dv,
    radius: reading.radius,
  };
}

/**
 * Читает символ в кодовые слова — набором вариантов.
 *
 * Сетка ставится по углам, сдвиг подбирается по известной части кода, а
 * ширина окна локальных уровней выбирается та, при которой известная часть
 * читается лучше всего.
 *
 * Найденный сдвиг — только начало поиска: вокруг него перебираются соседние
 * положения сетки. На размытом снимке разница между соседними сетками — десятки
 * слов, и какая из них верная, показывает только проверка содержимого.
 */
export function repairCandidates(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): RepairCandidate[] {
  const si = bySize(size);
  const win = windowRadius(corners, size);
  const phase = calibratePhase(frame, corners, size, hints);
  const out: RepairCandidate[] = [];
  for (const du of shiftCandidates(phase.du)) {
    for (const dv of shiftCandidates(phase.dv)) {
      const values = sampleGrid(frame, corners, size, du, dv, win);
      for (const reading of readingsForValues(values, size, hints)) {
        out.push({
          words: codewordsFromBitMatrix(reading.matrix, si),
          norm: normalizeGrid(values, size, reading.radius),
          errorRate: reading.errorRate,
          structure: reading.structure,
          du,
          dv,
          radius: reading.radius,
        });
      }
    }
  }
  // Порядок: сперва те варианты, где известная часть кода читается лучше.
  out.sort((a, b) => (a.errorRate ?? -a.structure) - (b.errorRate ?? -b.structure));
  return out.slice(0, CANDIDATE_LIMIT);
}

/** Соседние положения сетки вокруг найденного сдвига. */
function shiftCandidates(center: number): number[] {
  const out: number[] = [];
  for (let k = -3; k <= 3; k += 1) {
    out.push(Math.round((center + k * 0.05) * 100) / 100);
  }
  return out;
}

/**
 * Ранжирование подозрительных слов.
 *
 * Хвост кодируется в Base64, поэтому значение не из алфавита почти наверняка
 * испорчено — такой признак работает безошибочно. В зоне ECC значения
 * произвольные, там судим по неуверенности модулей: чем ближе модуль к порогу,
 * тем вероятнее, что он прочитан неверно.
 */
function rankSuspects(
  candidate: RepairCandidate,
  modules: [number, number][][],
  size: number,
  from: number,
  to: number,
  capacity: number,
): number[] {
  const allowed = base64Codewords();
  // Разделитель групп (GS) тоже допустимое значение в хвосте.
  allowed.add(30);
  const margin = wordMargins(candidate, modules, size);
  const tail: number[] = [];
  for (let w = from; w < to; w += 1) tail.push(w);
  const ecc: number[] = [];
  for (let w = capacity; w < candidate.words.length; w += 1) ecc.push(w);

  const byMargin = (a: number, b: number): number => margin[a] - margin[b];
  const tailOrder = [...tail].sort((a, b) => {
    const bad = (w: number): number => (allowed.has(candidate.words[w]) ? 1 : 0);
    const diff = bad(a) - bad(b);
    return diff !== 0 ? diff : byMargin(a, b);
  });
  return [...tailOrder, ...ecc.sort(byMargin)];
}

/** Наименьший отступ модулей слова от порога: чем меньше, тем хуже слово. */
function wordMargins(
  candidate: RepairCandidate,
  modules: [number, number][][],
  size: number,
): number[] {
  const out: number[] = [];
  for (let w = 0; w < modules.length; w += 1) {
    const group = modules[w];
    if (!group) break;
    let min = 1;
    for (const [row, col] of group) {
      const margin = Math.abs(candidate.norm[row * size + col] - 0.5);
      if (margin < min) min = margin;
    }
    out.push(min);
  }
  return out;
}

/** Подозрительность модулей: 0 — уверенно, 1 — совсем не уверенно. */
function moduleRisk(candidate: RepairCandidate, size: number): Float64Array {
  const out = new Float64Array(size * size);
  for (let i = 0; i < out.length; i += 1) {
    const margin = Math.abs(candidate.norm[i] - 0.5);
    out[i] = Math.max(0, Math.min(1, 1 - margin / 0.25));
  }
  return out;
}

/**
 * Где начинается заполнение символа.
 *
 * Заполнение детерминировано: первое слово — PAD (129), дальше randomize253.
 * Начало ищется по самой длинной совпадающей с заполнением отрезке: длина
 * сообщения отсюда известна, и значит известно, где кончается содержимое.
 */
function paddingStart(words: number[], capacity: number): number {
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

/** Слова, к которым относятся отмеченные модули. */
export function wordsForModules(size: number, marks: ModuleRef[]): number[] {
  const modules = wordModulesOf(bySize(size));
  return markedWords(modules, marks);
}

/** Слова, к которым относятся отмеченные модули. */
function markedWords(modules: [number, number][][], marks: ModuleRef[]): number[] {
  const out = new Set<number>();
  for (const [row, col] of marks) {
    for (let w = 0; w < modules.length; w += 1) {
      const group = modules[w];
      if (!group) break;
      if (group.some(([r, c]) => r === row && c === col)) out.add(w);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Известная часть кода — слова, значение которых известно.
 *
 * Берётся самый длинный вариант состава: в код маркировки входят GTIN и
 * серийный номер с этикетки, и их приложение знает наверняка. Эти слова не
 * стираются — в них подставляется известное значение.
 */
export function knownHead(hints?: RecoveryHints): number[] {
  if (!hints?.gtin) return [];
  return [...knownPrefixVariants(hints)].sort((a, b) => b.length - a.length)[0];
}

/**
 * Модули слов с известным значением.
 *
 * Это те места, где сомнений нет: значение известно из введённых GTIN и SN,
 * и разглядывать их на снимке незачем.
 */
export function knownModulesOf(size: number, head: number[]): number[] {
  const modules = wordModulesOf(bySize(size));
  const out: number[] = [];
  const seen = new Set<number>();
  for (let w = 0; w < head.length; w += 1) {
    for (const [row, col] of modules[w] ?? []) {
      const index = row * size + col;
      if (!seen.has(index)) {
        seen.add(index);
        out.push(index);
      }
    }
  }
  return out;
}

/**
 * План починки: подозрительные слова и слова, отмеченные человеком.
 *
 * Слово считается отмеченным, если отмечен любой его модуль: стирается слово
 * целиком, а не отдельный бит.
 */
export function repairPlan(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  options: RepairOptions = {},
): RepairPlan {
  const si = bySize(size);
  const modules = wordModulesOf(si);
  const candidate = repairReadOnce(frame, corners, size, options.hints);
  const head = knownHead(options.hints);
  const start = paddingStart(candidate.words, si.dataCapacity);
  // Сколько слов не сошлось при обычном чтении: это и есть цена починки.
  const decoded = reedSolomonDecode(candidate.words, si);
  const risk = moduleRisk(candidate, size);

  // Модули с известным значением: в них сомнений нет, значение известно.
  const known = knownModulesOf(size, head);
  const knownSet = new Set<number>(known);

  const doubt: number[] = [];
  for (let i = 0; i < risk.length; i += 1) {
    if (risk[i] >= DOUBT_RISK && !knownSet.has(i)) doubt.push(i);
  }
  const marked = markedWords(modules, options.marked ?? []);
  return {
    size,
    suspects: rankSuspects(candidate, modules, size, head.length, start, si.dataCapacity),
    risk,
    doubt,
    marked,
    known,
    knownWords: [...Array(head.length).keys()],
    knownMarked: marked.filter((word) => word < head.length),
    errors: decoded ? decoded.errors : null,
    erasable: si.errorCodewords,
  };
}

/**
 * Починка символа по отметкам человека.
 *
 * Перебираются варианты сетки и наборы стёртых слов: только отметки человека,
 * отметки плюс подсказки приложения (в пределах предела Reed-Solomon) и
 * подсказки без отметок. Решение принимается только при строгой проверке
 * содержимого: разбор кода, подпись (92) и совпадение GTIN.
 */
export function repairSymbol(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  options: RepairOptions = {},
): RepairResult {
  const { hints } = options;
  const si = bySize(size);
  const capacity = si.dataCapacity;
  const limit = si.errorCodewords;
  const modules = wordModulesOf(si);
  const head = knownHead(hints);
  const marks = markedWords(modules, options.marked ?? []);

  // Отмечено больше, чем стереть можно: дальше считать бессмысленно, а
  // человеку надо сказать об этом прямо, а не молча оставить его в никуда.
  // Слова с известным значением в счёт не идут: их не стирают, а заполняют
  // введёнными GTIN и SN.
  const erasableMarks = marks.filter((word) => word >= head.length);
  if (erasableMarks.length > limit) {
    return {
      code: null,
      problems: [
        `Отмечено ${erasableMarks.length} слов, а стереть можно ${limit}. ` +
          'Уберите лишние отметки: каждая лишняя стирает место, которое ' +
          'Reed-Solomon ещё мог бы исправить сам.',
      ],
      plan: {
        size,
        suspects: [],
        risk: new Float64Array(size * size),
        doubt: [],
        marked: marks,
        known: [],
        knownWords: [...Array(head.length).keys()],
        knownMarked: marks.filter((word) => word < head.length),
        errors: null,
        erasable: limit,
      },
    };
  }

  const candidates = repairCandidates(frame, corners, size, hints);
  const plan: RepairPlan = {
    size,
    suspects: [],
    risk: new Float64Array(size * size),
    doubt: [],
    marked: marks,
    known: [],
    knownWords: [...Array(head.length).keys()],
    knownMarked: marks.filter((word) => word < head.length),
    errors: null,
    erasable: limit,
  };
  const problems: string[] = [];

  for (const candidate of candidates) {
    if (!plan.suspects.length) {
      const start = paddingStart(candidate.words, capacity);
      plan.suspects = rankSuspects(candidate, modules, size, head.length, start, capacity);
      plan.risk = moduleRisk(candidate, size);
      plan.known = knownModulesOf(size, head);
      const decoded = reedSolomonDecode(candidate.words, si);
      plan.errors = decoded ? decoded.errors : null;
    }

    // Начало заполнения: по совпадению с детерминированной последовательностью.
    const scored: { start: number; score: number }[] = [];
    for (let start = 0; start <= capacity; start += 1) {
      scored.push({ start, score: paddingScore(candidate.words, capacity, start) });
    }
    scored.sort((a, b) => b.score - a.score);
    const starts = scored.slice(0, 3).map((item) => item.start);

    for (const start of starts) {
      // Известно точно: голова (по подсказке) и заполнение (детерминировано).
      const filler = padCodewords(new Array(start).fill(0), capacity);
      const data = [...candidate.words.slice(0, capacity)];
      for (let w = 0; w < head.length; w += 1) data[w] = head[w];
      for (let w = start; w < capacity; w += 1) data[w] = filler[w];
      const protectedWords = [...Array(head.length).keys()];
      for (let w = start; w < capacity; w += 1) protectedWords.push(w);
      const full = [...data, ...candidate.words.slice(capacity)];

      // Стирать можно только слова неизвестной зоны.
      const unknown = (w: number): boolean =>
        !(w < head.length) && !(w >= start && w < capacity);
      const marked = marks.filter(unknown);
      const rest = plan.suspects.filter((w) => unknown(w) && !marks.includes(w));

      const sets: number[][] = [];
      if (marked.length) {
        sets.push([...marked]);
        for (const fill of [2, 4, 6, 8, 12, 16, 20, 24, 28, 30, 32, 34, 36, 38, 40]) {
          sets.push([...marked, ...rest.slice(0, fill)]);
        }
      }
      for (const count of [8, 16, 24, 32, 36, 40, limit]) {
        sets.push(rest.slice(0, count));
      }

      for (const erased of sets) {
        const unique = [...new Set(erased)].filter(unknown);
        if (!unique.length || unique.length > limit) continue;
        const fixed = reedSolomonDecodeWithErasures(full, si, unique, protectedWords);
        if (!fixed) continue;
        const decoded = decodeHighLevel(fixed.codewords.slice(0, capacity));
        if (!decoded) continue;
        const found = contentProblems(decoded.text, hints, si.dataCapacity);
        if (found.length) {
          if (!problems.length) problems.push(...found);
          continue;
        }
        return {
          code: {
            text: decoded.text,
            gs1: decoded.gs1,
            errors: fixed.errors,
            size,
            mode: 'erasures',
            confirmed: {
              gtin: hints?.gtin ? decoded.text.includes(hints.gtin.replace(/\D/g, '')) : false,
              sn: hints?.sn ? containsSimilar(decoded.text, hints.sn.trim()) : false,
              snExact: hints?.sn ? decoded.text.includes(hints.sn.trim()) : true,
            },
          },
          problems: [],
          plan,
        };
      }
    }
  }

  // Главное объяснение — с числами: сколько неверных слов и сколько можно стереть.
  const detail =
    plan.errors === null
      ? `Починка не сошлась: повреждений больше, чем Reed-Solomon исправляет ` +
        `(${Math.floor(limit / 2)} слова), а стереть можно ${limit}. ` +
        'Этот кадр починить нельзя — добавьте второй кадр, реставрацию.'
      : `Починка не сошлась: на кадре ${plan.errors} неверных слов. ` +
        'Отметьте ещё повреждённые модули или добавьте второй кадр — реставрацию.';

  return {
    code: null,
    problems: [detail, ...problems],
    plan,
  };
}
