/**
 * Чтение штрихкода с этикетки: оттуда GTIN берётся надёжнее всего.
 *
 * В штрихкоде цифры кодируются штрихами, поэтому там нет ошибки распознавания
 * «O вместо 0» или «l вместо 1», а контрольную цифру проверяет сам декодер.
 * Текстовое значение рядом на этикетке (напечатанное или пробитое) должно
 * совпадать с этим — если не совпало, значит, одно из двух прочитано неверно
 * и человек должен решить, какое значение верное.
 *
 * Форматы: EAN-13, UPC-A, ITF-14, Code 128 и DataBar — то, что на
 * маркировке встречается как линейный штрихкод рядом с Data Matrix.
 */

import { readBarcodes, type ReadInputBarcodeFormat } from 'zxing-wasm/reader';

import { isValidGtin } from './gtin';
import { prepareScanner } from './scan';

/** Прямоугольник в пикселях кадра. */
export interface BarcodeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Прочитанный штрихкод с GTIN. */
export interface GtinBarcode {
  /** Цифры, прочитанные из штрихкода, без дополнений. */
  value: string;
  /** Те же цифры в виде GTIN-14. */
  gtin14: string;
  /** Формат штрихкода: EAN-13, UPC-A, ITF-14 и т.д. */
  format: string;
  /** Положение штрихкода на кадре. */
  box: BarcodeBox;
}

/** Форматы, которые встречаются на этикетке рядом с Data Matrix. */
const FORMATS: ReadInputBarcodeFormat[] = [
  'EAN13',
  'UPCA',
  'EAN8',
  'ITF14',
  'Code128',
  'DataBarLtd',
  'DataBarExp',
];

/**
 * Приводит прочитанные цифры к GTIN-14.
 *
 * EAN-13 — это GTIN-14 с ведущим нулём, UPC-A — с двумя ведущими нулями.
 * Всё, что не сходится по контрольной цифре, отбрасывается: штрихкод прочитан
 * неверно, и подставлять такое значение в код нельзя.
 */
export function toGtin14(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (digits.length === 14) return isValidGtin(digits) ? digits : null;
  if (digits.length === 13) return isValidGtin(digits) ? `0${digits}` : null;
  if (digits.length === 12) return isValidGtin(digits) ? `00${digits}` : null;
  return null;
}

/** Прямоугольник, описанный четырьмя углами позиции. */
function boundsOf(position: {
  topLeft: { x: number; y: number };
  topRight: { x: number; y: number };
  bottomRight: { x: number; y: number };
  bottomLeft: { x: number; y: number };
}): BarcodeBox {
  const xs = [
    position.topLeft.x,
    position.topRight.x,
    position.bottomRight.x,
    position.bottomLeft.x,
  ];
  const ys = [
    position.topLeft.y,
    position.topRight.y,
    position.bottomRight.y,
    position.bottomLeft.y,
  ];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Читает со снимка штрихкод и достаёт из него GTIN.
 *
 * Если штрихкода на кадре нет или он не про GTIN, возвращается null: это
 * обычное дело, а не ошибка.
 */
export async function readGtinBarcode(imageData: ImageData): Promise<GtinBarcode | null> {
  try {
    prepareScanner();
    const results = await readBarcodes(imageData, {
      formats: FORMATS,
      binarizer: 'LocalAverage',
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      tryDownscale: true,
      maxNumberOfSymbols: 4,
      textMode: 'Plain',
    });
    for (const result of results) {
      if (result.error) continue;
      const gtin14 = toGtin14(result.text ?? '');
      if (!gtin14) continue;
      if (!result.position) continue;
      return {
        value: result.text,
        gtin14,
        format: result.format,
        box: boundsOf(result.position),
      };
    }
  } catch {
    // Штрихкод не прочитан — это не ошибка приложения: читать GTIN можно и
    // по тексту, а лишнее сообщение только пугает.
  }
  return null;
}
