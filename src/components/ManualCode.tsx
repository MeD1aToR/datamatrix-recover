import { useState } from 'react';

import type { ScannedCode } from './ScannerTab';

interface ManualCodeProps {
  /** Код введён вручную: приложение разбирает его как обычное содержимое. */
  onCode: (code: ScannedCode) => void;
}

/**
 * Ручной ввод содержимого кода.
 *
 * Живёт на вкладке «Разбор», а не на «Скане»: там человек приходит с кодом,
 * который уже прочитан сторонним сканером, и хочет его разобрать. На «Скане»
 * та же карточка стояла рядом с камерой и мешала главному действию.
 */
export default function ManualCode({ onCode }: ManualCodeProps) {
  const [text, setText] = useState('');

  const submit = () => {
    const value = text.trim();
    if (!value) return;
    onCode({
      text: value,
      symbologyIdentifier: null,
      contentType: null,
      source: 'manual',
    });
  };

  return (
    <div className="card">
      <h2>Ввести код вручную</h2>
      <p className="hint">
        Содержимое кода: элементная строка GS1 или готовый код из «Честного знака».
      </p>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'010466015365847121000006JLIGQDQ␟91EE11␟92Dlqui...'}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
      <button className="btn primary" style={{ marginTop: 10 }} onClick={submit} disabled={!text.trim()}>
        Разобрать
      </button>
    </div>
  );
}
