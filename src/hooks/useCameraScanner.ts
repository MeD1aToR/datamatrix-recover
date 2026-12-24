import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveryHints } from '../lib/dmRecover';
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
}

/** Пауза после найденного кода в непрерывном режиме: даём кадру смениться. */
const CONTINUE_PAUSE_MS = 800;

/**
 * Сканирование камерой: кадр почти в полном разрешении, чтение несколькими
 * вариантами бинаризации, усреднение соседних кадров против шума.
 */
export function useCameraScanner(
  onDetected: (result: ReadResult) => void,
  onHint?: (hint: string | null) => void,
  options?: CameraScannerOptions,
): CameraScanner {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const lastRunRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const frameCounterRef = useRef(0);
  const previousFrameRef = useRef<ImageData | null>(null);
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

  const loop = useCallback(async () => {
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
      const frame = grabFrame(FAST_SIDE);

      if (frame) {
        // Усреднение с предыдущим кадром убирает зерно и дрожание.
        const previous = previousFrameRef.current;
        const merged =
          previous && previous.width === frame.width && previous.height === frame.height
            ? averageFrames([previous, frame])
            : frame;
        previousFrameRef.current = frame;

        const found = await tryRead(merged);
        if (found) {
          if (!('mode' in found)) onDetected(found);
          publishHint(null);
          if (!options?.continuous) {
            stop();
            return;
          }
          // Непрерывный режим: ждём, пока в кадре появится следующий код.
          timerRef.current = window.setTimeout(() => void loop(), CONTINUE_PAUSE_MS);
          return;
        }

        // Усиленный проход: полное разрешение + предобработка, но не каждый кадр.
        if (frameCounterRef.current % STRONG_EVERY === 0) {
          const full = grabFrame(FULL_SIDE);
          if (full) {
            const strong = await tryRead(full);
            if (strong) {
              if (!('mode' in strong)) onDetected(strong);
              publishHint(null);
              if (!options?.continuous) {
                stop();
                return;
              }
              timerRef.current = window.setTimeout(() => void loop(), CONTINUE_PAUSE_MS);
              return;
            }
            for (const variant of enhanceVariants(full)) {
              const variantResults = await readDataMatrix(variant.imageData, {
                binarizer: 'LocalAverage',
                returnErrors: true,
              });
              const decoded = variantResults.find(isDecoded);
              if (decoded) {
                onDetected(decoded);
                publishHint(null);
                if (!options?.continuous) {
                  stop();
                  return;
                }
                timerRef.current = window.setTimeout(() => void loop(), CONTINUE_PAUSE_MS);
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

    if (streamRef.current) {
      timerRef.current = window.setTimeout(() => void loop(), MIN_INTERVAL_MS);
    }
  }, [grabFrame, onDetected, publishHint, stop, tryRead]);

  const start = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Камера недоступна: браузер не поддерживает getUserMedia.');
      setState('error');
      return;
    }
    setError(null);
    setState('starting');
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
