import { describe, expect, it } from 'vitest';

import {
  GS,
  aiTitle,
  encodeAscii,
  gs1ToBytes,
  normalizeInput,
  parseGs1ElementString,
  parseGs1Flexible,
  parseGs1Notation,
} from '../gs1';
import { countryByPrefix, gtin14ToEan13, gtinCheckDigit, isValidGtin } from '../gtin';

const ELEMENT_STRING = `010466015365847121000006JLIGQDQ${String.fromCharCode(GS)}91EE11${String.fromCharCode(
  GS,
)}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

describe('Разбор элементной строки', () => {
  it('выделяет группы AI и их значения', () => {
    const { elements } = parseGs1ElementString(ELEMENT_STRING);
    expect(elements.map((e) => e.ai)).toEqual(['01', '21', '91', '92']);
    expect(elements[0].value).toBe('04660153658471');
    expect(elements[1].value).toBe('000006JLIGQDQ');
    expect(elements[2].value).toBe('EE11');
    expect(elements[3].value).toBe('DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=');
  });

  it('считает разделители', () => {
    const { separatorCount } = parseGs1ElementString(ELEMENT_STRING);
    expect(separatorCount).toBe(2);
  });

  it('читает значение AI фиксированной длины ровно по длине', () => {
    const { elements } = parseGs1ElementString('0104660153658471');
    expect(elements[0]).toMatchObject({ ai: '01', value: '04660153658471' });
  });

  it('понимает даты и номера партий', () => {
    const { elements } = parseGs1ElementString('11250101' + String.fromCharCode(GS) + '10LOT42');
    expect(elements[0]).toMatchObject({ ai: '11', value: '250101' });
    expect(elements[1]).toMatchObject({ ai: '10', value: 'LOT42' });
  });

  it('даёт названия AI', () => {
    expect(aiTitle('01')).toContain('GTIN');
    expect(aiTitle('92')).toContain('подпись');
  });
});

describe('Нормализация ввода', () => {
  it('убирает пробелы и переводы строк', () => {
    expect(normalizeInput('  0104660153658471\n')).toBe('0104660153658471');
  });

  it('преобразует <GS> в разделитель GS', () => {
    expect(normalizeInput('0104660153658471<GS>10LOT')).toBe(
      `0104660153658471${String.fromCharCode(GS)}10LOT`,
    );
  });
});

describe('Сборка элементной строки', () => {
  it('ставит разделитель только после групп переменной длины', () => {
    const elements = parseGs1Notation('(01)04660153658471(21)ABC(10)LOT');
    const bytes = gs1ToBytes(elements);
    // (01) фиксированной длины — разделителя нет; (21) переменной — разделитель есть;
    // (10) последняя — завершающего разделителя нет.
    expect(Buffer.from(bytes).toString('latin1')).toBe('010466015365847121ABC\x1d10LOT');
  });

  it('не ставит завершающий разделитель по умолчанию', () => {
    const bytes = gs1ToBytes(parseGs1Notation('(21)ABC'));
    expect(bytes[bytes.length - 1]).not.toBe(GS);
  });

  it('кодирует GS как кодовое слово 30, а FNC1-разделитель как 232', () => {
    const withGs = encodeAscii(gs1ToBytes(parseGs1Notation('(21)ABC(10)LOT')), {
      fnc1First: true,
    });
    const withFnc1 = encodeAscii(gs1ToBytes(parseGs1Notation('(21)ABC(10)LOT')), {
      fnc1First: true,
      fnc1Separators: true,
    });
    expect(withGs).toContain(30);
    expect(withFnc1).toContain(232);
  });
});

describe('Разбор кода, скопированного человеком', () => {
  const EXPECTED = ['01', '21', '91', '92'];

  it('понимает разделитель, написанный словом GS', () => {
    const { elements } = parseGs1Flexible(
      '0104660000000015 21Qx7Ty2Lm9Pd4Z GS 91EE06 GS 92ZGVtby10cnVlbWFyay1zaXRl',
    );
    expect(elements.map((e) => e.ai)).toEqual(EXPECTED);
    expect(elements[0].value).toBe('04660000000015');
    expect(elements[1].value).toBe('Qx7Ty2Lm9Pd4Z');
    expect(elements[2].value).toBe('EE06');
    expect(elements[3].value).toBe('ZGVtby10cnVlbWFyay1zaXRl');
  });

  it('собирает группы, даже если разделители потерялись', () => {
    const { elements } = parseGs1Flexible('0104660000000015 21Qx7Ty2Lm9Pd4Z 91EE06');
    expect(elements.map((e) => e.ai)).toEqual(['01', '21', '91']);
    expect(elements[1].value).toBe('Qx7Ty2Lm9Pd4Z');
    expect(elements[2].value).toBe('EE06');
  });

  it('работает с настоящими разделителями GS', () => {
    const { elements } = parseGs1Flexible(
      `0104660000000015${String.fromCharCode(GS)}21Qx7Ty2Lm9Pd4Z`,
    );
    expect(elements.map((e) => e.ai)).toEqual(['01', '21']);
    expect(elements[1].value).toBe('Qx7Ty2Lm9Pd4Z');
  });

  it('не разрывает base64-хвост, если в нём встречается GS', () => {
    const { elements } = parseGs1Flexible('0104660000000015 92QlNHUlRR2xXVkt1Zz09');
    expect(elements.map((e) => e.ai)).toEqual(['01', '92']);
    expect(elements[1].value).toBe('QlNHUlRR2xXVkt1Zz09');
  });

  it('одиночная строка без разделителей разбирается по правилам AI', () => {
    const { elements } = parseGs1Flexible('010466000000001521Qx7Ty2Lm9Pd4Z');
    expect(elements.map((e) => e.ai)).toEqual(['01', '21']);
    expect(elements[1].value).toBe('Qx7Ty2Lm9Pd4Z');
  });
});

describe('GTIN', () => {
  it('считает контрольную цифру', () => {
    expect(gtinCheckDigit('0466015365847')).toBe(1);
    expect(gtinCheckDigit('0460000000001')).toBe(5);
  });

  it('проверяет корректность GTIN-14', () => {
    expect(isValidGtin('04660153658471')).toBe(true);
    expect(isValidGtin('04660153658472')).toBe(false);
  });

  it('приводит GTIN-14 к EAN-13', () => {
    // GTIN-14 = индикатор «0» + GTIN-13 (с той же контрольной цифрой).
    expect(gtin14ToEan13('04660153658471')).toBe('4660153658471');
    expect(gtin14ToEan13('04660153658472')).toBeNull();
    // Ненулевой индикатор — товар не является самостоятельным GTIN-13.
    expect(gtin14ToEan13('14660153658471')).toBeNull();
  });

  it('определяет страну по префиксу GS1', () => {
    expect(countryByPrefix('460')).toBe('Россия');
    expect(countryByPrefix('999')).toBeNull();
  });
});
