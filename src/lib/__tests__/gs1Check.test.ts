import { describe, expect, it } from 'vitest';

import { checkContent, labelMonthYear, signatureLength } from '../gs1Check';

const GS = String.fromCharCode(0x1d);

/** Настоящий код маркировки: GTIN, серийный номер, ключ подписи и подпись. */
const VALID = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

/** Код со скриншота: хвост восстановлен криво. */
const BROKEN = `01037600010430512122AYM17AP2P6H${GS}10VX0046v83f${GS}0197}`;

describe('Строгая проверка содержимого кода', () => {
  it('принимает настоящий код', () => {
    const check = checkContent(VALID);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
  });

  it('отвергает код с кривым крипто-хвостом', () => {
    const check = checkContent(BROKEN);
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toContain('(92)');
  });

  it('принимает код без ключа подписи, с подписью в теге (93)', () => {
    const pharma = `010466015365847121000006JLIGQDQ${GS}93DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;
    const check = checkContent(pharma);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
  });

  it('ловит подпись неверной длины', () => {
    const short = VALID.replace(
      '92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=',
      '92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/t',
    );
    const check = checkContent(short);
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toContain('подпись должна быть');
  });

  it('ловит неверную контрольную цифру GTIN', () => {
    const wrong = VALID.replace('04660153658471', '04660153658472');
    const check = checkContent(wrong);
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toContain('контрольная цифра');
  });

  it('ловит GTIN не из этикетки', () => {
    const check = checkContent(VALID, { gtin: '03760001043051' });
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toContain('на этикетке');
  });

  it('ловит серийный номер не из этикетки', () => {
    const check = checkContent(VALID, { sn: '22AYM17AP2P6H' });
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toContain('серийный номер');
  });

  it('сверяет дату с этикеткой, если дата в коде есть', () => {
    const withDate = `0104660153658471${GS}11250707${GS}21ABC`;
    expect(checkContent(withDate, { dateMade: '07-2025' }).problems.join(' ')).not.toContain('на этикетке');
    expect(checkContent(withDate, { dateMade: '08-2025' }).problems.join(' ')).toContain('на этикетке');
  });

  it('не считает дату ошибкой, если в коде её нет', () => {
    expect(checkContent(VALID, { dateMade: '07-2025', dateExp: '07-2028' }).ok).toBe(true);
  });

  it('определяет длину подписи и в байтах, и в base64', () => {
    expect(signatureLength('x'.repeat(32))).toBe(32);
    expect(signatureLength('DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=')).toBe(32);
    expect(signatureLength('короткий')).toBeNull();
  });

  it('разбирает месяц и год с этикетки', () => {
    expect(labelMonthYear('07-2025')).toEqual({ mm: '07', yy: '25' });
    expect(labelMonthYear('2025')).toBeNull();
  });
});
