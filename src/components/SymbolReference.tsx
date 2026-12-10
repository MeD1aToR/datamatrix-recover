import { useEffect, useMemo, useRef } from 'react';

import { referenceSymbol } from '../lib/dmReference';
import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';

/**
 * Референс: как код должен выглядеть.
 *
 * При ручной починке человек смотрит на снимок и решает, какие модули
 * испорчены. Снимок один, и судить по нему «должен модуль быть тёмным или
 * светлым» нельзя. Референс показывает три вещи:
 *
 * 1. **эталонный символ** — чистый код, собранный приложением из введённых
 *    GTIN и SN. Достоверны finder-полосы и начало кода; хвост неизвестен
 *    (подпись (91)/(92) вычислить нельзя) и показан блёклой заливкой;
 * 2. **рабочий кадр** — тот же символ, выпрямленный и увеличенный: с ним
 *    работает починка, и рядом с эталоном видно, где фото не совпадает с
 *    правильным кодом;
 * 3. **снимок целиком** и **реставрация** — исходные кадры: на компьютере
 *    по ним удобно искать повреждения.
 *
 * Раздел свёрнут по умолчанию: на телефоне он большой и мешает разметке,
 * а на компьютере — наоборот, полезен.
 */

interface SymbolReferenceProps {
  /** Исходный снимок. */
  frame: ImageData | null;
  /** Углы символа на снимке — если указаны, они обводятся. */
  corners?: SymbolCorners | null;
  /** Размер символа в модулях. */
  size: number;
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Рабочий кадр: символ выпрямлен и увеличен. */
  working?: ImageData | null;
  /** Второй кадр — реставрация размытого снимка. */
  second?: ImageData | null;
  /** Название второго кадра. */
  secondName?: string;
}

/** Сколько пикселей на модуль в эталоне. */
const MODULE_PX = 8;

/** Заливка неизвестной части символа. */
const UNKNOWN_FILL = '#e9e7e2';

export default function SymbolReference({
  frame,
  corners,
  size,
  hints,
  working,
  second,
  secondName,
}: SymbolReferenceProps) {
  const referenceCanvasRef = useRef<HTMLCanvasElement>(null);
  const workingCanvasRef = useRef<HTMLCanvasElement>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const secondCanvasRef = useRef<HTMLCanvasElement>(null);

  /** Эталонный символ: null — построить нельзя. */
  const reference = useMemo(() => referenceSymbol(size, hints), [size, hints]);

  /** Рисуем эталонный символ: известная часть — как есть, остальное — блёклая заливка. */
  useEffect(() => {
    const canvas = referenceCanvasRef.current;
    if (!canvas || !reference) return;
    const side = reference.size * MODULE_PX;
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, side, side);

    const known = new Set(reference.knownModules);
    for (let row = 0; row < reference.size; row += 1) {
      for (let col = 0; col < reference.size; col += 1) {
        const index = row * reference.size + col;
        if (!known.has(index)) {
          // Неизвестная часть: хвост кода и контрольные слова. Показываем
          // блёклой заливкой — видно, где заканчивается достоверная часть.
          ctx.fillStyle = UNKNOWN_FILL;
          ctx.fillRect(col * MODULE_PX, row * MODULE_PX, MODULE_PX, MODULE_PX);
          continue;
        }
        ctx.fillStyle = reference.matrix[row][col] ? '#111111' : '#ffffff';
        ctx.fillRect(col * MODULE_PX, row * MODULE_PX, MODULE_PX, MODULE_PX);
      }
    }
    ctx.strokeStyle = '#c9c6c0';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, side - 1, side - 1);
  }, [reference]);

  /** Рисуем рабочий кадр: символ выпрямлен и увеличен. */
  useEffect(() => {
    const canvas = workingCanvasRef.current;
    if (!canvas || !working) return;
    canvas.width = working.width;
    canvas.height = working.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(working, 0, 0);
  }, [working]);

  /** Рисуем снимок целиком и обводим углы символа. */
  useEffect(() => {
    const canvas = frameCanvasRef.current;
    if (!canvas || !frame) return;
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(frame, 0, 0);
    if (!corners) return;
    ctx.strokeStyle = '#f5c518';
    ctx.lineWidth = Math.max(2, Math.round(frame.width / 400));
    ctx.beginPath();
    ctx.moveTo(corners.topLeft.x, corners.topLeft.y);
    ctx.lineTo(corners.topRight.x, corners.topRight.y);
    ctx.lineTo(corners.bottomRight.x, corners.bottomRight.y);
    ctx.lineTo(corners.bottomLeft.x, corners.bottomLeft.y);
    ctx.closePath();
    ctx.stroke();
  }, [frame, corners]);

  /** Рисуем реставрацию — второй кадр. */
  useEffect(() => {
    const canvas = secondCanvasRef.current;
    if (!canvas || !second) return;
    canvas.width = second.width;
    canvas.height = second.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(second, 0, 0);
  }, [second]);

  return (
    <details className="reference">
      <summary>Референс: как код должен выглядеть</summary>
      <div className="stack" style={{ marginTop: 10 }}>
        <div className="hint">
          Референс помогает решить, какие модули на снимке испорчены: рядом с ним виден
          правильный код. Достоверны finder-полосы и начало кода (GTIN и серийный номер из
          этикетки); хвост и контрольные слова показаны блёклой заливкой — криптографическая
          подпись приложению неизвестна, и вычислить её нельзя.
        </div>
        <div className="reference-pair">
          <figure>
            <figcaption>Эталонный символ</figcaption>
            {reference ? (
              <canvas
                ref={referenceCanvasRef}
                style={{
                  width: '100%',
                  maxWidth: reference.size * MODULE_PX,
                  imageRendering: 'pixelated',
                  background: '#fff',
                  borderRadius: 6,
                }}
              />
            ) : (
              <div className="hint">
                Эталон построить нельзя:{' '}
                {hints?.gtin
                  ? 'известная часть кода не помещается в символ такого размера'
                  : 'введите GTIN и серийный номер — по ним собирается начало кода'}
                .
              </div>
            )}
          </figure>
          <figure>
            <figcaption>Рабочий кадр (как видит приложение)</figcaption>
            {working ? (
              <canvas
                ref={workingCanvasRef}
                style={{
                  width: '100%',
                  maxHeight: 420,
                  objectFit: 'contain',
                  background: '#f2f0ec',
                  borderRadius: 6,
                }}
              />
            ) : (
              <div className="hint">Рабочий кадр ещё не собран.</div>
            )}
          </figure>
        </div>
        <figure>
          <figcaption>Снимок целиком: жёлтым обведены углы символа</figcaption>
          {frame ? (
            <canvas
              ref={frameCanvasRef}
              style={{
                width: '100%',
                maxHeight: 420,
                objectFit: 'contain',
                background: '#f2f0ec',
                borderRadius: 6,
              }}
            />
          ) : (
            <div className="hint">Снимка нет.</div>
          )}
        </figure>
        {second && (
          <figure>
            <figcaption>Реставрация{secondName ? ` (${secondName})` : ''}</figcaption>
            <canvas
              ref={secondCanvasRef}
              style={{
                width: '100%',
                maxHeight: 320,
                objectFit: 'contain',
                background: '#f2f0ec',
                borderRadius: 6,
              }}
            />
          </figure>
        )}
      </div>
    </details>
  );
}
