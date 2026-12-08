import { useEffect, useMemo, useState } from 'react';

import GeneratorTab from './components/GeneratorTab';
import ParseView from './components/ParseView';
import ScannerTab, { type ScannedCode } from './components/ScannerTab';
import { analyze } from './lib/analyze';
import { reloadForUpdate, setupServiceWorker } from './lib/pwa';
import { APP_VERSION } from './version';

type Tab = 'scan' | 'parse' | 'generate';

const TABS: { id: Tab; label: string }[] = [
  { id: 'scan', label: 'Скан' },
  { id: 'parse', label: 'Разбор' },
  { id: 'generate', label: 'Генератор' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('scan');
  const [code, setCode] = useState<ScannedCode | null>(null);
  const [seed, setSeed] = useState<string | undefined>(undefined);
  const [updateReady, setUpdateReady] = useState(false);

  // Service worker: в проде следит за новой сборкой и предлагает обновиться.
  useEffect(() => {
    setupServiceWorker({ onReady: () => setUpdateReady(true) });
  }, []);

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
        <h1>Data Matrix · Честный знак</h1>
        <p>Сканирование, разбор кода и генерация Data Matrix — прямо в браузере</p>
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
              partialNote={code?.partial ? (code.note ?? 'Криптографическая подпись не восстановлена.') : undefined}
            />
          ) : (
            <div className="card">
              <h2>Код не получен</h2>
              <p className="hint">
                Отсканируйте код камерой, загрузите фото или введите содержимое вручную на вкладке
                «Скан».
              </p>
              <button className="btn primary" onClick={() => setTab('scan')}>
                Перейти к сканеру
              </button>
            </div>
          ))}
        {tab === 'generate' && <GeneratorTab key={seed ?? 'empty'} initialContent={seed} />}
      </main>

      <footer className="app-footer">
        <p>Разбор и генерация — на устройстве, ничего никуда не отправляется. Код уходит
        наружу только по кнопке «Проверить в «Честном знаке»» — и только сам код.</p>
        <p className="app-version">v{APP_VERSION}</p>
      </footer>
    </>
  );
}
