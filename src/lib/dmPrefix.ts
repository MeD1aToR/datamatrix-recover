/**
 * Известная часть кода и структура символа как признаки настоящей сетки.
 *
 * Это главный сигнал при поиске символа: у настоящей сетки известное начало
 * кода читается верно, у случайной — нет. Поэтому гипотезы сетки отбираются
 * по совпадению известной части, а не только по структуре символа: на
 * повреждённом снимке структура читается плохо, а начало кода обычно видно.
 *
 * И наоборот: если содержимое размыто (а сплошные края finder-шаблона ещё
 * видны), то работает структура. Поэтому оба признака складываются, а поворот
 * квада перебирается: детектор не всегда знает, как повёрнут символ.
 */

import { bySize, wordModulesOf } from './dm';
import { knownPrefixVariants, type RecoveryHints } from './dmRecover';
import { structureCells } from './dmScore';
import { pointAt, sampleAt, type Frame, type SymbolCorners } from './pixels';

/** Один известный бит: где стоит модуль и каким он должен быть. */
export interface PrefixBit {
  /** Строка модулей символа. */
  row: number;
  /** Столбец модулей символа. */
  col: number;
  /** Ожидаемое значение модуля: 1 — чернила, 0 — бумага. */
  bit: number;
}

/**
 * Биты известной части кода — по каждому варианту состава.
 * Пусто, если GTIN не введён: тогда опереться не на что.
 */
export function prefixBits(size: number, hints: RecoveryHints): PrefixBit[][] {
  if (!hints.gtin) return [];
  const si = bySize(size);
  const modules = wordModulesOf(si);
  const out: PrefixBit[][] = [];
  for (const prefix of knownPrefixVariants(hints)) {
    const bits: PrefixBit[] = [];
    for (let w = 0; w < prefix.length; w += 1) {
      const group = modules[w];
      if (!group) break;
      for (let b = 0; b < 8; b += 1) {
        const [row, col] = group[b];
        bits.push({ row, col, bit: (prefix[w] >> (7 - b)) & 1 });
      }
    }
    if (bits.length >= 32) out.push(bits);
  }
  return out;
}

/**
 * Корреляция Пирсона между отсчётами и ожидаемыми битами: -1..1.
 *
 * Доля совпавших бит после порога не годится: сдвиг сетки на пол-модуля
 * почти не меняет её — настоящая сетка не отличается от сдвинутой, и доводка
 * геометрии останавливается не там. Корреляция к такому сдвигу чувствительна:
 * отсчёты «разъезжаются» по модулям, и связь с ожидаемым рисунком падает.
 */
function correlation(values: Float64Array, bits: ArrayLike<number>): number {
  const n = values.length;
  if (n < 4) return 0;
  let sumV = 0;
  let sumB = 0;
  for (let i = 0; i < n; i += 1) {
    sumV += values[i];
    sumB += bits[i];
  }
  const meanV = sumV / n;
  const meanB = sumB / n;
  let cov = 0;
  let varV = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    const dv = values[i] - meanV;
    const db = bits[i] - meanB;
    cov += dv * db;
    varV += dv * dv;
    varB += db * db;
  }
  if (!varV || !varB) return 0;
  return cov / Math.sqrt(varV * varB);
}

/** Размер модуля символа в пикселях — по длине верхнего края. */
function edgeModule(corners: SymbolCorners, size: number): number {
  return (
    Math.hypot(
      corners.topRight.x - corners.topLeft.x,
      corners.topRight.y - corners.topLeft.y,
    ) / size
  );
}

/**
 * Совпадение с известной частью кода: корреляция отсчётов с ожидаемыми
 * битами, -1..1.
 *
 * У настоящей сетки связь близка к единице, у случайной — около нуля.
 */
export function prefixAgreement(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  bits: PrefixBit[][],
): number {
  if (!bits.length) return 0;
  const win = Math.max(1, Math.round(edgeModule(corners, size) * 0.22));
  let best = 0;
  for (const group of bits) {
    const values = new Float64Array(group.length);
    const expected = new Float64Array(group.length);
    for (let i = 0; i < group.length; i += 1) {
      const bit = group[i];
      const [x, y] = pointAt(corners, (bit.col + 0.5) / size, (bit.row + 0.5) / size);
      values[i] = sampleAt(frame, x, y, win);
      // Яркость: чем темнее, тем меньше значение. Поэтому «модуль должен быть
      // тёмным» — это ожидаемое значение 0.
      expected[i] = 1 - bit.bit;
    }
    best = Math.max(best, correlation(values, expected));
  }
  return best;
}

/**
 * Корреляция снятой сетки с известной частью кода.
 *
 * В отличие от prefixAgreement берёт уже снятую сетку (значения модулей), а не
 * точку в кадре: так можно проверить сетку, сдвинутую на долю модуля.
 */
export function prefixGridAgreement(
  values: Float64Array,
  size: number,
  bits: PrefixBit[][],
): number {
  if (!bits.length) return 0;
  let best = 0;
  for (const group of bits) {
    const sampled = new Float64Array(group.length);
    const expected = new Float64Array(group.length);
    for (let i = 0; i < group.length; i += 1) {
      const bit = group[i];
      sampled[i] = values[bit.row * size + bit.col];
      expected[i] = 1 - bit.bit;
    }
    best = Math.max(best, correlation(sampled, expected));
  }
  return best;
}

/**
 * Совпадение сетки со структурой символа: finder- и timing-паттерны.
 *
 * На снимке, где содержимое размыто, структура — единственный надёжный признак
 * настоящего символа: сплошные края finder-шаблона читаются, даже когда данные
 * не читаются. Метрика та же — корреляция отсчётов с ожидаемым рисунком.
 */
export function structureAgreement(frame: Frame, corners: SymbolCorners, size: number): number {
  const cells = structureCells(bySize(size));
  if (!cells.length) return 0;
  const win = Math.max(1, Math.round(edgeModule(corners, size) * 0.22));
  const values = new Float64Array(cells.length);
  const expected = new Float64Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    const [x, y] = pointAt(corners, (cell.col + 0.5) / size, (cell.row + 0.5) / size);
    values[i] = sampleAt(frame, x, y, win);
    // Яркость: чем темнее, тем меньше значение.
    expected[i] = cell.dark ? 0 : 1;
  }
  return correlation(values, expected);
}

/**
 * Поворот квада на четверть: углы меняются местами по кругу.
 *
 * Детектор не всегда знает, как повёрнут символ: квад, собранный из
 * finder-шаблона, начало может оказаться в любой из четырёх сторон. Поэтому
 * совпадение ищется по всем четырём поворотам.
 */
export function rotateCorners(corners: SymbolCorners, turns: number): SymbolCorners {
  let out = corners;
  for (let i = 0; i < ((turns % 4) + 4) % 4; i += 1) {
    out = {
      topLeft: out.bottomLeft,
      topRight: out.topLeft,
      bottomRight: out.topRight,
      bottomLeft: out.bottomRight,
    };
  }
  return out;
}

/**
 * Приводит символ к канонической ориентации.
 *
 * В коде маркировки finder-шаблон (сплошные полосы) стоит слева и снизу, а
 * чередующиеся гребёнки — сверху и справа. Снимок может быть повёрнут, и тогда
 * сетка не совпадает со структурой: код не читается вовсе, а починка смотрит
 * не туда.
 *
 * Поворот выбирается по структуре символа: у настоящей ориентации она
 * совпадает лучше всего.
 */
export function orientCorners(frame: Frame, corners: SymbolCorners, size: number): SymbolCorners {
  let best = corners;
  let bestScore = -Infinity;
  for (let turns = 0; turns < 4; turns += 1) {
    const turned = rotateCorners(corners, turns);
    const score = structureAgreement(frame, turned, size);
    if (score > bestScore) {
      bestScore = score;
      best = turned;
    }
  }
  return best;
}

/** Суммарное совпадение для одного поворота: известная часть кода + структура. */
function agreementAt(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  bits: PrefixBit[][],
): number {
  const prefix = bits.length ? Math.max(0, prefixAgreement(frame, corners, size, bits)) : 0;
  return prefix + structureAgreement(frame, corners, size);
}

/**
 * Суммарное совпадение сетки по лучшему из четырёх поворотов квада.
 *
 * Дешевле, чем полная доводка: годится, чтобы отобрать гипотезы.
 */
export function symbolAgreement(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  bits: PrefixBit[][],
): number {
  let best = 0;
  for (let turns = 0; turns < 4; turns += 1) {
    const value = agreementAt(frame, rotateCorners(corners, turns), size, bits);
    if (value > best) best = value;
  }
  return best;
}

/** Подобие квада: масштаб, поворот и сдвиг относительно центра. */
interface Similarity {
  /** Масштаб. */
  scale: number;
  /** Поворот, градусы. */
  rotation: number;
  /** Сдвиг по горизонтали, px. */
  dx: number;
  /** Сдвиг по вертикали, px. */
  dy: number;
}

/** Квад после подобия. Подобие — тоже гомография, поэтому результат точен. */
function transformCorners(corners: SymbolCorners, fit: Similarity): SymbolCorners {
  const cx = (corners.topLeft.x + corners.bottomRight.x) / 2;
  const cy = (corners.topLeft.y + corners.bottomRight.y) / 2;
  const rad = (fit.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const move = (point: { x: number; y: number }): { x: number; y: number } => {
    const x = (point.x - cx) * fit.scale;
    const y = (point.y - cy) * fit.scale;
    return {
      x: cx + x * cos - y * sin + fit.dx,
      y: cy + x * sin + y * cos + fit.dy,
    };
  };
  return {
    topLeft: move(corners.topLeft),
    topRight: move(corners.topRight),
    bottomRight: move(corners.bottomRight),
    bottomLeft: move(corners.bottomLeft),
  };
}

/**
 * Спуск по координатам: масштаб, поворот и сдвиг квада.
 *
 * Шаг уменьшается, пока настройка даёт выигрыш. Оценка — переданная функция:
 * структура символа и известная часть кода требуют разных шагов.
 */
function descend(
  corners: SymbolCorners,
  score: (corners: SymbolCorners) => number,
  steps: { scale: number; rotation: number; shift: number }[],
): { corners: SymbolCorners; score: number } {
  let best = corners;
  let bestScore = score(corners);
  for (const step of steps) {
    let moved = true;
    let guard = 0;
    while (moved && guard < 10) {
      moved = false;
      guard += 1;
      const trials: Similarity[] = [
        { scale: 1 + step.scale, rotation: 0, dx: 0, dy: 0 },
        { scale: 1 - step.scale, rotation: 0, dx: 0, dy: 0 },
        { scale: 1, rotation: step.rotation, dx: 0, dy: 0 },
        { scale: 1, rotation: -step.rotation, dx: 0, dy: 0 },
        { scale: 1, rotation: 0, dx: step.shift, dy: 0 },
        { scale: 1, rotation: 0, dx: -step.shift, dy: 0 },
        { scale: 1, rotation: 0, dx: 0, dy: step.shift },
        { scale: 1, rotation: 0, dx: 0, dy: -step.shift },
      ];
      for (const fit of trials) {
        const trial = transformCorners(best, fit);
        const value = score(trial);
        if (value > bestScore + 1e-9) {
          bestScore = value;
          best = trial;
          moved = true;
        }
      }
    }
  }
  return { corners: best, score: bestScore };
}

/**
 * Доводка геометрии символа по структуре и по известной части кода.
 *
 * Углы, найденные детектором, задают квад приблизительно: длина края
 * измеряется по сплошной полосе, а на размытом снимке полоса обрывается —
 * и модуль выходит крупнее или мельче настоящего.
 *
 * Доводка идёт в два шага, потому что признаки разной точности:
 * 1. **по структуре** — сплошные края finder-шаблона читаются даже там, где
 *    содержимое размыто, и по ним квад ставится на место целиком;
 * 2. **по известной части кода** — она читается по отдельным модулям, и по
 *    ним сетка доводится до модуля: полосы слишком широкие и держат сетку
 *    лишь с точностью до половины модуля.
 *
 * Возвращается лучший квад и мера совпадения: у настоящей сетки она близка к
 * двум (единица за известную часть, единица за структуру), у случайной — около
 * нуля.
 */
export function fitCornersByKnown(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints: RecoveryHints,
): { corners: SymbolCorners; agreement: number } {
  const bits = prefixBits(size, hints);
  const module = edgeModule(corners, size);

  // 1. Поворот квада: у настоящего символа структура читается в одной из
  //    четырёх ориентаций.
  let turns = 0;
  let bestStructure = -Infinity;
  for (let t = 0; t < 4; t += 1) {
    const value = structureAgreement(frame, rotateCorners(corners, t), size);
    if (value > bestStructure) {
      bestStructure = value;
      turns = t;
    }
  }
  const turned = rotateCorners(corners, turns);

  // 2. Грубая геометрия — по структуре символа.
  const rough = descend(
    turned,
    (candidate) => structureAgreement(frame, candidate, size),
    [
      { scale: 0.08, rotation: 6, shift: Math.max(3, module * 0.8) },
      { scale: 0.04, rotation: 3, shift: Math.max(2, module * 0.4) },
    ],
  );

  // 3. Точная подгонка — по известной части кода. Её имеет смысл искать,
  //    только если часть кода хоть как-то читается: иначе доводка уведёт
  //    сетку в шум.
  let best = rough.corners;
  const prefix = bits.length ? prefixAgreement(frame, best, size, bits) : 0;
  if (bits.length && prefix > 0.25) {
    const fine = descend(
      best,
      (candidate) => prefixAgreement(frame, candidate, size, bits),
      [
        { scale: 0.03, rotation: 2, shift: Math.max(1, module * 0.25) },
        { scale: 0.012, rotation: 1, shift: Math.max(0.5, module * 0.1) },
        { scale: 0.005, rotation: 0.5, shift: Math.max(0.25, module * 0.04) },
      ],
    );
    best = fine.corners;
  }

  return { corners: best, agreement: symbolAgreement(frame, best, size, bits) };
}
