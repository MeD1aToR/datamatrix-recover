/**
 * Похожие символы: их путают и при распознавании, и при наборе вручную.
 *
 * Зачем. Серийный номер на этикетке — это строка из букв и цифр, и в ней
 * легко ошибиться: «l» вместо «1», «O» вместо «0», «2» вместо «Z». Такая
 * ошибка не видна глазом — символ выглядит правильно, — но код после неё не
 * восстановится: неизвестная часть кода не совпадёт с картинкой.
 *
 * Поэтому похожие символы известны заранее, и на них строится две вещи:
 *
 * 1. **мягкая сверка** — серийный номер, отличающийся от найденного в коде
 *    только похожими символами, считается найденным;
 * 2. **варианты для подстановки** — при восстановлении пробуются и такие
 *    варианты серийного номера: неизвестное слово заменяется не «как ввели»,
 *    а «как, вероятно, напечатано».
 *
 * Правило намеренно узкое: похожими считаются только пара «цифра — буква»
 * из списка ниже и одна редкая пара букв. Всё остальное (регистр, порядок,
 * длина) считается различием: серийный номер регистрозависим, и «ABC» и «abc»
 * — разные номера.
 */

/** Буквы, которые путают с цифрой. Ключ — цифра, значение — буквы. */
const DIGIT_LETTER: Record<string, string> = {
  '0': 'OD',
  '1': 'IL',
  '2': 'Z',
  '4': 'A',
  '5': 'S',
  '6': 'G',
  '8': 'B',
  '9': 'GQ',
};

/** Редкие пары букв, которые путают между собой. */
const LETTER_PAIRS = new Set(['RK', 'KR']);

/** Сколько отличающихся позиций ещё считаются той же строкой. */
export const MAX_SIMILAR_DIFFS = 2;

/** Цифра ли это. */
function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

/**
 * Похожи ли символы.
 *
 * Символы равны — значит, похожи. Цифра с цифрой — не похожи (это разные
 * цифры). Цифра с буквой — похожи, если буква из списка этой цифры; регистр
 * буквы не важен: «S» и «s» одинаково путают с «5». Две буквы — похожи, если
 * это редкая пара из списка.
 */
export function isSimilar(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const digitA = isDigit(a) ? a : '';
  const digitB = isDigit(b) ? b : '';
  if (digitA && digitB) return false;
  const digit = digitA || digitB;
  const letter = (digitA ? b : a).toUpperCase();
  const letters = DIGIT_LETTER[digit] ?? '';
  if (letters.includes(letter)) return true;
  const pair = `${a.toUpperCase()}${b.toUpperCase()}`;
  return LETTER_PAIRS.has(pair);
}

/** Буквы, которые путают с цифрами: для предупреждений пользователю. */
export function ambiguousLetters(text: string): string[] {
  const out = new Set<string>();
  for (const char of text) {
    if (isDigit(char)) continue;
    const upper = char.toUpperCase();
    for (const [digit, letters] of Object.entries(DIGIT_LETTER)) {
      if (letters.includes(upper)) {
        out.add(`${char}/${digit}`);
        break;
      }
    }
  }
  return [...out];
}

/**
 * Символы, на которые этот символ похож: для подстановки в код.
 *
 * У цифры — буквы, у буквы — цифра. Используется, чтобы построить варианты
 * серийного номера: неизвестное слово в коде пробуется не только как ввели,
 * но и как, вероятно, напечатано.
 */
export function similarChars(char: string): string[] {
  if (isDigit(char)) {
    const letters = DIGIT_LETTER[char] ?? '';
    return [...letters, ...letters.toLowerCase()];
  }
  const upper = char.toUpperCase();
  const out: string[] = [];
  for (const [digit, letters] of Object.entries(DIGIT_LETTER)) {
    if (letters.includes(upper)) out.push(digit);
  }
  for (const pair of LETTER_PAIRS) {
    if (pair[0] === upper) out.push(pair[1]);
    if (pair[1] === upper) out.push(pair[0]);
  }
  return [...new Set(out)];
}

/**
 * Отличаются ли строки только похожими символами.
 *
 * null — строки разной длины (это не одно и то же).
 * Число — сколько позиций отличается, и все они похожи.
 */
export function similarDiffs(a: string, b: string): number | null {
  if (a.length !== b.length) return null;
  let diffs = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    if (!isSimilar(a[i], b[i])) return null;
    diffs += 1;
  }
  return diffs;
}

/** Отличаются ли строки только похожими символами (без ограничения на число отличий). */
export function looksSame(a: string, b: string): boolean {
  return similarDiffs(a, b) !== null;
}

/**
 * Найдена ли строка в тексте с учётом похожих символов.
 *
 * Текст кода содержит серийный номер не в отдельном поле, а среди других
 * символов, поэтому ищем подстроку той же длины и сравниваем посимвольно.
 */
export function containsSimilar(text: string, expected: string): boolean {
  if (!expected || expected.length > text.length) return false;
  for (let start = 0; start + expected.length <= text.length; start += 1) {
    if (similarDiffs(text.slice(start, start + expected.length), expected) !== null) return true;
  }
  return false;
}

/**
 * Варианты серийного номера для подстановки в код.
 *
 * В списке всегда есть сам номер — он первый и самый вероятный. Дальше идут
 * варианты с одной заменой на похожий символ: столько, сколько нужно и
 * сколько недорого.
 *
 * Если в номере нет символов, которые путают, вариантов ровно один: менять
 * нечего, и лишний перебор только тратит время.
 */
export function snCandidates(value: string, limit = 6): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const out = [trimmed];
  if (!ambiguousLetters(trimmed).length) return out;
  for (const variant of similarVariants(trimmed, Math.max(0, limit - 1))) {
    if (!out.includes(variant)) out.push(variant);
  }
  return out;
}

/**
 * Варианты серийного номера с одной заменой на похожий символ.
 *
 * Нужны для восстановления: неизвестная часть кода не обязана совпадать с
 * введённым серийным номером буква в букву — OCR мог спутать символ, и
 * приложение перебирает варианты, в которых этот символ заменён на
 * похожий. Ограничение по числу вариантов не даёт перебору разрастись.
 */
export function similarVariants(value: string, limit = 12): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    for (const replacement of similarChars(value[i])) {
      out.push(value.slice(0, i) + replacement + value.slice(i + 1));
      if (out.length >= limit) return out;
    }
  }
  return out;
}
