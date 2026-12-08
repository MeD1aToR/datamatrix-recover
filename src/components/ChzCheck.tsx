import { useState } from 'react';

import { checkMarking, type ChzResult } from '../lib/chz';

interface ChzCheckProps {
  /** Содержимое кода маркировки. */
  code: string;
}

type State = 'idle' | 'busy' | 'done' | 'error';

/** Проверка кода в «Честном знаке» через прокси. */
export default function ChzCheck({ code }: ChzCheckProps) {
  const [state, setState] = useState<State>('idle');
  const [result, setResult] = useState<ChzResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setState('busy');
    setError(null);
    setResult(null);
    try {
      setResult(await checkMarking(code));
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

  return (
    <div className="card">
      <div className="spread">
        <h2 style={{ margin: 0 }}>Проверка в «Честном знаке»</h2>
        {result && (
          <span className={ok ? 'badge ok' : notFound ? 'badge warn' : 'badge info'}>
            {result.status}
          </span>
        )}
      </div>
      <p className="hint" style={{ marginTop: 8 }}>
        Код отправляется на прокси и проверяется в государственной системе маркировки.
      </p>
      <button className="btn primary" style={{ marginTop: 10 }} onClick={run} disabled={state === 'busy'}>
        {state === 'busy' ? 'Проверяем…' : 'Проверить в «Честном знаке»'}
      </button>

      {state === 'error' && error && (
        <div className="notice danger" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}

      {state === 'done' && result && (
        <>
          <div className={ok ? 'notice' : 'notice warn'} style={{ marginTop: 12 }}>
            {ok ? (
              <>
                Код подтверждён системой маркировки{result.productName ? `: ${result.productName}` : ''}.
                {result.producerName ? ` Изготовитель: ${result.producerName}.` : ''}
              </>
            ) : notFound ? (
              broken ? (
                <>
                  Система маркировки не смогла разобрать код — содержимое повреждено или собрано
                  неверно. Такой код проверку не проходит.
                  <div className="ai-sub" style={{ marginTop: 4, wordBreak: 'break-all' }}>
                    Ответ системы: {result.message}
                  </div>
                </>
              ) : (
                <>
                  Система маркировки не нашла этот код
                  {result.message ? `: ${result.message}` : '.'}
                </>
              )
            ) : (
              <>Статус в системе маркировки: {result.status}.</>
            )}
          </div>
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
          {result.expDate && (
            <div className="kv">
              <span>Годен до</span>
              <span>{result.expDate.slice(0, 10)}</span>
            </div>
          )}
          {result.cryptoKey && (
            <div className="kv">
              <span>Ключ подписи (91)</span>
              <span>{result.cryptoKey}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
