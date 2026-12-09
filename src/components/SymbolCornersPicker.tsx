import { useCallback, useEffect, useRef, useState } from 'react';

import type { SymbolCorners } from '../lib/dmRecover';

/**
 * Разметка углов символа вручную.
 *
 * Нужна для снимков, где символ не находится сам: размытое фото, сильный
 * блеск, неудачный ракурс. Пользователь показывает, где стоит символ, — дальше
 * приложение доводит углы по известной части кода и читает символ.
 *
 * Порядок кликов — по часовой стрелке от левого верхнего угла.
 */

interface SymbolCornersPickerProps {
  /** Кадр с символом. */
  frame: ImageData;
  /** Отмена разметки. */
  onCancel: () => void;
  /** Готово: пользователь указал четыре угла. */
  onDone: (corners: SymbolCorners) => void;
}

/** Подписи углов в порядке кликов. */
const CORNER_NAMES = ['левый верхний', 'правый верхний', 'правый нижний', 'левый нижний'];

export default function SymbolCornersPicker({ frame, onCancel, onDone }: SymbolCornersPickerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [points, setPoints] = useState<{ x: number; y: number }[]>([]);

  /** Перевод координат клика в пиксели кадра. */
  const toFramePoint = useCallback(
    (event: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return null;
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      return {
        x: Math.max(0, Math.min(canvas.width - 1, (event.clientX - rect.left) * scaleX)),
        y: Math.max(0, Math.min(canvas.height - 1, (event.clientY - rect.top) * scaleY)),
      };
    },
    [],
  );

  const handleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const point = toFramePoint(event);
    if (!point) return;
    const radius = Math.max(7, Math.round(frame.width / 120));
    // Клик рядом с уже поставленной точкой — переставляет её: иначе точку
    // пришлось бы снимать и ставить заново.
    const hit = points.findIndex((item) => Math.hypot(item.x - point.x, item.y - point.y) < radius * 1.6);
    if (hit >= 0) {
      setPoints((prev) => prev.map((item, i) => (i === hit ? point : item)));
      return;
    }
    setPoints((prev) => (prev.length >= 4 ? prev : [...prev, point]));
  };

  // Рисуем кадр, четыре точки и контур символа.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(frame, 0, 0);

    if (points.length >= 2) {
      ctx.strokeStyle = '#e5484d';
      ctx.lineWidth = Math.max(2, Math.round(frame.width / 400));
      ctx.beginPath();
      points.forEach((point, index) => {
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      if (points.length === 4) ctx.closePath();
      ctx.stroke();
    }

    points.forEach((point, index) => {
      const radius = Math.max(7, Math.round(frame.width / 120));
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = index === points.length - 1 ? '#e5484d' : '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#e5484d';
      ctx.stroke();
      ctx.fillStyle = index === points.length - 1 ? '#ffffff' : '#e5484d';
      ctx.font = `${Math.round(radius * 1.4)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), point.x, point.y);
    });
  }, [frame, points]);

  const ready = points.length === 4;

  return (
    <div style={{ marginTop: 12 }}>
      <div className="notice info">
        {ready
          ? 'Углы указаны. Нажмите «Готово» — приложение доведёт их по коду и прочитает символ.'
          : `Кликните по углам символа по очереди: ${CORNER_NAMES[points.length]}.`}
      </div>
      <canvas
        ref={canvasRef}
        onClick={handleClick}
        style={{
          width: '100%',
          maxHeight: 420,
          objectFit: 'contain',
          borderRadius: 8,
          background: '#f2f0ec',
          marginTop: 8,
          cursor: 'crosshair',
        }}
      />
      {points.length > 0 && (
        <div className="hint" style={{ marginTop: 6 }}>
          Поставлено точек: {points.length} из 4. Клик по точке переставляет её.
        </div>
      )}
      <div className="button-row" style={{ marginTop: 10 }}>
        <button
          className="btn primary"
          disabled={!ready}
          onClick={() =>
            onDone({
              topLeft: points[0],
              topRight: points[1],
              bottomRight: points[2],
              bottomLeft: points[3],
            })
          }
        >
          Готово
        </button>
        <button className="btn" onClick={() => setPoints([])} disabled={!points.length}>
          Сбросить
        </button>
        <button className="btn" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </div>
  );
}
