import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { runOcr, systemOcrAvailable, type OcrProgress, type OcrResult } from '../lib/ocr';
import type { OcrLine } from '../lib/ocrText';

/**
 * Распознавание текста на этикетке и сверка результата.
 *
 * Распознавание может ошибиться, и ошибиться незаметно: «O» вместо «0» или
 * «l» вместо «1» выглядят правильно, а код после такой ошибки не
 * восстановится. Поэтому результат не подставляется молча: показывается
 * снимок с рамками вокруг найденных строк, сами строки — списком, и человек
 * видит, что именно приложение прочитало, прежде чем это уйдёт в код.
 *
 * Распознавание идёт в браузере: снимок никуда не уходит.
 */

interface OcrPanelProps {
  /** Снимок, на котором ищем текст. */
  frame: ImageData | null;
  /** Что нашли в коде: GTIN и серийный номер. */
  onPick: (kind: 'gtin' | 'sn', value: string) => void;
  /** Распознавание закончилось: приложение может подставить найденное. */
  onResult?: (result: OcrResult) => void;
}

export default function OcrPanel({ frame, onPick, onResult }: OcrPanelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [result, setResult] = useState<OcrResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<OcrLine | null>(null);

  /** Рамки: зелёная — GTIN, жёлтая — серийный номер, серая — прочее. */
  const boxes = useMemo(() => {
    if (!result) return [];
    const out: { line: OcrLine; kind: 'gtin' | 'sn' | 'other' }[] = [];
    for (const line of result.lines) {
      const isGtin = result.analysis.gtin?.line === result.lines.indexOf(line);
      const isSn = result.analysis.sn?.line === result.lines.indexOf(line);
      out.push({ line, kind: isGtin ? 'gtin' : isSn ? 'sn' : 'other' });
    }
    return out;
  }, [result]);

  /** Запустить распознавание. */
  const start = useCallback(async () => {
    if (!frame) return;
    setRunning(true);
    setError(null);
    setProgress({ stage: 'Готовим снимок…', ratio: -1 });
    try {
      const answer = await runOcr(frame, setProgress);
      setResult(answer);
      setPicked(null);
      onResult?.(answer);
    } catch (e) {
      setError(`Распознавание не удалось: ${(e as Error).message}`);
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }, [frame, onResult]);

  // Рисуем снимок с рамками распознавания.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !frame) return;
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(frame, 0, 0);
    if (!result) return;

    const colors: Record<string, string> = { gtin: '#2ea043', sn: '#f5c518', other: '#8a8a8a' };
    for (const box of boxes) {
      const { x, y, width, height } = box.line.box;
      ctx.strokeStyle = colors[box.kind];
      ctx.lineWidth = Math.max(2, Math.round(frame.width / 350));
      ctx.setLineDash(box.kind === 'other' ? [6, 6] : []);
      ctx.strokeRect(x, y, width, height);
      ctx.setLineDash([]);
      if (box.kind !== 'other') {
        ctx.fillStyle = colors[box.kind];
        ctx.font = `${Math.max(12, Math.round(frame.width / 45))}px sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(box.kind === 'gtin' ? 'GTIN' : 'SN', x, Math.max(14, y - 2));
      }
    }
    // GTIN со штрихкода — обводим сам штрихкод: он и есть источник значения.
    const barcode = result.barcode;
    if (barcode) {
      const { x, y, width, height } = barcode.box;
      ctx.strokeStyle = '#2ea043';
      ctx.lineWidth = Math.max(2, Math.round(frame.width / 350));
      ctx.strokeRect(x, y, width, height);
      ctx.fillStyle = '#2ea043';
      ctx.font = `${Math.max(12, Math.round(frame.width / 45))}px sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('GTIN', x, Math.max(14, y - 2));
    }
  }, [frame, result, boxes]);

  /** Клик по снимку — выбирает строку под курсором. */
  const handleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !result) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((event.clientY - rect.top) / rect.height) * canvas.height;
    for (const box of boxes) {
      const { x: bx, y: by, width, height } = box.line.box;
      if (x >= bx && x <= bx + width && y >= by && y <= by + height) {
        setPicked(box.line);
        return;
      }
    }
  };

  if (!frame) return null;

  const analysis = result?.analysis;

  return (
    <div className="stack" style={{ marginTop: 12 }}>
      <div className="notice info">
        <strong>Распознать текст на этикетке.</strong> Приложение прочитает надписи на снимке и
        покажет, что именно оно увидело: GTIN и серийный номер можно сверить с этикеткой и
        поправить вручную. Распознавание идёт в браузере — снимок никуда не уходит.
        <div className="hint">
          GTIN надёжнее брать со штрихкода, а не из распознанного текста: в штрихкоде цифры не
          путаются с похожими буквами, а контрольную цифру проверяет сам декодер. Если на этикетке
          есть штрихкод, приложение прочитает и его, а распознанный текст покажет рядом — если
          значения разошлись, это видно сразу.
        </div>
        {!systemOcrAvailable() && (
          <div className="hint">
            Системный распознаватель на этом устройстве недоступен — приложение возьмёт свой,
            локальный. Первый запуск занимает несколько секунд, потом распознаватель остаётся в
            памяти.
          </div>
        )}
      </div>

      <div className="button-row">
        <button className="btn" onClick={() => void start()} disabled={running}>
          {running ? 'Распознаём…' : result ? 'Распознать заново' : 'Распознать текст'}
        </button>
      </div>

      {running && progress && (
        <div className="hint">
          {progress.stage}
          {progress.ratio >= 0 ? ` — ${Math.round(progress.ratio * 100)}%` : ''}
        </div>
      )}

      {error && <div className="notice danger">{error}</div>}

      {result && (
        <>
          <canvas
            ref={canvasRef}
            onClick={handleClick}
            style={{
              width: '100%',
              maxHeight: 360,
              objectFit: 'contain',
              borderRadius: 8,
              background: '#f2f0ec',
              cursor: 'pointer',
            }}
          />
          <div className="hint">
            Зелёная рамка — GTIN, жёлтая — серийный номер, серая — прочий текст. Клик по строке на
            снимке выбирает её; значение можно взять кнопкой ниже.
          </div>

          {result.barcode && (
            <div className="notice ok">
              <div>
                <strong>По штрихкоду прочитано:</strong> {result.barcode.gtin14}
              </div>
              <div className="hint">
                Формат штрихкода: {result.barcode.format}. Это значение надёжнее распознанного
                текста — сверьте, чтобы напечатанное на этикетке число совпало со штрихкодом.
              </div>
            </div>
          )}

          {analysis?.gtin && (
            <div className="notice ok">
              <div>
                <strong>GTIN найден:</strong> {analysis.gtin.value}
              </div>
              <div className="hint">Источник: {analysis.gtin.source}</div>
              {analysis.gtin.warnings.map((warning) => (
                <div key={warning} className="hint">
                  {warning}
                </div>
              ))}
              <div className="button-row">
                <button className="btn" onClick={() => onPick('gtin', analysis.gtin!.value)}>
                  Взять как GTIN
                </button>
              </div>
            </div>
          )}

          {analysis?.sn && (
            <div className="notice ok">
              <div>
                <strong>Серийный номер найден:</strong> {analysis.sn.value}
              </div>
              {analysis.sn.warnings.map((warning) => (
                <div key={warning} className="hint">
                  {warning}
                </div>
              ))}
              <div className="button-row">
                <button className="btn" onClick={() => onPick('sn', analysis.sn!.value)}>
                  Взять как серийный номер
                </button>
              </div>
            </div>
          )}

          {!analysis?.gtin && !analysis?.sn && (
            <div className="notice warn">
              GTIN и серийный номер по распознаванию не нашлись. Возможно, надписи мелкие или
              снимок размыт — тогда введите значения вручную, ниже.
            </div>
          )}

          {picked && (
            <div className="notice info">
              Выбрана строка: <strong>{picked.text}</strong>
              <div className="button-row">
                <button className="btn" onClick={() => onPick('gtin', picked.text)}>
                  Взять как GTIN
                </button>
                <button className="btn" onClick={() => onPick('sn', picked.text)}>
                  Взять как серийный номер
                </button>
              </div>
            </div>
          )}

          {analysis && analysis.others.length > 0 && (
            <details className="reference">
              <summary>Прочий распознанный текст ({analysis.others.length})</summary>
              <div className="stack" style={{ marginTop: 8 }}>
                {analysis.others.map((line, index) => (
                  <div key={`${line.text}-${index}`} className="kv">
                    <span>строка {index + 1}</span>
                    <span>{line.text}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
