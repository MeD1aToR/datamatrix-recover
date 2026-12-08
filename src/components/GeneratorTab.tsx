import { useMemo, useState } from 'react';

import { buildSymbol, bySize, smallestSizeFor, symbolHeight, symbolWidth } from '../lib/dm';
import { encodeHighLevel, type EncodeMode } from '../lib/dmEncode';
import { gs1ToBytes, parseGs1Flexible, parseGs1Notation, type Gs1Element } from '../lib/gs1';
import { matrixToPdf, matrixToPngBlob, matrixToSvg } from '../lib/render';
import { matrixToZpl } from '../lib/zpl';
import { downloadBlob, downloadText } from '../lib/download';

interface GeneratorTabProps {
  initialContent?: string;
}

type InputMode = 'notation' | 'element';

const MODULE_SIZES = [0.25, 0.5, 0.8, 1.0];
const SYMBOL_SIZES = [26, 32, 36, 40, 44, 48, 52];
const ENCODE_MODES: { mode: EncodeMode; title: string }[] = [
  { mode: 'auto', title: 'Авто' },
  { mode: 'ascii', title: 'ASCII' },
];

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

function build(elements: Gs1Element[], sizeChoice: number | 'auto', mode: EncodeMode): BuildResult {
  const bytes = gs1ToBytes(elements);
  // GS1: FNC1 в первой позиции, разделители групп — тоже FNC1 (GS1 General Specifications).
  const encoded = encodeHighLevel(bytes, { gs1: true, mode });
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
  const [encodeMode, setEncodeMode] = useState<EncodeMode>('auto');
  const [printerDpi, setPrinterDpi] = useState(203);

  const { result, error } = useMemo<{ result: BuildResult | null; error: string | null }>(() => {
    if (!input.trim()) return { result: null, error: null };
    try {
      const elements =
        mode === 'notation'
          ? parseGs1Notation(input.trim())
          : parseGs1Flexible(input.trim()).elements.filter((e) => e.ai !== '');
      if (!elements.length) throw new Error('не найдено ни одной группы AI');
      return { result: build(elements, sizeChoice, encodeMode), error: null };
    } catch (e) {
      return { result: null, error: (e as Error).message };
    }
  }, [input, mode, sizeChoice, encodeMode]);

  const svgMarkup = useMemo(
    () => (result ? matrixToSvg(result.matrix, { moduleMm, quiet: 4, responsive: true }) : ''),
    [result, moduleMm],
  );

  const fileBase = 'datamatrix';

  const exportPng = async () => {
    if (!result) return;
    const blob = await matrixToPngBlob(result.matrix, { moduleMm, quiet: 4, dpi: 600 });
    downloadBlob(blob, `${fileBase}_${result.size}x${result.size}_${moduleMm}mm.png`);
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

  return (
    <>
      <div className="card">
        <h2>Что кодируем</h2>
        <div className="chip-row" style={{ marginBottom: 10 }}>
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
      </div>

      <div className="card">
        <h2>Параметры</h2>
        <label className="field">
          <span>Размер символа (модулей)</span>
          <div className="chip-row">
            <button
              className="chip"
              aria-pressed={sizeChoice === 'auto'}
              onClick={() => setSizeChoice('auto')}
            >
              Авто
            </button>
            {SYMBOL_SIZES.map((s) => (
              <button
                key={s}
                className="chip"
                aria-pressed={sizeChoice === s}
                onClick={() => setSizeChoice(s)}
              >
                {s}×{s}
              </button>
            ))}
          </div>
        </label>

        <label className="field">
          <span>Размер модуля</span>
          <div className="chip-row">
            {MODULE_SIZES.map((m) => (
              <button
                key={m}
                className="chip"
                aria-pressed={moduleMm === m}
                onClick={() => setModuleMm(m)}
              >
                {m} мм
              </button>
            ))}
          </div>
        </label>

        <label className="field">
          <span>Режим кодирования (ISO 16022)</span>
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
            «Авто» выбирает режим по ISO 16022 — символ получается минимального размера.
            Разделитель групп всегда FNC1, как требует GS1.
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
      </div>

      <div className="card">
        <h2>Результат</h2>
        {result ? (
          <>
            <div className="preview" dangerouslySetInnerHTML={{ __html: svgMarkup }} />
            <div className="kv" style={{ marginTop: 10 }}>
              <span>Символ</span>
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
              <button className="btn primary" onClick={() => void exportPng()}>
                PNG
              </button>
              <button className="btn" onClick={exportSvg}>
                SVG
              </button>
              <button className="btn" onClick={exportPdf}>
                PDF
              </button>
              <button className="btn" onClick={exportZpl}>
                ZPL
              </button>
            </div>
          </>
        ) : (
          <p className="hint">Введите содержимое кода — символ появится здесь.</p>
        )}
      </div>

      <div className="card">
        <h2>Печать</h2>
        <ul className="hint" style={{ margin: 0, paddingLeft: 18 }}>
          <li>Модуль — не меньше 0,5 мм; для складских терминалов 0,8–1,0 мм.</li>
          <li>Тихое поле — 4 модуля со всех сторон.</li>
          <li>Печатать на плёнке, бумаге или этикетке: на ткани и пористой поверхности краска растекается.</li>
        </ul>
      </div>
    </>
  );
}
