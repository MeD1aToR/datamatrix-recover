import { useMemo, useState } from 'react';

import { buildSymbol, bySize, smallestSizeFor, symbolHeight, symbolWidth } from '../lib/dm';
import {
  encodeHighLevel,
  type EncodeMode,
  type SeparatorMode,
} from '../lib/dmEncode';
import { gs1ToBytes, parseGs1Flexible, parseGs1Notation, type Gs1Element } from '../lib/gs1';
import { matrixToPdf, matrixToPngBlob, matrixToSvg } from '../lib/render';
import { matrixToZpl } from '../lib/zpl';
import { downloadBlob, downloadText } from '../platform/download';

interface GeneratorTabProps {
  initialContent?: string;
}

type InputMode = 'notation' | 'element';

/** Формат выгрузки файла — одна кнопка «Сохранить» вместо четырёх. */
type ExportFormat = 'png' | 'svg' | 'pdf' | 'zpl';

const MODULE_SIZES = [0.25, 0.5, 0.8, 1.0];
const SYMBOL_SIZES = [26, 32, 36, 40, 44, 48, 52];
const ENCODE_MODES: { mode: EncodeMode; title: string }[] = [
  { mode: 'ascii', title: 'ASCII' },
  { mode: 'auto', title: 'Авто (ISO 16022)' },
  { mode: 'base256', title: 'Base256' },
];
const SEPARATORS: { mode: SeparatorMode; title: string }[] = [
  { mode: 'gs', title: 'GS (как в оригинале)' },
  { mode: 'fnc1', title: 'FNC1 (по GS1)' },
];

/** Подпись размера модуля — с запятой, как принято в русской типографике. */
function moduleLabel(mm: number): string {
  return `${String(mm).replace('.', ',')} мм`;
}

interface BuildResult {
  matrix: number[][];
  size: number;
  codewordCount: number;
  dataBytes: number;
  /** Режимы кодирования, использованные в символе. */
  modeName: string;
  /** Читаемая строка под кодом. */
  elementString: string;
}

function build(
  elements: Gs1Element[],
  sizeChoice: number | 'auto',
  mode: EncodeMode,
  separator: SeparatorMode,
): BuildResult {
  const bytes = gs1ToBytes(elements);
  // GS1: FNC1 в первой позиции; разделитель групп — GS (30) или FNC1 (232).
  const encoded = encodeHighLevel(bytes, { gs1: true, mode, separator });
  const size = sizeChoice === 'auto' ? smallestSizeFor(encoded.codewords.length) : sizeChoice;
  return {
    matrix: buildSymbol(encoded.codewords, bySize(size)),
    size,
    codewordCount: encoded.codewords.length,
    dataBytes: bytes.length,
    modeName: encoded.modeName,
    elementString: elements.map((e) => (e.ai ? `(${e.ai})${e.value}` : e.value)).join(' '),
  };
}

export default function GeneratorTab({ initialContent }: GeneratorTabProps) {
  // Режим определяется по содержимому: нотация начинается с «(», элементная строка — с цифр.
  const detectMode = (value: string): InputMode =>
    value.trim().startsWith('(') ? 'notation' : 'element';

  const [mode, setMode] = useState<InputMode>(() => detectMode(initialContent ?? ''));
  const [input, setInput] = useState(initialContent ?? '');
  const [sizeChoice, setSizeChoice] = useState<number | 'auto'>('auto');
  const [moduleMm, setModuleMm] = useState(0.5);
  const [encodeMode, setEncodeMode] = useState<EncodeMode>('ascii');
  const [separator, setSeparator] = useState<SeparatorMode>('gs');
  const [printerDpi, setPrinterDpi] = useState(203);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('png');
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const { result, error } = useMemo<{ result: BuildResult | null; error: string | null }>(() => {
    if (!input.trim()) return { result: null, error: null };
    try {
      const elements =
        mode === 'notation'
          ? parseGs1Notation(input.trim())
          : parseGs1Flexible(input.trim()).elements.filter((e) => e.ai !== '');
      if (!elements.length) throw new Error('не найдено ни одной группы AI');
      return { result: build(elements, sizeChoice, encodeMode, separator), error: null };
    } catch (e) {
      return { result: null, error: (e as Error).message };
    }
  }, [input, mode, sizeChoice, encodeMode, separator]);

  const svgMarkup = useMemo(
    () => (result ? matrixToSvg(result.matrix, { moduleMm, quiet: 4, responsive: true }) : ''),
    [result, moduleMm],
  );

  const fileBase = 'datamatrix';

  const exportPng = async () => {
    if (!result) return;
    setExportError(null);
    setExporting(true);
    try {
      const blob = await matrixToPngBlob(result.matrix, { moduleMm, quiet: 4, dpi: 600 });
      if (!blob || blob.size === 0) throw new Error('пустой файл');
      downloadBlob(blob, `${fileBase}_${result.size}x${result.size}_${moduleMm}mm.png`);
    } catch (e) {
      setExportError(`PNG не сохранён: ${(e as Error).message}`);
    } finally {
      setExporting(false);
    }
  };

  const exportSvg = () => {
    if (!result) return;
    const svg = matrixToSvg(result.matrix, { moduleMm, quiet: 4 });
    downloadText(svg, `${fileBase}_${result.size}x${result.size}.svg`, 'image/svg+xml');
  };

  const exportPdf = () => {
    if (!result) return;
    const blob = matrixToPdf(result.matrix, { moduleMm, quiet: 4 });
    downloadBlob(blob, `${fileBase}_${result.size}x${result.size}.pdf`);
  };

  const exportZpl = () => {
    if (!result) return;
    const zpl = matrixToZpl(result.matrix, {
      moduleMm,
      quiet: 4,
      dpi: printerDpi,
      caption: result.elementString,
    });
    downloadText(zpl, `${fileBase}_${result.size}x${result.size}_${printerDpi}dpi.zpl`);
  };

  // Сохранение в выбранном формате: файлы и их содержимое те же, что и у отдельных кнопок.
  const save = () => {
    switch (exportFormat) {
      case 'png':
        void exportPng();
        break;
      case 'svg':
        exportSvg();
        break;
      case 'pdf':
        exportPdf();
        break;
      case 'zpl':
        exportZpl();
        break;
    }
  };

  return (
    <div className="split">
      <div className="split-main">
        <div className="card">
          <h2>Что кодируем</h2>
          <textarea
            value={input}
            onChange={(e) => {
              const value = e.target.value;
              setInput(value);
              setMode(detectMode(value));
            }}
            placeholder={
              mode === 'notation'
                ? '(01)04660153658471(21)000006JLIGQDQ(91)EE11(92)Dlqui...'
                : '010466015365847121000006JLIGQDQ␟91EE11␟92Dlqui...'
            }
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <p className="hint" style={{ marginTop: 6 }}>
            {mode === 'notation'
              ? 'Разделители между группами расставляются по правилам AI: после групп переменной длины — GS.'
              : 'Группы разбираются по правилам AI. Разделитель GS обозначайте как ␟ или <GS>.'}
          </p>
          {error && (
            <div className="notice danger" style={{ marginTop: 10 }}>
              {error}
              {error.includes('неожиданный символ') && (
                <div style={{ marginTop: 4 }}>
                  Если это элементная строка (без скобок) — выберите режим «Элементная строка».
                </div>
              )}
            </div>
          )}

          {/* Символ — в той же карточке, что и ввод: результат не должен быть
              отдельным блоком, до которого надо догадываться, где он. */}
          <h3>Символ</h3>
          {result ? (
            <>
              <div className="preview" dangerouslySetInnerHTML={{ __html: svgMarkup }} />
              <div className="kv" style={{ marginTop: 10 }}>
                <span>Размер</span>
                <span>
                  {symbolWidth(bySize(result.size))}×{symbolHeight(bySize(result.size))} модулей
                </span>
              </div>
              <div className="kv">
                <span>Режим</span>
                <span>GS1 (FNC1 в первой позиции) · ]d2</span>
              </div>
              <div className="kv">
                <span>Кодирование</span>
                <span>{result.modeName}</span>
              </div>
              <div className="kv">
                <span>Данные</span>
                <span>
                  {result.dataBytes} байт → {result.codewordCount} кодовых слов
                </span>
              </div>
              <div className="kv">
                <span>Физический размер</span>
                <span>
                  {((result.size + 8) * moduleMm).toFixed(1)}×{((result.size + 8) * moduleMm).toFixed(1)} мм
                </span>
              </div>
              <div className="button-row" style={{ marginTop: 12 }}>
                <button className="btn primary" disabled={exporting} onClick={save}>
                  {exporting ? 'Сохраняем…' : 'Сохранить'}
                </button>
              </div>
              {exportError && (
                <div className="notice danger" style={{ marginTop: 10 }}>
                  {exportError}
                </div>
              )}
            </>
          ) : (
            <p className="hint">Введите содержимое кода — символ появится здесь.</p>
          )}
        </div>
      </div>

      <div className="split-side">
        <div className="card">
          <h2>Параметры</h2>
          <div className="field-grid">
            <label className="field">
              <span>Размер символа (модулей)</span>
              <select
                value={sizeChoice === 'auto' ? 'auto' : String(sizeChoice)}
                onChange={(e) =>
                  setSizeChoice(e.target.value === 'auto' ? 'auto' : Number(e.target.value))
                }
              >
                <option value="auto">Авто</option>
                {SYMBOL_SIZES.map((s) => (
                  <option key={s} value={s}>
                    {s}×{s}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Размер модуля</span>
              <select value={String(moduleMm)} onChange={(e) => setModuleMm(Number(e.target.value))}>
                {MODULE_SIZES.map((m) => (
                  <option key={m} value={m}>
                    {moduleLabel(m)}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Формат файла</span>
              <select
                value={exportFormat}
                onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
              >
                <option value="png">PNG</option>
                <option value="svg">SVG</option>
                <option value="pdf">PDF</option>
                <option value="zpl">ZPL</option>
              </select>
            </label>
          </div>
        </div>

        {/* Редкие настройки — под раскрытием, чтобы не спорить с основными за кнопками. */}
        <details className="reference">
          <summary>Дополнительно</summary>
          <label className="field">
            <span>Режим кодирования</span>
            <div className="chip-row">
              {ENCODE_MODES.map((m) => (
                <button
                  key={m.mode}
                  className="chip"
                  aria-pressed={encodeMode === m.mode}
                  onClick={() => setEncodeMode(m.mode)}
                >
                  {m.title}
                </button>
              ))}
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              «ASCII» — так закодированы коды «Честного знака»: цифры идут парами (ISO 16022,
              п. 5.2.3), и символ совпадает с исходным. «Авто» выбирает режим по ISO 16022 —
              символ минимального размера, но может отличаться от исходного.
            </p>
          </label>

          <label className="field">
            <span>Разделитель групп</span>
            <div className="chip-row">
              {SEPARATORS.map((s) => (
                <button
                  key={s.mode}
                  className="chip"
                  aria-pressed={separator === s.mode}
                  onClick={() => setSeparator(s.mode)}
                >
                  {s.title}
                </button>
              ))}
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              «GS» — разделитель кодируется символом GS, как в исходном коде. «FNC1» — по GS1
              General Specifications разделитель кодируется Function 1 Symbol Character. На чтение
              это не влияет, на совпадение с оригиналом — да.
            </p>
          </label>

          <label className="field">
            <span>Разрешение принтера для ZPL</span>
            <div className="chip-row">
              {[203, 300, 600].map((dpi) => (
                <button
                  key={dpi}
                  className="chip"
                  aria-pressed={printerDpi === dpi}
                  onClick={() => setPrinterDpi(dpi)}
                >
                  {dpi} dpi
                </button>
              ))}
            </div>
          </label>

          <label className="field">
            <span>Режим ввода</span>
            <div className="chip-row">
              <button
                className="chip"
                aria-pressed={mode === 'notation'}
                onClick={() => setMode('notation')}
              >
                Нотация (AI)значение
              </button>
              <button
                className="chip"
                aria-pressed={mode === 'element'}
                onClick={() => setMode('element')}
              >
                Элементная строка
              </button>
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              Режим определяется по содержимому: нотация начинается с «(», элементная строка — с цифр.
            </p>
          </label>
        </details>

        <details className="reference">
          <summary>Как печатать</summary>
          <ul className="hint" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Модуль — не меньше 0,5 мм; для складских терминалов 0,8–1,0 мм.</li>
            <li>Тихое поле — 4 модуля со всех сторон.</li>
            <li>Печатать на плёнке, бумаге или этикетке: на ткани и пористой поверхности краска растекается.</li>
          </ul>
        </details>
      </div>
    </div>
  );
}
