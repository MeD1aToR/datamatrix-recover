/**
 * Адаптивная нормализация сетки символа.
 *
 * На снимке один и тот же модуль может быть тёмным внизу и светлым вверху:
 * печать выцвела, блик или тень от сгиба. Общий порог тогда делит символ
 * пополам: половина модулей читается «тёмной» независимо от настоящего цвета,
 * и код не читается вовсе.
 *
 * Поэтому уровни бумаги и чернил ищутся локально — по блокам модулей:
 * в каждом блоке своя бумага и свои чернила. Модуль оценивается между ними:
 * 0 — бумага, 1 — чернила. Дальше это обычная вероятность «модуль тёмный».
 *
 * Плюс к этому локальный контраст: если в блоке нет обоих классов (сплошная
 * заливка или сплошная бумага), берутся общие уровни — иначе размытое место
 * выглядело бы уверенным.
 */

/** Значения яркости модулей. */
export type GridValues = Float64Array;

/** Нормализованная сетка: 0 — бумага, 1 — чернила. */
export type GridNorm = Float64Array;

/** Локальные уровни: бумага и чернила по блокам. */
export interface GridLevels {
  /** Уровень бумаги по модулям. */
  paper: Float64Array;
  /** Уровень чернил по модулям. */
  ink: Float64Array;
}

/** Радиус окна оценки уровней, в модулях. */
export const DEFAULT_RADIUS = 3;

/**
 * Радиусы окна, которые перебираются при чтении символа.
 *
 * Окно должно быть не шире размытия снимка: в широком окне соседние модули
 * попадают в оценку «бумаги» и «чернил», и на сильно размытом снимке уровни
 * сближаются. На размытом фото узкое окно (1–2 модуля) читает символ втрое
 * точнее широкого.
 */
export const NORMALIZE_RADII = [1, 2, 3];

/** Минимальный контраст блока (в уровнях яркости), ниже которого блок считается однотонным. */
const MIN_SPAN = 10;

/**
 * Значение по индексу квантиля отсортированного массива.
 * q — доля от нуля: 0.25 — нижняя четверть, 0.75 — верхняя.
 */
function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[index];
}

/**
 * Локальные уровни бумаги и чернил для каждого модуля.
 *
 * Уровни оцениваются по окну вокруг модуля: в каждом окне своя бумага и свои
 * чернила. Окно узкое (по умолчанию 7×7 модулей) — иначе перепад освещения
 * внутри окна съедает разницу между бумагой и чернилами.
 */
export function localLevels(
  values: GridValues,
  size: number,
  radius: number = DEFAULT_RADIUS,
  low = 0.15,
  high = 0.85,
): GridLevels {
  const paper = new Float64Array(size * size);
  const ink = new Float64Array(size * size);

  // Общие уровни — запасной вариант для однотонных окон.
  const all = Array.from(values).sort((a, b) => a - b);
  const globalInk = quantile(all, 0.25);
  const globalPaper = quantile(all, 0.75);

  const neighborhood: number[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      neighborhood.length = 0;
      for (let dr = -radius; dr <= radius; dr += 1) {
        const rr = row + dr;
        if (rr < 0 || rr >= size) continue;
        for (let dc = -radius; dc <= radius; dc += 1) {
          const cc = col + dc;
          if (cc < 0 || cc >= size) continue;
          neighborhood.push(values[rr * size + cc]);
        }
      }
      neighborhood.sort((a, b) => a - b);
      let localInk = quantile(neighborhood, low);
      let localPaper = quantile(neighborhood, high);
      if (localPaper - localInk < MIN_SPAN) {
        localInk = globalInk;
        localPaper = globalPaper;
      }
      paper[row * size + col] = localPaper;
      ink[row * size + col] = localInk;
    }
  }
  return { paper, ink };
}

/**
 * Нормализованная сетка: вероятность, что модуль тёмный (0 — бумага, 1 — чернила).
 */
export function normalizeGrid(
  values: GridValues,
  size: number,
  radius: number = DEFAULT_RADIUS,
  low = 0.15,
  high = 0.85,
): GridNorm {
  const { paper, ink } = localLevels(values, size, radius, low, high);
  const out = new Float64Array(size * size);
  for (let i = 0; i < out.length; i += 1) {
    const span = Math.max(1, paper[i] - ink[i]);
    out[i] = Math.max(0, Math.min(1, (paper[i] - values[i]) / span));
  }
  return out;
}

/**
 * Порог по локальным уровням: середина между бумагой и чернилами в каждой точке.
 *
 * Общий порог на снимке с перепадом освещения делит символ пополам, и код не
 * читается вовсе. Локальный порог отделяет чернила от бумаги в каждом месте
 * отдельно — им и меряется, прочитан ли модуль.
 */
export function localThreshold(
  values: GridValues,
  size: number,
  radius: number = DEFAULT_RADIUS,
  low = 0.15,
  high = 0.85,
): Float64Array {
  const { paper, ink } = localLevels(values, size, radius, low, high);
  const out = new Float64Array(size * size);
  for (let i = 0; i < out.length; i += 1) out[i] = (paper[i] + ink[i]) / 2;
  return out;
}

/**
 * Матрица символа по нормализованной сетке: модуль тёмный, если он темнее
 * середины между бумагой и чернилами.
 */
export function matrixFromNorm(norm: GridNorm, size: number): number[][] {
  const matrix: number[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < size; col += 1) line.push(norm[row * size + col] >= 0.5 ? 1 : 0);
    matrix.push(line);
  }
  return matrix;
}

/**
 * Насколько локальная нормализация полезна: размах уровней в сетке.
 * Мало — символ выровнен по контрасту, нормализация ничего не добавит.
 */
export function normContrast(norm: GridNorm): number {
  let min = 1;
  let max = 0;
  for (const value of norm) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return max - min;
}
