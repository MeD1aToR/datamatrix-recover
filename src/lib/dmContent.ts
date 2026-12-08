/**
 * Проверка содержимого восстановленного кода.
 *
 * Вынесена отдельно, чтобы правила проверки были одни и те же и для раскладки
 * кода, и для восстановления с подстановкой известного контекста: мусорный
 * хвост должен отсеиваться одинаково.
 */

import { checkContent } from './gs1Check';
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
 */
export function contentProblems(text: string, hints?: RecoveryHints): string[] {
  if (!looksValid(text) || text.length < 4) {
    return ['Содержимое кода нечитаемо: есть непечатные символы.'];
  }
  return checkContent(text, {
    gtin: hints?.gtin,
    sn: hints?.sn,
    dateMade: hints?.dateMade,
    dateExp: hints?.dateExp,
  }).problems;
}
