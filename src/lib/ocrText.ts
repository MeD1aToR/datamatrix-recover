/**
 * Разбор распознанного текста: где в нём GTIN и где серийный номер.
 *
 * Этикетка — это не «одна строка данных», а мешанина текста: название,
 * состав, вес, телефон, сам код. GTIN и серийный номер надо выбрать из этого
 * правильно, иначе в код подставится чужое значение.
 *
 * Как выбирается GTIN. Он всегда состоит из цифр и у него есть контрольная
 * цифра — это самый надёжный признак: строка из 13 или 14 цифр, у которой
 * сходится контрольная цифра, почти наверняка GTIN. Если OCR спутал цифру с
 * похожей буквой («O» вместо «0»), та же проверка отсекает неверные замены:
 * перебор «буква → цифра» даёт ровно один вариант, у которого сходится
 * контрольная цифра.
 *
 * Как выбирается серийный номер. Это буквенно-цифровая строка, и признаков у
 * неё мало, поэтому за основу берётся положение: серийный номер на этикетке
 * стоит рядом с GTIN или под ним, а не в верхней части рекламного текста.
 * Строки с пометкой «SN» или «S/N» получают приоритет.
 */

import { isValidGtin } from './gtin';
import { ambiguousLetters } from './ocrSimilar';

/** Прямоугольник распознанного текста на снимке. */
export interface OcrBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Распознанная строка текста. */
export interface OcrLine {
  text: string;
  box: OcrBox;
  /** Уверенность распознавания, 0..1. */
  confidence?: number;
}

/** Найденное поле: GTIN или серийный номер. */
export interface OcrField {
  kind: 'gtin' | 'sn';
  /** Значение поля. */
  value: string;
  /** Индекс строки, из которой значение взято. */
  line: number;
  /** Что в распознавании сомнительно. */
  warnings: string[];
  /** Насколько приложение уверено в значении, 0..1. */
  confidence: number;
  /** Откуда взято значение: вся строка или часть строки. */
  source: string;
}

/** Итог разбора. */
export interface OcrAnalysis {
  /** GTIN, если найден. */
  gtin: OcrField | null;
  /** Серийный номер, если найден. */
  sn: OcrField | null;
  /** Остальные строки: показать пользователю, чтобы он выбрал сам. */
  others: OcrLine[];
}

/** Буквы, которые OCR путает с цифрами: только они могут быть частью GTIN. */
const CONFUSABLE = 'ODQILZASGB';

/** Пометки, по которым на этикетке находят серийный номер. */
const SN_MARKERS = ['sn', 's/n', 'serial', 'серийн', 'серийный', 'номер'];

/**
 * Кандидат в GTIN: строка из цифр и похожих букв.
 *
 * Из букв берутся только те, что путают с цифрами: GTIN — строго цифры,
 * любая другая буква означает, что это не GTIN. Каждая ячейка — либо цифра,
 * либо буква-кандидат (помечена знаком «?»).
 */
function digitCandidates(text: string): { cells: string[]; replaced: number }[] {
  const out: { cells: string[]; replaced: number }[] = [];
  let cells: string[] = [];
  let replaced = 0;
  const flush = (): void => {
    if (cells.length >= 8) out.push({ cells, replaced });
    cells = [];
    replaced = 0;
  };
  for (const raw of text) {
    const char = raw.toUpperCase();
    if (char >= '0' && char <= '9') {
      cells.push(char);
      continue;
    }
    if (CONFUSABLE.includes(char)) {
      cells.push(`?${char}`);
      replaced += 1;
      continue;
    }
    flush();
  }
  flush();
  return out;
}

/** Буквы, которые путают с цифрами: во что каждую из них превращают. */
const LETTER_TO_DIGITS: Record<string, string[]> = {
  O: ['0'],
  D: ['0'],
  Q: ['0', '9'],
  I: ['1'],
  L: ['1'],
  Z: ['2'],
  A: ['4'],
  S: ['5'],
  G: ['6', '9'],
  B: ['8'],
};

/** Варианты цифр для куска с похожими буквами. */
function digitVariants(cells: string[]): string[] {
  const positions: number[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i].startsWith('?')) positions.push(i);
  }
  if (!positions.length) return [cells.join('')];
  const out: string[] = [];
  const recurse = (index: number, current: string[]): void => {
    if (out.length >= 64) return;
    if (index === positions.length) {
      out.push(current.join(''));
      return;
    }
    const letter = current[positions[index]].slice(1);
    for (const digit of LETTER_TO_DIGITS[letter] ?? []) {
      current[positions[index]] = digit;
      recurse(index + 1, current);
    }
  };
  recurse(0, [...cells]);
  return [...new Set(out)];
}

/** Разбирает GTIN из строки: цифры, EAN-13 или UPC-A. */
function gtinFromLine(
  text: string,
): { value: string; warnings: string[]; confidence: number } | null {
  for (const piece of digitCandidates(text)) {
    for (const digits of digitVariants(piece.cells)) {
      if (digits.length === 14) {
        if (isValidGtin(digits)) {
          const warnings =
            piece.replaced > 0
              ? [`В распознавании буквы заменены на похожие цифры (${piece.replaced} шт.)`]
              : [];
          return { value: digits, warnings, confidence: piece.replaced > 0 ? 0.8 : 1 };
        }
      }
      if (digits.length === 13 && isValidGtin(digits)) {
        return {
          value: `0${digits}`,
          warnings: ['На этикетке распознан EAN-13 — добавлен ведущий ноль до GTIN-14'],
          confidence: 0.9,
        };
      }
      if (digits.length === 12 && isValidGtin(digits)) {
        return {
          value: `0${digits}`,
          warnings: ['На этикетке распознан UPC-A — добавлены ведущие нули до GTIN-14'],
          confidence: 0.7,
        };
      }
    }
  }
  return null;
}

/** Значение серийного номера из строки: строка целиком или часть после пометки. */
function snFromLine(text: string): { value: string; source: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const marker of SN_MARKERS) {
    const at = lower.indexOf(marker);
    if (at < 0) continue;
    const rest = trimmed.slice(at + marker.length).replace(/^[\s:=\-–—.]+/, '').trim();
    if (!rest) continue;
    const value = rest.split(/\s+/)[0];
    if (value.length >= 3) return { value, source: trimmed };
  }
  // Номер может быть разбит пробелом («5DSb8sq; kC7;s»): если строка без
  // пробелов состоит из допустимых символов, берём её целиком — так номер
  // не потеряет половину.
  const joined = trimmed.replace(/\s+/g, '');
  if (joined.length >= 4 && joined.length <= 24 && [...joined].every((c) => isSnChar(c))) {
    return { value: joined, source: trimmed };
  }
  const value = trimmed.split(/\s+/).find((part) => part.length >= 3);
  if (!value) return null;
  return { value, source: trimmed };
}

/** Допустим ли символ в серийном номере. */
function isSnChar(char: string): boolean {
  return /[0-9A-Za-z;:/._\-]/.test(char);
}

/** Расстояние между центрами строк по вертикали. */
function verticalGap(a: OcrLine, b: OcrLine): number {
  const centerA = a.box.y + a.box.height / 2;
  const centerB = b.box.y + b.box.height / 2;
  return Math.abs(centerA - centerB);
}

/**
 * Разбирает распознанные строки: ищет GTIN и серийный номер.
 *
 * Пустые строки и строки короче трёх символов пропускаются: они ничего не
 * дают и только мешают в списке.
 */
export function analyzeOcr(lines: OcrLine[]): OcrAnalysis {
  const usable = lines.filter((line) => line.text.trim().length >= 3);
  const others: OcrLine[] = [];

  // 1. GTIN: строка с цифрами, у которой сошлась контрольная цифра.
  let gtin: OcrField | null = null;
  let gtinLine = -1;
  for (let i = 0; i < usable.length; i += 1) {
    const found = gtinFromLine(usable[i].text);
    if (!found) continue;
    const confidence = Math.min(found.confidence, usable[i].confidence ?? 1);
    if (!gtin || confidence > gtin.confidence) {
      gtin = { kind: 'gtin', value: found.value, line: i, warnings: found.warnings, confidence, source: usable[i].text.trim() };
      gtinLine = i;
    }
  }

  // 2. Серийный номер: строки рядом с GTIN или с пометкой «SN».
  const candidates: { field: OcrField; score: number }[] = [];
  for (let i = 0; i < usable.length; i += 1) {
    if (i === gtinLine) continue;
    const found = snFromLine(usable[i].text);
    if (!found) continue;
    const value = found.value;
    if (![...value].every((char) => isSnChar(char))) continue;
    if (gtin && value === gtin.value) continue;
    const warnings: string[] = [];
    const ambiguous = ambiguousLetters(value);
    if (ambiguous.length) {
      warnings.push(`Неоднозначные символы: ${ambiguous.join(', ')} — сверьте с этикеткой`);
    }
    let score = 0;
    const lower = usable[i].text.toLowerCase();
    if (SN_MARKERS.some((marker) => lower.includes(marker))) score += 100;
    if (gtinLine >= 0) {
      const gap = verticalGap(usable[i], usable[gtinLine]);
      score += Math.max(0, 60 - gap / 4);
      if (usable[i].box.y > usable[gtinLine].box.y) score += 20;
    }
    if (value.length >= 6 && value.length <= 14) score += 15;
    candidates.push({
      field: {
        kind: 'sn',
        value,
        line: i,
        warnings,
        confidence: Math.min(usable[i].confidence ?? 0.8, score > 80 ? 0.9 : 0.6),
        source: found.source,
      },
      score,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const sn = candidates.length ? candidates[0].field : null;

  // 3. Остальные строки — показать пользователю.
  const used = new Set<number>();
  if (gtin) used.add(gtin.line);
  if (sn) used.add(sn.line);
  for (let i = 0; i < usable.length; i += 1) {
    if (!used.has(i)) others.push(usable[i]);
  }

  return { gtin, sn, others };
}
