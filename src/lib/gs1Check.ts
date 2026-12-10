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
import { looksSame } from './ocrSimilar';

/** Длина криптографической подписи AI (92) в байтах. */
export const SIGNATURE_BYTES = 32;

/** Сколько символов Base64 занимает подпись в 32 байта. */
export const SIGNATURE_CHARS = 44;

/**
 * Укороченная подпись AI (93) — от скольких до скольких байт.
 *
 * У БАД подпись короткая: в настоящем коде «Честного знака» это «mt/q» —
 * три байта. Всё, что длиннее, — уже не подпись, а остатки повреждённой
 * полной подписи: такой хвост кодом считаться не должен.
 */
export const SHORT_SIGNATURE_MIN = 3;
export const SHORT_SIGNATURE_MAX = 8;

/**
 * Ёмкость символа, начиная с которой подпись обязана быть полной.
 *
 * Укороченная подпись (93) — это коды БАД: символ там 22×22, и полная
 * подпись в него просто не помещается. В символе покрупнее (32×32 у
 * лекарств, 36×36 у МДЛП) подпись всегда полная — 32 байта. Укороченная
 * подпись в таком символе означает одно: хвост прочитан неверно.
 *
 * Порог — ёмкость символа 32×32 (62 кодовых слова). Символы 24×24 и
 * 26×26 (36 и 44 слова) ещё могут быть БАД-кодами, поэтому там укороченная
 * подпись допустима.
 */
export const FULL_SIGNATURE_MIN_CAPACITY = 62;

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
  /**
   * Ёмкость символа в кодовых словах данных.
   *
   * По ней видно, какая подпись возможна: в символе 36×36 подпись полная,
   * а укороченная (93) — только в маленьком символе БАД.
   */
  capacity?: number;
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

/** Похоже ли значение на Base64-подпись. */
function looksBase64(value: string): boolean {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0;
}

/**
 * Проблема с подписью — null, если всё в порядке.
 *
 * Подпись в коде маркировки — это **текст Base64**: 44 символа на 32 байта
 * (или 88 на 64). Сырые байты такой же длины подписью не считаются: ими
 * забивается любой мусор, попавший в хвост, а подпись должна быть узнаваемой.
 *
 * (92) — полная подпись: ровно 32 байта (или 64).
 * (93) — хвост: у лекарств он тоже полный, а у БАД код укороченный и вместо
 * (91)/(92) в нём несколько байт подписи. «Честный знак» такие коды принимает,
 * поэтому короткий (93) ошибкой не считаем — мусорный хвост отсеивается
 * отсутствием самой группы.
 *
 * Но короткая подпись возможна только в маленьком символе: в 32×32 и
 * 36×36 подпись всегда полная. Там короткий (93) — верный признак того, что
 * хвост прочитан неверно, и такой код показывать нельзя.
 *
 * `capacity` — ёмкость символа в кодовых словах данных (если известна).
 */
export function signatureProblem(ai: string, value: string, capacity?: number): string | null {
  if (!looksBase64(value)) {
    return (
      `AI (${ai}): подпись должна быть записана текстом Base64 — ` +
      `${SIGNATURE_BYTES} байт (${SIGNATURE_CHARS} символов).`
    );
  }
  const length = signatureLength(value);
  if (length === null) {
    return `AI (${ai}): значение не похоже на криптографическую подпись.`;
  }
  if (length === SIGNATURE_BYTES || length === SIGNATURE_BYTES * 2) return null;
  if (
    ai === '93' &&
    length >= SHORT_SIGNATURE_MIN &&
    length <= SHORT_SIGNATURE_MAX
  ) {
    if (capacity !== undefined && capacity >= FULL_SIGNATURE_MIN_CAPACITY) {
      return (
        `AI (93): укороченная подпись (${length} байт) в символе на ${capacity} ` +
        'кодовых слов невозможна — там подпись полная (32 байта), хвост прочитан неверно.'
      );
    }
    return null;
  }
  if (ai === '93') {
    return (
      `AI (93): подпись должна быть ${SIGNATURE_BYTES} байт, получено ${length} ` +
      `(укороченный хвост — от ${SHORT_SIGNATURE_MIN} до ${SHORT_SIGNATURE_MAX} байт).`
    );
  }
  return `AI (${ai}): подпись должна быть ${SIGNATURE_BYTES} байт, получено ${length}.`;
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
    for (const signature of signatures) {
      const problem = signatureProblem(signature.ai, signature.value, expected.capacity);
      if (problem) problems.push(problem);
    }
  }

  // Сверка с тем, что указано на этикетке.
  const expectedGtin = expected.gtin?.replace(/\D/g, '') ?? '';
  if (expectedGtin && gtins.length === 1 && gtins[0].value !== expectedGtin) {
    problems.push(`AI (01): в коде ${gtins[0].value}, а на этикетке ${expectedGtin}.`);
  }
  const expectedSn = expected.sn?.trim() ?? '';
  if (expectedSn && serials.length === 1 && serials[0].value !== expectedSn) {
    // Серийный номер сверяется мягко: символы, которые выглядят одинаково
    // («l» и «1», «O» и «0»), не считаются расхождением — их путает и
    // распознавание, и человек при наборе. Строгое расхождение остаётся
    // только когда символы действительно разные.
    if (!looksSame(serials[0].value, expectedSn)) {
      problems.push('AI (21): серийный номер в коде не совпадает с указанным на этикетке.');
    }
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
