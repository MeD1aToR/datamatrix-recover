import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useRecover } from '../hooks/useRecover';
import { runOcr, systemOcrAvailable, type OcrProgress, type OcrResult } from '../lib/ocr';
import type { OcrLine } from '../lib/ocrText';
import { parseGs1ElementString } from '../lib/gs1';
import { checkContent } from '../lib/gs1Check';
import { scannerWasmUrl } from '../lib/scan';
import type { RecoveryHints } from '../lib/dmRecover';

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

/** Что удалось прочитать из кода на кадре. */
interface CodeRead {
  /** Идёт ли чтение кода. */
  running: boolean;
  /** GTIN из кода. */
  gtin: string | null;
  /** Серийный номер из кода. */
  sn: string | null;
  /** Откуда взято значение — для показа. */
  source: string | null;
  /** Что не получилось. */
  problems: string[];
  /** Расхождения между кодом и распознанным текстом. */
  warnings: string[];
}

interface OcrPanelProps {
  /** Снимок, на котором ищем текст. */
  frame: ImageData | null;
  /** Читаем отдельный кадр, а не рабочий. */
  separate: boolean;
  /** Название отдельного кадра — видно, что именно читаем. */
  separateName: string;
  /** Загрузить отдельный кадр для распознавания. */
  onPickSeparate: () => void;
  /** Взять кадр с камеры для распознавания. */
  onCameraFrame: () => void;
  /** Вернуться к рабочему кадру. */
  onClearSeparate: () => void;
  /** Что нашли в коде: GTIN и серийный номер. */
  onPick: (kind: 'gtin' | 'sn', value: string) => void;
  /** Распознавание закончилось: приложение может подставить найденное. */
  onResult?: (result: OcrResult) => void;
  /** GTIN, введённый человеком: подсказка для восстановления кода. */
  knownGtin?: string;
}

export default function OcrPanel({
  frame,
  separate,
  separateName,
  onPickSeparate,
  onCameraFrame,
  onClearSeparate,
  onPick,
  onResult,
  knownGtin,
}: OcrPanelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [result, setResult] = useState<OcrResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<OcrLine | null>(null);
  const [code, setCode] = useState<CodeRead | null>(null);
  /** Восстановление кода считается в отдельном потоке. */
  const recover = useRecover();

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

  // Сменился кадр — прежний результат к нему не относится.
  useEffect(() => {
    setResult(null);
    setPicked(null);
    setError(null);
    setCode(null);
  }, [frame]);

  /**
   * Прочитать код, который виден на кадре.
   *
   * На этикетке код и надписи дублируют друг друга, но код — надёжнее: он
   * проходит проверку контрольной суммы, а надписи распознаются с ошибками.
   * Поэтому код на кадре читается отдельным путём, а распознанный текст
   * показывается рядом: если значения разошлись, человек это видит.
   */
  const readCode = useCallback(async () => {
    if (!frame) return;
    setCode({
      running: true,
      gtin: null,
      sn: null,
      source: null,
      problems: [],
      warnings: [],
    });
    const hints: RecoveryHints = {};
    const gtinHint = (
      knownGtin ||
      result?.analysis.gtin?.value ||
      result?.barcode?.gtin14 ||
      ''
    ).replace(/\D/g, '');
    if (gtinHint.length >= 8) hints.gtin = gtinHint;

    /**
     * Восстановление кода: сначала по GTIN, а если не вышло — без подсказок.
     *
     * Подсказкой идёт только GTIN: он проверен контрольной цифрой. Серийный
     * номер из распознанного текста ненадёжен, а неверная подсказка уводит
     * восстановление не туда — так что SN не подсказываем.
     */
    const attempt = async (withHints: RecoveryHints) => {
      const answer = await recover.run({
        kind: 'hints',
        data: frame.data.slice().buffer,
        width: frame.width,
        height: frame.height,
        hints: withHints,
        wasmUrl: scannerWasmUrl(),
      });
      if (!answer || answer.kind !== 'hints') return null;
      return answer.outcome;
    };

    try {
      let outcome = await attempt(hints);
      if (!outcome?.result) outcome = await attempt({});
      if (!outcome) {
        setCode({
          running: false,
          gtin: null,
          sn: null,
          source: null,
          problems: ['Восстановление не ответило.'],
          warnings: [],
        });
        return;
      }
      if (!outcome.result) {
        setCode({
          running: false,
          gtin: null,
          sn: null,
          source: null,
          problems: outcome.problems.length
            ? outcome.problems
            : ['Код на кадре прочитать не удалось.'],
          warnings: [],
        });
        return;
      }
      const text = outcome.result.text;
      const parsed = parseGs1ElementString(text);
      const gtinValue = parsed.elements.find((element) => element.ai === '01')?.value ?? null;
      const snValue = parsed.elements.find((element) => element.ai === '21')?.value ?? null;
      const warnings: string[] = [];
      const textGtin = result?.analysis.gtin?.value;
      const textSn = result?.analysis.sn?.value;
      if (gtinValue && textGtin && gtinValue !== textGtin) {
        warnings.push(
          `В тексте этикетки GTIN ${textGtin}, а в коде ${gtinValue}. Значению из кода доверять больше: его подтверждает контрольная цифра.`,
        );
      }
      if (snValue && textSn && snValue !== textSn) {
        warnings.push(
          `В тексте этикетки серийный номер «${textSn}», а в коде «${snValue}». Значение из кода точнее.`,
        );
      }
      const check = checkContent(text);
      const source =
        outcome.result.mode === 'decoded'
          ? 'код прочитан без ошибок'
          : `код восстановлен, исправлено кодовых слов: ${outcome.result.errors}`;
      setCode({
        running: false,
        gtin: gtinValue,
        sn: snValue,
        source,
        problems: check.problems,
        warnings,
      });
    } catch (e) {
      setCode({
        running: false,
        gtin: null,
        sn: null,
        source: null,
        problems: [`Код прочитать не удалось: ${(e as Error).message}`],
        warnings: [],
      });
    }
  }, [frame, knownGtin, result, recover]);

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

  const analysis = result?.analysis;

  /**
   * Другие прочтения строки с серийным номером.
   *
   * Точечный шрифт читается неоднозначно: «Q» не отличить от «A», «G» — от
   * «6». Показываем все варианты — так человек выбирает глазами, а не гадает.
   */
  const snAlternatives = useMemo(() => {
    if (!result || !analysis?.sn) return [];
    const line = result.lines[analysis.sn.line];
    return (line?.alternatives ?? []).filter((value) => value !== analysis.sn?.value);
  }, [result, analysis]);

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
        <button className="btn" onClick={onPickSeparate}>
          Отдельное фото для распознавания
        </button>
        <button className="btn" onClick={onCameraFrame}>
          Кадр с камеры
        </button>
        {separate && (
          <button className="btn" onClick={onClearSeparate}>
            Вернуть рабочий кадр
          </button>
        )}
      </div>
      <div className="hint">
        {separate
          ? `Читаем отдельный кадр: ${separateName}. Он не влияет на поиск кода — только на распознавание текста.`
          : frame
            ? 'Читаем рабочий кадр. Надписи на этикетке бывают мелкие или сняты сбоку — тогда нужен отдельный кадр: сфотографируйте надписи крупно или снимите на камеру.'
            : 'Рабочего кадра пока нет. Загрузите фото кода или снимите кадр с камеры — тогда приложение прочитает надписи на нём. Отдельный кадр для распознавания можно взять и раньше: он не влияет на поиск кода.'}
      </div>

      {frame && (
        <div className="button-row">
          <button className="btn" onClick={() => void start()} disabled={running}>
            {running ? 'Распознаём…' : result ? 'Распознать заново' : 'Распознать текст'}
          </button>
          <button
            className="btn"
            onClick={() => void readCode()}
            disabled={running || code?.running}
          >
            {code?.running ? 'Читаем код…' : 'Прочитать код на кадре'}
          </button>
        </div>
      )}

      {frame && !code?.running && (
        <div className="hint">
          Код на кадре читается отдельно: в нём GTIN и серийный номер лежат точно,
          а напечатанные надписи распознаются с ошибками. Если код на этикетке виден —
          начните с него, а текст используйте для сверки.
        </div>
      )}

      {running && progress && (
        <div className="hint">
          {progress.stage}
          {progress.ratio >= 0 ? ` — ${Math.round(progress.ratio * 100)}%` : ''}
        </div>
      )}

      {error && <div className="notice danger">{error}</div>}

      {result && frame && (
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
              {snAlternatives.length > 0 && (
                <div className="hint">
                  Другие варианты прочтения этой строки: {snAlternatives.join(' · ')}. Если
                  значение кажется неверным, сверьте с этикеткой и поправьте вручную.
                </div>
              )}
              <div className="button-row">
                <button className="btn" onClick={() => onPick('sn', analysis.sn!.value)}>
                  Взять как серийный номер
                </button>
              </div>
            </div>
          )}

          {code && !code.running && (code.gtin || code.sn) && (
            <div className="notice ok">
              <div>
                <strong>Из кода на кадре прочитано</strong>
                {code.source ? `: ${code.source}` : ''}
              </div>
              {code.gtin && (
                <div>
                  GTIN: <strong>{code.gtin}</strong>
                </div>
              )}
              {code.sn && (
                <div>
                  Серийный номер: <strong>{code.sn}</strong>
                </div>
              )}
              <div className="hint">
                Значение из кода надёжнее распознанного текста: код проходит проверку
                контрольной суммы, а буквы в надписях путаются («Q» с «A», «G» с «6»).
              </div>
              {code.warnings.map((warning) => (
                <div key={warning} className="hint">
                  {warning}
                </div>
              ))}
              {code.problems.map((problem) => (
                <div key={problem} className="hint">
                  {problem}
                </div>
              ))}
              <div className="button-row">
                {code.gtin && (
                  <button className="btn" onClick={() => onPick('gtin', code.gtin!)}>
                    Взять как GTIN
                  </button>
                )}
                {code.sn && (
                  <button className="btn" onClick={() => onPick('sn', code.sn!)}>
                    Взять как серийный номер
                  </button>
                )}
              </div>
            </div>
          )}

          {code && !code.running && !code.gtin && !code.sn && code.problems.length > 0 && (
            <div className="notice warn">
              <div>Код на кадре прочитать не удалось.</div>
              {code.problems.map((problem) => (
                <div key={problem} className="hint">
                  {problem}
                </div>
              ))}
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
