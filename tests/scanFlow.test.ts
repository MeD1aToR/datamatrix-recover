import { describe, expect, it } from 'vitest';

import { nextStage, stageView, type ScanEvent, type ScanStage } from '../src/app/scanFlow';

/**
 * Сценарий сканирования — это правило «что делать дальше».
 *
 * Проверяем главное: приложение ведёт человека по шагам сама, а вмешиваться
 * приходится только там, где без человека нельзя. Если переход поедет
 * (например, после неудачи поиск будет бросать сразу в починку, минуя углы),
 * человек потеряет код — поэтому переходы зафиксированы тестом.
 */
describe('сценарий сканирования', () => {
  const step = (stage: ScanStage, event: ScanEvent) => nextStage(stage, event);

  it('кадр взят — читаем код', () => {
    expect(step('empty', { type: 'frameTaken' })).toBe('reading');
  });

  it('код не прочитан — просим GTIN и серийный номер', () => {
    expect(step('reading', { type: 'readFailed' })).toBe('needHints');
  });

  it('код прочитан как обычный текст — тоже просим подсказки', () => {
    expect(step('reading', { type: 'readAsPlainText' })).toBe('needHints');
  });

  it('восстановление не удалось — сами включаем глубокий поиск', () => {
    expect(step('needHints', { type: 'recoveryFailed' })).toBe('searching');
  });

  it('глубокий поиск ничего не нашёл — просим углы символа', () => {
    expect(step('searching', { type: 'searchFailed', byCorners: false })).toBe('needCorners');
  });

  it('поиск по указанным углам ничего не нашёл — остаётся починка', () => {
    expect(step('searching', { type: 'searchFailed', byCorners: true })).toBe('repairing');
  });

  it('углы и починку можно попросить из любого состояния', () => {
    expect(step('empty', { type: 'cornersRequested' })).toBe('needCorners');
    expect(step('needHints', { type: 'cornersRequested' })).toBe('needCorners');
    expect(step('empty', { type: 'repairRequested' })).toBe('repairing');
    expect(step('needHints', { type: 'repairRequested' })).toBe('repairing');
  });

  it('начать заново возвращает к ожиданию кадра', () => {
    expect(step('repairing', { type: 'reset' })).toBe('empty');
    expect(step('searching', { type: 'reset' })).toBe('empty');
  });

  it('в каждом состоянии есть ровно одно главное действие и понятная подпись', () => {
    const stages: ScanStage[] = [
      'empty',
      'reading',
      'needHints',
      'searching',
      'needCorners',
      'repairing',
    ];
    for (const stage of stages) {
      const view = stageView(stage);
      expect(view.status.length).toBeGreaterThan(0);
      expect(['info', 'warn']).toContain(view.tone);
      expect(view.primary).toBeTruthy();
    }
  });

  it('состояние, где нужен человек, помечено как требующее участия', () => {
    expect(stageView('needHints').tone).toBe('warn');
    expect(stageView('needCorners').tone).toBe('warn');
    expect(stageView('repairing').tone).toBe('warn');
    expect(stageView('reading').tone).toBe('info');
    expect(stageView('searching').tone).toBe('info');
  });
});
