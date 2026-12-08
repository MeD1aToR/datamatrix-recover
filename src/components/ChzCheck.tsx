import { useState } from 'react';

import { checkMarking, type ChzResult } from '../lib/chz';

interface ChzCheckProps {
  /** Содержимое кода маркировки. */
  code: string;
}

type State = 'idle' | 'busy' | 'done' | 'error';

/** Дата и время проверки: «08.12.2026 в 16:31». */
function formatStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} в ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** «2028-12-31T00:00:00Z» -> «31.12.2028». */
function formatDate(value: string): string {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : value.slice(0, 10);
}

/** Сколько дней осталось до срока годности. */
function daysLeft(value: string): number | null {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  return Number.isFinite(diff) ? diff : null;
}

/** «ещё 754 дня» / «ещё 12 дней» / «ещё 1 день». */
function daysPhrase(days: number): string {
  if (days < 0) return 'срок истёк';
  const mod100 = days % 100;
  const mod10 = days % 10;
  const word = mod100 >= 11 && mod100 <= 14 ? 'дней' : mod10 === 1 ? 'день' : mod10 >= 2 && mod10 <= 4 ? 'дня' : 'дней';
  return `ещё ${days} ${word}`;
}

type Tone = 'ok' | 'warn' | 'danger' | 'info';

/** Проверка кода в «Честном знаке». */
export default function ChzCheck({ code }: ChzCheckProps) {
  const [state, setState] = useState<State>('idle');
  const [result, setResult] = useState<ChzResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  const run = async () => {
    setState('busy');
    setError(null);
    setResult(null);
    try {
      setResult(await checkMarking(code));
      setCheckedAt(new Date());
      setState('done');
    } catch (e) {
      setError((e as Error).message);
      setState('error');
    }
  };

  const ok = result?.status === 'ok' && result.codeFounded;
  const notFound = result?.status === 'not_found';
  // Система маркировки отвечает служебным исключением, если код не разобрался.
  const broken = notFound && /exception|error|не разобр/i.test(result?.message ?? '');

  // Заголовок, пояснение и совет — по итогу проверки.
  let tone: Tone = 'info';
  let title = 'Статус неизвестен';
  let lead = 'Система маркировки ответила неожиданным статусом.';
  let advice = 'повторите проверку позже или сверьте код с этикеткой.';
  if (ok) {
    tone = 'ok';
    title = 'Код подлинный';
    lead = result.checkResult
      ? 'Код есть в Честном Знаке, криптоподпись верна.'
      : 'Код есть в Честном Знаке, криптоподпись верна. Статуса оборота ответе нет.';
    advice =
      'статус и путь кода лекарства смотрите в личном кабинете МДЛП: лекарства маркируют там.';
  } else if (notFound && broken) {
    tone = 'danger';
    title = 'Код не разобран';
    lead = 'Система маркировки не смогла разобрать код: содержимое повреждено или собрано неверно.';
    advice = 'такой код проверку не проходит — пересчитайте содержимое и попробуйте снова.';
  } else if (notFound) {
    tone = 'warn';
    title = 'Код не найден';
    lead = result?.message
      ? `Система маркировки не нашла этот код: ${result.message}`
      : 'Система маркировки не нашла этот код.';
    advice = 'проверьте, что код считан целиком: в «Честном знаке» код ищут по полному содержимому.';
  }

  const expDays = result?.expDate ? daysLeft(result.expDate) : null;

  return (
    <>
      <div className="card">
        <div className="spread">
          <h2 style={{ margin: 0 }}>Проверка в «Честном знаке»</h2>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>
          Код отправляется и проверяется в государственной системе маркировки.
        </p>
        <button className="btn primary" style={{ marginTop: 10 }} onClick={run} disabled={state === 'busy'}>
          {state === 'busy' ? 'Проверяем…' : 'Проверить в «Честном знаке»'}
        </button>

        {state === 'error' && error && (
          <div className="notice danger" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </div>

      {state === 'done' && result && (
        <div className="card">
          <div className="chz-eyebrow">Статус в Честном знаке</div>
          <div className={`chz-state ${tone}`}>
            <span className="chz-mark" aria-hidden="true">
              {tone === 'ok' ? '✓' : tone === 'danger' ? '✕' : tone === 'warn' ? '!' : '•'}
            </span>
            {title}
          </div>

          <p className="chz-lead">{lead}</p>
          <p className="chz-advice">
            <strong>Что делать:</strong> {advice}
          </p>

          {result.productName && <div className="chz-name">{result.productName}</div>}

          {(result.category || result.expDate) && (
            <div className="chz-facts">
              {result.category && (
                <div>
                  <span className="chz-label">Товарная группа</span>
                  <span className="chz-value">{result.category}</span>
                </div>
              )}
              {result.expDate && (
                <div>
                  <span className="chz-label">Годен до</span>
                  <span className="chz-value">
                    {formatDate(result.expDate)}
                    {expDays !== null && <span className="chz-more"> · {daysPhrase(expDays)}</span>}
                  </span>
                </div>
              )}
            </div>
          )}

          {result.gtin && (
            <div className="kv">
              <span>GTIN</span>
              <span>{result.gtin}</span>
            </div>
          )}
          {result.serial && (
            <div className="kv">
              <span>Серийный номер</span>
              <span>{result.serial}</span>
            </div>
          )}
          {result.batch && (
            <div className="kv">
              <span>Партия</span>
              <span>{result.batch}</span>
            </div>
          )}
          {result.cryptoKey && (
            <div className="kv">
              <span>Ключ подписи (91)</span>
              <span>{result.cryptoKey}</span>
            </div>
          )}
          {result.producerName && (
            <div className="kv">
              <span>Изготовитель</span>
              <span>{result.producerName}</span>
            </div>
          )}

          {checkedAt && <div className="chz-stamp">Проверено {formatStamp(checkedAt)}</div>}
        </div>
      )}
    </>
  );
}
