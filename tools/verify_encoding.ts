/**
 * Проверка гипотезы кодирования эталонного кода:
 * FNC1-first (232) + ASCII-режим с цифровыми парами (130+nn) + разделители GS (30).
 * Запуск: node --experimental-strip-types tools/verify_encoding.ts
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { bySize, buildSymbolFromStream, codewordCount, padCodewords } from '../src/lib/dm.ts';

const GS = '\x1d';
const CONTENT = `010466015365847121000006JLIGQDQ${GS}91EE11${GS}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

const words: number[] = [232];
let i = 0;
while (i < CONTENT.length) {
  const c = CONTENT[i];
  if (c === GS) {
    words.push(30);
    i += 1;
    continue;
  }
  if (isDigit(c) && isDigit(CONTENT[i + 1])) {
    words.push(130 + Number(c) * 10 + Number(CONTENT[i + 1]));
    i += 2;
    continue;
  }
  words.push(c.charCodeAt(0) + 1);
  i += 1;
}
console.log(`слов данных: ${words.length}`);
console.log(words.join(' '));

const stream = [...readFileSync(new URL('../src/lib/__tests__/fixtures/restored_stream.bin', import.meta.url))];
const si = bySize(36);
const ref = stream.slice(0, si.dataCapacity);

const padded = padCodewords(words, si.dataCapacity);
let diff = 0;
padded.forEach((v, idx) => {
  if (v !== ref[idx]) {
    diff += 1;
    console.log(`  слово ${idx}: получили ${v}, в эталоне ${ref[idx]}`);
  }
});
console.log(diff === 0 ? '>>> ПОТОК СОВПАДАЕТ С ЭТАЛОНОМ' : `>>> расхождений: ${diff}`);

// Полная матрица и её sha1.
const { matrix } = buildSymbolFromStream(stream, si);
const sha1 = createHash('sha1').update(matrix.map((r) => r.join('')).join('\n')).digest('hex');
const dark = matrix.flat().filter((v) => v === 1).length;
console.log(`sha1(эталон): ${sha1}, тёмных модулей: ${dark}, кодовых слов всего: ${codewordCount(si)}`);
