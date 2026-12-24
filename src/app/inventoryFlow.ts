/**
 * Сценарий инвентаризации: состояния и переходы между ними.
 *
 * Инвентаризация идёт в двух местах: у упаковки коды сканируют подряд, на кассе
 * их отбивают по одному. Между этими местами человек переходит сам, поэтому
 * состояние — это «где человек» и «какая позиция отбивается сейчас».
 */

import type { InventoryItem } from '../lib/inventory';

/** Где человек: у упаковки или на кассе. */
export type InventoryStage = 'scan' | 'emit';

export interface InventoryState {
  /** Где человек сейчас. */
  stage: InventoryStage;
  /** Индекс позиции, которую отбивают сейчас. */
  index: number;
  /** Идентификаторы позиций, которые уже отбили. */
  emitted: string[];
}

export type InventoryEvent =
  /** Вернуться к сканированию. */
  | { type: 'toScan' }
  /** Перейти на кассу. */
  | { type: 'toEmit' }
  /** Отбить текущую позицию и взять следующую. */
  | { type: 'next' }
  /** Вернуться к предыдущей позиции. */
  | { type: 'prev' };

export const INITIAL_INVENTORY_STATE: InventoryState = {
  stage: 'scan',
  index: 0,
  emitted: [],
};

/**
 * Следующее состояние.
 *
 * Переходы не меняют список позиций: список — это данные, а не состояние
 * экрана. Позиция, которая отбита, помечается отдельно, и «следующая» всегда
 * ищется среди неотбитых — иначе на кассе пришлось бы промахиваться мимо уже
 * пробитых.
 */
export function nextInventoryState(
  state: InventoryState,
  event: InventoryEvent,
  items: InventoryItem[],
): InventoryState {
  switch (event.type) {
    case 'toScan':
      return { ...state, stage: 'scan' };

    case 'toEmit': {
      const index = firstPending(items, state.emitted, 0);
      return { ...state, stage: 'emit', index: index < 0 ? 0 : index };
    }

    case 'next': {
      const emitted = state.emitted.includes(items[state.index]?.id ?? '')
        ? state.emitted
        : [...state.emitted, items[state.index]?.id].filter(Boolean);
      const from = state.index + 1;
      const found = firstPending(items, emitted, from);
      // Неотбитых позиций больше нет — остаёмся на текущей. За границы списка
      // не выходим: иначе на экране не будет ни кода, ни счётчика.
      const index = found >= 0 ? found : Math.min(state.index, Math.max(0, items.length - 1));
      return { ...state, emitted, index };
    }

    case 'prev': {
      const index = Math.max(0, state.index - 1);
      return { ...state, index };
    }

    default:
      return state;
  }
}

/**
 * Индекс первой неотбитой позиции, начиная с `from`.
 *
 * -1 — неотбитых позиций больше нет.
 */
export function firstPending(items: InventoryItem[], emitted: string[], from: number): number {
  const done = new Set(emitted);
  for (let i = Math.max(0, from); i < items.length; i += 1) {
    if (!done.has(items[i].id)) return i;
  }
  // Неотбитые остались только до `from` — возвращаемся к ним.
  for (let i = 0; i < Math.max(0, from); i += 1) {
    if (!done.has(items[i].id)) return i;
  }
  return -1;
}

/** Сколько позиций ещё не отбито. */
export function pendingCount(items: InventoryItem[], emitted: string[]): number {
  const done = new Set(emitted);
  return items.filter((item) => !done.has(item.id)).length;
}
