import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  INITIAL_INVENTORY_STATE,
  nextInventoryState,
  pendingCount,
  type InventoryState,
} from '../app/inventoryFlow';
import { useCameraScanner } from '../hooks/useCameraScanner';
import { buildInventorySymbol, inventoryLabel, type InventoryItem } from '../lib/inventory';
import { matrixToSvg } from '../lib/render';
import {
  buzz,
  releaseScreenWakeLock,
  requestScreenWakeLock,
  type ScreenWakeLock,
} from '../platform/device';
import {
  browserInventoryStorage,
  clearInventory,
  readInventory,
  writeInventory,
} from '../platform/inventoryStore';
import type { ReadResult } from 'zxing-wasm/reader';

/**
 * Окно, в котором повтор того же кода считается тем же объектом.
 *
 * Код, оставленный в кадре, читается снова и снова — иначе одна упаковка дала бы
 * десяток позиций. Через это окно тот же код считается новым: человек убрал
 * упаковку и положил её обратно (или взял следующую такую же).
 */
const SAME_CODE_MS = 6000;

/**
 * Иконка фонарика.
 *
 * Рисуется символами, а не картинкой: иконка должна оставаться резкой на любом
 * экране и не тянуть за собой файл в сборку.
 */
function TorchIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5h6v7h-6z" />
      <path d="M9.5 8.5l8-4.5v15.5l-8-4.5" />
    </svg>
  );
}

/** Позиция в списке: номер, GTIN, серийный номер, количество. */
function ItemRow({
  item,
  index,
  onOpen,
  onRemove,
}: {
  item: InventoryItem;
  index: number;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const label = inventoryLabel(item.text);
  return (
    <li className="inv-item">
      <button className="inv-item-main" onClick={onOpen}>
        <span className="inv-item-no">{index + 1}</span>
        <span className="inv-item-text">
          <span className="inv-item-gtin">{label.gtin ?? item.text.slice(0, 18)}</span>
          {label.sn && <span className="inv-item-sn">{label.sn}</span>}
        </span>
        {item.count > 1 && <span className="inv-item-count">×{item.count}</span>}
      </button>
      <button className="inv-item-del" onClick={onRemove} title="Убрать" aria-label="Убрать позицию">
        ✕
      </button>
    </li>
  );
}

export default function InventoryTab() {
  const storage = useMemo(() => browserInventoryStorage(), []);
  const [items, setItems] = useState<InventoryItem[]>(() => readInventory(browserInventoryStorage()));
  const [state, setState] = useState<InventoryState>(INITIAL_INVENTORY_STATE);
  /** Мигание при удачном сканировании: код засчитан, можно и не смотреть. */
  const [pulse, setPulse] = useState(false);

  /** Последний прочитанный код и время — чтобы не плодить одинаковые позиции. */
  const lastScanRef = useRef<{ text: string; at: number } | null>(null);

  // Список переживает перезагрузку страницы.
  useEffect(() => {
    writeInventory(storage, items);
  }, [items, storage]);

  const onDetected = useCallback((result: ReadResult) => {
    const text = result.text;
    if (!text) return;
    const now = Date.now();
    const last = lastScanRef.current;
    if (last && last.text === text && now - last.at < SAME_CODE_MS) return;
    lastScanRef.current = { text, at: now };

    const gs1 = result.symbologyIdentifier === ']d2';
    setItems((prev) => {
      const found = prev.find((item) => item.text === text);
      if (found) {
        return prev.map((item) =>
          item.id === found.id ? { ...item, count: item.count + 1 } : item,
        );
      }
      return [...prev, { id: `${now}-${prev.length}`, text, gs1, count: 1, addedAt: now }];
    });
    buzz(30);
    setPulse(true);
    window.setTimeout(() => setPulse(false), 200);
  }, []);

  const scanner = useCameraScanner(onDetected, undefined, { continuous: true });

  // Старт и стоп камеры привязаны к экрану, а не к рендеру: иначе камера
  // перезапускалась бы на каждое изменение списка.
  const startRef = useRef(scanner.start);
  const stopRef = useRef(scanner.stop);
  startRef.current = scanner.start;
  stopRef.current = scanner.stop;

  useEffect(() => {
    if (state.stage !== 'scan') return;
    void startRef.current();
    return () => stopRef.current();
  }, [state.stage]);

  // На кассе экран не должен гаснуть: телефон лежит рядом с терминалом.
  useEffect(() => {
    if (state.stage !== 'emit') return;
    let lock: ScreenWakeLock | null = null;
    let cancelled = false;
    void requestScreenWakeLock().then((got) => {
      if (cancelled) releaseScreenWakeLock(got);
      else lock = got;
    });
    return () => {
      cancelled = true;
      releaseScreenWakeLock(lock);
    };
  }, [state.stage]);

  const dispatch = useCallback(
    (event: Parameters<typeof nextInventoryState>[1]) => {
      setState((current) => nextInventoryState(current, event, items));
    },
    [items],
  );

  const removeItem = useCallback(
    (id: string) => {
      const at = items.findIndex((item) => item.id === id);
      if (at < 0) return;
      setItems((prev) => prev.filter((item) => item.id !== id));
      // Позиция ушла из списка — указатель на кассе сдвигается, чтобы не
      // оказаться за границей.
      setState((current) => {
        if (current.stage !== 'emit') return current;
        const index =
          current.index > at
            ? current.index - 1
            : Math.min(current.index, Math.max(0, items.length - 2));
        return { ...current, index };
      });
    },
    [items],
  );

  const clearAll = useCallback(() => {
    if (!window.confirm('Очистить список инвентаризации?')) return;
    setItems([]);
    setState(INITIAL_INVENTORY_STATE);
    clearInventory(storage);
  }, [storage]);

  // Указатель на кассе не должен выходить за границы списка: если позицию
  // убрали, показываем последнюю, а не пустоту.
  const index = Math.min(state.index, Math.max(0, items.length - 1));
  const current = items[index];
  const symbol = useMemo(
    () => (current ? buildInventorySymbol(current.text, current.gs1) : null),
    [current],
  );
  const svg = useMemo(
    () => (symbol ? matrixToSvg(symbol.matrix, { moduleMm: 0.5, quiet: 4, responsive: true }) : ''),
    [symbol],
  );
  const label = current ? inventoryLabel(current.text) : null;
  const left = pendingCount(items, state.emitted);

  // ------------------------------------------------------------------- касса
  if (state.stage === 'emit') {
    return (
      <div className="inv-emit">
        <div className="inv-emit-bar">
          <span className="inv-emit-count">
            {index + 1} / {items.length}
          </span>
          <button
            className="inv-icon"
            onClick={() => dispatch({ type: 'toScan' })}
            title="Назад к сканированию"
            aria-label="Назад к сканированию"
          >
            ✕
          </button>
        </div>

        <div className="inv-emit-symbol">
          {svg ? (
            <div className="inv-svg" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <p className="hint">Символ не собрать: код не помещается в символ.</p>
          )}
        </div>

        <div className="inv-emit-info">
          {label?.gtin && <div className="inv-emit-gtin">{label.gtin}</div>}
          {label?.sn && <div className="inv-emit-sn">{label.sn}</div>}
        </div>

        <div className="inv-emit-actions">
          <button className="btn" onClick={() => dispatch({ type: 'prev' })} disabled={state.index <= 0}>
            ‹
          </button>
          <button className="btn primary inv-next" onClick={() => dispatch({ type: 'next' })}>
            {left > 0 ? 'Далее' : 'Готово'}
          </button>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------- склад
  return (
    <div className="inv-scan">
      <div className="inv-view">
        <video ref={scanner.videoRef} playsInline muted />
        {scanner.state !== 'running' && (
          <div className="scan-placeholder">
            {scanner.state === 'starting' ? 'Включаем камеру…' : 'Камера выключена'}
          </div>
        )}
        <div className={`inv-badge${pulse ? ' pulse' : ''}`}>{items.length}</div>
      </div>

      {scanner.error && <div className="notice danger">{scanner.error}</div>}

      <div className="inv-controls">
        <button
          className="btn"
          onClick={() => (scanner.state === 'running' ? scanner.stop() : void scanner.start())}
        >
          {scanner.state === 'running' ? '❚❚' : '▶'}
        </button>
        <button
          className="btn inv-torch"
          onClick={() => scanner.toggleTorch()}
          disabled={!scanner.torchAvailable}
          aria-pressed={scanner.torchOn}
          title="Фонарик"
          aria-label="Фонарик"
        >
          <TorchIcon />
        </button>
        <button className="btn primary" onClick={() => dispatch({ type: 'toEmit' })} disabled={!items.length}>
          Касса
        </button>
        <button className="btn" onClick={clearAll} disabled={!items.length} title="Очистить список">
          ⌫
        </button>
      </div>

      {items.length ? (
        <ul className="inv-list">
          {items.map((item, index) => (
            <ItemRow
              key={item.id}
              item={item}
              index={index}
              onOpen={() => {
                setState((current) => ({ ...current, stage: 'emit', index }));
              }}
              onRemove={() => removeItem(item.id)}
            />
          ))}
        </ul>
      ) : (
        <p className="hint inv-empty">Наведите камеру на код — позиция добавится сама.</p>
      )}
    </div>
  );
}
