/**
 * Статус детекции: что с кадром и что с кодом.
 *
 * Приложение различает четыре состояния кадра:
 *
 * - `clean` — код прочитан как есть, ошибок не было;
 * - `damaged` — код прочитан, но часть кодовых слов исправлена по Reed-Solomon;
 * - `unreadable` — символ на кадре есть, но прочитать его не удалось;
 * - `absent` — на кадре нет символа, который можно подтвердить.
 *
 * Различие между `unreadable` и `absent` — главное. В первом случае снимок
 * годен: нужен лучший ракурс, ровный свет или починка символа вручную. Во
 * втором снимок неудачен целиком и нужен другой кадр. Раньше приложение путало
 * эти случаи и в обоих говорило одно и то же — «код не восстановлен».
 *
 * Чем подтверждается символ: не структурой сетки — на упаковке с текстом такая
 * же оценка, как на настоящем символе, — а содержимым. Снятая сетка даёт код,
 * у которого (01) содержит GTIN с верной контрольной цифрой; на мусоре такое
 * не получается.
 */

import { detectCandidatesBySize, fitCorners, SIZE_PRIORITY, type FittedCandidate } from './dmDetect';
import { agreementOf } from './dmPipeline';
import { fitCornersByKnown, prefixBits, rotateCorners, symbolAgreement } from './dmPrefix';
import { GS, parseGs1ElementString } from './gs1';
import { isValidGtin } from './gtin';
import {
  collectCandidates,
  readMatrixWithHints,
  readingsForValues,
  sampleGrid,
  windowRadius,
  type Frame,
  type RecoveryHints,
  type SymbolCorners,
} from './dmRecover';

/** Что удалось установить о символе на кадре. */
export interface SymbolDetection {
  /** Размер символа в модулях. */
  size: number;
  /** Размер модуля в пикселях. */
  modulePx: number;
  /** Оценка совпадения со структурой символа (0..1). */
  score: number;
  /** Углы символа на кадре. */
  corners: SymbolCorners;
  /** Что удалось прочитать из символа. */
  text: string | null;
  /** GTIN, если он прочитан. */
  gtin: string | null;
  /** Чем символ подтверждён. */
  evidence: 'gtin' | 'prefix' | 'structure';
}

/** Состояние кадра. */
export type DetectionState = 'clean' | 'damaged' | 'unreadable' | 'absent';

/** Настройки поиска символа. */
export interface DetectOptions {
  /** Размеры символа, которые проверяем. */
  sizes?: number[];
  /** Бюджет времени на детектор, мс. */
  budgetMs?: number;
  /** Сколько гипотез проверяем содержимым. */
  limit?: number;
  /** Общий край времени на весь поиск, мс. */
  totalMs?: number;
}

/** GTIN из содержимого кода — если он там есть. */
export function gtinOf(text: string | null): string | null {
  if (!text) return null;
  const prepared = text.replace(/[\u001d\uFFFD]/g, String.fromCharCode(GS));
  const parsed = parseGs1ElementString(prepared);
  const gtin = parsed.elements.find((el) => el.ai === '01');
  return gtin ? gtin.value : null;
}

/**
 * Читает код с сетки символа: перебираются сдвиги сетки и ширина окна.
 *
 * Так читает и конвейер: положение модулей известно неточно, и единственный
 * способ это узнать — попробовать. Reed-Solomon и отличает настоящую сетку от
 * мусора, поэтому решение принимает он.
 */
function readCode(
  frame: Frame,
  corners: SymbolCorners,
  size: number,
  hints?: RecoveryHints,
): string | null {
  const grids = collectCandidates(frame, corners, [size])
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  for (const grid of grids) {
    const values = sampleGrid(frame, corners, size, grid.du, grid.dv, windowRadius(corners, size));
    for (const stage of ['plain', 'structure'] as const) {
      // Структурное чтение опирается на известную часть кода: без неё оно
      // ничего не даёт.
      if (stage === 'structure' && !hints?.gtin) continue;
      for (const reading of readingsForValues(values, size, hints)) {
        const result = readMatrixWithHints(reading.matrix, size, values, hints, stage);
        if (result.code) return result.code.text;
      }
    }
  }
  return null;
}

/**
 * Ищет символ маркировки на кадре и подтверждает его содержимым.
 *
 * null — подтвердить символ не удалось: на кадре либо нет кода, либо он так
 * повреждён, что не читается даже GTIN. В обоих случаях приложение говорит
 * об этом прямо, а не выдаёт «код не восстановлен» без объяснения.
 *
 * Порядок тот же, что у восстановления: гипотезы ранжируются по совпадению с
 * известной частью кода, геометрия доводится, и только потом с сетки читается
 * код. Иначе настоящий символ выпадает из отбора: на упаковке с текстом
 * структурная оценка такая же, как на коде.
 */
export function detectSymbol(
  frame: Frame,
  hints?: RecoveryHints,
  options: DetectOptions = {},
): SymbolDetection | null {
  const { sizes = SIZE_PRIORITY, budgetMs = 3000, limit = 4, totalMs = 8000 } = options;
  const deadline = Date.now() + totalMs;
  const groups = detectCandidatesBySize(frame, sizes, {
    budgetMs,
    fit: 'structure',
    fitTop: 0,
    deadline,
  });
  const hypotheses: { size: number; candidate: FittedCandidate }[] = [];
  for (const [size, candidates] of groups) {
    for (const candidate of candidates) hypotheses.push({ size, candidate });
  }
  if (!hypotheses.length) return null;

  // Ранжирование — как в конвейере: по известной части кода, а без неё — по
  // структуре.
  const scored = hypotheses.map((item) => {
    const { agreement, turn } = agreementOf(frame, item.candidate.corners, item.size, hints);
    return { ...item, agreement, turn };
  });
  scored.sort((a, b) => {
    if (hints?.gtin && a.agreement !== b.agreement) return b.agreement - a.agreement;
    return b.candidate.score - a.candidate.score;
  });

  for (const item of scored.slice(0, limit)) {
    if (Date.now() > deadline) break;
    // Символ может быть повёрнут: читать надо в той ориентации, в которой
    // совпала известная часть кода.
    const turned = rotateCorners(item.candidate.corners, item.turn);
    const refined = fitCorners(frame, {
      corners: turned,
      size: item.size,
      score: item.candidate.score,
    });

    // 1. Содержимое: снятая сетка даёт код целиком — значит, символ найден.
    for (const corners of [refined.corners, turned]) {
      const text = readCode(frame, corners, item.size, hints);
      const gtin = gtinOf(text);
      if (gtin && isValidGtin(gtin)) {
        return {
          size: item.size,
          modulePx: item.candidate.modulePx,
          score: item.candidate.score,
          corners,
          text,
          gtin,
          evidence: 'gtin',
        };
      }
    }

    // 2. Известная часть кода: сетка, где читается введённый GTIN, — настоящая,
    //    даже если остальное повреждено. Доводка геометрии может увести сетку
    //    хуже, чем была, поэтому сравниваются оба положения.
    if (!hints?.gtin) continue;
    const bits = prefixBits(item.size, hints);
    const raw = symbolAgreement(frame, turned, item.size, bits);
    const fitted = fitCornersByKnown(frame, turned, item.size, hints);
    const agreement = Math.max(raw, fitted.agreement);
    if (agreement < 1.2) continue;
    return {
      size: item.size,
      modulePx: item.candidate.modulePx,
      score: item.candidate.score,
      corners: fitted.agreement >= raw ? fitted.corners : turned,
      text: null,
      gtin: hints.gtin,
      evidence: 'prefix',
    };
  }
  return null;
}

/** Что приложение показывает пользователю по кадру. */
export interface DetectionStatus {
  /** Состояние кадра. */
  state: DetectionState;
  /** Заголовок — коротко о том, что с кадром. */
  title: string;
  /** Что делать дальше. */
  advice: string;
  /** Тон сообщения. */
  tone: 'ok' | 'warn' | 'danger';
}

/** Данные для статуса: что удалось и что нет. */
export interface StatusInput {
  /** Код прочитан; значение — сколько слов исправлено. null — кода нет. */
  errors: number | null;
  /** Ошибка декодирования: символ найден, но не прочитан. */
  decodeError: string | null;
  /** Что нашёл собственный детектор. */
  symbol: SymbolDetection | null;
}

/**
 * Статус кадра по тому, что удалось.
 *
 * Порядок проверок важен: сначала «код прочитан», потом «символ найден, но не
 * читается», и только потом «символа на кадре нет».
 */
export function detectionStatus(input: StatusInput): DetectionStatus {
  const { errors, decodeError, symbol } = input;
  if (errors !== null) {
    if (errors === 0) {
      return { state: 'clean', title: 'Код прочитан.', advice: '', tone: 'ok' };
    }
    return {
      state: 'damaged',
      title: `Код восстановлен: исправлено ${errors} слов.`,
      advice:
        'Сверьте номер с этикеткой: код восстановлен по контрольным словам, ' +
        'но часть символов была повреждена.',
      tone: 'warn',
    };
  }
  if (decodeError) {
    return {
      state: 'unreadable',
      title: 'Символ найден, но код не читается.',
      advice:
        `${decodeError} Переснимите ближе и ровнее, при ровном свете — ` +
        'или введите GTIN и серийный номер с этикетки: по ним код восстановится точно.',
      tone: 'warn',
    };
  }
  if (symbol) {
    return {
      state: 'unreadable',
      title: `Символ найден (${symbol.size}×${symbol.size} модулей), но код не читается.`,
      advice:
        'Снимок размыт или символ повреждён: переснимите ближе и ровнее, при ровном свете. ' +
        'Можно починить символ вручную — приложение покажет его крупно.',
      tone: 'warn',
    };
  }
  return {
    state: 'absent',
    title: 'Символ на кадре не найден.',
    advice:
      'На кадре нет читаемого кода Data Matrix. Проверьте, что код целиком в кадре ' +
      'и в фокусе, — или укажите углы символа вручную.',
    tone: 'danger',
  };
}
