import { useEffect, useState } from 'react';

import {
  chzProxyUrl,
  chzVerdict,
  checkMarking,
  expirationDays,
  type ChzResult,
} from '../lib/chz';
import { categoryTitle, loadCategories, type ChzCategoryMap } from '../lib/chzCategories';
import BusyButton from './BusyButton';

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

/** «2028-12-31T00:00:00Z» -> «31.12.2028». Сервер считает полночь по МСК. */
function formatDate(value: string): string {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : value.slice(0, 10);
}

/** «ещё 754 дня» / «ещё 12 дней» / «ещё 1 день». */
function daysPhrase(days: number): string {
  if (days < 0) return 'срок истёк';
  const mod100 = days % 100;
  const mod10 = days % 10;
  const word =
    mod100 >= 11 && mod100 <= 14
      ? 'дней'
      : mod10 === 1
        ? 'день'
        : mod10 >= 2 && mod10 <= 4
          ? 'дня'
          : 'дней';
  return `ещё ${days} ${word}`;
}

/** Состояние оборота: сервер отдаёт код, здесь — понятное слово. */
function circulationText(status: string | undefined): string | null {
  if (status === 'in_circulation') return 'в обороте';
  if (status === 'ofd_retail_error') return 'ошибка ОФД';
  if (status === 'RETIRED') return 'выведен из оборота';
  return null;
}

/** Проверка кода в «Честном знаке». */
export default function ChzCheck({ code }: ChzCheckProps) {
  const [state, setState] = useState<State>('idle');
  const [result, setResult] = useState<ChzResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [categories, setCategories] = useState<ChzCategoryMap>({});

  // Названия товарных групп: из кэша в localStorage, иначе — запрос к сервису.
  useEffect(() => {
    const url = chzProxyUrl();
    if (!url) return;
    let alive = true;
    void loadCategories(url).then((map) => {
      if (alive) setCategories(map);
    });
    return () => {
      alive = false;
    };
  }, []);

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

  const verdict = result ? chzVerdict(result) : null;
  const days = result ? expirationDays(result) : null;
  const circulation = result ? circulationText(result.outerStatus) : null;
  const maker = result ? result.producerName || result.manufacturer : null;
  // Срок годности: у БАД он лежит в карточке товара, а не в общих полях.
  const expDate = result ? result.expDate ?? result.bio?.expirationDate : undefined;

  return (
    <>
      <div className="card">
        <div className="spread">
          <h2 style={{ margin: 0 }}>Проверка в «Честном знаке»</h2>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>
          Код отправляется и проверяется в государственной системе маркировки.
        </p>
        <BusyButton
          className="btn primary"
          style={{ marginTop: 10 }}
          onClick={() => void run()}
          busy={state === 'busy'}
          busyText="Проверяем…"
        >
          Проверить в «Честном знаке»
        </BusyButton>

        {state === 'error' && error && (
          <div className="notice danger" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </div>

      {state === 'done' && result && verdict && (
        <div className="card">
          <div className="chz-eyebrow">Статус в Честном знаке</div>
          <div className={`chz-state ${verdict.tone}`}>
            <span className="chz-mark" aria-hidden="true">
              {verdict.tone === 'ok' ? '✓' : verdict.tone === 'danger' ? '✕' : verdict.tone === 'warn' ? '!' : '•'}
            </span>
            {verdict.title}
          </div>

          <p className="chz-lead">{verdict.lead}</p>
          {verdict.detail && <p className="chz-detail">Ответ сервиса: {verdict.detail}</p>}
          {verdict.note && <p className="chz-detail">{verdict.note}</p>}
          <p className="chz-advice">
            <strong>Что делать:</strong> {verdict.advice}
          </p>

          {result.productName && <div className="chz-name">{result.productName}</div>}

          {(result.category || result.categoryName || expDate || circulation) && (
            <div className="chz-facts">
              {(result.category || result.categoryName) && (
                <div>
                  <span className="chz-label">Товарная группа</span>
                  <span className="chz-value">
                    {categoryTitle(result.category, result.categoryName, categories)}
                  </span>
                </div>
              )}
              {circulation && (
                <div>
                  <span className="chz-label">Оборот</span>
                  <span className="chz-value">{circulation}</span>
                </div>
              )}
              {expDate && (
                <div>
                  <span className="chz-label">Годен до</span>
                  <span className="chz-value">
                    {formatDate(expDate)}
                    {days !== null && <span className="chz-more"> · {daysPhrase(days)}</span>}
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
          {maker && (
            <div className="kv">
              <span>Изготовитель</span>
              <span>
                {maker}
                {result.manufacturerCountry ? `, ${result.manufacturerCountry}` : ''}
              </span>
            </div>
          )}
          {result.form && (
            <div className="kv">
              <span>Форма</span>
              <span>{result.form}</span>
            </div>
          )}
          {result.regNumber && (
            <div className="kv">
              <span>Регистрационное удостоверение</span>
              <span>{result.regNumber}</span>
            </div>
          )}
          {result.ftg && (
            <div className="kv">
              <span>Фармгруппа</span>
              <span>{result.ftg}</span>
            </div>
          )}
          {result.atc?.map((item) => (
            <div className="kv" key={item}>
              <span>ATC</span>
              <span>{item}</span>
            </div>
          ))}

          {result.bio && (
            <>
              <div className="chz-eyebrow" style={{ marginTop: 14 }}>
                Карточка товара
              </div>
              {result.bio.brand && (
                <div className="kv">
                  <span>Бренд</span>
                  <span>{result.bio.brand}</span>
                </div>
              )}
              {result.bio.producer && (
                <div className="kv">
                  <span>Изготовитель</span>
                  <span>
                    {result.bio.producer}
                    {result.bio.producerInn ? `, ИНН ${result.bio.producerInn}` : ''}
                  </span>
                </div>
              )}
              {result.bio.releaseForm && (
                <div className="kv">
                  <span>Форма выпуска</span>
                  <span>{result.bio.releaseForm}</span>
                </div>
              )}
              {result.bio.expirationDate && (
                <div className="kv">
                  <span>Годен до</span>
                  <span>{formatDate(result.bio.expirationDate)}</span>
                </div>
              )}
              {result.bio.producedDate && (
                <div className="kv">
                  <span>Изготовлен</span>
                  <span>{formatDate(result.bio.producedDate)}</span>
                </div>
              )}
              {result.bio.catalogCategory && (
                <div className="kv">
                  <span>Группа</span>
                  <span>{result.bio.catalogCategory}</span>
                </div>
              )}
              {result.bio.tnvd && (
                <div className="kv">
                  <span>Код ТНВЭД</span>
                  <span>{result.bio.tnvd}</span>
                </div>
              )}
              {result.bio.certNumber && (
                <div className="kv">
                  <span>Свидетельство о регистрации</span>
                  <span>{result.bio.certNumber}</span>
                </div>
              )}
            </>
          )}

          {result.salePoint && (result.salePoint.storeName || result.salePoint.legalEntity) && (
            <>
              <div className="chz-eyebrow" style={{ marginTop: 14 }}>
                Где продан
              </div>
              {result.salePoint.storeName && (
                <div className="kv">
                  <span>Магазин</span>
                  <span>{result.salePoint.storeName}</span>
                </div>
              )}
              {result.salePoint.legalEntity && (
                <div className="kv">
                  <span>Организация</span>
                  <span>{result.salePoint.legalEntity}</span>
                </div>
              )}
              {result.salePoint.address && (
                <div className="kv">
                  <span>Адрес</span>
                  <span>{result.salePoint.address}</span>
                </div>
              )}
              {result.salePoint.receiptDate && (
                <div className="kv">
                  <span>Чек от</span>
                  <span>{formatDate(result.salePoint.receiptDate)}</span>
                </div>
              )}
            </>
          )}

          {checkedAt && <div className="chz-stamp">Проверено {formatStamp(checkedAt)}</div>}
        </div>
      )}
    </>
  );
}
