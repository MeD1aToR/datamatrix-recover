/**
 * Инвентаризация: правила позиции и точная пересборка символа.
 *
 * Зачем. Прочитанный код — это текст. Чтобы показать на экране символ, который
 * прочитает касса, код нужно собрать заново: тот же текст, тот же режим GS1,
 * те же разделители, тот же способ кодирования. Тогда символ на экране совпадает
 * с символом на упаковке — модуль в модуль, — а не похож на него.
 *
 * Совпадение получается тем точнее, чем ближе режим к исходному: коды
 * «Честного знака» закодированы в ASCII-режиме (цифры — по одному кодовому
 * слову на пару), с меткой GS1 в первой позиции и разделителем групп в виде
 * символа GS. Именно этот режим и используется здесь.
 */

import { buildSymbol, bySize } from './dm';
import { encodeHighLevel } from './dmEncode';
import { parseGs1ElementString, type Gs1Element } from './gs1';

/** Позиция инвентаризации: один код маркировки. */
export interface InventoryItem {
  /** Идентификатор позиции: время добавления и порядковый номер. */
  id: string;
  /** Содержимое кода как прочитано: с разделителями GS. */
  text: string;
  /** Код в режиме GS1 (идентификатор ]d2). */
  gs1: boolean;
  /** Сколько раз код встретился при сканировании. */
  count: number;
  /** Когда позиция добавлена, мс. */
  addedAt: number;
}

/** Собранный символ позиции. */
export interface InventorySymbol {
  /** Матрица модулей: 1 — тёмный модуль. */
  matrix: number[][];
  /** Размер символа в модулях. */
  size: number;
  /** Сколько кодовых слов заняло содержимое. */
  codewords: number;
}

/**
 * Байты содержимого кода.
 *
 * Символы берутся как есть, разделитель GS (0x1D) остаётся разделителем:
 * кодировщик сам превратит его в нужное кодовое слово.
 */
export function contentBytes(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 127) throw new Error('содержимое содержит не-ASCII символ');
    out.push(code);
  }
  return Uint8Array.from(out);
}

/**
 * Размеры символов, которые применяются в маркировке «Честного знака».
 *
 * Символ показывается на экране телефона, и его читает кассовый терминал:
 * значит, размер должен быть из того же ряда, что и коды на упаковке, — от
 * 20×20 (мелкая маркировка) до 48×48 (крупная).
 *
 * Ряд неполный: в ISO 16022 между 26 и 32 нет квадратных размеров, поэтому
 * «28» в коде маркировки не встречается.
 */
export const INVENTORY_SIZES = [20, 22, 24, 26, 32, 36, 40, 44, 48];

/**
 * Размер символа для содержимого.
 *
 * Берётся наименьший размер из ряда «Честного знака», в который содержимое
 * помещается. Размер исходного символа в данных не записан — Data Matrix его
 * не кодирует, — поэтому выбирается тот, который гарантированно читается
 * терминалом.
 *
 * null — содержимое не помещается даже в 48×48.
 */
export function inventorySizeFor(codewords: number): number | null {
  for (const size of INVENTORY_SIZES) {
    if (bySize(size).dataCapacity >= codewords) return size;
  }
  return null;
}

/**
 * Собирает символ из прочитанного содержимого.
 *
 * `size` — размер символа в модулях. Если он не задан, берётся наименьший подходящий
 * из ряда «Честного знака» (см. `inventorySizeFor`).
 *
 * null — собрать нечего: содержимое пустое, в нём есть символы вне ASCII
 * или оно не помещается в символ.
 */
export function buildInventorySymbol(
  text: string,
  gs1: boolean,
  size?: number,
): InventorySymbol | null {
  let bytes: Uint8Array;
  try {
    bytes = contentBytes(text);
  } catch {
    return null;
  }
  if (!bytes.length) return null;
  try {
    const encoded = encodeHighLevel(bytes, { gs1, mode: 'ascii', separator: 'gs' });
    const chosen = size ?? inventorySizeFor(encoded.codewords.length);
    if (!chosen) return null;
    if (bySize(chosen).dataCapacity < encoded.codewords.length) return null;
    return {
      matrix: buildSymbol(encoded.codewords, bySize(chosen)),
      size: chosen,
      codewords: encoded.codewords.length,
    };
  } catch {
    return null;
  }
}

/** Разбор содержимого на группы AI. */
export function inventoryElements(text: string): Gs1Element[] {
  try {
    return parseGs1ElementString(text).elements;
  } catch {
    return [];
  }
}

/** Короткая подпись позиции: GTIN и серийный номер. */
export interface InventoryLabel {
  /** GTIN товара (01 или 02). */
  gtin?: string;
  /** Серийный номер (21). */
  sn?: string;
}

/** GTIN и серийный номер позиции — чтобы человек узнал товар, не читая код. */
export function inventoryLabel(text: string): InventoryLabel {
  const elements = inventoryElements(text);
  const gtin = elements.find((e) => e.ai === '01' || e.ai === '02')?.value;
  const sn = elements.find((e) => e.ai === '21')?.value;
  return { gtin, sn };
}

/**
 * Содержимое позиции без разделителей — для показа человеком.
 */
export function inventoryText(text: string): string {
  return text.replace(/[\u001D]/g, ' ');
}
