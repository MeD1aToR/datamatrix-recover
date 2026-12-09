import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { bySize, wordModulesOf } from '../lib/dm';
import { repairPlan, wordsForModules, type ModuleRef, type RepairPlan } from '../lib/dmRepair';
import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import { structureCells } from '../lib/dmScore';
import { pointAt, canvasPoint, symbolView } from '../lib/pixels';
import BusyButton from './BusyButton';

/**
 * Починка символа: отметка повреждённых мест на снимке.
 *
 * На размытом снимке Reed-Solomon не хватает: повреждённых слов больше, чем он
 * исправляет. Человек видит, какие модули прочитаны неверно, и отмечает их —
 * приложение стирает слова, к которым относятся отмеченные модули, и
 * достраивает код по контрольным словам.
 *
 * Показывается не весь снимок, а только фрагмент, ограниченный указанными
 * углами символа, и он увеличен: на полной фотографии модуль занимает несколько
 * пикселей и повреждённое место не разглядеть.
 *
 * По разметке нанесены сетка символа и его служебные модули — finder-шаблоны и
 * контрольные гребёнки. Они в кодовых словах не участвуют, отмечать их
 * бессмысленно; заодно видно, сошлась ли сетка с символом.
 *
 * Отметки живут снаружи компонента: починка может не сойтись с первого раза,
 * и размечать заново не нужно — отметки остаются на месте.
 *
 * Подозрительные места подсвечены: приложение уже отметило те слова, которые
 * кажутся испорченными. Остаётся найти те, что не по алфавиту и не по
 * неуверенности, — их снимок показывает, но машина не угадывает.
 */

interface SymbolRepairPickerProps {
  /** Кадр с символом. */
  frame: ImageData;
  /** Углы символа на кадре. */
  corners: SymbolCorners;
  /** Размер символа в модулях. */
  size: number;
  /** Отмеченные модули. */
  marks: ModuleRef[];
  /** Отметка изменилась. */
  onMarksChange: (marks: ModuleRef[]) => void;
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Идёт ли починка: кнопка показывает спиннер. */
  running?: boolean;
  /** Отмена починки. */
  onCancel: () => void;
  /** Готово: отмеченные модули. */
  onDone: (marks: ModuleRef[]) => void;
}

/** Сколько слов подсвечиваем как подозрительные. */
const SUGGESTED_WORDS = 18;

export default function SymbolRepairPicker({
  frame,
  corners,
  size,
  marks,
  onMarksChange,
  hints,
  running = false,
  onCancel,
  onDone,
}: SymbolRepairPickerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [plan, setPlan] = useState<RepairPlan | null>(null);

  // План починки считается один раз: это подсказка приложения, где искать.
  useEffect(() => {
    setPlan(repairPlan({ data: frame.data, width: frame.width, height: frame.height }, corners, size, { hints }));
  }, [frame, corners, size, hints]);

  /** Центры модулей символа в пикселях кадра. */
  const centers = useMemo(() => {
    const out: { x: number; y: number }[] = [];
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const [x, y] = pointAt(corners, (col + 0.5) / size, (row + 0.5) / size);
        out.push({ x, y });
      }
    }
    return out;
  }, [corners, size]);

  /** Размер модуля в пикселях — по расстоянию между соседними центрами. */
  const moduleSize = useMemo(() => {
    if (centers.length < 2) return 10;
    const a = centers[0];
    const b = centers[1];
    return Math.hypot(b.x - a.x, b.y - a.y) || 10;
  }, [centers]);

  /**
   * Фрагмент кадра с символом: по указанным углам, с запасом и увеличением.
   */
  const view = useMemo(
    () => symbolView(corners, moduleSize, frame.width, frame.height),
    [corners, moduleSize, frame.width, frame.height],
  );

  /** Модули слов-подозреваемых. */
  const suggested = useMemo(() => {
    if (!plan) return new Set<number>();
    const modules = wordModulesOf(bySize(size));
    const out = new Set<number>();
    for (const word of plan.suspects.slice(0, SUGGESTED_WORDS)) {
      for (const [row, col] of modules[word] ?? []) out.add(row * size + col);
    }
    return out;
  }, [plan, size]);

  /** Служебные модули: finder-шаблоны и контрольные гребёнки. */
  const service = useMemo(() => {
    const out = new Set<number>();
    for (const cell of structureCells(bySize(size))) out.add(cell.row * size + cell.col);
    return out;
  }, [size]);

  // Рисуем фрагмент с символом, сетку, гребёнки, подсветку подозрительных мест и отметки.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = Math.max(1, Math.round(view.width * view.zoom));
    canvas.height = Math.max(1, Math.round(view.height * view.zoom));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Кадр целиком — источник, из него вырезается нужный кусок.
    const source = document.createElement('canvas');
    source.width = frame.width;
    source.height = frame.height;
    const sourceCtx = source.getContext('2d');
    if (!sourceCtx) return;
    sourceCtx.putImageData(frame, 0, 0);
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

    /** Точка кадра → точка холста. */
    const toCanvas = (x: number, y: number) => ({
      x: (x - view.x) * view.zoom,
      y: (y - view.y) * view.zoom,
    });

    // Сетка символа: видно, сошлась ли она с картинкой.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= size; i += 1) {
      const top = toCanvas(...pointAt(corners, i / size, 0));
      const bottom = toCanvas(...pointAt(corners, i / size, 1));
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(bottom.x, bottom.y);
      const left = toCanvas(...pointAt(corners, 0, i / size));
      const right = toCanvas(...pointAt(corners, 1, i / size));
      ctx.moveTo(left.x, left.y);
      ctx.lineTo(right.x, right.y);
    }
    ctx.stroke();

    const cell = moduleSize * view.zoom;
    const half = cell / 2;

    // Служебные модули: finder-шаблоны и контрольные гребёнки.
    ctx.fillStyle = 'rgba(64, 156, 255, 0.38)';
    for (const index of service) {
      const center = centers[index];
      if (!center) continue;
      const p = toCanvas(center.x, center.y);
      ctx.fillRect(p.x - half, p.y - half, cell, cell);
    }

    ctx.fillStyle = 'rgba(255, 176, 32, 0.45)';
    for (const index of suggested) {
      const center = centers[index];
      if (!center) continue;
      const p = toCanvas(center.x, center.y);
      ctx.fillRect(p.x - half, p.y - half, cell, cell);
    }

    ctx.fillStyle = 'rgba(229, 72, 77, 0.75)';
    for (const [row, col] of marks) {
      const center = centers[row * size + col];
      if (!center) continue;
      const p = toCanvas(center.x, center.y);
      ctx.fillRect(p.x - half, p.y - half, cell, cell);
    }

    // Контур символа: четыре угла.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = Math.max(1, Math.round(frame.width / 600));
    ctx.beginPath();
    const cornersPoints = [
      pointAt(corners, 0, 0),
      pointAt(corners, 1, 0),
      pointAt(corners, 1, 1),
      pointAt(corners, 0, 1),
    ];
    cornersPoints.forEach(([x, y], index) => {
      const p = toCanvas(x, y);
      if (index === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.stroke();
  }, [frame, centers, marks, moduleSize, suggested, service, size, corners, view]);

  /** Клик по модулю — отметка или снятие отметки. */
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      // Изображение вписано в поле холста: отступы и масштаб учитываются,
      // иначе отметка встаёт не под курсором.
      const point = canvasPoint(canvas, rect, event.clientX, event.clientY);
      if (!point) return;
      // Точка холста → точка кадра: обратно через вырезку и увеличение.
      const frameX = view.x + point.x / view.zoom;
      const frameY = view.y + point.y / view.zoom;
      let best = -1;
      let bestDistance = moduleSize;
      centers.forEach((center, index) => {
        const distance = Math.hypot(center.x - frameX, center.y - frameY);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = index;
        }
      });
      if (best < 0) return;
      const row = Math.floor(best / size);
      const col = best % size;
      const exists = marks.some(([r, c]) => r === row && c === col);
      onMarksChange(
        exists ? marks.filter(([r, c]) => !(r === row && c === col)) : [...marks, [row, col]],
      );
    },
    [centers, marks, moduleSize, size, view, onMarksChange],
  );

  const markedWords = wordsForModules(size, marks);

  return (
    <div style={{ marginTop: 12 }}>
      <div className="notice info">
        Отметьте модули, которые на снимке читаются неверно: оранжевым показаны
        места, которые приложение уже считает испорченными. Каждая отметка
        стирает слово целиком — отмеченного модуля достаточно. На картинке только
        фрагмент с выделенными углами, увеличенный. Синие модули — служебные
        (finder-шаблоны и контрольные гребёнки): в кодовых словах их нет,
        отмечать их бессмысленно.
      </div>
      <canvas
        ref={canvasRef}
        onClick={handleClick}
        style={{
          width: '100%',
          maxHeight: 560,
          objectFit: 'contain',
          borderRadius: 8,
          background: '#f2f0ec',
          marginTop: 8,
          cursor: 'crosshair',
        }}
      />
      <div className="hint" style={{ marginTop: 6 }}>
        Отмечено модулей: {marks.length}, слов: {markedWords.length}. Предел
        Reed-Solomon — 42 слова, больше стереть нельзя.
      </div>
      <div className="button-row" style={{ marginTop: 10 }}>
        <BusyButton
          className="btn primary"
          busy={running}
          busyText="Починяем…"
          disabled={!marks.length}
          onClick={() => onDone(marks)}
        >
          Починить
        </BusyButton>
        <button className="btn" onClick={() => onMarksChange([])} disabled={!marks.length}>
          Сбросить
        </button>
        <button className="btn" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </div>
  );
}
