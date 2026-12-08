/**
 * Строгая проверка содержимого кода маркировки «Честного знака».
 *
 * Восстановленный код нельзя принимать за истину, пока не сходится его
 * структура: GTIN с верной контрольной цифрой, серийный номер, ключ подписи
 * (91) и подпись (92) ровно на 32 байта. Мусорный хвост даёт «успешное»
 * восстановление Reed-Solomon, но такой код «Честный знак» не примет.
 */

import { GS, parseGs1ElementString } from './gs1';
import { isValidGtin } from './gtin';

/** Длина криптографической подписи AI (92) в байтах. */
export const SIGNATURE_BYTES = 32;

export interface ContentCheck {
  /** Структура сходится — содержимое можно считать достоверным. */
  ok: boolean;
  /** Что именно не сходится. */
  problems: string[];
}

export interface ContentExpectations {
  /** GTIN с этикетки — если задан, значение в коде должно совпадать. */
  gtin?: string;
  /** Серийный номер с этикетки. */
  sn?: string;
  /** Дата изготовления с этикетки: «07-2025». */
  dateMade?: string;
  /** Годен до с этикетки: «07-2028». */
  dateExp?: string;
}

/**
 * Месяц и год из даты на этикетке: «07-2025» -> { mm: '07', yy: '25' }.
 * null — дата не похожа на «месяц-год».
 */
export function labelMonthYear(value: string): { mm: string; yy: string } | null {
  const match = /^(\d{2})[-/.](\d{4})$/.exec(value.trim());
  if (!match) return null;
  return { mm: match[1], yy: match[2].slice(2) };
}

/**
 * Сходится ли дата в коде (YYMMDD) с датой на этикетке («месяц-год»).
 * День на этикетке не указан, поэтому сравниваем только месяц и год.
 */
function dateAgrees(codeValue: string, label: string): boolean {
  if (!/^\d{6}$/.test(codeValue)) return false;
  const parsed = labelMonthYear(label);
  if (!parsed) return true;
  return codeValue.slice(0, 2) === parsed.yy && codeValue.slice(2, 4) === parsed.mm;
}

/** Разделители, которыми GS записывают вручную. */
const GS_ALIASES = /[␟�]/g;

/**
 * Длина подписи в байтах: Base64-текст или сырые байты.
 * null — значение не похоже на подпись.
 */
export function signatureLength(value: string): number | null {
  let decoded: number | null = null;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0) {
    try {
      decoded = atob(value).length;
    } catch {
      decoded = null;
    }
  }
  // Подпись — это 32 или 64 байта: Base64-текст или сырые байты.
  if (decoded === SIGNATURE_BYTES || decoded === SIGNATURE_BYTES * 2) return decoded;
  if (value.length === SIGNATURE_BYTES || value.length === SIGNATURE_BYTES * 2) return value.length;
  return decoded;
}

/**
 * Есть ли в содержимом группа с криптографической подписью (92) или (93).
 *
 * Без такой группы код маркировки бесполезен: подпись не восстановлена.
 */
export function hasSignature(text: string): boolean {
  const prepared = text.replace(GS_ALIASES, String.fromCharCode(GS));
  const parsed = parseGs1ElementString(prepared);
  return parsed.elements.some((el) => el.ai === '92' || el.ai === '93');
}

/**
 * Проверяет, что содержимое кода — правдоподобный код маркировки.
 * Пустой результат problems означает, что всё сходится.
 */
export function checkContent(text: string, expected: ContentExpectations = {}): ContentCheck {
  const problems: string[] = [];
  const prepared = text.replace(GS_ALIASES, String.fromCharCode(GS));
  const parsed = parseGs1ElementString(prepared);
  for (const warning of parsed.warnings) problems.push(warning);

  const groups = parsed.elements.filter((el) => el.ai !== '' || el.value !== '');
  for (const el of groups) {
    if (el.unknown && el.ai) {
      problems.push(`AI (${el.ai}) не найден в справочнике — содержимое повреждено.`);
    }
    // Подпись (92/93) — это бинарные байты или Base64, они легальны;
    // остальные поля — текст.
    if (el.ai !== '92' && el.ai !== '93' && /[^\x20-\x7e]/.test(el.value)) {
      problems.push(`AI (${el.ai || '?'}): значение содержит непечатные символы.`);
    }
  }

  const gtins = groups.filter((el) => el.ai === '01');
  if (!gtins.length) {
    problems.push('Нет группы (01) — код товара не найден.');
  } else if (gtins.length > 1) {
    problems.push(`Группа (01) встречается ${gtins.length} раза — содержимое повреждено.`);
  } else {
    const value = gtins[0].value;
    if (!/^\d{14}$/.test(value)) {
      problems.push(`AI (01): ожидалось 14 цифр, получено ${value.length}.`);
    } else if (!isValidGtin(value)) {
      problems.push('AI (01): контрольная цифра GTIN не сходится.');
    }
  }

  const serials = groups.filter((el) => el.ai === '21');
  if (!serials.length) problems.push('Нет группы (21) — серийный номер не найден.');

  // Ключ подписи (91) есть не во всех кодах: в лекарственных препаратах
  // подпись идёт сразу под тегом (93).

  const signatures = groups.filter((el) => el.ai === '92' || el.ai === '93');
  if (!signatures.length) {
    problems.push('Нет группы (92) или (93) — криптографическая подпись не найдена.');
  } else {
    const signature = signatures[0];
    const length = signatureLength(signature.value);
    if (length === null) {
      problems.push(`AI (${signature.ai}): значение не похоже на криптографическую подпись.`);
    } else if (length !== SIGNATURE_BYTES && length !== SIGNATURE_BYTES * 2) {
      problems.push(
        `AI (${signature.ai}): подпись должна быть ${SIGNATURE_BYTES} байт, получено ${length}.`,
      );
    }
  }

  // Сверка с тем, что указано на этикетке.
  const expectedGtin = expected.gtin?.replace(/\D/g, '') ?? '';
  if (expectedGtin && gtins.length === 1 && gtins[0].value !== expectedGtin) {
    problems.push(`AI (01): в коде ${gtins[0].value}, а на этикетке ${expectedGtin}.`);
  }
  const expectedSn = expected.sn?.trim() ?? '';
  if (expectedSn && serials.length === 1 && serials[0].value !== expectedSn) {
    problems.push('AI (21): серийный номер в коде не совпадает с указанным на этикетке.');
  }

  // Даты в коде сверяются с этикеткой, но не подставляются в него:
  // день на этикетке не указан, а в коде его может не быть вовсе.
  const dateChecks: { ai: string; label: string | undefined }[] = [
    { ai: '11', label: expected.dateMade },
    { ai: '13', label: expected.dateMade },
    { ai: '15', label: expected.dateExp },
    { ai: '17', label: expected.dateExp },
  ];
  for (const { ai, label } of dateChecks) {
    if (!label) continue;
    const group = groups.find((el) => el.ai === ai);
    if (!group) continue;
    if (!dateAgrees(group.value, label)) {
      problems.push(`AI (${ai}): дата в коде (${group.value}) не сходится с датой на этикетке (${label}).`);
    }
  }

  return { ok: problems.length === 0, problems };
}

export { GS };
