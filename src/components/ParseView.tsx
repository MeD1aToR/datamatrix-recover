import { useRef, useState, type ReactNode } from 'react';

import { copyText } from '../platform/download';
import { describeAi, formatElementString, type Analysis } from '../lib/analyze';
import { chzAvailable } from '../platform/chz';
import ChzCheck from './ChzCheck';

interface ParseViewProps {
  analysis: Analysis;
  onGenerate: (content: string) => void;
  /** Код восстановлен исправлением ошибок — стоит сверить с этикеткой. */
  recovered?: boolean;
  /** Чем восстановлен: по стёртым словам, по подсказкам, по структуре кода, мягким чтением или по двум кадрам. */
  recovery?: 'erasures' | 'hints' | 'structure' | 'soft' | 'pair';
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
}: ParseViewProps) {
  const elementString = formatElementString(analysis);
  // Проверка в «Честном знаке» спрятана в раскрывающийся блок: кнопка в карточке
  // «Состав кода» его открывает, чтобы не заставлять искать блок внизу по странице.
  const chzRef = useRef<HTMLDetailsElement>(null);
  const showChz = chzAvailable() && Boolean(analysis.raw);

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
        : recovery === 'pair'
          ? 'Код восстановлен по двум кадрам одного символа: там, где кадры расходились, ' +
            'подобраны верные контрольные слова, остальное исправлено по ECC. Структура содержимого проверена.'
          : recovery === 'hints'
            ? 'Код восстановлен по введённым значениям: GTIN подставлен как достоверный. ' +
              'Структура содержимого проверена.'
            : 'Код восстановлен исправлением ошибок. Структура содержимого проверена.';

  return (
    <>
      {recovered && (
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

      <div className="split">
        <div className="split-main">
          <div className="card">
            <div className="spread">
              <h2 style={{ margin: 0 }}>Состав кода</h2>
              {gs1Badge}
            </div>
            <pre className="code-text" style={{ marginTop: 10 }}>
              {analysis.raw || '—'}
            </pre>
            <div className="button-row" style={{ marginTop: 10 }}>
              <CopyButton text={analysis.raw} />
              <button
                className="btn"
                disabled={!showChz}
                title={showChz ? undefined : 'Проверка в «Честном знаке» не настроена в этой сборке'}
                onClick={() => {
                  const node = chzRef.current;
                  if (!node) return;
                  node.open = true;
                  // Блок раскрывается внизу или в соседней колонке — без прокрутки
                  // нажатие выглядит как «ничего не произошло».
                  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }}
              >
                Проверить в «Честном знаке»
              </button>
              <button className="btn primary" onClick={() => onGenerate(analysis.normalized)}>
                Сгенерировать этот код
              </button>
            </div>

            {/* Все группы кода — в одном списке: отдельные карточки повторяли те же значения. */}
            <div className="ai-list" style={{ marginTop: 12 }}>
              {analysis.elements.map((el, index) => {
                const info = el.ai ? describeAi(el.ai) : { title: 'Не разобрано', hint: undefined };
                // Дополнения к строке группы: контрольные цифры, EAN-13, hex крипто-хвоста.
                const gtin =
                  el.ai === '01' && analysis.gtin && analysis.gtin.value === el.value
                    ? analysis.gtin
                    : null;
                const sscc =
                  el.ai === '00' && analysis.sscc && analysis.sscc.value === el.value
                    ? analysis.sscc
                    : null;
                const crypto = analysis.crypto.find((c) => c.ai === el.ai && c.value === el.value);
                const date = analysis.dates.find((d) => d.ai === el.ai && d.value === el.value);

                const subParts: ReactNode[] = [];
                if (info.hint) subParts.push(info.hint);
                if (el.truncated) subParts.push('значение короче, чем должно быть');
                if (gtin) {
                  subParts.push(
                    <span key="cd" style={{ color: gtin.valid ? 'var(--ok)' : 'var(--danger)' }}>
                      контрольная цифра {gtin.valid ? 'сходится' : 'не сходится'}
                    </span>,
                  );
                  if (gtin.ean13) subParts.push(`EAN-13 ${gtin.ean13}`);
                  if (gtin.prefix) {
                    subParts.push(
                      `префикс GS1 ${gtin.prefix}${gtin.country ? ` · ${gtin.country}` : ''}`,
                    );
                  }
                }
                if (sscc) {
                  subParts.push(
                    <span key="cd" style={{ color: sscc.valid ? 'var(--ok)' : 'var(--danger)' }}>
                      контрольная цифра {sscc.valid ? 'сходится' : 'не сходится'}
                    </span>,
                  );
                }
                if (crypto) {
                  subParts.push(
                    crypto.byteLength !== null ? `${crypto.byteLength} байт` : 'не base64',
                  );
                  if (crypto.hex) {
                    subParts.push(
                      <span key="hex" style={{ wordBreak: 'break-all' }}>
                        hex: {crypto.hex}
                      </span>,
                    );
                  }
                }

                return (
                  <div className="ai-row" key={`${el.ai}-${index}`}>
                    <span className="ai-key">{el.ai ? `(${el.ai})` : '—'}</span>
                    <div className="ai-body">
                      <div className="ai-title">{info.title}</div>
                      <div className="ai-value">
                        {el.value || '—'}
                        {date?.iso ? ` · ${date.iso}` : ''}
                      </div>
                      {subParts.length > 0 && (
                        <div className="ai-sub">
                          {subParts.map((part, i) => (
                            <span key={i}>
                              {i > 0 ? ' · ' : ''}
                              {part}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="split-side">
          <div className="card">
            <h2>Элементная строка</h2>
            <p className="hint">␟ — разделитель групп (GS, 0x1D).</p>
            <pre className="code-text">{elementString}</pre>
          </div>

          {analysis.warnings.length > 0 && (
            <details className="reference">
              <summary>Замечания и детали ({analysis.warnings.length})</summary>
              {analysis.warnings.map((w, i) => (
                <div className="notice warn" key={i}>
                  {w}
                </div>
              ))}
            </details>
          )}

          {showChz && (
            <details className="reference" ref={chzRef}>
              <summary>Проверка в «Честном знаке»</summary>
              <ChzCheck code={analysis.raw} />
            </details>
          )}
        </div>
      </div>
    </>
  );
}
