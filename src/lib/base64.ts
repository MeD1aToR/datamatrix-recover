/**
 * Разбор Base64 без браузера.
 *
 * Правила подписи — доменные: они должны считаться одинаково в браузере, в
 * потоке и в тестах. `atob` есть и там, но это браузерный API, и в домене
 * ему не место: правило про длину подписи должно работать везде одинаково.
 */

/** Алфавит Base64: символ → его шестибитное значение. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Разбирает Base64-текст в байты.
 *
 * Возвращает null, если значение не Base64 или собрать его не удалось:
 * крипто-хвост читается с этикетки, и «не похоже на подпись» — нормальный
 * ответ, а не ошибка.
 */
export function decodeBase64(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const body = value.slice(0, value.length - padding);
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  let acc = 0;
  let bits = 0;
  let out = 0;
  for (const char of body) {
    const six = ALPHABET.indexOf(char);
    if (six < 0) return null;
    acc = (acc << 6) | six;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[out] = (acc >> bits) & 0xff;
      out += 1;
    }
  }
  return bytes;
}

/** Число байт в Base64-тексте. */
export function base64Length(value: string): number | null {
  const bytes = decodeBase64(value);
  return bytes ? bytes.length : null;
}
