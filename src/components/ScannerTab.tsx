import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import { enhanceVariants, estimateSharpness } from '../lib/preprocess';
import {
  decodeErrorHint,
  isDecoded,
  readDataMatrix,
  recoverByOwnDetector,
  recoverDataMatrix,
  recoverFromPositions,
  type RecoveredResult,
} from '../lib/scan';
import { useCameraScanner } from '../hooks/useCameraScanner';
import { useDeepSearch } from '../hooks/useDeepSearch';
import type { ReadResult } from 'zxing-wasm/reader';

export interface ScannedCode {
  text: string;
  symbologyIdentifier: string | null;
  contentType: string | null;
  source: 'camera' | 'file' | 'manual';
  /** Код восстановлен исправлением ошибок, а не прочитан как есть. */
  recovered?: boolean;
  /** Как восстановлено: по стёртым словам, по подсказкам или мягким чтением. */
  recovery?: 'erasures' | 'hints' | 'structure' | 'soft';
  /** Подтверждено ли введённым GTIN. */
  gtinConfirmed?: boolean;
  /** Восстановлена только известная часть кода: подпись не восстановлена. */
  partial?: boolean;
  /** Почему восстановление неполное — показывается в разборе. */
  note?: string;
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

function toRecoveredCode(result: RecoveredResult, source: ScannedCode['source']): ScannedCode {
  return {
    text: result.text,
    symbologyIdentifier: result.gs1 ? ']d2' : null,
    contentType: null,
    source,
    recovered: true,
    recovery: result.mode === 'decoded' ? 'erasures' : result.mode,
    gtinConfirmed: result.confirmed.gtin,
    partial: result.partial,
    note: result.note,
  };
}

export default function ScannerTab({ onCode }: ScannerTabProps) {
  const [manual, setManual] = useState('');
  const [gtin, setGtin] = useState('');
  const [sn, setSn] = useState('');
  const [series, setSeries] = useState('');
  const [dateMade, setDateMade] = useState('');
  const [dateExp, setDateExp] = useState('');
  const [busy, setBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [sharpness, setSharpness] = useState<number | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [recoveryNote, setRecoveryNote] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const lastPhotoRef = useRef<ImageData | null>(null);

  /** Подсказки, введённые пользователем: помогают исправить ошибки. */
  const hints = useCallback((): RecoveryHints => {
    const out: RecoveryHints = {};
    const cleanGtin = gtin.replace(/\D/g, '');
    if (cleanGtin.length >= 8) out.gtin = cleanGtin;
    if (sn.trim().length >= 2) out.sn = sn.trim();
    if (series.trim()) out.series = series.trim();
    if (dateMade.trim()) out.dateMade = dateMade.trim();
    if (dateExp.trim()) out.dateExp = dateExp.trim();
    return out;
  }, [gtin, sn, series, dateMade, dateExp]);

  const handleDetected = (result: ReadResult) => {
    onCode(toCode(result, 'camera'));
  };

  const handleRecovered = (result: RecoveredResult) => {
    onCode(toRecoveredCode(result, 'camera'));
  };

  const scanner = useCameraScanner(handleDetected, setHint, {
    getHints: hints,
    onRecovered: handleRecovered,
  });

  /** Глубокий поиск: перебор сеток в отдельном потоке, с прогрессом. */
  const deep = useDeepSearch();

  // Найденный глубоким поиском код показываем как обычное восстановление.
  useEffect(() => {
    const found = deep.state.code;
    if (!found) return;
    onCode(
      toRecoveredCode(
        {
          text: found.text,
          gs1: found.gs1,
          mode: found.mode,
          errors: found.errors,
          size: found.size,
          confirmed: found.confirmed,
          partial: found.partial,
          note: found.note,
        },
        lastPhotoRef.current ? 'file' : 'camera',
      ),
    );
  }, [deep.state.code]);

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
      lastPhotoRef.current = imageData;

      // Сначала исходный кадр, затем улучшенные варианты и разные бинаризаторы.
      const variants = [
        { label: 'исходник', imageData },
        ...enhanceVariants(imageData),
      ];
      const binarizers = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold'] as const;
      let failure = null;
      /** Положения символа, найденные zxing, — по ним будем восстанавливать. */
      const positions: { position: SymbolCorners; imageData: ImageData }[] = [];

      for (const variant of variants) {
        for (const binarizer of binarizers) {
          const results = await readDataMatrix(variant.imageData, {
            binarizer,
            returnErrors: true,
          });
          const found = results.find(isDecoded);
          if (found) {
            onCode(toCode(found, 'file'));
            return;
          }
          failure = results.find((r) => r.error) ?? failure;
          for (const result of results) {
            if (result.position) positions.push({ position: result.position, imageData: variant.imageData });
          }
        }
      }

      // Обычное чтение не вышло — пробуем исправить ошибки по введённым значениям.
      const hintValues = hints();
      /** Частичный результат: известная часть подтверждена, подпись — нет. */
      let partial: RecoveredResult | null = null;
      if (hintValues.gtin && positions.length) {
        const byPositions = await recoverFromPositions(positions, hintValues);
        if (byPositions.result) {
          // Частичный результат не завершает поиск: ниже идёт путь с детектором.
          if (!byPositions.result.partial) {
            onCode(toRecoveredCode(byPositions.result, 'file'));
            return;
          }
          partial = byPositions.result;
        }
      }
      // zxing символ не нашёл — ищем своим детектором. На бинарном кадре
      // (адаптивный порог) он видит символ заметно лучше, чем на оригинале.
      // Путь работает и без подсказок: отбор гипотез идёт по структуре.
      {
        const forDetector = [
          ...variants.filter((v) => v.label.startsWith('адаптивный порог')),
          ...variants.filter((v) => !v.label.startsWith('адаптивный порог')),
        ];
        const byDetector = await recoverByOwnDetector(forDetector, hintValues);
        if (byDetector.result) {
          if (!byDetector.result.partial) {
            onCode(toRecoveredCode(byDetector.result, 'file'));
            return;
          }
          if (!partial) partial = byDetector.result;
        }
        if (!partial) {
          setRecoveryNote(
            `Восстановить не удалось: ${byDetector.problems[0] ?? 'повреждений слишком много'}`,
          );
        }
      }
      if (partial) {
        onCode(toRecoveredCode(partial, 'file'));
        return;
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

  /** Восстановление кода по введённым значениям. */
  const runRecovery = async () => {
    setBusy(true);
    setRecoveryNote(null);
    try {
      const fromPhoto = lastPhotoRef.current;
      const frame = fromPhoto ?? scanner.capture();
      if (!frame) {
        setRecoveryNote('Нет кадра: загрузите фото кода или включите камеру.');
        return;
      }
      const outcome = await recoverDataMatrix(frame, hints());
      if (!outcome.result) {
        setRecoveryNote(`Восстановить не удалось: ${outcome.problems[0]}`);
        return;
      }
      const recovered = outcome.result;
      onCode(toRecoveredCode(recovered, fromPhoto ? 'file' : 'camera'));
      if (recovered.partial) {
        setRecoveryNote(
          recovered.note ??
            'Восстановлена только известная часть кода: GTIN и серийный номер подтверждены, ' +
              'криптографическая подпись не восстановлена — снимок повреждён.',
        );
        return;
      }
      const how =
        recovered.mode === 'structure'
          ? 'по структуре кода: известная часть подставлена, крипто-хвост посчитан по ECC'
          : recovered.mode === 'soft'
            ? 'мягким чтением: подозрительные слова стёрты по вероятности, остальное исправлено по ECC'
            : recovered.mode === 'hints'
              ? 'по подсказкам'
              : 'по стёртым словам';
      setRecoveryNote(
        `Код восстановлен ${how}: исправлено ${recovered.errors} слов` +
          (recovered.confirmed.gtin ? ', GTIN подтверждён.' : '.') +
          (outcome.ms ? ` Заняло ${(outcome.ms / 1000).toFixed(1)} с.` : ''),
      );
    } catch (e) {
      setRecoveryNote(`Не удалось восстановить код: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  /** Глубокий поиск: перебор всех вариантов сетки, если обычное восстановление не справилось. */
  const runDeepSearch = () => {
    const frame = lastPhotoRef.current ?? scanner.capture();
    if (!frame) {
      setRecoveryNote('Нет кадра: загрузите фото кода или включите камеру.');
      return;
    }
    setRecoveryNote(null);
    deep.start(frame, hints());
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
        <h2>Восстановление по подсказкам</h2>
        <p className="hint">
          Если код не читается («контрольная сумма не сошлась»), введите известные значения — они
          помогут исправить ошибки в коде. GTIN подставляется как достоверное значение, по
          серийному номеру проверяется результат.
        </p>
        <div className="field-grid">
          <label className="field">
            <span>GTIN</span>
            <input
              type="text"
              value={gtin}
              onChange={(e) => setGtin(e.target.value)}
              inputMode="numeric"
              placeholder="03760001043051"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </label>
          <label className="field">
            <span>Серийный номер (SN)</span>
            <input
              type="text"
              value={sn}
              onChange={(e) => setSn(e.target.value)}
              placeholder="22AYW17AP2P6H"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </label>
          <label className="field">
            <span>Серия</span>
            <input
              type="text"
              value={series}
              onChange={(e) => setSeries(e.target.value)}
              placeholder="VX0046"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </label>
          <label className="field">
            <span>Дата изготовления</span>
            <input
              type="text"
              value={dateMade}
              onChange={(e) => setDateMade(e.target.value)}
              placeholder="07-2025"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </label>
          <label className="field">
            <span>Годен до</span>
            <input
              type="text"
              value={dateExp}
              onChange={(e) => setDateExp(e.target.value)}
              placeholder="07-2028"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </label>
        </div>
        <p className="hint">
          Чем больше полей заполнено, тем короче неизвестная часть кода — тем больше слов
          Reed-Solomon способен восстановить точно. Крипто-хвост (91)/(92) считается по
          контрольным словам ECC, без знания алгоритма подписи.
        </p>
        <button className="btn primary" style={{ marginTop: 10 }} onClick={runRecovery} disabled={busy}>
          {busy ? 'Восстанавливаем…' : 'Восстановить код'}
        </button>
        <button
          className="btn"
          style={{ marginTop: 10, marginLeft: 8 }}
          onClick={runDeepSearch}
          disabled={busy || deep.state.running}
        >
          {deep.state.running ? 'Ищем…' : 'Глубокий поиск'}
        </button>
        {deep.state.running && deep.state.progress && (
          <div className="deep-progress">
            <div className="deep-bar">
              <div
                className="deep-bar-fill"
                style={{
                  width: `${
                    deep.state.progress.total
                      ? Math.round(
                          (deep.state.progress.done / deep.state.progress.total) * 100,
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            <div className="hint">
              {deep.state.progress.phase}: {deep.state.progress.current}
              {deep.state.progress.etaMs !== null && deep.state.progress.etaMs > 0
                ? ` · осталось примерно ${Math.max(1, Math.round(deep.state.progress.etaMs / 1000))} с`
                : ''}
            </div>
            <button className="btn" onClick={deep.cancel}>
              Прервать
            </button>
          </div>
        )}
        {!deep.state.running && deep.state.problems.length > 0 && (
          <div className="notice warn" style={{ marginTop: 12 }}>
            Глубокий поиск: {deep.state.problems[0]}
          </div>
        )}
        {recoveryNote && (
          <div className="notice info" style={{ marginTop: 12 }}>
            {recoveryNote}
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
