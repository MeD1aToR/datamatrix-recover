import { useRef, useState } from 'react';

import { enhanceVariants, estimateSharpness } from '../lib/preprocess';
import { decodeErrorHint, isDecoded, readDataMatrix } from '../lib/scan';
import { useCameraScanner } from '../hooks/useCameraScanner';
import type { ReadResult } from 'zxing-wasm/reader';

export interface ScannedCode {
  text: string;
  symbologyIdentifier: string | null;
  contentType: string | null;
  source: 'camera' | 'file' | 'manual';
}

interface ScannerTabProps {
  onCode: (code: ScannedCode) => void;
}

function toCode(result: ReadResult, source: ScannedCode['source']): ScannedCode {
  return {
    text: result.text,
    symbologyIdentifier: result.symbologyIdentifier ?? null,
    contentType: result.contentType ?? null,
    source,
  };
}

export default function ScannerTab({ onCode }: ScannerTabProps) {
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [sharpness, setSharpness] = useState<number | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleDetected = (result: ReadResult) => {
    onCode(toCode(result, 'camera'));
  };

  const scanner = useCameraScanner(handleDetected, setHint);

  /** Камера в браузере доступна только в защищённом контексте (https или localhost). */
  const cameraAvailable = window.isSecureContext;

  const startCamera = () => {
    if (!cameraAvailable) {
      setPhotoError(
        'Камера требует защищённого соединения (https). Откройте сайт по https-адресу ' +
          '(например, dm.forquest.ru) или загрузите фото кода.',
      );
      return;
    }
    void scanner.start();
  };

  const handleFile = async (file: File) => {
    setBusy(true);
    setPhotoError(null);
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('2D-контекст недоступен');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      bitmap.close?.();

      setSharpness(estimateSharpness(imageData));

      // Сначала исходный кадр, затем улучшенные варианты и разные бинаризаторы.
      const variants = [imageData, ...enhanceVariants(imageData).map((v) => v.imageData)];
      const binarizers = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold'] as const;
      let failure = null;

      for (const variant of variants) {
        for (const binarizer of binarizers) {
          const results = await readDataMatrix(variant, { binarizer, returnErrors: true });
          const found = results.find(isDecoded);
          if (found) {
            onCode(toCode(found, 'file'));
            return;
          }
          failure = results.find((r) => r.error) ?? failure;
        }
      }
      setPhotoError(
        failure
          ? decodeErrorHint(failure) ?? 'Код на фото не распознан.'
          : 'Код на фото не распознан. Попробуйте снимок ближе, ровнее, без бликов — или введите содержимое вручную.',
      );
    } catch (e) {
      setPhotoError(`Не удалось обработать фото: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const submitManual = () => {
    const text = manual.trim();
    if (!text) return;
    onCode({
      text,
      symbologyIdentifier: null,
      contentType: null,
      source: 'manual',
    });
  };

  return (
    <>
      <div className="card">
        <h2>Сканирование камерой</h2>
        <div className="scan-viewport">
          <video ref={scanner.videoRef} playsInline muted />
          {scanner.state !== 'running' && (
            <div className="scan-placeholder">
              {scanner.state === 'starting'
                ? 'Включаем камеру…'
                : 'Наведите камеру на код Data Matrix'}
            </div>
          )}
          {scanner.state === 'running' && <div className="scan-frame" />}
        </div>

        <div className="button-row" style={{ marginTop: 12 }}>
          {scanner.state === 'running' ? (
            <button className="btn" onClick={scanner.stop}>
              Остановить
            </button>
          ) : (
            <button className="btn primary" onClick={startCamera}>
              Открыть камеру
            </button>
          )}
          {scanner.torchAvailable && scanner.state === 'running' && (
            <button className="btn" onClick={scanner.toggleTorch}>
              {scanner.torchOn ? 'Выключить свет' : 'Включить свет'}
            </button>
          )}
          {scanner.zoomAvailable && scanner.state === 'running' && (
            <>
              <button
                className="btn"
                aria-pressed={scanner.zoom === 1}
                onClick={() => scanner.setZoom(1)}
              >
                1×
              </button>
              <button
                className="btn"
                aria-pressed={scanner.zoom === 2}
                onClick={() => scanner.setZoom(2)}
              >
                2×
              </button>
              <button
                className="btn"
                aria-pressed={scanner.zoom === 4}
                onClick={() => scanner.setZoom(4)}
              >
                4×
              </button>
            </>
          )}
          <button className="btn" onClick={() => fileRef.current?.click()} disabled={busy}>
            {busy ? 'Обработка…' : 'Выбрать фото'}
          </button>
        </div>
        <input
          ref={fileRef}
          className="file-input"
          type="file"
          accept="image/*"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleFile(file);
            e.target.value = '';
          }}
        />

        {scanner.error && (
          <div className="notice warn" style={{ marginTop: 12 }}>
            {scanner.error}
          </div>
        )}
        {hint && (
          <div className="notice info" style={{ marginTop: 12 }}>
            {hint}
          </div>
        )}
        {!cameraAvailable && (
          <div className="notice info" style={{ marginTop: 12 }}>
            Камера в браузере доступна только по <strong>https</strong> (или на самом компьютере по
            localhost). С телефона по http — загрузите фото или откройте сайт по защищённому адресу.
          </div>
        )}
        {photoError && (
          <div className="notice danger" style={{ marginTop: 12 }}>
            {photoError}
          </div>
        )}
        {sharpness !== null && (
          <div className="hint" style={{ marginTop: 8 }}>
            {sharpness < 30
              ? 'Кадр заметно размыт — распознавание может не удаться.'
              : 'Резкость кадра в норме.'}
          </div>
        )}
      </div>

      <div className="card">
        <h2>Ввести код вручную</h2>
        <p className="hint">
          Содержимое кода: элементная строка GS1 или готовый код из «Честного знака».
        </p>
        <textarea
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          placeholder={'010466015365847121000006JLIGQDQ␟91EE11␟92Dlqui...'}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <button className="btn primary" style={{ marginTop: 10 }} onClick={submitManual} disabled={!manual.trim()}>
          Разобрать
        </button>
      </div>
    </>
  );
}
