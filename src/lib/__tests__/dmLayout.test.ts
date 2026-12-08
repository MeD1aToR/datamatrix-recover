import { describe, expect, it } from 'vitest';

import { bySize, padCodewords } from '../dm';
import {
  asciiWords,
  base64Codewords,
  layoutVariants,
  paddingScore,
  tailWordCounts,
} from '../dmLayout';

/**
 * Раскладка содержимого кода маркировки: длины сегментов известны, поэтому
 * границы зоны подписи и заполнения вычисляются точно.
 */
describe('раскладка содержимого', () => {
  const hints = { gtin: '03760001043051', sn: '22AVM17AP2P6H' };

  it('ASCII-разметка: пара цифр — одно слово', () => {
    expect(asciiWords('01')).toEqual([131]);
    expect(asciiWords('04660153658471').length).toBe(7);
    expect(asciiWords('EE11')).toEqual([70, 70, 141]);
  });

  it('известная часть кода состоит из нужных полей', () => {
    const layouts = layoutVariants(hints);
    // 4 варианта ключа подписи × 2 тега × (с разделителем и без) = 16.
    expect(layouts.length).toBe(16);
    // Первый вариант: ключ подписи (91) и подпись в теге (92).
    const first = layouts[0];
    expect(first.ai).toBe('92');
    expect(first.label).toContain('91');
    // FNC1 + «01»+GTIN (8) + «21»+SN (12) + GS + «91» + ключ (3) + GS + «92»
    expect(first.words.length).toBe(28);
    expect(first.words[0]).toBe(232);
    expect(first.words[21]).toBe(30);
    expect(first.words[22]).toBe(221);
    // Ключ подписи неизвестен — три слова помечены как null.
    expect(first.words.slice(23, 26)).toEqual([null, null, null]);
    expect(first.words[26]).toBe(30);
    expect(first.words[27]).toBe(222);
  });

  it('есть вариант без разделителя после серийного номера', () => {
    const layouts = layoutVariants(hints);
    const withoutSeparator = layouts.find((l) => l.label.includes('без разделителя'));
    expect(withoutSeparator).toBeDefined();
    // Без GS после (21): слова идут подряд, «91» — сразу за серийным номером.
    expect(withoutSeparator!.words.length).toBe(26);
    expect(withoutSeparator!.words[21]).toBe(221);
  });

  it('без GTIN раскладки нет', () => {
    expect(layoutVariants({ sn: '22AVM17AP2P6H' })).toHaveLength(0);
  });

  it('алфавит Base64: буквы, цифры, плюс, слэш и пары цифр', () => {
    const allowed = base64Codewords();
    expect(allowed.has('A'.charCodeAt(0) + 1)).toBe(true);
    expect(allowed.has('z'.charCodeAt(0) + 1)).toBe(true);
    expect(allowed.has('0'.charCodeAt(0) + 1)).toBe(true);
    expect(allowed.has('+'.charCodeAt(0) + 1)).toBe(true);
    expect(allowed.has('/'.charCodeAt(0) + 1)).toBe(true);
    expect(allowed.has(130)).toBe(true); // пара цифр «00»
    expect(allowed.has(229)).toBe(true); // пара цифр «99»
    // Управляющие символы и символы вне Base64 — недопустимы.
    expect(allowed.has(2)).toBe(false);
    expect(allowed.has(32)).toBe(false);
    expect(allowed.has(129)).toBe(false);
    expect(allowed.has(255)).toBe(false);
  });

  it('заполнение символа детерминировано', () => {
    const si = bySize(36);
    const fill = padCodewords(new Array(70).fill(0), si.dataCapacity).slice(70);
    expect(fill[0]).toBe(129);
    expect(fill).toHaveLength(si.dataCapacity - 70);
    // Совпадение с местом заполнения — признак правильной гипотезы.
    const codewords = new Array(si.dataCapacity).fill(0);
    for (let i = 0; i < fill.length; i += 1) codewords[70 + i] = fill[i];
    expect(paddingScore(codewords, si.dataCapacity, 70)).toBe(fill.length);
    expect(paddingScore(codewords, si.dataCapacity, 69)).toBeLessThan(fill.length);
  });

  it('подпись из 44 символов занимает 38–44 слова', () => {
    expect(tailWordCounts(44)).toEqual([38, 39, 40, 41, 42, 43, 44]);
    expect(tailWordCounts(88)).toContain(88);
  });
});
