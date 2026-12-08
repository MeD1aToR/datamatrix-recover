/**
 * ZPL для термопринтеров этикеток (Zebra и совместимые).
 *
 * Символ рисуется прямоугольниками ^GB, а не командой ^BX: та заставила бы
 * принтер кодировать данные самому и могла выбрать прямоугольный DMRE без FNC1.
 * Так на этикетку попадает ровно наш символ — квадратный, с FNC1 в первой позиции.
 */

import { matrixRuns } from './render';

export interface ZplOptions {
  /** Размер модуля, мм. */
  moduleMm?: number;
  /** Тихое поле, модулей. */
  quiet?: number;
  /** Разрешение принтера, dpi (203/300/600). */
  dpi?: number;
  /** Смещение от левого верхнего угла этикетки, мм. */
  offsetMm?: number;
  /** Читаемая строка под кодом. */
  caption?: string;
  /** Ширина этикетки, мм (для ^PW). */
  labelWidthMm?: number;
  /** Высота этикетки, мм (для ^LL). */
  labelHeightMm?: number;
}

const MM_PER_INCH = 25.4;

/** Модуль в точках принтера, но не меньше одной точки. */
function moduleDots(moduleMm: number, dpi: number): number {
  return Math.max(1, Math.round((moduleMm / MM_PER_INCH) * dpi));
}

/** ZPL с Data Matrix, нарисованным точками принтера. */
export function matrixToZpl(matrix: number[][], options: ZplOptions = {}): string {
  const moduleMm = options.moduleMm ?? 0.5;
  const quiet = options.quiet ?? 4;
  const dpi = options.dpi ?? 203;
  const offsetMm = options.offsetMm ?? 2;
  const dots = moduleDots(moduleMm, dpi);
  const n = matrix.length;
  const totalModules = n + 2 * quiet;

  const symbolDots = totalModules * dots;
  const offsetDots = Math.round((offsetMm / MM_PER_INCH) * dpi);

  const labelWidthMm = options.labelWidthMm ?? Math.max(58, totalModules * moduleMm + 2 * offsetMm);
  const labelHeightMm =
    options.labelHeightMm ?? Math.max(40, totalModules * moduleMm + 2 * offsetMm + (options.caption ? 6 : 0));
  const labelWidthDots = Math.round((labelWidthMm / MM_PER_INCH) * dpi);
  const labelHeightDots = Math.round((labelHeightMm / MM_PER_INCH) * dpi);

  const lines: string[] = [];
  lines.push('^XA');
  lines.push(`^PW${labelWidthDots}`);
  lines.push(`^LL${labelHeightDots}`);
  lines.push('^LH0,0');

  for (const run of matrixRuns(matrix)) {
    const x = offsetDots + (run.col + quiet) * dots;
    const y = offsetDots + (run.row + quiet) * dots;
    const w = run.length * dots;
    // Толщина рамки = высота блока -> сплошной чёрный прямоугольник.
    lines.push(`^FO${x},${y}^GB${w},${dots},${dots},,0`);
  }

  if (options.caption) {
    const captionY = offsetDots + symbolDots + Math.round((1.5 / MM_PER_INCH) * dpi);
    const safe = options.caption.replace(/[\^~]/g, ' ').replace(/\r?\n/g, ' ');
    lines.push(`^FO${offsetDots},${captionY}^A0N,${Math.round(2.2 * dpi)},${Math.round(2.2 * dpi)}`);
    lines.push(`^FD${safe}^FS`);
  }

  lines.push('^XZ');
  return lines.join('\n') + '\n';
}
