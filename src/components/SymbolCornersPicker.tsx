import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useRecover } from '../hooks/useRecover';
import type { SymbolZone } from '../lib/dmDetect';
import type { SymbolCorners } from '../lib/dmRecover';
import { canvasPoint, type Point } from '../lib/pixels';

/**
 * Разметка углов символа вручную.
 *
 * Нужна для снимков, где символ не находится сам: размытое фото, сильный
 * блеск, неудачный ракурс. Пользователь показывает, где стоит символ, — дальше
 * приложение доводит углы по известной части кода и читает символ.
 *
 * Показывать весь снимок неудобно: код занимает на нём малую часть, и кликать
 * по его углам приходится приглядываясь. Поэтому снимок вырезается по зоне,
 * где символ стоит, и показывается увеличенно — а весь кадр остаётся доступен
 * кнопкой.
 *
 * Как только углы расставлены, показывается область, заданная ими, с запасом
 * вокруг: видно, что именно приложение возьмёт в работу, и промахнутые углы
 * можно переставить кликом по точке.
 *
 * Порядок кликов — по часовой стрелке, начиная с верхнего левого угла на
 * фото. Сам символ приложение повернёт в рабочую ориентацию: finder-полосы
 * слева и снизу, как в коде маркировки.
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
const CORNER_NAMES = ['верхний левый', 'верхний правый', 'нижний правый', 'нижний левый'];

/** Насколько длинная сторона выреза должна быть на экране, px. */
const VIEW_SIZE = 620;

/** Запас вокруг зоны символа, доля от её размера. */
const ZONE_PAD = 0.18;

export default function SymbolCornersPicker({ frame, onCancel, onDone }: SymbolCornersPickerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [points, setPoints] = useState<Point[]>([]);
  /** Зона кадра, где стоит символ. */
  const [zone, setZone] = useState<SymbolZone | null>(null);
  /** Показываем весь кадр по требованию человека. */
  const [whole, setWhole] = useState(false);
  /** Идёт ли поиск зоны. */
  const [searching, setSearching] = useState(true);

  const { run } = useRecover();

  // Зона ищется в отдельном потоке: поиск детектора занимает около секунды,
  // и на главном потоке он бы заморозил интерфейс.
  useEffect(() => {
    let alive = true;
    setSearching(true);
    void run({
      kind: 'zone',
      data: frame.data.slice().buffer,
      width: frame.width,
      height: frame.height,
    }).then((result) => {
      if (!alive) return;
      setSearching(false);
      if (result && result.kind === 'zone') {
        setZone(result.zone);
      }
    });
    return () => {
      alive = false;
    };
  }, [frame, run]);

  /**
   * Область, заданная поставленными углами.
   *
   * Показывать её с запасом нужно, чтобы человек видел, что именно приложение
   * возьмёт в работу, и мог уточнить углы: клик по точке переставляет её.
   * Без этого зона, найденная детектором, остаётся единственным, на что можно
   * смотреть, — а она на снимке часто лежит мимо символа.
   */
  const cornerBox = useMemo(() => {
    if (points.length < 3) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }, [points]);

  /** Показываемый кусок кадра: углы, зона символа или весь кадр. */
  const view = useMemo(() => {
    if (whole) {
      return { x: 0, y: 0, width: frame.width, height: frame.height };
    }
    const box = cornerBox ?? zone;
    if (!box) {
      return { x: 0, y: 0, width: frame.width, height: frame.height };
    }
    const pad = Math.round(Math.max(box.width, box.height) * ZONE_PAD);
    const x = Math.max(0, Math.round(box.x - pad));
    const y = Math.max(0, Math.round(box.y - pad));
    return {
      x,
      y,
      width: Math.max(1, Math.min(frame.width - x, Math.round(box.width + pad * 2))),
      height: Math.max(1, Math.min(frame.height - y, Math.round(box.height + pad * 2))),
    };
  }, [cornerBox, frame, whole, zone]);

  /** Во сколько раз вырез показывается крупнее кадра. */
  const scale = useMemo(() => {
    const longest = Math.max(view.width, view.height);
    if (!longest) return 1;
    return Math.max(1, Math.min(8, VIEW_SIZE / longest));
  }, [view]);

  /** Радиус точки разметки в пикселях кадра. */
  const markerRadius = useMemo(
    () => Math.max(7, Math.round(frame.width / 120)),
    [frame.width],
  );

  /** Радиус точки разметки на холсте. */
  const drawRadius = Math.max(7, markerRadius * scale);

  /** Перевод точки кадра в пиксели холста. */
  const toCanvas = useCallback(
    (point: Point): Point => ({
      x: (point.x - view.x) * scale,
      y: (point.y - view.y) * scale,
    }),
    [scale, view],
  );

  const handleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const point = canvasPoint(canvas, rect, event.clientX, event.clientY);
    if (!point) return;
    // Холст показывает вырез кадра: координаты холста — координаты выреза.
    const framePoint = { x: view.x + point.x / scale, y: view.y + point.y / scale };
    // Клик рядом с уже поставленной точкой — переставляет её: иначе точку
    // пришлось бы снимать и ставить заново.
    const hit = points.findIndex(
      (item) => Math.hypot(item.x - framePoint.x, item.y - framePoint.y) < markerRadius * 1.6,
    );
    if (hit >= 0) {
      setPoints((prev) => prev.map((item, i) => (i === hit ? framePoint : item)));
      return;
    }
    setPoints((prev) => (prev.length >= 4 ? prev : [...prev, framePoint]));
  };

  // Рисуем вырез кадра, четыре точки и контур символа.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = Math.max(1, Math.round(view.width * scale));
    canvas.height = Math.max(1, Math.round(view.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#f2f0ec';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Кадр целиком — источник, из него берётся нужный кусок.
    const source = document.createElement('canvas');
    source.width = frame.width;
    source.height = frame.height;
    const sourceCtx = source.getContext('2d');
    if (!sourceCtx) return;
    sourceCtx.putImageData(frame, 0, 0);

    // Вырез показывается без сглаживания: модули должны остаться резкими,
    // иначе их не разглядеть.
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      source,
      view.x,
      view.y,
      view.width,
      view.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    ctx.imageSmoothingEnabled = true;

    // На полном кадре зона символа обводится: видно, где искать.
    if (whole && zone) {
      const left = (zone.x - view.x) * scale;
      const top = (zone.y - view.y) * scale;
      ctx.strokeStyle = '#f5c518';
      ctx.lineWidth = 3;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(left, top, zone.width * scale, zone.height * scale);
      ctx.setLineDash([]);
      ctx.fillStyle = '#f5c518';
      ctx.font = '16px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('зона символа', left, Math.max(18, top - 4));
    }

    if (points.length >= 2) {
      ctx.strokeStyle = '#e5484d';
      ctx.lineWidth = Math.max(2, Math.round(canvas.width / 400));
      ctx.beginPath();
      points.forEach((point, index) => {
        const at = toCanvas(point);
        if (index === 0) ctx.moveTo(at.x, at.y);
        else ctx.lineTo(at.x, at.y);
      });
      if (points.length === 4) ctx.closePath();
      ctx.stroke();
    }

    points.forEach((point, index) => {
      const at = toCanvas(point);
      ctx.beginPath();
      ctx.arc(at.x, at.y, drawRadius, 0, Math.PI * 2);
      ctx.fillStyle = index === points.length - 1 ? '#e5484d' : '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#e5484d';
      ctx.stroke();
      ctx.fillStyle = index === points.length - 1 ? '#ffffff' : '#e5484d';
      ctx.font = `${Math.round(drawRadius * 1.4)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), at.x, at.y);
    });
  }, [drawRadius, frame, points, scale, toCanvas, view, whole, zone]);

  const ready = points.length === 4;

  return (
    <div style={{ marginTop: 12 }}>
      <div className="notice info">
        {ready
          ? 'Углы указаны. Показана область, которую приложение возьмёт в работу, — ' +
            'если что-то попало мимо, поставьте точку ещё раз. Нажмите «Готово»: ' +
            'приложение доведёт углы по коду и прочитает символ.'
          : `Кликните по углам символа по часовой стрелке: ${CORNER_NAMES[points.length]}.`}
        <div className="hint">
          Углы ставятся как они видны на фото. Сам символ приложение повернёт в рабочую
          ориентацию: finder-полосы слева и снизу, как в коде маркировки.
        </div>
      </div>
      {(zone || cornerBox) && (
        <div className="button-row" style={{ marginTop: 8 }}>
          <button className="btn" onClick={() => setWhole((value) => !value)}>
            {whole ? (cornerBox ? 'Показать выбранную область' : 'Приблизить к символу') : 'Показать весь кадр'}
          </button>
        </div>
      )}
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
      <div className="hint" style={{ marginTop: 6 }}>
        {searching
          ? 'Ищем, где стоит символ…'
          : whole
            ? 'Показан весь кадр.'
            : cornerBox
              ? 'Показана область, заданная вашими углами, с запасом вокруг — её приложение возьмёт в работу.'
              : zone
                ? 'Показана зона, где стоит символ. Углы ставятся по ней.'
                : 'Показан весь кадр.'}
        {points.length > 0 && ` Поставлено точек: ${points.length} из 4. Клик по точке переставляет её.`}
      </div>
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
