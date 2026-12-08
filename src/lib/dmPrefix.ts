/**
 * Известная часть кода как набор битов модулей.
 *
 * Это главный сигнал при поиске символа: у настоящей сетки известное начало
 * кода читается верно, у случайной — нет. Поэтому гипотезы сетки отбираются
 * по совпадению известной части, а не только по структуре символа: на
 * повреждённом снимке структура читается плохо, а начало кода обычно видно.
 */

import { bySize, wordModulesOf } from './dm';
import { knownPrefixVariants, type RecoveryHints } from './dmRecover';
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

/**
 * Совпадение с известной частью кода: корреляция отсчётов с ожидаемыми
 * битами, 0..1.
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
  const win = Math.max(1, Math.round((Math.hypot(
    corners.topRight.x - corners.topLeft.x,
    corners.topRight.y - corners.topLeft.y,
  ) / size) * 0.22));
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
 * Поворот квада на четверть: углы меняются местами по кругу.
 *
 * Детектор не всегда знает, как повёрнут символ: квад, собранный из
 * finder-шаблона, начало может оказаться в любой из четырёх сторон. Поэтому
 * совпадение с известной частью кода ищется по всем четырём поворотам.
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
 * Совпадение с известной частью кода по лучшему из четырёх поворотов квада.
 *
 * Дешевле, чем полная доводка: годится, чтобы отобрать гипотезы.
 */
export function prefixAgreementBest(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  bits: PrefixBit[][],
): number {
  if (!bits.length) return 0;
  let best = 0;
  for (let turns = 0; turns < 4; turns += 1) {
    const agreement = prefixAgreement(frame, rotateCorners(corners, turns), size, bits);
    if (agreement > best) best = agreement;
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
 * Доводка геометрии символа по известной части кода.
 *
 * Углы, найденные детектором, задают квад приблизительно: длина края
 * измеряется по сплошной полосе, а на размытом снимке полоса обрывается —
 * и модуль выходит крупнее или мельче настоящего. Известная часть кода даёт
 * точную опору: её модули должны лечь на свои места.
 *
 * Сначала выбирается поворот квада, при котором известная часть читается,
 * потом геометрия доводится спуском по координатам: масштаб, поворот и
 * сдвиг. Шаг уменьшается, пока настройка даёт выигрыш.
 *
 * Возвращается лучший квад и доля совпавших битов: она и служит оценкой — у
 * настоящей сетки она близка к единице, у случайной — около половины.
 */
export function fitCornersByPrefix(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints: RecoveryHints,
): { corners: SymbolCorners; agreement: number } {
  const bits = prefixBits(size, hints);
  if (!bits.length) return { corners, agreement: 0 };

  // 1. Поворот квада: у настоящего символа известная часть читается только
  //    в одной из четырёх ориентаций.
  let turns = 0;
  let bestAgreement = 0;
  for (let t = 0; t < 4; t += 1) {
    const agreement = prefixAgreement(frame, rotateCorners(corners, t), size, bits);
    if (agreement > bestAgreement) {
      bestAgreement = agreement;
      turns = t;
    }
  }
  let best = rotateCorners(corners, turns);

  // 2. Доводка геометрии. Шаг сдвига — по модулю символа: на мелком символе
  //    и на крупном пиксель значит разное.
  const module = Math.hypot(
    best.topRight.x - best.topLeft.x,
    best.topRight.y - best.topLeft.y,
  ) / size;
  const steps: { scale: number; rotation: number; shift: number }[] = [
    { scale: 0.06, rotation: 5, shift: Math.max(2, module * 0.6) },
    { scale: 0.03, rotation: 2, shift: Math.max(1, module * 0.3) },
    { scale: 0.012, rotation: 1, shift: Math.max(0.5, module * 0.12) },
  ];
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
        const agreement = prefixAgreement(frame, trial, size, bits);
        if (agreement > bestAgreement + 1e-9) {
          bestAgreement = agreement;
          best = trial;
          moved = true;
        }
      }
    }
  }

  return { corners: best, agreement: bestAgreement };
}
