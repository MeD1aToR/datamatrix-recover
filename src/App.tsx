import { useEffect, useMemo, useState } from 'react';

import GeneratorTab from './components/GeneratorTab';
import InventoryTab from './components/InventoryTab';
import ManualCode from './components/ManualCode';
import ParseView from './components/ParseView';
import ScannerTab, { type ScannedCode } from './components/ScannerTab';
import { analyze } from './lib/analyze';
import { reloadForUpdate, setupServiceWorker } from './platform/pwa';
import { APP_VERSION } from './lib/version';

type Tab = 'scan' | 'parse' | 'generate' | 'inventory';

const TABS: { id: Tab; label: string }[] = [
  { id: 'scan', label: 'Скан' },
  { id: 'parse', label: 'Разбор' },
  { id: 'generate', label: 'Генератор' },
  { id: 'inventory', label: 'Инвент.' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('scan');
  const [code, setCode] = useState<ScannedCode | null>(null);
  const [seed, setSeed] = useState<string | undefined>(undefined);
  const [updateReady, setUpdateReady] = useState(false);
  /** Открыта ли справка «о приложении». */
  const [helpOpen, setHelpOpen] = useState(false);

  // Service worker: в проде следит за новой сборкой и предлагает обновиться.
  useEffect(() => {
    setupServiceWorker({ onReady: () => setUpdateReady(true) });
  }, []);

  // Справка закрывается по Escape — так привычнее, чем искать кнопку.
  useEffect(() => {
    if (!helpOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHelpOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [helpOpen]);

  const analysis = useMemo(
    () =>
      code
        ? analyze({
            text: code.text,
            symbologyIdentifier: code.symbologyIdentifier,
            contentType: code.contentType,
          })
        : null,
    [code],
  );

  const handleCode = (next: ScannedCode) => {
    setCode(next);
    setTab('parse');
  };

  const handleGenerate = (content: string) => {
    setSeed(content);
    setTab('generate');
  };

  return (
    <>
      {updateReady && (
        <div className="update-bar">
          <span>Доступно обновление приложения</span>
          <button className="btn primary" onClick={reloadForUpdate}>
            Обновить
          </button>
        </div>
      )}

      <header className="app-header">
        <div className="app-title">
          <h1>Data Matrix · Честный знак</h1>
          <p>Сканирование, разбор кода и генерация Data Matrix — прямо в браузере</p>
        </div>
        <nav className="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <button
          className="btn ghost app-help"
          onClick={() => setHelpOpen(true)}
          title="О приложении"
          aria-label="О приложении"
        >
          <span className="app-help-text">О приложении</span>
          <span className="app-help-icon" aria-hidden="true">
            ?
          </span>
        </button>
      </header>

      <main className="app-main">
        {tab === 'scan' && <ScannerTab onCode={handleCode} />}
        {tab === 'parse' &&
          (analysis ? (
            <ParseView
              analysis={analysis}
              onGenerate={handleGenerate}
              recovered={code?.recovered}
              recovery={code?.recovery}
            />
          ) : (
            <div className="split">
              <div className="split-main">
                <ManualCode onCode={handleCode} />
              </div>
              <div className="split-side">
                <div className="card">
                  <h2>Код не получен</h2>
                  <p className="hint">
                    Отсканируйте код камерой или загрузите фото на вкладке «Скан».
                  </p>
                  <button className="btn primary" onClick={() => setTab('scan')}>
                    Перейти к сканеру
                  </button>
                </div>
              </div>
            </div>
          ))}
        {tab === 'generate' && <GeneratorTab key={seed ?? 'empty'} initialContent={seed} />}
        {tab === 'inventory' && <InventoryTab />}
      </main>

      <footer className="app-footer">
        <p>Разбор и генерация — на устройстве, ничего никуда не отправляется. Код уходит
        наружу только по кнопке «Проверить в «Честном знаке»» — и только сам код.</p>
        <p className="app-version">v{APP_VERSION}</p>
      </footer>

      {helpOpen && (
        <div
          className="help-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="О приложении"
          onClick={() => setHelpOpen(false)}
        >
          <div className="help-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="spread">
              <h2 style={{ margin: 0 }}>Что это приложение</h2>
              <button className="btn ghost" onClick={() => setHelpOpen(false)}>
                Закрыть
              </button>
            </div>
            <p className="help-lead">
              Приложение читает коды Data Matrix маркировки «Честный знак» прямо в браузере:
              берёт кадр с камеры или фото, восстанавливает размытый код по GTIN и серийному
              номеру с этикетки, разбирает состав кода и генерирует новые символы.
            </p>
            <div className="help-list">
              <div>
                <b>Скан</b> — кадр и восстановление. Если код не читается, приложение достроит его
                по значениям с этикетки.
              </div>
              <div>
                <b>Разбор</b> — что зашито в коде: группы, GTIN, серийный номер, крипто-хвост и
                проверка в «Честном знаке».
              </div>
              <div>
                <b>Генератор</b> — свой символ Data Matrix с выгрузкой в PNG, SVG, PDF или ZPL.
              </div>
              <div>
                <b>Инвент.</b> — сканирование кодов подряд с сохранением в список, а потом вывод
                символа на экран, чтобы отбить его на кассе.
              </div>
            </div>
            <p className="hint">
              Всё считается на устройстве: снимки и коды никуда не отправляются. Наружу код уходит
              только по кнопке «Проверить в «Честном знаке»» — и только сам код.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
