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
import { otsu, pointAt, sampleAt, type Frame, type SymbolCorners } from './pixels';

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
 * Доля совпавших битов известной части: 0..1.
 *
 * Порог берётся по самим отсчётам: настоящая сетка даёт чёткое разделение
 * на бумагу и чернила, случайная — нет. Поэтому у случайной гипотезы доля
 * совпадений около половины, а у настоящей — близко к единице.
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
    for (let i = 0; i < group.length; i += 1) {
      const bit = group[i];
      const [x, y] = pointAt(corners, (bit.col + 0.5) / size, (bit.row + 0.5) / size);
      values[i] = sampleAt(frame, x, y, win);
    }
    const threshold = otsu(values);
    let same = 0;
    for (let i = 0; i < group.length; i += 1) {
      if ((values[i] < threshold ? 1 : 0) === group[i].bit) same += 1;
    }
    best = Math.max(best, same / group.length);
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
 * Подгонка геометрии символа по известной части кода.
 *
 * Углы, найденные детектором, задают квад приблизительно: длина края
 * измеряется по сплошной полосе, а на размытом снимке полоса обрывается —
 * и модуль выходит крупнее или мельче настоящего. Известная часть кода даёт
 * точную опору: её модули должны лечь на свои места.
 *
 * Подбираются масштаб, поворот и сдвиг квада. Возвращается лучший квад и доля
 * совпавших битов: она и служит оценкой — у настоящей сетки она близка к
 * единице, у случайной — около половины.
 */
export function fitCornersByPrefix(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints: RecoveryHints,
): { corners: SymbolCorners; agreement: number } {
  const bits = prefixBits(size, hints);
  if (!bits.length) return { corners, agreement: 0 };
  let best = { corners, agreement: prefixAgreement(frame, corners, size, bits) };
  const start = best.agreement;

  const tryFit = (fit: Similarity): void => {
    const trial = transformCorners(best.corners, fit);
    const agreement = prefixAgreement(frame, trial, size, bits);
    if (agreement > best.agreement) best = { corners: trial, agreement };
  };

  // Крупный шаг: масштаб, поворот и сдвиг.
  for (const scale of [0.75, 0.85, 0.95, 1.05, 1.15]) {
    for (const rotation of [-12, -6, 0, 6, 12]) {
      for (const dx of [-16, 0, 16]) {
        for (const dy of [-16, 0, 16]) {
          tryFit({ scale, rotation, dx, dy });
        }
      }
    }
  }

  // Мелкий шаг вокруг лучшего.
  const base = best;
  for (const scale of [0.9, 0.95, 1, 1.05, 1.1]) {
    for (const rotation of [-6, -3, 0, 3, 6]) {
      for (const dx of [-8, -4, 0, 4, 8]) {
        for (const dy of [-8, -4, 0, 4, 8]) {
          const trial = transformCorners(base.corners, { scale, rotation, dx, dy });
          const agreement = prefixAgreement(frame, trial, size, bits);
          if (agreement > best.agreement) best = { corners: trial, agreement };
        }
      }
    }
  }

  return best.agreement > start ? best : { corners, agreement: start };
}
