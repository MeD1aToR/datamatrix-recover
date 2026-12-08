/** Рендер символа Data Matrix: SVG, PNG (без canvas), PDF (вектор, без зависимостей). */

import { encodePngCompressed } from './png';

export interface RenderOptions {
  /** Размер модуля в мм (для векторных форматов). */
  moduleMm?: number;
  /** Размер модуля в пикселях (для растровых). */
  modulePx?: number;
  /** Тихое поле, модулей. По ISO 16022 для GS1 — минимум 1, практически 4. */
  quiet?: number;
  /** DPI для растровых форматов. */
  dpi?: number;
  /** Подпись под кодом (для этикеток). */
  caption?: string;
  /** Цвет модулей. */
  foreground?: string;
  /** Цвет фона. */
  background?: string;
  /** Адаптивная ширина (для превью на экране): размер в мм остаётся в viewBox. */
  responsive?: boolean;
}

const MM_TO_PT = 72 / 25.4;

export interface Run {
  row: number;
  col: number;
  length: number;
}

/** Горизонтальные отрезки тёмных модулей — компактное представление символа. */
export function matrixRuns(matrix: number[][]): Run[] {
  const runs: Run[] = [];
  matrix.forEach((row, r) => {
    let start = -1;
    for (let c = 0; c <= row.length; c += 1) {
      const dark = c < row.length && row[c] === 1;
      if (dark && start < 0) start = c;
      if (!dark && start >= 0) {
        runs.push({ row: r, col: start, length: c - start });
        start = -1;
      }
    }
  });
  return runs;
}

// -------------------------------------------------------------------------- SVG

export function matrixToSvg(matrix: number[][], options: RenderOptions = {}): string {
  const moduleMm = options.moduleMm ?? 0.5;
  const quiet = options.quiet ?? 4;
  const fg = options.foreground ?? '#000000';
  const bg = options.background ?? '#ffffff';
  const n = matrix.length;
  const total = (n + 2 * quiet) * moduleMm;

  const rects = matrixRuns(matrix)
    .map(
      (run) =>
        `<rect x="${((run.col + quiet) * moduleMm).toFixed(3)}" ` +
        `y="${((run.row + quiet) * moduleMm).toFixed(3)}" ` +
        `width="${(run.length * moduleMm).toFixed(3)}" ` +
        `height="${moduleMm.toFixed(3)}"/>`,
    )
    .join('\n    ');

  const caption = options.caption
    ? `\n  <text x="${(total / 2).toFixed(3)}" y="${(total + 3).toFixed(3)}" ` +
      `text-anchor="middle" font-family="Helvetica, Arial, sans-serif" ` +
      `font-size="${(moduleMm * 4).toFixed(2)}" fill="${fg}">${escapeXml(options.caption)}</text>`
    : '';

  const sizeAttr = options.responsive
    ? `width="100%" height="100%"`
    : `width="${total.toFixed(3)}mm" height="${total.toFixed(3)}mm"`;

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" ${sizeAttr} ` +
    `viewBox="0 0 ${total.toFixed(3)} ${total.toFixed(3)}" ` +
    `preserveAspectRatio="xMidYMid meet">\n` +
    `  <rect width="${total.toFixed(3)}" height="${total.toFixed(3)}" fill="${bg}"/>\n` +
    `  <g fill="${fg}">\n    ${rects}\n  </g>${caption}\n</svg>\n`
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// -------------------------------------------------------------------------- PNG

/** Пикселей на модуль: из размера модуля в мм и разрешения. */
export function modulePixelSize(options: RenderOptions = {}): number {
  if (options.modulePx) return Math.max(1, Math.round(options.modulePx));
  const moduleMm = options.moduleMm ?? 0.5;
  const dpi = options.dpi ?? 600;
  // мм -> дюймы -> пиксели: moduleMm * dpi / 25.4.
  return Math.max(1, Math.round((moduleMm * dpi) / 25.4));
}

/**
 * PNG без canvas: символ рисуется в серый буфер, кодируется вручную.
 * Так картинка не упирается в лимиты canvas, а в файл пишется физическое
 * разрешение — печать «по размеру» выходит правильных миллиметров.
 */
export async function matrixToPngBlob(matrix: number[][], options: RenderOptions = {}): Promise<Blob> {
  const modulePx = modulePixelSize(options);
  const quiet = options.quiet ?? 4;
  const n = matrix.length;
  const side = (n + 2 * quiet) * modulePx;
  const gray = new Uint8Array(side * side).fill(255);
  for (const run of matrixRuns(matrix)) {
    const y0 = (run.row + quiet) * modulePx;
    const x0 = (run.col + quiet) * modulePx;
    for (let y = y0; y < y0 + modulePx; y += 1) {
      gray.fill(0, y * side + x0, y * side + x0 + run.length * modulePx);
    }
  }
  const dpi = options.dpi ?? 600;
  const bytes = await encodePngCompressed({
    width: side,
    height: side,
    ppm: Math.round(dpi / 0.0254),
    gray,
  });
  return new Blob([bytes as BlobPart], { type: 'image/png' });
}

// -------------------------------------------------------------------------- PDF

/** Векторный PDF минимального размера, собирается вручную без зависимостей. */
export function matrixToPdf(matrix: number[][], options: RenderOptions = {}): Blob {
  const moduleMm = options.moduleMm ?? 0.5;
  const quiet = options.quiet ?? 4;
  const fg = options.foreground ?? '#000000';
  const bg = options.background ?? '#ffffff';
  const n = matrix.length;
  const totalMm = (n + 2 * quiet) * moduleMm;
  const caption = options.caption;
  const captionMm = caption ? 6 : 0;

  const pageW = totalMm * MM_TO_PT;
  const pageH = (totalMm + captionMm) * MM_TO_PT;

  const ops: string[] = [];
  // Фон.
  const bgColor = hexToRgb(bg);
  ops.push(`${bgColor[0]} ${bgColor[1]} ${bgColor[2]} rg`);
  ops.push(`0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)} re f`);
  // Модули.
  const fgColor = hexToRgb(fg);
  ops.push(`${fgColor[0]} ${fgColor[1]} ${fgColor[2]} rg`);
  for (const run of matrixRuns(matrix)) {
    const x = (run.col + quiet) * moduleMm * MM_TO_PT;
    const y = (pageH - (run.row + quiet + 1) * moduleMm * MM_TO_PT).toFixed(2);
    const w = (run.length * moduleMm * MM_TO_PT).toFixed(2);
    const h = (moduleMm * MM_TO_PT).toFixed(2);
    ops.push(`${x.toFixed(2)} ${y} ${w} ${h} re f`);
  }
  if (caption) {
    const escaped = escapePdfText(caption);
    ops.push('BT');
    ops.push('/F1 10 Tf');
    ops.push('0 0 0 rg');
    ops.push(`1 0 0 1 ${(pageW / 2 - escaped.length * 2.6).toFixed(2)} ${(2 * MM_TO_PT).toFixed(2)} Tm`);
    ops.push(`(${escaped}) Tj`);
    ops.push('ET');
  }

  const content = ops.join('\n');
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
      '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, idx) => {
    offsets.push(pdf.length);
    pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i += 1) bytes[i] = pdf.charCodeAt(i) & 0xff;
  return new Blob([bytes], { type: 'application/pdf' });
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return [0, 0, 0];
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

function escapePdfText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}
