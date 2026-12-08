/** Разбор кода маркировки на части: AI-группы, GTIN, SSCC, крипто-хвост, замечания. */

import {
  GS,
  aiHint,
  aiTitle,
  parseGs1Flexible,
  type Gs1Element,
} from './gs1';
import { countryByPrefix, gtin14ToEan13, gs1Prefix, isValidGtin } from './gtin';
import { checkContent } from './gs1Check';

export interface GtinInfo {
  value: string;
  valid: boolean;
  ean13: string | null;
  prefix: string | null;
  country: string | null;
}

export interface SscсInfo {
  value: string;
  valid: boolean;
}

export interface CryptoTail {
  ai: string;
  value: string;
  /** Разбор base64, если значение похоже на base64. */
  hex: string | null;
  byteLength: number | null;
}

export interface Analysis {
  /** Исходный текст как получен. */
  raw: string;
  /** Нормализованный текст (без пробелов, с разделителями GS). */
  normalized: string;
  /** Символ в режиме GS1 (FNC1 в первой позиции). */
  isGs1: boolean;
  /** Идентификатор символогии: ]d0, ]d2, ]d7, ]d8… */
  symbologyIdentifier: string | null;
  elements: Gs1Element[];
  gtin: GtinInfo | null;
  sscc: SscсInfo | null;
  crypto: CryptoTail[];
  /** Отдельные даты (AI 11/13/15/17) в удобном виде. */
  dates: { ai: string; value: string; iso: string | null }[];
  warnings: string[];
  /** Показывать ли код как GS1 (влияет на подсветку). */
  looksLikeGs1: boolean;
  /** Сходится ли структура содержимого (GTIN, серийный номер, крипто-хвост). */
  structureOk: boolean;
  /** Что в структуре не сходится. */
  problems: string[];
}

export interface AnalyzeInput {
  text: string;
  symbologyIdentifier?: string | null;
  /** Символ прочитан как GS1 (contentType === 'GS1'). */
  contentType?: string | null;
}

/** Разбирает дату YYMMDD в ISO-формат, если это похоже на дату. */
function toIsoDate(value: string): string | null {
  if (!/^\d{6}$/.test(value)) return null;
  const yy = Number(value.slice(0, 2));
  const mm = Number(value.slice(2, 4));
  const dd = Number(value.slice(4, 6));
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const year = yy >= 70 ? 1900 + yy : 2000 + yy;
  return `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function tryBase64Hex(value: string): { hex: string; byteLength: number } | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return {
      hex: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''),
      byteLength: bytes.length,
    };
  } catch {
    return null;
  }
}

/** Основной разбор кода. */
export function analyze(input: AnalyzeInput): Analysis {
  const raw = input.text ?? '';
  const warnings: string[] = [];

  const symbologyIdentifier = input.symbologyIdentifier ?? null;
  const isGs1 = symbologyIdentifier === ']d2' || symbologyIdentifier === ']d8';

  // Пробелы в исходном тексте — частая ошибка при копировании кода.
  if (/\s/.test(raw.trim())) {
    warnings.push(
      'В коде были пробелы — они убраны, а группы собраны по AI. Разделитель групп в коде — GS (0x1D).',
    );
  }

  const { elements, warnings: parseWarnings } = parseGs1Flexible(raw);
  warnings.push(...parseWarnings);

  // Каноническая элементная строка: группы, разделённые GS.
  const normalized = elements
    .map((e) => (e.ai ? `${e.ai}${e.value}` : e.value))
    .join(String.fromCharCode(GS));

  // Похоже на GS1, даже если символ прочитан без FNC1 (тогда код в «Честном знаке» не примет).
  const looksLikeGs1 = elements.length > 0 && elements.some((e) => e.ai.length >= 2 && e.ai.length <= 4);

  if (symbologyIdentifier && !isGs1 && symbologyIdentifier !== ']d0' && symbologyIdentifier !== ']d7') {
    // ]d1 — Data Matrix с ECI, не GS1.
    warnings.push(`Идентификатор символогии ${symbologyIdentifier}: символ не в режиме GS1.`);
  }
  if (symbologyIdentifier === ']d0' || symbologyIdentifier === ']d7') {
    warnings.push(
      'В символе нет FNC1 в первой позиции: код прочитан как обычный текст, а не как GS1. ' +
        '«Честный знак» такой код не примет.',
    );
  }

  // GTIN и SSCC.
  let gtin: GtinInfo | null = null;
  let sscc: SscсInfo | null = null;
  const crypto: CryptoTail[] = [];
  const dates: { ai: string; value: string; iso: string | null }[] = [];

  for (const el of elements) {
    if (el.ai === '01' && !gtin) {
      const valid = isValidGtin(el.value);
      const prefix = gs1Prefix(el.value);
      gtin = {
        value: el.value,
        valid,
        ean13: valid ? gtin14ToEan13(el.value) : null,
        prefix,
        country: prefix ? countryByPrefix(prefix) : null,
      };
      if (!/^\d{14}$/.test(el.value)) {
        warnings.push(`AI (01): ожидалось 14 цифр, получено ${el.value.length}.`);
      } else if (!valid) {
        warnings.push('AI (01): контрольная цифра GTIN не сходится.');
      }
    }
    if (el.ai === '00' && !sscc) {
      sscc = { value: el.value, valid: isValidGtin(el.value) };
      if (!/^\d{18}$/.test(el.value)) {
        warnings.push(`AI (00): ожидалось 18 цифр SSCC, получено ${el.value.length}.`);
      } else if (!sscc.valid) {
        warnings.push('AI (00): контрольная цифра SSCC не сходится.');
      }
    }
    if (el.ai === '91' || el.ai === '92' || el.ai === '93') {
      const decoded = tryBase64Hex(el.value);
      crypto.push({
        ai: el.ai,
        value: el.value,
        hex: decoded?.hex ?? null,
        byteLength: decoded?.byteLength ?? null,
      });
    }
    if (el.ai === '11' || el.ai === '13' || el.ai === '15' || el.ai === '17') {
      dates.push({ ai: el.ai, value: el.value, iso: toIsoDate(el.value) });
    }
  }

  for (const el of elements) {
    if (el.unknown && el.ai) {
      warnings.push(`AI (${el.ai}) не найден в справочнике — значение показано как есть.`);
    }
  }

  // Строгая проверка структуры: без неё мусорный хвост выглядит как настоящий код.
  const structure = checkContent(raw);

  return {
    raw,
    normalized,
    isGs1,
    symbologyIdentifier,
    elements,
    gtin,
    sscc,
    crypto,
    dates,
    warnings,
    looksLikeGs1,
    structureOk: structure.ok,
    problems: structure.problems,
  };
}

/** Человекочитаемое представление элементной строки с видимым разделителем. */
export function formatElementString(analysis: Analysis, separator = '␟'): string {
  return analysis.elements.map((e) => (e.ai ? `(${e.ai})${e.value}` : e.value)).join(separator);
}

/** Подпись AI для интерфейса. */
export function describeAi(ai: string): { title: string; hint?: string } {
  return { title: aiTitle(ai), hint: aiHint(ai) };
}

export { GS };
