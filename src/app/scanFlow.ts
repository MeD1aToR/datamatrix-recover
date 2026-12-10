/**
 * Сценарий сканирования.
 *
 * «Что делать дальше» — это правило приложения, а не разметка: если код не
 * прочитан, приложение просит GTIN и серийный номер; если и с ними код не
 * восстановился, само запускает глубокий поиск; если и поиск ничего не нашёл,
 * просит показать углы символа. Раньше это правило жило в React-компоненте
 * вместе с кнопками и подсказками, поэтому его нельзя было ни проверить, ни
 * показать отдельно от разметки.
 *
 * Здесь сценарий описан данными: состояния, события и переходы между ними.
 * Модуль ничего не знает ни про React, ни про браузер — поэтому он проверяется
 * обычным тестом и может быть переиспользован любым представлением.
 */

/** Состояния сценария. */
export type ScanStage =
  /** Кадра нет: ждём фото или камеру. */
  | 'empty'
  /** Читаем код как есть, без перебора. */
  | 'reading'
  /** Код не прочитан: нужен GTIN и серийный номер с этикетки. */
  | 'needHints'
  /** Идёт глубокий поиск: перебор вариантов сетки. */
  | 'searching'
  /** Глубокий поиск ничего не нашёл: человек показывает углы символа. */
  | 'needCorners'
  /** Символ чинят вручную: человек отмечает испорченные модули. */
  | 'repairing';

/** Главное действие состояния. */
export type PrimaryAction =
  /** Взять кадр: камера или фото. */
  | 'capture'
  /** Восстановить код по введённым GTIN и серийному номеру. */
  | 'hints'
  /** Запустить глубокий поиск. */
  | 'search'
  /** Указать углы символа. */
  | 'corners'
  /** Починить символ вручную. */
  | 'repair';

/** Что показывать на экране в этом состоянии. */
export interface StageView {
  /** Текст плашки состояния: что происходит с кодом. */
  readonly status: string;
  /** Тон плашки: «info» — идёт работа, «warn» — нужно участие человека. */
  readonly tone: 'info' | 'warn';
  /** Главное действие состояния. На экране оно одно — остальное вторично. */
  readonly primary: PrimaryAction;
}

/**
 * События, меняющие состояние.
 *
 * Событие — это факт («кадр взят», «поиск ничего не нашёл»), а не команда
 * («перейти на шаг 3»): именно так сценарий не размазывается по вызовам из
 * обработчиков.
 */
export type ScanEvent =
  /** Кадр взят: камера или файл. */
  | { readonly type: 'frameTaken' }
  /** Код не прочитан: нужен GTIN и серийный номер. */
  | { readonly type: 'readFailed' }
  /** Код прочитан, но как обычный текст — без метки FNC1, то есть не GS1. */
  | { readonly type: 'readAsPlainText' }
  /** Восстановление по подсказкам не удалось: включаем глубокий поиск. */
  | { readonly type: 'recoveryFailed' }
  /** Глубокий поиск закончился ничем. */
  | { readonly type: 'searchFailed'; readonly byCorners: boolean }
  /** Человек попросил указать углы символа вручную. */
  | { readonly type: 'cornersRequested' }
  /** Человек попросил починить символ вручную. */
  | { readonly type: 'repairRequested' }
  /** Начать заново: другой кадр, другой код. */
  | { readonly type: 'reset' };

/** Что показывать в каждом состоянии. */
const VIEWS: Record<ScanStage, StageView> = {
  empty: { status: 'Ждём кадр', tone: 'info', primary: 'capture' },
  reading: { status: 'Читаем код…', tone: 'info', primary: 'capture' },
  needHints: { status: 'Нужен GTIN и серийный номер', tone: 'warn', primary: 'hints' },
  searching: { status: 'Ищем код…', tone: 'info', primary: 'search' },
  needCorners: { status: 'Нужны углы символа', tone: 'warn', primary: 'corners' },
  repairing: { status: 'Починка символа', tone: 'warn', primary: 'repair' },
};

/** Что показывать в состоянии. */
export function stageView(stage: ScanStage): StageView {
  return VIEWS[stage];
}

/**
 * Следующее состояние после события.
 *
 * Правила переходов выбраны так, чтобы сценарий шёл сам, а человек вмешивался
 * только там, где без него нельзя:
 *
 * - код не прочитан → просим GTIN и SN;
 * - с ними не восстановилось → сами запускаем глубокий поиск (он находит
 *   трудночитаемые коды, ждать отдельного нажатия незачем);
 * - поиск ничего не нашёл → просим углы символа: место символа на снимке
 *   приложение само определить не смогло;
 * - поиск по указанным углам ничего не нашёл → остаётся ручная починка.
 */
export function nextStage(stage: ScanStage, event: ScanEvent): ScanStage {
  switch (event.type) {
    case 'frameTaken':
      return 'reading';
    case 'readFailed':
    case 'readAsPlainText':
      return 'needHints';
    case 'recoveryFailed':
      return 'searching';
    case 'searchFailed':
      // Поиск по указанным углам — это уже последняя попытка автоматики:
      // дальше остаётся только починка вручную.
      return event.byCorners ? 'repairing' : 'needCorners';
    case 'cornersRequested':
      return 'needCorners';
    case 'repairRequested':
      return 'repairing';
    case 'reset':
      return 'empty';
    default:
      return stage;
  }
}
