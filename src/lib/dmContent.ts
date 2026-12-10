/**
 * Проверка содержимого восстановленного кода.
 *
 * Вынесена отдельно, чтобы правила проверки были одни и те же и для раскладки
 * кода, и для восстановления с подстановкой известного контекста: мусорный
 * хвост должен отсеиваться одинаково.
 */

import { checkContent, hasSignature } from './gs1Check';
import { paddingFits } from './dmLayout';
import { containsSimilar } from './ocrSimilar';
import type { RecoveryHints } from './dmRecover';

/** Текст без управляющих символов — похож на настоящее содержимое кода. */
export function looksValid(text: string): boolean {
  if (!text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x1d) continue;
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/**
 * Проблемы содержимого восстановленного кода (пусто — всё сходится).
 * Используется и для отчёта пользователю: почему код не принят.
 *
 * `capacity` — ёмкость символа в кодовых словах данных. По ней видно,
 * какая подпись возможна: в символе 36×36 подпись полная, а укороченная
 * (93) — только в маленьком символе БАД.
 */
export function contentProblems(
  text: string,
  hints?: RecoveryHints,
  capacity?: number,
): string[] {
  if (!looksValid(text) || text.length < 4) {
    return ['Содержимое кода нечитаемо: есть непечатные символы.'];
  }
  return checkContent(text, {
    gtin: hints?.gtin,
    sn: hints?.sn,
    dateMade: hints?.dateMade,
    dateExp: hints?.dateExp,
    capacity,
  }).problems;
}

/**
 * Проблема с заполнением символа — null, если заполнение сходится.
 *
 * Заполнение символа детерминировано (ISO 16022), поэтому оно служит
 * независимой проверкой содержимого: мусорный хвост, который занимает
 * меньше места, чем символ, такой последовательности не достаётся.
 *
 * Отсюда же видна длина крипто-хвоста: он обязан дотягивать содержимое до
 * начала заполнения, иначе символ меньше нужного.
 *
 * `words` — сколько кодовых слов заняло содержимое;
 * `data` — кодовые слова данных символа (после исправления ошибок);
 * `capacity` — ёмкость символа в кодовых словах данных.
 */
export function paddingProblem(
  words: number,
  data: number[],
  capacity: number,
): string | null {
  if (paddingFits(data, words, capacity)) return null;
  return (
    'Заполнение символа не сходится: длина кода не соответствует размеру символа — ' +
    'крипто-хвост короче, чем должен быть.'
  );
}

/**
 * Известная часть подтверждена, а криптографической подписи нет.
 *
 * Такой результат кодом не считается: без (92)/(93) содержимое бесполезно.
 * Возвращаем честное объяснение — вместо «восстановленного» кода.
 */
export function missingSignatureNote(text: string, hints?: RecoveryHints): string | null {
  if (hasSignature(text)) return null;
  const gtin = hints?.gtin?.replace(/\D/g, '') ?? '';
  const sn = hints?.sn?.trim() ?? '';
  const confirmed =
    (gtin.length >= 8 && text.includes(gtin)) ||
    (sn.length >= 2 && containsSimilar(text, sn));
  if (!confirmed) return null;
  return (
    'GTIN и серийный номер подтверждены, но криптографическая подпись (92) не восстановлена — ' +
    'код не восстановлен.'
  );
}

/**
 * Проблемы содержимого кода. Если подписи нет, а известная часть подтверждена,
 * говорим об этом прямо — общий список проблем тут бесполезен.
 */
export function contentFailure(
  text: string,
  hints: RecoveryHints | undefined,
  found: string[],
): string[] {
  const note = missingSignatureNote(text, hints);
  return note ? [note] : found;
}
