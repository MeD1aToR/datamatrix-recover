import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  INITIAL_INVENTORY_STATE,
  nextInventoryState,
  type InventoryState,
} from '../app/inventoryFlow';
import { useCameraScanner, type FrameReport } from '../hooks/useCameraScanner';
import {
  frameStatus,
  buildInventorySymbol,
  inventoryLabel,
  scaleQuad,
  type InventoryItem,
} from '../lib/inventory';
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
  /** Что видно в кадре: по этому рисуются рамки на кодах. */
  const [frame, setFrame] = useState<FrameReport | null>(null);
  /**
   * Ждёт подтверждения очистки.
   *
   * Раньше здесь был системный вопрос браузера — он останавливает весь
   * javascript, и камера на этот момент замирала. Подтверждение теперь
   * рисуется в интерфейсе: первое нажатие вооружает кнопку, второе — очищает.
   */
  const [clearArmed, setClearArmed] = useState(false);

  /** Последний прочитанный код и время — чтобы не плодить одинаковые позиции. */
  const lastScanRef = useRef<{ text: string; at: number } | null>(null);

  // Список переживает перезагрузку страницы.
  useEffect(() => {
    writeInventory(storage, items);
  }, [items, storage]);

  /**
   * Код прочитан: добавляем позицию в список.
   *
   * Это быстрый путь: он срабатывает на первом же прочитанном коде, поэтому
   * список пополняется без задержки.
   */
  const onDetected = useCallback((result: ReadResult) => {
    const text = result.text;
    if (!text) return;
    const now = Date.now();
    const last = lastScanRef.current;
    // Тот же код, что и секунду назад, новой позицией не считается.
    if (last && last.text === text && now - last.at < SAME_CODE_MS) return;
    lastScanRef.current = { text, at: now };
    buzz(30);
    setPulse(true);
    window.setTimeout(() => setPulse(false), 200);

    setItems((prev) => {
      const found = prev.find((item) => item.text === text);
      if (found) {
        return prev.map((item) =>
          item.id === found.id ? { ...item, count: item.count + 1 } : item,
        );
      }
      return [
        ...prev,
        {
          id: `${now}-${prev.length}`,
          text,
          gs1: result.symbologyIdentifier === ']d2',
          count: 1,
          addedAt: now,
        },
      ];
    });
  }, []);

  /**
   * Что видно в кадре: рамки на коды.
   *
   * Отчёт приходит отдельным лёгким проходом — он нужен только для картинки,
   * поэтому коды в список добавляются быстрым путём выше.
   */
  const onFrame = useCallback((report: FrameReport) => {
    setFrame(report);
  }, []);

  const scanner = useCameraScanner(onDetected, undefined, { continuous: true, onFrame });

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
    if (state.stage === 'scan') return;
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
    setItems([]);
    setState(INITIAL_INVENTORY_STATE);
    clearInventory(storage);
    setClearArmed(false);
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

  /**
   * Рамки на кодах в кадре.
   *
   * Углы символа переводятся из системы кадра в систему видео, а дальше
   * оверлей рисуется теми же правилами, что и видео, — рамка совпадает с кодом.
   */
  const frames = useMemo(() => {
    if (!frame || !frame.videoWidth || !frame.frameWidth) return [];
    const scanned = new Set(items.map((item) => item.text));
    const now = Date.now();
    return frame.symbols.map((symbol, index) => {
      const quad = scaleQuad(symbol.corners, frame.frameWidth, frame.videoWidth);
      const points = [quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft]
        .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
        .join(' ');
      const cx =
        (quad.topLeft.x + quad.topRight.x + quad.bottomLeft.x + quad.bottomRight.x) / 4;
      const cy =
        (quad.topLeft.y + quad.topRight.y + quad.bottomLeft.y + quad.bottomRight.y) / 4;
      const side = Math.max(
        Math.abs(quad.bottomRight.x - quad.topLeft.x),
        Math.abs(quad.bottomRight.y - quad.topLeft.y),
      );
      return {
        key: `${index}`,
        points,
        status: frameStatus(symbol, scanned, lastScanRef.current, now),
        cx,
        cy,
        size: side,
      };
    });
  }, [frame, items]);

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
            Далее
          </button>
        </div>
      </div>
    );
  }

  // --------------------------------------------------------- всё отбито: галочка
  if (state.stage === 'done') {
    return (
      <div className="inv-emit inv-done">
        <div className="inv-done-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M4 12.6l5.3 5.4L20 6.8" />
          </svg>
        </div>
        <div className="inv-done-count">{items.length} отбито</div>
        <div className="inv-emit-actions">
          <button className="btn primary inv-next" onClick={() => dispatch({ type: 'toScan' })}>
            К списку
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
        {scanner.state === 'running' && frame && (
          <svg
            className="inv-overlay"
            viewBox={`0 0 ${frame.videoWidth} ${frame.videoHeight}`}
            preserveAspectRatio="xMidYMid slice"
            data-frame-ms={frame.ms}
            data-scans={frame.scans}
            data-skipped={frame.skipped}
            data-fast-ms={frame.fastMs}
          >
            {frames.map((item) => (
              <g key={item.key} className={`inv-frame ${item.status}`}>
                <polygon points={item.points} />
                {item.status === 'done' && (
                  <text
                    x={item.cx}
                    y={item.cy}
                    fontSize={Math.max(18, item.size * 0.5)}
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    ✓
                  </text>
                )}
              </g>
            ))}
          </svg>
        )}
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
        <button
          className={`btn inv-clear${clearArmed ? ' armed' : ''}`}
          onClick={() => {
            if (clearArmed) {
              clearAll();
              return;
            }
            setClearArmed(true);
            window.setTimeout(() => setClearArmed(false), 3000);
          }}
          disabled={!items.length}
          title="Очистить список"
        >
          {clearArmed ? 'Убрать всё' : '⌫'}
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
