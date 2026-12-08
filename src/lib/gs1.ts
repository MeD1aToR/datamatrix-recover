/**
 * GS1: элементная строка — разбор, сборка, кодирование в ASCII-режим ISO 16022.
 *
 * Неочевидное: FNC1 в первой позиции обязателен (иначе символ читается как обычный
 * текст, а не GS1); разделитель групп — FNC1 (232) или GS (0x1D), пробел разделителем
 * не является; AI фиксированной длины разделителя не требует; одиночная цифра
 * кодируется как «код + 1», а не как 130 + 0.
 */

export const GS = 0x1d;
export const CODEWORD_GS = 30;
export const CODEWORD_FNC1 = 232;
const CODE_GS_CODEWORD = CODEWORD_GS;

/** AI с фиксированной длиной значения. Остальные — переменной длины. */
export const FIXED_LEN_AI: Record<string, number> = {
  '00': 18,
  '01': 14,
  '02': 14,
  '03': 14,
  '11': 6,
  '12': 6,
  '13': 6,
  '15': 6,
  '16': 6,
  '17': 6,
  '20': 2,
  '41': 30,
  '410': 30,
  '411': 30,
  '412': 30,
  '413': 30,
  '414': 30,
  '415': 30,
  '416': 30,
  '417': 30,
  '8018': 18,
  '8100': 6,
  '8101': 10,
  '8102': 2,
};

export interface AiDefinition {
  ai: string;
  title: string;
  /** Фиксированная длина значения, если она есть. */
  fixedLength?: number;
  hint?: string;
}

/** Справочник AI, встречающихся в маркировке «Честного знака». */
export const AI_DEFINITIONS: AiDefinition[] = [
  { ai: '00', title: 'SSCC — код транспортной упаковки', fixedLength: 18, hint: 'короб, паллета' },
  { ai: '01', title: 'GTIN-14 — код товара', fixedLength: 14, hint: 'основной идентификатор' },
  { ai: '02', title: 'GTIN-14 товара в упаковке', fixedLength: 14 },
  { ai: '03', title: 'GTIN-14 с составом', fixedLength: 14 },
  { ai: '10', title: 'Номер партии / лота' },
  { ai: '11', title: 'Дата производства', fixedLength: 6, hint: 'ГГММДД' },
  { ai: '12', title: 'Дата производства (повторная)', fixedLength: 6 },
  { ai: '13', title: 'Дата упаковки', fixedLength: 6, hint: 'ГГММДД' },
  { ai: '15', title: 'Срок годности «до»', fixedLength: 6, hint: 'ГГММДД' },
  { ai: '16', title: 'Срок годности (повторный)', fixedLength: 6 },
  { ai: '17', title: 'Срок годности', fixedLength: 6, hint: 'ГГММДД' },
  { ai: '20', title: 'Вариант товара', fixedLength: 2 },
  { ai: '21', title: 'Серийный номер', hint: 'уникальный номер экземпляра' },
  { ai: '22', title: 'Кодовое обозначение товара (CPV)' },
  { ai: '30', title: 'Количество', hint: 'до 8 цифр' },
  { ai: '37', title: 'Количество единиц товара в упаковке' },
  { ai: '90', title: 'Внутренний код компании — 90' },
  { ai: '91', title: 'Ключ подписи (внутренний код 91)' },
  { ai: '92', title: 'Криптографическая подпись кода', hint: 'крипто-хвост' },
  { ai: '93', title: 'Внутренний код компании — 93' },
  { ai: '94', title: 'Внутренний код компании — 94' },
  { ai: '95', title: 'Внутренний код компании — 95' },
  { ai: '96', title: 'Внутренний код компании — 96' },
  { ai: '97', title: 'Внутренний код компании — 97' },
  { ai: '98', title: 'Внутренний код компании — 98' },
  { ai: '99', title: 'Внутренний код компании — 99' },
  { ai: '235', title: 'Код товара по ТН ВЭД' },
  { ai: '240', title: 'Дополнительные сведения' },
  { ai: '241', title: 'Серия / дополнительные сведения' },
  { ai: '242', title: 'Дополнительные сведения' },
  { ai: '243', title: 'Дополнительные сведения' },
  { ai: '246', title: 'Дополнительные сведения' },
  { ai: '247', title: 'Дополнительные сведения' },
  { ai: '250', title: 'Дополнительные сведения' },
  { ai: '251', title: 'Дополнительные сведения' },
  { ai: '253', title: 'Дополнительные сведения' },
  { ai: '254', title: 'Дополнительные сведения' },
  { ai: '255', title: 'Дополнительные сведения' },
];

const AI_BY_CODE = new Map<string, AiDefinition>(AI_DEFINITIONS.map((d) => [d.ai, d]));

export function aiTitle(ai: string): string {
  return AI_BY_CODE.get(ai)?.title ?? `Прикладной идентификатор ${ai}`;
}

export function aiHint(ai: string): string | undefined {
  return AI_BY_CODE.get(ai)?.hint;
}

/** Фиксированная длина значения AI или undefined, если длина переменная. */
export function fixedLength(ai: string): number | undefined {
  return FIXED_LEN_AI[ai];
}

export interface Gs1Element {
  ai: string;
  value: string;
  /** Значение обрезано по фиксированной длине AI. */
  truncated?: boolean;
  /** AI не найден в справочнике. */
  unknown?: boolean;
}

export interface Gs1ParseResult {
  elements: Gs1Element[];
  /** Число разделителей GS. */
  separatorCount: number;
  /** Замечания по структуре. */
  warnings: string[];
}

// ------------------------------------------------------------- нотация (AI)значение

/** '(01)0466...(21)xxx' -> [{ai:'01', value:'0466...'}, ...] */
export function parseGs1Notation(text: string): Gs1Element[] {
  const elements: Gs1Element[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] !== '(') {
      if (/\s/.test(text[i])) {
        i += 1;
        continue;
      }
      throw new Error(`неожиданный символ «${text[i]}» на позиции ${i}`);
    }
    const j = text.indexOf(')', i);
    if (j < 0) throw new Error(`не закрыта скобка AI на позиции ${i}`);
    const ai = text.slice(i + 1, j);
    if (!/^\d+$/.test(ai)) throw new Error(`AI должен быть числом, получено «${ai}»`);
    const k = text.indexOf('(', j);
    const value = k >= 0 ? text.slice(j + 1, k) : text.slice(j + 1);
    elements.push({ ai, value });
    i = j + 1 + value.length;
  }
  if (!elements.length) throw new Error('не найдено ни одной группы (AI)значение');
  return elements;
}

/** AI + значение; разделитель GS ставится после групп переменной длины. */
export function gs1ToBytes(elements: Gs1Element[], trailingSeparator = false): Uint8Array {
  const out: number[] = [];
  const last = elements.length - 1;
  elements.forEach((el, idx) => {
    for (const ch of el.ai) out.push(ch.charCodeAt(0));
    for (const ch of el.value) {
      const code = ch.charCodeAt(0);
      if (code > 127) throw new Error(`значение AI ${el.ai} содержит не-ASCII символ «${ch}»`);
      out.push(code);
    }
    const variable = FIXED_LEN_AI[el.ai] === undefined;
    if (variable && (idx < last || trailingSeparator)) out.push(GS);
  });
  return Uint8Array.from(out);
}

/** Элементная строка в виде читаемой нотации (AI)значение с видимыми разделителями. */
export function gs1ToNotation(elements: Gs1Element[], separator = '␟'): string {
  return elements.map((e) => `(${e.ai})${e.value}`).join(separator);
}

// --------------------------------------------------------------------- кодирование

export interface EncodeAsciiOptions {
  /** FNC1 в первой позиции — режим GS1 (]d2). По умолчанию true. */
  fnc1First?: boolean;
  /** Разделители групп кодовым словом FNC1 (232) вместо символа GS (30). */
  fnc1Separators?: boolean;
}

/**
 * ASCII-режим ISO 16022: пара цифр -> 130 + значение, одиночная цифра и прочий
 * ASCII -> код + 1, GS (0x1D) -> 30, FNC1-разделитель -> 232.
 */
export function encodeAscii(data: Uint8Array, options: EncodeAsciiOptions = {}): number[] {
  const { fnc1First = true, fnc1Separators = false } = options;
  const cw: number[] = [];
  if (fnc1First) cw.push(CODEWORD_FNC1);
  let i = 0;
  const n = data.length;
  while (i < n) {
    const b = data[i];
    if (b === GS) {
      cw.push(fnc1Separators ? CODEWORD_FNC1 : CODE_GS_CODEWORD);
      i += 1;
      continue;
    }
    if (b >= 48 && b <= 57 && i + 1 < n && data[i + 1] >= 48 && data[i + 1] <= 57) {
      cw.push(130 + (b - 48) * 10 + (data[i + 1] - 48));
      i += 2;
      continue;
    }
    if (b < 128) {
      cw.push(b + 1);
      i += 1;
      continue;
    }
    throw new Error(
      `байт 0x${b.toString(16).padStart(2, '0')} вне ASCII-диапазона: верхний сдвиг не реализован`,
    );
  }
  return cw;
}

// ----------------------------------------------------------------------- разбор

/** AI, которые мы умеем распознавать: из справочника и из таблицы фиксированных длин. */
const KNOWN_AI_CODES = new Set<string>([
  ...AI_BY_CODE.keys(),
  ...Object.keys(FIXED_LEN_AI),
]);

/** Первые 2–4 цифры строки как AI — только если такой AI известен. */
function detectAiAtStart(text: string): string | null {
  const m = text.match(/^\d+/);
  if (!m) return null;
  const digits = m[0];
  const candidates: string[] = [];
  if (digits.length >= 4) candidates.push(digits.slice(0, 4));
  if (digits.length >= 3) candidates.push(digits.slice(0, 3));
  candidates.push(digits.slice(0, 2));
  for (const c of candidates) {
    if (KNOWN_AI_CODES.has(c)) return c;
  }
  return null;
}

/** Явный разделитель групп в тексте: ␟, <GS>, | или отдельное слово GS. */
const SEPARATOR_TOKENS = new Set(['gs', '␟', '<gs>', '[gs]', 'gs1', 'sep']);

/** Разбирает элементную строку с разделителями GS на группы AI. */
export function parseGs1ElementString(text: string): Gs1ParseResult {
  const warnings: string[] = [];
  const elements: Gs1Element[] = [];
  const parts = text.split(String.fromCharCode(GS));
  const separatorCount = parts.length - 1;

  for (const part of parts) {
    if (!part.length) continue;
    let rest = part;
    while (rest.length) {
      const ai = detectAi(rest);
      if (!ai) {
        warnings.push(`Не удалось определить AI в начале «${rest.slice(0, 12)}…» — значение показано как есть.`);
        elements.push({ ai: '', value: rest, unknown: true });
        break;
      }
      const len = FIXED_LEN_AI[ai];
      const valueStart = ai.length;
      if (len !== undefined) {
        const value = rest.slice(valueStart, valueStart + len);
        const truncated = value.length < len;
        if (truncated) {
          warnings.push(`AI ${ai}: значение короче ${len} символов (${value.length}).`);
        }
        elements.push({ ai, value, truncated, unknown: !AI_BY_CODE.has(ai) });
        rest = rest.slice(valueStart + len);
        if (rest.length && !/^\d/.test(rest)) {
          warnings.push(`После AI ${ai} осталось «${rest.slice(0, 12)}», что не похоже на новый AI.`);
          elements.push({ ai: '', value: rest, unknown: true });
          break;
        }
      } else {
        elements.push({ ai, value: rest.slice(valueStart), unknown: !AI_BY_CODE.has(ai) });
        rest = '';
      }
    }
  }

  return { elements, separatorCount, warnings };
}

/**
 * Разбор кода, скопированного человеком: разделители бывают настоящими (0x1D),
 * написаны словом «GS» или потеряны совсем. Группы собираются по известным AI.
 */
export function parseGs1Flexible(raw: string): Gs1ParseResult {
  const withSeparators = raw.replace(/<GS>|\u241F|\|/gi, String.fromCharCode(GS));
  const tokens = withSeparators
    .split(/[\s\u001D]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const realTokens = tokens.filter((t) => !SEPARATOR_TOKENS.has(t.toLowerCase()));
  const aiTokens = realTokens.filter((t) => detectAiAtStart(t) !== null);

  if (realTokens.length > 1 && aiTokens.length >= 2) {
    const elements: Gs1Element[] = [];
    const warnings: string[] = [];
    // Текущая группа хранится в объекте: TypeScript иначе сужает тип до never.
    const state: { current: Gs1Element | null } = { current: null };

    const startGroup = (ai: string, value: string): Gs1Element => {
      const el: Gs1Element = { ai, value, unknown: ai !== '' && !AI_BY_CODE.has(ai) };
      elements.push(el);
      state.current = el;
      return el;
    };

    for (const token of realTokens) {
      let rest = token;
      while (rest.length) {
        const ai = detectAiAtStart(rest);
        if (ai === null) {
          // Не начало AI: продолжение значения группы переменной длины.
          const current = state.current;
          if (current && current.ai && FIXED_LEN_AI[current.ai] === undefined) {
            current.value += rest;
          } else {
            startGroup('', rest).unknown = true;
          }
          rest = '';
          break;
        }
        const len = FIXED_LEN_AI[ai];
        if (len === undefined) {
          startGroup(ai, rest.slice(ai.length));
          rest = '';
          break;
        }
        const value = rest.slice(ai.length, ai.length + len);
        const el = startGroup(ai, value);
        if (value.length < len) {
          el.truncated = true;
          warnings.push(`AI ${ai}: значение короче ${len} символов (${value.length}).`);
          rest = '';
          break;
        }
        rest = rest.slice(ai.length + len);
      }
    }

    return {
      elements,
      separatorCount: Math.max(0, tokens.length - realTokens.length),
      warnings,
    };
  }

  // Одиночная строка без разделителей — разбираем обычным правилом.
  return parseGs1ElementString(normalizeInput(raw));
}

/** AI по началу строки: сначала 4 цифры, потом 3, потом 2. */
function detectAi(rest: string): string | null {
  const digits = rest.match(/^\d+/);
  if (!digits) return null;
  const len = digits[0].length;
  const candidates: string[] = [];
  if (len >= 4) candidates.push(digits[0].slice(0, 4));
  if (len >= 3) candidates.push(digits[0].slice(0, 3));
  candidates.push(digits[0].slice(0, 2));

  for (const c of candidates) {
    if (AI_BY_CODE.has(c)) return c;
  }
  for (const c of candidates) {
    if (FIXED_LEN_AI[c] !== undefined) return c;
  }
  // 4-значные AI 4xx — известный диапазон GS1 (410..417), остальные не распознаём.
  if (candidates[0]?.startsWith('4') && candidates[0].length === 4) return candidates[0];
  return candidates[candidates.length - 1];
}

/**
 * Нормализует ввод: ␟, <GS>, | и отдельное слово GS -> разделитель 0x1D,
 * пробелы и переводы строк убираются.
 */
export function normalizeInput(raw: string): string {
  const gs = String.fromCharCode(GS);
  return raw
    .replace(/<GS>|\u241F|\|/gi, gs)
    // Слово GS как отдельный фрагмент — тоже разделитель. Регистр важен: base64 не пострадает.
    .replace(/(^|\s)GS(?=\s|$)/g, (_m, before: string) => before + gs)
    .replace(/\s+/g, '');
}
