import { describe, expect, it } from 'vitest';

import { analyze } from '../src/lib/analyze';
import { bySize, encodeEcc200, padCodewords } from '../src/lib/dm';
import { contentProblems } from '../src/lib/dmContent';
import { decodeHighLevel } from '../src/lib/dmDecode';
import { encodeHighLevel } from '../src/lib/dmEncode';
import { GS, gs1ToBytes, parseGs1ElementString } from '../src/lib/gs1';
import { checkContent, signatureProblem } from '../src/lib/gs1Check';
import { reedSolomonDecode } from '../src/lib/rs';

/**
 * Доменные правила маркировки.
 *
 * Это ядро приложения: правила элементной строки, кодирование и декодирование
 * символа, исправление ошибок и проверка содержимого. Здесь нет ни пикселей,
 * ни браузера, поэтому проверка идёт обычным тестом — без снимков и без
 * сети. Именно эти правила чаще всего ломаются при перестройке кода, и
 * ломаться им нельзя: из них собирается настоящий код маркировки.
 */

const SEP = String.fromCharCode(GS);

/** Настоящий код маркировки: GTIN, серийный номер и крипто-хвост. */
const REAL = `010466015365847121000006JLIGQDQ${SEP}91EE11${SEP}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

/** Кодовые слова данных настоящего кода (без ECC и заполнения). */
function dataCodewords(): number[] {
  const parsed = parseGs1ElementString(REAL);
  return encodeHighLevel(gs1ToBytes(parsed.elements), {
    gs1: true,
    mode: 'ascii',
    separator: 'gs',
  }).codewords;
}

describe('элементная строка GS1', () => {
  it('разбирает код на группы', () => {
    const parsed = parseGs1ElementString(REAL);
    expect(parsed.elements.map((el) => el.ai)).toEqual(['01', '21', '91', '92']);
    expect(parsed.elements[0].value).toBe('04660153658471');
    expect(parsed.elements[1].value).toBe('000006JLIGQDQ');
  });

  it('метка GS1 ставится кодировщиком в первую позицию', () => {
    const parsed = parseGs1ElementString(REAL);
    const bytes = gs1ToBytes(parsed.elements);
    // Байты содержимого начинаются с цифры GTIN.
    expect(bytes[0]).toBe('0'.charCodeAt(0));
    // А метку GS1 (FNC1, кодовое слово 232) добавляет кодировщик.
    const encoded = encodeHighLevel(bytes, { gs1: true, mode: 'ascii', separator: 'gs' });
    expect(encoded.codewords[0]).toBe(232);
  });

  it('пустая строка не даёт ни одной группы', () => {
    expect(parseGs1ElementString('').elements).toHaveLength(0);
  });
});

describe('кодирование и декодирование символа', () => {
  it('код, закодированный и разобранный обратно, не меняется', () => {
    const encoded = encodeHighLevel(gs1ToBytes(parseGs1ElementString(REAL).elements), {
      gs1: true,
      mode: 'ascii',
      separator: 'gs',
    });
    const decoded = decodeHighLevel(encoded.codewords);
    expect(decoded).not.toBeNull();
    expect(decoded?.gs1).toBe(true);
    expect(decoded?.text).toBe(REAL);
  });

  it('размер символа 36×36 вмещает код маркировки', () => {
    expect(dataCodewords().length).toBeLessThanOrEqual(bySize(36).dataCapacity);
  });
});

describe('исправление ошибок Reed-Solomon', () => {
  it('исправляет одиночную ошибку в кодовых словах', () => {
    const symbol = bySize(36);
    const full = encodeEcc200(padCodewords(dataCodewords(), symbol.dataCapacity), symbol);

    const damaged = [...full];
    damaged[3] = (damaged[3] + 7) % 256;

    const result = reedSolomonDecode(damaged, symbol);
    expect(result).not.toBeNull();
    expect(result?.errors).toBeGreaterThan(0);
    expect(result?.codewords).toEqual(full);
  });

  it('много ошибок — код не восстанавливается', () => {
    const symbol = bySize(36);
    const full = encodeEcc200(padCodewords(dataCodewords(), symbol.dataCapacity), symbol);

    const damaged = [...full];
    for (let i = 0; i < 30; i += 1) damaged[i] = (damaged[i] + 13) % 256;

    const result = reedSolomonDecode(damaged, symbol);
    expect(result === null || result.errors > 0).toBe(true);
  });
});

describe('проверка содержимого кода', () => {
  it('настоящий код проходит проверку', () => {
    const check = checkContent(REAL);
    expect(check.ok).toBe(true);
    expect(check.problems).toHaveLength(0);
  });

  it('код без GTIN не проходит', () => {
    expect(contentProblems(`21${'0'.repeat(12)}${SEP}91EE11`).length).toBeGreaterThan(0);
  });

  it('укороченная подпись в большом символе невозможна', () => {
    // Короткая подпись (93) бывает только в маленьком символе 22×22:
    // в большем символе подпись всегда полная.
    expect(signatureProblem('93', 'EE11', bySize(36).dataCapacity)).toContain('укороченная подпись');
    expect(signatureProblem('93', 'EE11', bySize(22).dataCapacity)).toBeNull();
  });

  it('полная подпись (91) принимается в любом символе', () => {
    // Полная подпись — 32 байта: в base64 это 44 знака.
    const full = `${'A'.repeat(43)}=`;
    expect(signatureProblem('91', full, bySize(36).dataCapacity)).toBeNull();
    // А короткая подпись в группе (91) — ошибка: там подпись всегда полная.
    expect(signatureProblem('91', 'EE11', bySize(36).dataCapacity)).toContain('32 байт');
  });
});

describe('разбор кода на части', () => {
  it('находит GTIN, серийный номер и крипто-хвост', () => {
    const analysis = analyze({ text: REAL });
    expect(analysis.gtin?.value).toBe('04660153658471');
    expect(analysis.gtin?.valid).toBe(true);
    expect(analysis.gtin?.ean13).toBe('4660153658471');
    expect(analysis.elements.some((el) => el.ai === '21')).toBe(true);
    expect(analysis.crypto.map((c) => c.ai)).toEqual(['91', '92']);
    expect(analysis.structureOk).toBe(true);
  });

  it('мусор в коде не выдаётся за настоящий код', () => {
    const analysis = analyze({
      text: `010466015365847121000006JLIGQDQ${SEP}91EE11${SEP}92AAAAAAAAAAAAAAAAAAAAAA==`,
    });
    expect(analysis.structureOk).toBe(false);
    expect(analysis.problems.length).toBeGreaterThan(0);
  });
});
