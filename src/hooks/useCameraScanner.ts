import { useCallback, useEffect, useRef, useState } from 'react';

import { isDecoded, readDataMatrix } from '../lib/scan';
import type { ReadResult } from 'zxing-wasm/reader';

export type ScannerState = 'idle' | 'starting' | 'running' | 'error';

const MAX_SIDE = 720;
const MIN_INTERVAL_MS = 140;

export interface CameraScanner {
  videoRef: React.RefObject<HTMLVideoElement>;
  state: ScannerState;
  error: string | null;
  torchAvailable: boolean;
  torchOn: boolean;
  start: () => Promise<void>;
  stop: () => void;
  toggleTorch: () => void;
}

/** Сканирование камерой: кадр до 720 px, чтение не чаще раза в 140 мс — иначе телефон не успевает. */
export function useCameraScanner(onDetected: (result: ReadResult) => void): CameraScanner {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const lastRunRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);

  const [state, setState] = useState<ScannerState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    trackRef.current = null;
    setState('idle');
    setTorchOn(false);
  }, []);

  const loop = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !streamRef.current) return;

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
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (vw && vh) {
        const scale = Math.min(1, MAX_SIDE / Math.max(vw, vh));
        const w = Math.round(vw * scale);
        const h = Math.round(vh * scale);
        if (!canvasRef.current) canvasRef.current = document.createElement('canvas');
        const canvas = canvasRef.current;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, w, h);
          const imageData = ctx.getImageData(0, 0, w, h);
          const results = await readDataMatrix(imageData);
          const found = results.find(isDecoded);
          if (found) {
            onDetected(found);
            stop();
            return;
          }
        }
      }
    } catch (e) {
      // Ошибка разбора кадра не должна ронять сканер — просто пробуем следующий кадр.
      console.warn('кадр не прочитан:', e);
    } finally {
      busyRef.current = false;
    }

    if (streamRef.current) {
      timerRef.current = window.setTimeout(() => void loop(), MIN_INTERVAL_MS);
    }
  }, [onDetected, stop]);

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
          width: { ideal: 1280 },
          height: { ideal: 1280 },
        },
        audio: false,
      });
      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      trackRef.current = track ?? null;

      const capabilities = track?.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
      setTorchAvailable(Boolean(capabilities?.torch));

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

  useEffect(() => () => stop(), [stop]);

  return { videoRef, state, error, torchAvailable, torchOn, start, stop, toggleTorch };
}
