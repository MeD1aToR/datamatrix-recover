import { describe, expect, it } from 'vitest';

import { firstPending, INITIAL_INVENTORY_STATE, nextInventoryState } from '../src/app/inventoryFlow';
import { buildSymbol, bySize } from '../src/lib/dm';
import { encodeHighLevel } from '../src/lib/dmEncode';
import { GS, gs1ToBytes, parseGs1ElementString } from '../src/lib/gs1';
import {
  buildInventorySymbol,
  frameStatus,
  INVENTORY_SIZES,
  inventoryLabel,
  inventorySizeFor,
  scaleQuad,
  type InventoryItem,
} from '../src/lib/inventory';
import {
  clearInventory,
  readInventory,
  writeInventory,
} from '../src/platform/inventoryStore';

const SEP = String.fromCharCode(GS);

/** Настоящий код маркировки: GTIN, серийный номер и крипто-хвост. */
const REAL = `010466015365847121000006JLIGQDQ${SEP}91EE11${SEP}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

/** Позиция инвентаризации: как её добавляет сканер. */
function item(id: string, text: string): InventoryItem {
  return { id, text, gs1: true, count: 1, addedAt: 0 };
}

describe('инвентаризация', () => {
  it('разбирает позицию на GTIN и серийный номер', () => {
    const label = inventoryLabel(REAL);
    expect(label.gtin).toBe('04660153658471');
    expect(label.sn).toBe('000006JLIGQDQ');
  });

  it('собирает символ ровно так же, как генератор', () => {
    // Эталон: кодовые слова настоящего кода, собранные по правилам GS1.
    const parsed = parseGs1ElementString(REAL);
    const codewords = encodeHighLevel(gs1ToBytes(parsed.elements), {
      gs1: true,
      mode: 'ascii',
      separator: 'gs',
    }).codewords;

    const built = buildInventorySymbol(REAL, true);
    expect(built).not.toBeNull();
    expect(built?.size).toBeGreaterThanOrEqual(20);
    // Тот же символ, что и у генератора, — бит в бит.
    expect(built?.matrix).toEqual(buildSymbol(codewords, bySize(built!.size)));
  });

  it('размер символа берётся из ряда «Честного знака»', () => {
    for (const size of INVENTORY_SIZES) {
      expect(size).toBeGreaterThanOrEqual(20);
      expect(size).toBeLessThanOrEqual(48);
      expect(bySize(size).rectangular).toBe(false);
    }
    // Содержимое помещается в 48×48 — значит, символ построится.
    expect(inventorySizeFor(1)).toBe(20);
    const built = buildInventorySymbol(REAL, true);
    expect(INVENTORY_SIZES).toContain(built?.size);
    // Больше, чем ёмкость 48×48, в символ не влезает.
    expect(inventorySizeFor(100000)).toBeNull();
  });

  it('не строит символ из пустого и не-ASCII содержимого', () => {
    expect(buildInventorySymbol('', true)).toBeNull();
    expect(buildInventorySymbol('привет', true)).toBeNull();
  });

  it('список переживает перезагрузку страницы', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    const items = [item('a', REAL), item('b', REAL)];
    writeInventory(storage, items);
    expect(readInventory(storage)).toEqual(items);

    clearInventory(storage);
    expect(readInventory(storage)).toEqual([]);
  });

  it('битое содержимое хранилища не ломает приложение', () => {
    const storage = {
      getItem: () => '{"items": "не список"}',
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(readInventory(storage)).toEqual([]);
  });

  it('на кассе отбитая позиция не предлагается снова', () => {
    const items = [item('a', '1'), item('b', '2'), item('c', '3')];
    let state = nextInventoryState(INITIAL_INVENTORY_STATE, { type: 'toEmit' }, items);
    expect(state.stage).toBe('emit');
    expect(state.index).toBe(0);

    state = nextInventoryState(state, { type: 'next' }, items);
    expect(state.emitted).toEqual(['a']);
    expect(state.index).toBe(1);

    state = nextInventoryState(state, { type: 'next' }, items);
    expect(state.index).toBe(2);

    // Отбиты все — показывается финальный экран с галочкой.
    state = nextInventoryState(state, { type: 'next' }, items);
    expect(state.stage).toBe('done');
    expect(state.emitted).toEqual(['a', 'b', 'c']);
  });

  it('указатель на кассе никогда не выходит за границы списка', () => {
    const items = [item('a', '1'), item('b', '2')];
    let state = nextInventoryState(INITIAL_INVENTORY_STATE, { type: 'toEmit' }, items);
    for (let i = 0; i < 10; i += 1) {
      state = nextInventoryState(state, { type: 'next' }, items);
      expect(state.index).toBeGreaterThanOrEqual(0);
      expect(state.index).toBeLessThan(items.length);
      expect(items[state.index]).toBeDefined();
    }
    // Назад — тоже в границах.
    for (let i = 0; i < 10; i += 1) {
      state = nextInventoryState(state, { type: 'prev' }, items);
      expect(state.index).toBeGreaterThanOrEqual(0);
      expect(state.index).toBeLessThan(items.length);
    }
  });

  it('при полностью отбитом списке касса сразу показывает финальный экран', () => {
    const items = [item('a', '1')];
    let state = nextInventoryState(INITIAL_INVENTORY_STATE, { type: 'toEmit' }, items);
    state = nextInventoryState(state, { type: 'next' }, items);
    expect(state.stage).toBe('done');
    // И при повторном переходе на кассу — тоже финальный экран.
    state = nextInventoryState(state, { type: 'toEmit' }, items);
    expect(state.stage).toBe('done');
  });

  it('находит первую неотбитую позицию', () => {
    const items = [item('a', '1'), item('b', '2'), item('c', '3')];
    expect(firstPending(items, [], 0)).toBe(0);
    expect(firstPending(items, ['a'], 0)).toBe(1);
    expect(firstPending(items, ['a', 'b', 'c'], 0)).toBe(-1);
  });
});

describe('рамки на кодах в кадре', () => {
  it('различает состояния кода в кадре', () => {
    const scanned = new Set(['a']);
    const symbol = { decoded: true, text: 'a' };
    // Код уже есть в списке.
    expect(frameStatus(symbol, scanned, null, 0)).toBe('done');
    // Прочитан, но в списке ещё нет.
    expect(frameStatus({ decoded: true, text: 'b' }, scanned, null, 0)).toBe('new');
    // Найден, но не прочитан.
    expect(frameStatus({ decoded: false, text: null }, scanned, null, 0)).toBe('unread');
    // Только что отсканирован.
    expect(frameStatus(symbol, scanned, { text: 'a', at: 0 }, 1000)).toBe('fresh');
    // Отметка «только что» протухает.
    expect(frameStatus(symbol, scanned, { text: 'a', at: 0 }, 5000)).toBe('done');
  });

  it('переводит углы символа из кадра в видео', () => {
    const quad = {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 50, y: 0 },
      bottomLeft: { x: 0, y: 50 },
      bottomRight: { x: 50, y: 50 },
    };
    // Кадр читается вдвое меньше видео — координаты вырастают вдвое.
    const scaled = scaleQuad(quad, 100, 200);
    expect(scaled.topRight.x).toBe(100);
    expect(scaled.bottomRight.y).toBe(100);
    expect(scaled.topLeft.x).toBe(0);
  });
});
