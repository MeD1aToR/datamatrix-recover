import { describe, expect, it } from 'vitest';

import { base64Length, decodeBase64 } from '../src/lib/base64';

/**
 * Разбор Base64.
 *
 * Правило длины подписи — доменное, и оно считается одинаково в браузере, в
 * потоке и в тестах. Поэтому Base64 разбирается своим кодом, а не
 * `atob`. Чтобы своя реализация не разошлась с браузерной, тест сверяет их
 * на наборе значений: подпись в коде маркировки — это Base64, и ошибка в
 * разборе означает «подпись не той длины».
 */
describe('разбор Base64', () => {
  const samples = [
    'EE11',
    'AAAA',
    'QUJD',
    'DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=',
    `${'A'.repeat(43)}=`,
    'AAA=',
    'AA==',
  ];

  it('совпадает с браузерным atob', () => {
    for (const value of samples) {
      const mine = decodeBase64(value);
      expect(mine, `значение ${value}`).not.toBeNull();
      const theirs = atob(value);
      expect(Array.from(mine!), `значение ${value}`).toEqual(
        Array.from(new Uint8Array(theirs.length), (_, i) => theirs.charCodeAt(i)),
      );
    }
  });

  it('считает длину так же, как браузерный atob', () => {
    for (const value of samples) {
      expect(base64Length(value)).toBe(atob(value).length);
    }
  });

  it('значение не Base64 разбирается в null, а не в ошибку', () => {
    expect(decodeBase64('не base64')).toBeNull();
    expect(decodeBase64('AAA')).toBeNull();
    expect(decodeBase64('')).toBeNull();
    expect(base64Length('не base64')).toBeNull();
  });

  it('полная подпись — 32 байта, а короткая — от трёх', () => {
    expect(base64Length(`${'A'.repeat(43)}=`)).toBe(32);
    expect(base64Length('EE11')).toBe(3);
  });
});
