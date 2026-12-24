import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import { averageFrames, enhanceVariants } from '../lib/preprocess';
import {
  decodeErrorHint,
  isDecoded,
  readDataMatrix,
  recoverDataMatrix,
  type RecoveredResult,
} from '../app/scan';
import type { ReadResult } from 'zxing-wasm/reader';

export type ScannerState = 'idle' | 'starting' | 'running' | 'error';

/** Быстрый проход: кадр уменьшен, декод быстрый — на каждый кадр. */
const FAST_SIDE = 960;
/** Усиленный проход: почти полное разрешение камеры, с предобработкой — через несколько кадров. */
const FULL_SIDE = 1600;
const MIN_INTERVAL_MS = 120;
/** Каждый N-й кадр — усиленный проход. */
const STRONG_EVERY = 4;
const ZOOM_STEPS = [1, 2, 4];

export interface CameraScanner {
  videoRef: React.RefObject<HTMLVideoElement>;
  state: ScannerState;
  error: string | null;
  /** Подсказка по последней неудачной попытке чтения. */
  hint: string | null;
  torchAvailable: boolean;
  torchOn: boolean;
  zoom: number;
  zoomAvailable: boolean;
  start: () => Promise<void>;
  stop: () => void;
  toggleTorch: () => void;
  setZoom: (zoom: number) => void;
  /** Снять текущий кадр камеры — для восстановления кода по подсказкам. */
  capture: () => ImageData | null;
}

/**
 * Символ, найденный в кадре.
 *
 * Координаты — в системе кадра, который читался: углы символа нужны, чтобы
 * показать рамку прямо на видео.
 */
export interface FrameSymbol {
  /** Углы символа в координатах кадра. */
  corners: SymbolCorners;
  /** Содержимое кода; null — символ найден, но не прочитан. */
  text: string | null;
  /** Прочитан ли символ. */
  decoded: boolean;
  /** Идентификатор символики GS1 (]d2). */
  symbologyIdentifier: string | null;
}

/** Что видно в кадре: найденные символы и размеры, в которых даны координаты. */
export interface FrameReport {
  /** Найденные в кадре символы. */
  symbols: FrameSymbol[];
  /** Ширина кадра, в системе которого даны координаты. */
  frameWidth: number;
  /** Высота кадра. */
  frameHeight: number;
  /** Ширина видео: в неё координаты переводятся. */
  videoWidth: number;
  /** Высота видео. */
  videoHeight: number;
  /** Сколько миллисекунд занял проход — для замера скорости. */
  ms: number;
  /** Сколько раз кадр прочитан с момента прошлого отчёта. */
  scans: number;
  /** Сколько раз кадр был неизменным и прочитан не понадобилось. */
  skipped: number;
  /** Среднее время быстрого декодирования, мс. */
  fastMs: number;
}

export interface CameraScannerOptions {
  /** Значения, введённые пользователем вручную (GTIN, SN). */
  getHints?: () => RecoveryHints | undefined;
  /** Код восстановлен, хотя обычное чтение не удалось. */
  onRecovered?: (result: RecoveredResult) => void;
  /**
   * Код найден, но не прочитан — нужны подсказки.
   *
   * Так бывает, когда символ виден, а контрольная сумма не сходится: снимок
   * размыт или смазан. Дальше идти можно только с GTIN и серийным номером из
   * этикетки — по ним код восстанавливается точно.
   */
  onNeedsHints?: (hint: string) => void;
  /**
   * Непрерывное сканирование: камера не останавливается после найденного кода.
   *
   * Нужно там, где коды идут подряд (инвентаризация). Повтор одного и того же
   * кода в кадре отсекает вызывающий — он решает, что считать новой позицией.
   */
  continuous?: boolean;
  /**
   * Что найдено в кадре: и прочитанные символы, и те, что не прочитались.
   *
   * Работает только в непрерывном режиме. По углам символов рисуется рамка
   * прямо на видео — так видно, какой из кодов в кадре уже отсканирован.
   */
  onFrame?: (report: FrameReport) => void;
}

/** Пауза между кадрами в непрерывном режиме: даём кадру смениться. */
const CONTINUE_PAUSE_MS = 120;

/**
 * Сторона кадра для сбора всех символов (рамки).
 *
 * Меньше, чем у обычного сканирования: поиск нескольких символов в кадре —
 * самая тяжёлая операция, и чем меньше кадр, тем она дешевле.
 */
const CONTINUE_SIDE = 640;

/** Как часто собираются рамки: раз в столько кадров. */
const FRAME_EVERY = 8;

/** Как часто делается тяжёлый проход: раз в столько кадров. */
const DEEP_EVERY = 12;

/** Сторона кадра для тяжёлого прохода. */
const DEEP_SIDE = 1280;

/**
 * Порог «телефон не успевает», мс.
 *
 * Если даже быстрый проход занял столько, лишние проходы (рамки, тяжёлый
 * поиск) пропускаются: лучше медленнее найти код, чем совсем не найти.
 */
const SLOW_FAST_MS = 120;

/**
 * Насколько кадр изменился — ниже порога кадр считается тем же.
 *
 * Считается по выборке пикселей: полное сравнение кадра на телефоне стоит
 * дороже, чем декодирование.
 */
export const FRAME_QUIET = 4;

/** Среднее отличие яркости между двумя кадрами (0..255). */
export function frameDelta(a: ImageData, b: ImageData): number {
  const step = 16;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < a.data.length; i += 4 * step) {
    sum += Math.abs(a.data[i] - b.data[i]);
    count += 1;
  }
  return count ? sum / count : 255;
}

/** Сторона кадра для быстрого поиска в непрерывном режиме. */
const CONTINUE_FAST_SIDE = 720;
/**
 * Сканирование камерой: кадр почти в полном разрешении, чтение несколькими
 * вариантами бинаризации, усреднение соседних кадров против шума.
 */
export function useCameraScanner(
  onDetected: ((result: ReadResult) => void) | undefined,
  onHint?: (hint: string | null) => void,
  options?: CameraScannerOptions,
): CameraScanner {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  /** Жив ли цикл чтения: после «стоп» он не должен себя возобновить. */
  const runningRef = useRef(false);
  const lastRunRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const frameCounterRef = useRef(0);
  const previousFrameRef = useRef<ImageData | null>(null);
  /** Счётчики для замера: сколько кадров прочитано, сколько пропущено. */
  const scansRef = useRef(0);
  const skippedRef = useRef(0);
  const fastMsSumRef = useRef(0);
  const fastMsCountRef = useRef(0);
  const hintRef = useRef<string | null>(null);

  const [state, setState] = useState<ScannerState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoom, setZoomState] = useState(1);
  const [zoomAvailable, setZoomAvailable] = useState(false);

  const publishHint = useCallback(
    (text: string | null) => {
      if (hintRef.current === text) return;
      hintRef.current = text;
      setHint(text);
      onHint?.(text);
    },
    [onHint],
  );

  const stop = useCallback(() => {
    // Цикл должен уйти: без этого он сам себя перезапускает и жжёт батарею,
    // а повторный старт не возобновляет чтение.
    runningRef.current = false;
    busyRef.current = false;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    trackRef.current = null;
    previousFrameRef.current = null;
    setState('idle');
    setTorchOn(false);
  }, []);

  /** Кадр из видео, уменьшенный до maxSide по большей стороне. */
  const grabFrame = useCallback((maxSide: number): ImageData | null => {
    const video = videoRef.current;
    if (!video) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;

    const scale = Math.min(1, maxSide / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (!canvasRef.current) canvasRef.current = document.createElement('canvas');
    const canvas = canvasRef.current;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  }, []);

  /** Попытки чтения одного кадра: от простого к сложному. */
  const tryRead = useCallback(
    async (frame: ImageData): Promise<ReadResult | RecoveredResult | null> => {
      const attempts = [
        { binarizer: 'LocalAverage' as const },
        { binarizer: 'LocalAverage' as const, tryDenoise: true },
        { binarizer: 'GlobalHistogram' as const },
        { binarizer: 'FixedThreshold' as const },
      ];
      let failure: ReadResult | null = null;
      for (const attempt of attempts) {
        const results = await readDataMatrix(frame, { ...attempt, returnErrors: true });
        const decoded = results.find(isDecoded);
        if (decoded) return decoded;
        failure = results.find((r) => r.error) ?? failure;
      }

      // Чтение не вышло: если пользователь подсказал GTIN, пробуем исправить
      // ошибки сами — значения из подсказки считаются известными.
      const hints = options?.getHints?.();
      if (hints?.gtin) {
        const outcome = await recoverDataMatrix(frame, hints);
        if (outcome.result) {
          options?.onRecovered?.(outcome.result);
          return outcome.result;
        }
        if (outcome.problems.length) {
          publishHint(`Восстановить не удалось: ${outcome.problems[0]}`);
          return null;
        }
      }

      if (failure) {
        const text = decodeErrorHint(failure);
        publishHint(text);
        // Символ виден, но не читается — без GTIN и серийного номера тут
        // не обойтись, поэтому переходим к вводу подсказок (один раз).
        if (text && !hints?.gtin) options?.onNeedsHints?.(text);
      }
      return null;
    },
    [options, publishHint],
  );

  /**
   * Читает кадр и собирает все найденные символы: и прочитанные, и те, что
   * не прочитались (смазан, не тот ракурс).
   *
   * Этот проход — самый дорогой: поиск нескольких символов в кадре тяжелее
   * поиска одного. Поэтому он идёт раз в несколько кадров, на уменьшенном
   * кадре и одним бинаризатором: рамки нужны не настолько точными, насколько
   * быстрым должен быть поиск кода.
   *
   * Один и тот же символ находится несколькими бинаризаторами — такие повторы
   * отсекаются по положению левого верхнего угла.
   */
  const scanFrame = useCallback(
    async (frame: ImageData, video: { width: number; height: number }): Promise<FrameReport> => {
      const started = performance.now();
      const symbols: FrameSymbol[] = [];
      const seen = new Set<string>();
      const results = await readDataMatrix(frame, {
        binarizer: 'LocalAverage',
        returnErrors: true,
        // По умолчанию zxing отдаёт один символ; в кадре их бывает больше.
        maxNumberOfSymbols: 8,
        // Усиленный поиск и повороты здесь не нужны: они в разы удорожают
        // проход, а пропущенный код всё равно найдёт быстрый проход ниже.
        tryHarder: false,
        tryRotate: false,
        tryInvert: true,
      });
      for (const result of results) {
        const corners = result.position;
        if (!corners) continue;
        const key = `${Math.round(corners.topLeft.x)}:${Math.round(corners.topLeft.y)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        symbols.push({
          corners,
          text: result.error ? null : result.text,
          decoded: !result.error,
          symbologyIdentifier: result.symbologyIdentifier ?? null,
        });
      }
      return {
        symbols,
        frameWidth: frame.width,
        frameHeight: frame.height,
        videoWidth: video.width,
        videoHeight: video.height,
        /** Сколько миллисекунд занял проход — для замера скорости. */
        ms: Math.round(performance.now() - started),
        scans: scansRef.current,
        skipped: skippedRef.current,
        fastMs: fastMsCountRef.current
          ? Math.round(fastMsSumRef.current / fastMsCountRef.current)
          : 0,
      };
    },
    [],
  );

  /**
   * Быстрое чтение кадра.
   *
   * В непрерывном режиме важна скорость, поэтому усиленный поиск выключен:
   * zxing в нём прямо «тратит время» на точность. Остаётся базовый поиск —
   * он находит код на упаковке за доли секунды.
   *
   * Инверсия тоже выключена: она нужна только для белого кода на чёрном, а
   * плата маркировки — чёрный на белом. Зато пустой кадр читается вдвое
   * дешевле — а именно он и попадается чаще всего.
   *
   * Трудные случаи (смазанный код, не тот ракурс) ловит тяжёлый проход ниже.
   */
  const tryReadFast = useCallback(async (frame: ImageData): Promise<ReadResult | null> => {
    const results = await readDataMatrix(frame, {
      binarizer: 'LocalAverage',
      returnErrors: true,
      tryHarder: false,
      tryRotate: false,
      tryInvert: false,
      tryDownscale: true,
      maxNumberOfSymbols: 1,
    });
    return results.find(isDecoded) ?? null;
  }, []);

  /** Тяжёлый проход: всё включено, на случай смазанного или повёрнутого кода. */
  const tryReadDeep = useCallback(async (frame: ImageData): Promise<ReadResult | null> => {
    const results = await readDataMatrix(frame, {
      binarizer: 'LocalAverage',
      returnErrors: true,
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      tryDownscale: true,
      maxNumberOfSymbols: 1,
    });
    return results.find(isDecoded) ?? null;
  }, []);

  const loop = useCallback(async () => {
    // Цикл остановлен — больше не читаем кадры.
    if (!runningRef.current) return;
    if (busyRef.current) {
      timerRef.current = window.setTimeout(() => void loop(), MIN_INTERVAL_MS);
      return;
    }

    const now = performance.now();
    if (now - lastRunRef.current < MIN_INTERVAL_MS) {
      timerRef.current = window.setTimeout(() => void loop(), MIN_INTERVAL_MS);
      return;
    }
    lastRunRef.current = now;
    busyRef.current = true;

    try {
      frameCounterRef.current += 1;
      // В непрерывном режиме кадр меньше: код в кадре крупный, а читать его
      // нужно часто.
      const frame = grabFrame(options?.continuous ? CONTINUE_FAST_SIDE : FAST_SIDE);

      if (frame) {
        const previous = previousFrameRef.current;
        const sameSize =
          !!previous && previous.width === frame.width && previous.height === frame.height;
        previousFrameRef.current = frame;

        // Непрерывный режим: код ищется быстро, как в обычном сканере, а рамки
        // для всех кодов кадра собираются отдельным лёгким проходом — раз в
        // несколько кадров, чтобы поиск не тормозил.
        if (options?.continuous) {
          // Кадр не изменился — значит, не изменился и код. Декодировать
          // незачем: телефон под кодом может стоять минуту, и каждое декодирование
          // зря съедало бы батарею и отзывчивость.
          if (sameSize && previous && frameDelta(frame, previous) < FRAME_QUIET) {
            skippedRef.current += 1;
            if (runningRef.current) {
              timerRef.current = window.setTimeout(() => void loop(), CONTINUE_PAUSE_MS);
            }
            return;
          }

          // Кадр читается как есть: усреднение с предыдущим кадром размывает
          // код, а на движущемся телефоне от этого код перестаёт читаться.
          const fastStarted = performance.now();
          const found = await tryReadFast(frame);
          const fastMs = performance.now() - fastStarted;
          scansRef.current += 1;
          fastMsSumRef.current += fastMs;
          fastMsCountRef.current += 1;

          // Телефон не успевает: лишние проходы пропускаем. Код в кадре быстрый
          // проход всё равно находит, а камера не подтормаживает.
          const slow = fastMs > SLOW_FAST_MS;

          if (found) {
            onDetected?.(found);
            publishHint(null);
          } else if (!slow && frameCounterRef.current % DEEP_EVERY === 0) {
            // Тяжёлый проход: смазанный или повёрнутый код.
            const deepFrame = grabFrame(DEEP_SIDE);
            if (deepFrame) {
              const deep = await tryReadDeep(deepFrame);
              if (deep) {
                onDetected?.(deep);
                publishHint(null);
              }
            }
          }

          // Рамки: все коды кадра разом. Раз в несколько кадров — иначе
          // поиск нескольких символов съедает скорость.
          if (!slow && frameCounterRef.current % FRAME_EVERY === 0) {
            const small = grabFrame(CONTINUE_SIDE);
            if (small) {
              const video = videoRef.current;
              const report = await scanFrame(small, {
                width: video?.videoWidth || small.width,
                height: video?.videoHeight || small.height,
              });
              options.onFrame?.(report);
            }
          }

          if (runningRef.current) {
            timerRef.current = window.setTimeout(() => void loop(), CONTINUE_PAUSE_MS);
          }
          return;
        }

        // Усреднение с предыдущим кадром убирает зерно и дрожание.
        const merged =
          sameSize && previous ? averageFrames([previous, frame]) : frame;

        const found = await tryRead(merged);
        if (found) {
          if (!('mode' in found)) onDetected?.(found);
          publishHint(null);
          stop();
          return;
        }

        // Усиленный проход: полное разрешение + предобработка, но не каждый кадр.
        if (frameCounterRef.current % STRONG_EVERY === 0) {
          const full = grabFrame(FULL_SIDE);
          if (full) {
            const strong = await tryRead(full);
            if (strong) {
              if (!('mode' in strong)) onDetected?.(strong);
              publishHint(null);
              stop();
              return;
            }
            for (const variant of enhanceVariants(full)) {
              const variantResults = await readDataMatrix(variant.imageData, {
                binarizer: 'LocalAverage',
                returnErrors: true,
              });
              const decoded = variantResults.find(isDecoded);
              if (decoded) {
                onDetected?.(decoded);
                publishHint(null);
                stop();
                return;
              }
            }
          }
        }
      }
    } catch (e) {
      // Ошибка разбора кадра не должна ронять сканер — пробуем следующий кадр.
      console.warn('кадр не прочитан:', e);
    } finally {
      busyRef.current = false;
    }

    if (runningRef.current && streamRef.current) {
      timerRef.current = window.setTimeout(() => void loop(), MIN_INTERVAL_MS);
    }
  }, [grabFrame, onDetected, publishHint, scanFrame, stop, tryRead]);

  const start = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Камера недоступна: браузер не поддерживает getUserMedia.');
      setState('error');
      return;
    }
    setError(null);
    setState('starting');
    runningRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
        },
        audio: false,
      });
      // Пока включалась камера, её могли уже выключить — тогда поток гасим.
      if (!runningRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      trackRef.current = track ?? null;

      const capabilities = track?.getCapabilities?.() as
        | (MediaTrackCapabilities & { torch?: boolean; zoom?: number })
        | undefined;
      setTorchAvailable(Boolean(capabilities?.torch));
      setZoomAvailable(typeof capabilities?.zoom === 'number');
      if (typeof capabilities?.zoom === 'number' && capabilities.zoom > 1) {
        setZoomState(Math.min(capabilities.zoom, ZOOM_STEPS[ZOOM_STEPS.length - 1]));
      }

      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        await video.play().catch(() => undefined);
      }
      setState('running');
      void loop();
    } catch (e) {
      runningRef.current = false;
      const err = e as DOMException;
      if (err?.name === 'NotAllowedError') {
        setError('Доступ к камере запрещён. Разрешите камеру в настройках сайта или загрузите фото.');
      } else if (err?.name === 'NotFoundError') {
        setError('Камера не найдена. Загрузите фото кода.');
      } else {
        setError(`Не удалось включить камеру: ${err?.message ?? String(e)}`);
      }
      setState('error');
    }
  }, [loop]);

  const toggleTorch = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const next = !torchOn;
    const constraints = {
      advanced: [{ torch: next } as MediaTrackConstraintSet],
    };
    track
      .applyConstraints(constraints as MediaTrackConstraints)
      .then(() => setTorchOn(next))
      .catch(() => setTorchOn(false));
  }, [torchOn]);

  /** Приближение камеры: помогает прочитать мелкие коды. */
  const setZoom = useCallback((value: number) => {
    const track = trackRef.current;
    const next = ZOOM_STEPS.includes(value) ? value : 1;
    setZoomState(next);
    if (!track) return;
    track
      .applyConstraints({ advanced: [{ zoom: next } as MediaTrackConstraintSet] } as MediaTrackConstraints)
      .catch(() => setZoomState(1));
  }, []);

  /** Снять текущий кадр камеры — для восстановления кода по подсказкам. */
  const capture = useCallback(() => grabFrame(FULL_SIDE), [grabFrame]);

  useEffect(() => () => stop(), [stop]);

  return {
    videoRef,
    state,
    error,
    hint,
    torchAvailable,
    torchOn,
    zoom,
    zoomAvailable,
    start,
    stop,
    toggleTorch,
    setZoom,
    capture,
  };
}
