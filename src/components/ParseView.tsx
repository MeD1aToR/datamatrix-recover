import { useState } from 'react';

import { copyText } from '../lib/download';
import { describeAi, formatElementString, type Analysis } from '../lib/analyze';
import { chzAvailable } from '../lib/chz';
import ChzCheck from './ChzCheck';

interface ParseViewProps {
  analysis: Analysis;
  onGenerate: (content: string) => void;
  /** Код восстановлен исправлением ошибок — стоит сверить с этикеткой. */
  recovered?: boolean;
  /** Чем восстановлен: по стёртым словам, по подсказкам, по структуре кода или мягким чтением. */
  recovery?: 'erasures' | 'hints' | 'structure' | 'soft';
  /** Восстановлен только известный фрагмент кода — подпись не восстановлена. */
  partialNote?: string;
}

function CopyButton({ text, label = 'Копировать' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn ghost"
      style={{ padding: '6px 10px', minHeight: 34, fontSize: '0.8rem' }}
      onClick={async () => {
        const ok = await copyText(text);
        if (ok) {
          setDone(true);
          setTimeout(() => setDone(false), 1600);
        }
      }}
    >
      {done ? 'Скопировано' : label}
    </button>
  );
}

export default function ParseView({
  analysis,
  onGenerate,
  recovered,
  recovery,
  partialNote,
}: ParseViewProps) {
  const elementString = formatElementString(analysis);
  const gs1Badge = analysis.structureOk ? (
    analysis.isGs1 ? (
      <span className="badge ok">GS1 · ]d2</span>
    ) : analysis.symbologyIdentifier ? (
      <span className="badge warn">{analysis.symbologyIdentifier} · не GS1</span>
    ) : (
      <span className="badge info">введено вручную</span>
    )
  ) : (
    <span className="badge warn">структура не подтверждена</span>
  );
  const recoveryNote =
    recovery === 'structure'
      ? 'Код восстановлен по структуре: известная часть подставлена по полям этикетки, ' +
        'крипто-хвост (91)/(92) посчитан по контрольным словам ECC. Структура содержимого проверена.'
      : recovery === 'soft'
        ? 'Код восстановлен мягким чтением: подозрительные слова стёрты по вероятности модулей, ' +
          'остальное исправлено по контрольным словам ECC. Структура содержимого проверена.'
        : recovery === 'hints'
          ? 'Код восстановлен по введённым значениям: GTIN подставлен как достоверный. ' +
            'Структура содержимого проверена.'
          : 'Код восстановлен исправлением ошибок. Структура содержимого проверена.';

  return (
    <>
      {partialNote && (
        <div className="notice warn" style={{ marginBottom: 12 }}>
          <strong>Восстановлена только часть кода.</strong> {partialNote} Проверка в «Честном знаке»
          не запускается: код неполный.
        </div>
      )}
      {recovered && !partialNote && (
        <div className="notice warn" style={{ marginBottom: 12 }}>
          {recoveryNote} Сверьте содержимое с этикеткой перед использованием.
        </div>
      )}
      {!analysis.structureOk && analysis.problems.length > 0 && (
        <div className="notice danger" style={{ marginBottom: 12 }}>
          <strong>Структура содержимого не сходится — код нельзя считать достоверным.</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {analysis.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="card">
        <div className="spread">
          <h2 style={{ margin: 0 }}>Символ</h2>
          {gs1Badge}
        </div>
        <pre className="code-text" style={{ marginTop: 10 }}>
          {analysis.raw || '—'}
        </pre>
        <div className="button-row" style={{ marginTop: 10 }}>
          <CopyButton text={analysis.raw} />
          <button className="btn primary" onClick={() => onGenerate(analysis.normalized)}>
            Сгенерировать этот код
          </button>
        </div>
      </div>

      <div className="card">
        <h2>Элементная строка</h2>
        <p className="hint">␟ — разделитель групп (GS, 0x1D).</p>
        <pre className="code-text">{elementString}</pre>
      </div>

      {chzAvailable() && analysis.raw && !partialNote && <ChzCheck code={analysis.raw} />}

      <div className="card">
        <h2>Состав кода</h2>
        <div className="ai-list">
          {analysis.elements.map((el, index) => {
            const info = el.ai ? describeAi(el.ai) : { title: 'Не разобрано', hint: undefined };
            return (
              <div className="ai-row" key={`${el.ai}-${index}`}>
                <span className="ai-key">{el.ai ? `(${el.ai})` : '—'}</span>
                <div className="ai-body">
                  <div className="ai-title">{info.title}</div>
                  <div className="ai-value">{el.value || '—'}</div>
                  {(info.hint || el.truncated) && (
                    <div className="ai-sub">
                      {info.hint}
                      {el.truncated ? ' · значение короче, чем должно быть' : ''}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {analysis.gtin && (
        <div className="card">
          <h2>Код товара (GTIN)</h2>
          <div className="kv">
            <span>GTIN-14</span>
            <span>{analysis.gtin.value}</span>
          </div>
          <div className="kv">
            <span>Контрольная цифра</span>
            <span style={{ color: analysis.gtin.valid ? 'var(--ok)' : 'var(--danger)' }}>
              {analysis.gtin.valid ? 'сходится' : 'не сходится'}
            </span>
          </div>
          {analysis.gtin.ean13 && (
            <div className="kv">
              <span>EAN-13</span>
              <span>{analysis.gtin.ean13}</span>
            </div>
          )}
          {analysis.gtin.prefix && (
            <div className="kv">
              <span>Префикс GS1</span>
              <span>
                {analysis.gtin.prefix}
                {analysis.gtin.country ? ` · ${analysis.gtin.country}` : ''}
              </span>
            </div>
          )}
        </div>
      )}

      {analysis.sscc && (
        <div className="card">
          <h2>Транспортная упаковка (SSCC)</h2>
          <div className="kv">
            <span>SSCC</span>
            <span>{analysis.sscc.value}</span>
          </div>
          <div className="kv">
            <span>Контрольная цифра</span>
            <span style={{ color: analysis.sscc.valid ? 'var(--ok)' : 'var(--danger)' }}>
              {analysis.sscc.valid ? 'сходится' : 'не сходится'}
            </span>
          </div>
        </div>
      )}

      {analysis.dates.length > 0 && (
        <div className="card">
          <h2>Даты</h2>
          {analysis.dates.map((d) => (
            <div className="kv" key={d.ai}>
              <span>({d.ai}) {describeAi(d.ai).title}</span>
              <span>
                {d.value}
                {d.iso ? ` · ${d.iso}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}

      {analysis.crypto.length > 0 && (
        <div className="card">
          <h2>Крипто-хвост</h2>
          {analysis.crypto.map((c) => (
            <div key={c.ai} style={{ marginBottom: 10 }}>
              <div className="kv">
                <span>({c.ai}) {describeAi(c.ai).title}</span>
                <span>{c.byteLength !== null ? `${c.byteLength} байт` : 'не base64'}</span>
              </div>
              <div className="ai-value" style={{ marginTop: 4, wordBreak: 'break-all' }}>
                {c.value}
              </div>
              {c.hex && (
                <div className="ai-sub" style={{ wordBreak: 'break-all' }}>
                  hex: {c.hex}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {analysis.warnings.length > 0 && (
        <div className="card">
          <h2>Замечания</h2>
          {analysis.warnings.map((w, i) => (
            <div className="notice warn" key={i}>
              {w}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
