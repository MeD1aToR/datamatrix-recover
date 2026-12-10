import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { bySize, wordModulesOf } from '../lib/dm';
import { repairPlan, wordsForModules, type ModuleRef, type RepairPlan } from '../lib/dmRepair';
import { SYMBOL_SIZES_ALL } from '../lib/dmDetect';
import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import { canvasPoint } from '../lib/pixels';
import BusyButton from './BusyButton';

/**
 * Починка символа: отметка повреждённых мест на снимке.
 *
 * На размытом снимке Reed-Solomon не хватает: повреждённых слов больше, чем он
 * исправляет. Человек видит, какие модули прочитаны неверно, и отмечает их —
 * приложение стирает слова, к которым относятся отмеченные модули, и
 * достраивает код по контрольным словам.
 *
 * Символ показан в канонической ориентации: finder-шаблон слева и снизу, как
 * в коде маркировки. Снимок может быть снят с любого ракурса, и тогда символ
 * на фото повёрнут — а модули кода со сдвигом, и отметка попадает не в то
 * место. Поэтому картинка поворачивается и выправляется по четырём углам.
 *
 * Подсветка говорит, где нужна помощь человека:
 * - зелёным (слабо) — модули, которые сервис прочитал уверенно;
 * - жёлтым — зоны сомнений: сервис здесь не уверен, и решать должен человек;
 * - зелёным (ярче) — отмеченное человеком: эти модули стереть, по ним
 *   Reed-Solomon достроит код.
 *
 * Отметки живут снаружи компонента: починка может не сойтись с первого раза,
 * и размечать заново не нужно — отметки остаются на месте.
 */

interface SymbolRepairPickerProps {
  /** Кадр с символом. */
  frame: ImageData;
  /** Углы символа на кадре — в канонической ориентации. */
  corners: SymbolCorners;
  /** Размер символа в модулях. */
  size: number;
  /** Сколько пикселей на модуль в кадре: кадр уже выпрямлен и увеличен. */
  modulePx?: number;
  /** Отмеченные модули. */
  marks: ModuleRef[];
  /** Отметка изменилась. */
  onMarksChange: (marks: ModuleRef[]) => void;
  /** Сменился размер символа: приложение пересчитает план починки. */
  onSizeChange?: (size: number) => void;
  /** Известные значения кода: GTIN, серийный номер. */
  hints?: RecoveryHints;
  /** Идёт ли починка: кнопка показывает спиннер. */
  running?: boolean;
  /** Отмена починки. */
  onCancel: () => void;
  /** Готово: отмеченные модули. */
  onDone: (marks: ModuleRef[]) => void;
}

/** Сколько пикселей на модуль при показе: символ должен быть увеличен. */
const MODULE_PX_MIN = 10;
const MODULE_PX_MAX = 20;
/** Во сколько раз мелкий модуль на снимке увеличивается при показе. */
const MODULE_ENLARGEMENT = 3;

/** Точка. */
interface Pt {
  x: number;
  y: number;
}

/**
 * Аффинное преобразление треугольника источника в треугольник приёмника.
 *
 * Символ на снимке виден под углом, поэтому показать его прямоугольником
 * нельзя: кадр приходится перевести в прямоугольник, а для этого картинку
 * перекладывают по двум треугольникам.
 */
function triangleTransform(
  src: [Pt, Pt, Pt],
  dst: [Pt, Pt, Pt],
): { a: number; b: number; c: number; d: number; e: number; f: number } {
  const [u0, u1, u2] = src;
  const [x0, x1, x2] = dst;
  const denom = (u1.x - u0.x) * (u2.y - u0.y) - (u2.x - u0.x) * (u1.y - u0.y);
  if (!denom) return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const a = ((x1.x - x0.x) * (u2.y - u0.y) - (x2.x - x0.x) * (u1.y - u0.y)) / denom;
  const b = ((x1.y - x0.y) * (u2.y - u0.y) - (x2.y - x0.y) * (u1.y - u0.y)) / denom;
  const c = ((x2.x - x0.x) * (u1.x - u0.x) - (x1.x - x0.x) * (u2.x - u0.x)) / denom;
  const d = ((x2.y - x0.y) * (u1.x - u0.x) - (x1.y - x0.y) * (u2.x - u0.x)) / denom;
  const e = x0.x - a * u0.x - c * u0.y;
  const f = x0.y - b * u0.x - d * u0.y;
  return { a, b, c, d, e, f };
}

export default function SymbolRepairPicker({
  frame,
  corners,
  size,
  modulePx: modulePxProp,
  marks,
  onMarksChange,
  onSizeChange,
  hints,
  running = false,
  onCancel,
  onDone,
}: SymbolRepairPickerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [plan, setPlan] = useState<RepairPlan | null>(null);

  // План починки считается один раз: это подсказка приложения, где искать.
  useEffect(() => {
    setPlan(
      repairPlan(
        { data: frame.data, width: frame.width, height: frame.height },
        corners,
        size,
        { hints, marked: marks },
      ),
    );
  }, [frame, corners, size, hints, marks]);

  /** Длина края символа на снимке в пикселях — по двум соседним сторонам. */
  const edgePx = useMemo(() => {
    const top = Math.hypot(
      corners.topRight.x - corners.topLeft.x,
      corners.topRight.y - corners.topLeft.y,
    );
    const left = Math.hypot(
      corners.bottomLeft.x - corners.topLeft.x,
      corners.bottomLeft.y - corners.topLeft.y,
    );
    return (top + left) / 2;
  }, [corners]);

  /** Сколько пикселей занимает модуль на показе. */
  const modulePx = useMemo(() => {
    // Кадр уже выпрямлен и увеличен: модуль на нём ровно такой, и увеличивать
    // его второй раз незачем — картинка станет мыльной.
    if (modulePxProp) return modulePxProp;
    const onPhoto = edgePx / size;
    const enlarged = Math.round(onPhoto * MODULE_ENLARGEMENT);
    return Math.max(MODULE_PX_MIN, Math.min(MODULE_PX_MAX, enlarged));
  }, [edgePx, size, modulePxProp]);

  /** Сторона холста: символ показан квадратом, как его и читают. */
  const canvasSize = useMemo(() => size * modulePx, [size, modulePx]);

  /**
   * Модули, в которых сервис не уверен: их и смотрит человек.
   * Отмеченные человеком из подсветки убираются: человек уже решил, что там
   * не так, и место показано зелёным.
   */
  const doubt = useMemo(() => {
    const marked = new Set(marks.map(([row, col]) => row * size + col));
    return new Set((plan?.doubt ?? []).filter((index) => !marked.has(index)));
  }, [plan, marks, size]);

  /** Отмеченные человеком модули — по индексам в сетке. */
  const markedSet = useMemo(() => {
    const out = new Set<number>();
    for (const [row, col] of marks) out.add(row * size + col);
    return out;
  }, [marks, size]);

  // Рисуем символ в канонической ориентации, сетку и подсветку.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = canvasSize;
    canvas.height = canvasSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Кадр целиком — источник, из него берётся нужный кусок.
    const source = document.createElement('canvas');
    source.width = frame.width;
    source.height = frame.height;
    const sourceCtx = source.getContext('2d');
    if (!sourceCtx) return;
    sourceCtx.putImageData(frame, 0, 0);

    const side = canvasSize;
    /** Точка кадра → точка холста (символ показан прямоугольником). */
    const dest: [Pt, Pt, Pt, Pt] = [
      { x: 0, y: 0 },
      { x: side, y: 0 },
      { x: side, y: side },
      { x: 0, y: side },
    ];
    const src: [Pt, Pt, Pt, Pt] = [
      corners.topLeft,
      corners.topRight,
      corners.bottomRight,
      corners.bottomLeft,
    ];

    // Два треугольника: так кадр выправляется в прямоугольник.
    ctx.fillStyle = '#f2f0ec';
    ctx.fillRect(0, 0, side, side);
    for (const [i, j, k] of [
      [0, 1, 2],
      [0, 2, 3],
    ]) {
      const t = triangleTransform(
        [src[i], src[j], src[k]],
        [dest[i], dest[j], dest[k]],
      );
      ctx.save();
      ctx.setTransform(t.a, t.b, t.c, t.d, t.e, t.f);
      ctx.beginPath();
      ctx.moveTo(dest[i].x, dest[i].y);
      ctx.lineTo(dest[j].x, dest[j].y);
      ctx.lineTo(dest[k].x, dest[k].y);
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(source, 0, 0);
      ctx.restore();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    // Сетка символа: видно, сошлась ли она с картинкой.
    const cell = side / size;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= size; i += 1) {
      ctx.moveTo(i * cell, 0);
      ctx.lineTo(i * cell, side);
      ctx.moveTo(0, i * cell);
      ctx.lineTo(side, i * cell);
    }
    ctx.stroke();

    // Зелёным (слабо) — модули, которые сервис прочитал уверенно.
    ctx.fillStyle = 'rgba(46, 160, 67, 0.10)';
    for (let index = 0; index < size * size; index += 1) {
      if (doubt.has(index) || markedSet.has(index)) continue;
      const row = Math.floor(index / size);
      const col = index % size;
      ctx.fillRect(col * cell, row * cell, cell, cell);
    }

    // Жёлтым — зоны сомнений: здесь сервис не уверен, и решает человек.
    ctx.fillStyle = 'rgba(255, 196, 0, 0.45)';
    for (const index of doubt) {
      const row = Math.floor(index / size);
      const col = index % size;
      ctx.fillRect(col * cell, row * cell, cell, cell);
    }

    // Зелёным (ярче) — отмеченное человеком: эти модули стереть, по ним
    // Reed-Solomon достроит код.
    ctx.fillStyle = 'rgba(46, 160, 67, 0.30)';
    for (const [row, col] of marks) {
      ctx.fillRect(col * cell, row * cell, cell, cell);
    }

    // Контур символа.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = Math.max(1, Math.round(frame.width / 600));
    ctx.strokeRect(0, 0, side, side);
  }, [frame, size, modulePx, canvasSize, doubt, markedSet, marks, corners]);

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
      const cell = canvas.width / size;
      const col = Math.floor(point.x / cell);
      const row = Math.floor(point.y / cell);
      if (row < 0 || col < 0 || row >= size || col >= size) return;
      const exists = marks.some(([r, c]) => r === row && c === col);
      onMarksChange(
        exists ? marks.filter(([r, c]) => !(r === row && c === col)) : [...marks, [row, col]],
      );
    },
    [marks, size, onMarksChange],
  );

  const markedWords = wordsForModules(size, marks);
  /** Сколько слов можно стереть: столько контрольных слов у символа. */
  const erasable = plan?.erasable ?? bySize(size).errorCodewords;
  /**
   * Слова с известным значением: их не стирают, а заполняют введёнными GTIN
   * и SN, поэтому в предел стирания они не входят.
   */
  const knownMarked = plan?.knownMarked ?? [];
  const erasedWords = markedWords.filter((word) => !knownMarked.includes(word));
  /** Превышен ли предел стираний. */
  const overLimit = erasedWords.length > erasable;
  /** Сколько слов не сошлось при обычном чтении; null — код не читается вовсе. */
  const readErrors = plan?.errors ?? null;
  /** Есть ли введённые значения кода: без них слова с известным значением не вычислить. */
  const hasKnown = (plan?.knownWords.length ?? 0) > 0;

  /**
   * Отметить подозрительные слова: стереть их все разом.
   *
   * Вручную отмечать сотни модулей не нужно — достаточно одного нажатия,
   * а человек добавляет отметки лишь там, где видит повреждение сам.
   */
  const markSuspects = useCallback(() => {
    if (!plan) return;
    const modules = wordModulesOf(bySize(size));
    const room = Math.max(0, erasable - erasedWords.length);
    const merged = [...marks];
    const seen = new Set(marks.map(([row, col]) => `${row},${col}`));
    for (const word of plan.suspects.slice(0, room)) {
      for (const [row, col] of modules[word] ?? []) {
        const key = `${row},${col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push([row, col]);
      }
    }
    onMarksChange(merged);
  }, [erasable, erasedWords.length, marks, onMarksChange, plan, size]);

  return (
    <div style={{ marginTop: 12 }}>
      <div className="notice info">
        Приложение показывает, где сомневается: <strong>жёлтым</strong> отмечены модули, которые
        прочитаны неуверенно — именно там нужна ваша помощь. Отметьте эти модули: они станут
        зелёными (ярче), и приложение сотрёт слова, к которым они относятся, а код достроит по
        контрольным словам. Зелёным (слабо) отмечены модули, которые сервис прочитал уверенно —
        их трогать не нужно. Символ показан в правильной ориентации: finder-полосы слева и снизу.
        {hasKnown && (
          <div className="hint">
            Слова, где значение известно из введённых GTIN и SN, тоже показаны зелёным: там
            сомнений нет, приложение подставит введённое значение. Если отметка попала в такое
            слово, оно будет заполнено, а не стёрто, и в предел стирания не входит.
          </div>
        )}
      </div>
      <div className="field" style={{ marginTop: 10 }}>
        <span>Размер символа</span>
        <select
          value={size}
          onChange={(event) => onSizeChange?.(Number(event.target.value))}
          style={{ width: '100%' }}
        >
          {SYMBOL_SIZES_ALL.map((value) => (
            <option key={value} value={value}>
              {value}×{value} модулей
            </option>
          ))}
        </select>
        <div className="hint">
          Размер выбирается по этикетке: в маркировке «Честного знака» встречаются разные — 36×36 у
          МДЛП, 32×32 у лекарств, 22×22 у БАД. При смене размера отметки сбрасываются: они
          относятся к конкретной сетке модулей.
        </div>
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
        Отмечено модулей: {marks.length}, слов: {markedWords.length}
        {knownMarked.length > 0
          ? ` (из них ${knownMarked.length} с известным значением — их приложение заполнит, а не сотрёт)`
          : ''}
        . Предел Reed-Solomon — {erasable} слова, больше стереть нельзя.
        {plan && plan.suspects.length > 0 && ` Подозрительных слов всего: ${plan.suspects.length}.`}
        {readErrors !== null
          ? ` Обычное чтение Reed-Solomon даёт ${readErrors} неверных слов.`
          : ' Reed-Solomon не читает код совсем: неверных слов больше, чем он исправляет.'}
      </div>
      {overLimit && (
        <div className="notice warn" style={{ marginTop: 8 }}>
          Отмечено {erasedWords.length} слов, а стереть можно {erasable}. Уберите
          лишние отметки — иначе починка не запустится.
        </div>
      )}
      {readErrors === null && (
        <div className="notice warn" style={{ marginTop: 8 }}>
          На кадре повреждений больше, чем Reed-Solomon исправляет: он справится
          с {Math.floor(erasable / 2)} словами, стереть можно {erasable}. Если
          повреждений и стёртых слов вместе больше — этот кадр починить нельзя,
          нужен второй кадр, реставрация.
        </div>
      )}
      <div className="button-row" style={{ marginTop: 10 }}>
        <BusyButton
          className="btn primary"
          busy={running}
          busyText="Починяем…"
          disabled={!marks.length || overLimit}
          onClick={() => onDone(marks)}
        >
          Починить
        </BusyButton>
        <button
          className="btn"
          onClick={markSuspects}
          disabled={!plan?.suspects.length || overLimit}
          title="Отметить слова, которые приложение считает испорченными"
        >
          Отметить подозрительные{plan?.suspects.length ? ` (${plan.suspects.length})` : ''}
        </button>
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
