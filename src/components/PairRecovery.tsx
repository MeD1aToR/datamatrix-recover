import type { ReactNode } from 'react';

import type { PairSearchProgress } from '../platform/workers/pairSearch.worker';
import BusyButton from './BusyButton';

/**
 * Блок восстановления по двум кадрам.
 *
 * Нужен там, где один снимок не справляется: на сильно размытом фото
 * портится зона контрольных слов, и проверить содержимое без них нечем.
 * Второй кадр (реставрация, апскейл) даёт второе мнение о том, какие
 * контрольные слова верны, а какие повреждены.
 */

interface PairRecoveryProps {
  /** Загружен ли второй кадр. */
  hasSecond: boolean;
  /** Имя второго кадра. */
  secondName: string;
  /** Превью второго кадра. */
  secondPreview?: ReactNode;
  /** Идёт ли перебор. */
  running: boolean;
  /** Прогресс перебора. */
  progress: PairSearchProgress | null;
  /** Почему не получилось. */
  problems: string[];
  /** Заблокировано ли (идёт другое чтение). */
  disabled: boolean;
  /** Выбрать второй кадр. */
  onChoose: () => void;
  /** Запустить восстановление по двум кадрам. */
  onRun: () => void;
  /** Прервать перебор. */
  onCancel: () => void;
}

export default function PairRecovery({
  hasSecond,
  secondName,
  secondPreview,
  running,
  progress,
  problems,
  disabled,
  onChoose,
  onRun,
  onCancel,
}: PairRecoveryProps) {
  return (
    <div className="stack" style={{ marginTop: 12 }}>
      <div className="notice info">
        <strong>Второй кадр.</strong> Если снимок размыт, добавьте его восстановленную
        версию — тот же кадр, увеличенный или обработанный в редакторе. Приложение
        сравнит оба кадра там, где один справляется, и восстановит код по тому, что они
        показывают вместе.
        <div className="hint">
          Второй кадр должен быть тем же снимком — в другом размере или с другой
          обработкой. Тогда углы символа переносятся на него сами; если кадр снят иначе,
          укажите углы на нём отдельно.
        </div>
      </div>
      <div className="button-row">
        <button className="btn" onClick={onChoose} disabled={disabled || running}>
          {hasSecond ? 'Выбрать другой' : 'Выбрать реставрацию'}
        </button>
        <BusyButton
          className="btn primary"
          onClick={onRun}
          busy={running}
          busyText="Восстанавливаем…"
          disabled={disabled || !hasSecond}
        >
          Восстановить по двум кадрам
        </BusyButton>
      </div>
      {hasSecond && <div className="hint">Второй кадр: {secondName}</div>}
      {secondPreview}
      {running && progress && (
        <div className="deep-progress">
          <div className="deep-bar">
            <div
              className="deep-bar-fill"
              style={{
                width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`,
              }}
            />
          </div>
          <div className="hint">
            Проверяем варианты контрольных слов: {progress.done} из {progress.total}
          </div>
          <button className="btn" onClick={onCancel}>
            Прервать
          </button>
        </div>
      )}
      {!running && problems.length > 0 && <div className="hint">{problems[0]}</div>}
    </div>
  );
}
