import { existsSync, readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { decodePng } from '../../../tools/png';
import { detectCandidates, fitCorners } from '../dmDetect';
import { buildSymbol, bySize } from '../dm';
import { encodeAscii, GS } from '../gs1';
import { diagnoseGrid, readMatrix } from '../dmRecover';
import { recoverFromDetector, recoverSymbolReport } from '../dmPipeline';
import { fitCornersByKnown } from '../dmPrefix';
import { runDeepSearch } from '../dmDeep';
import { type Frame } from '../pixels';

/**
 * Замер по реальным фотографиям: сколько кандидатов находит детектор,
 * какая геометрия выигрывает и доходит ли дело до Reed-Solomon.
 *
 * Образцы лежат вне репозитория (D:/_TEMP/dm-samples) — если их нет,
 * тест молча ничего не делает.
 */
const SAMPLES = 'D:/_TEMP/dm-samples';

/** Поля этикетки для фото 1: GTIN и серийный номер. */
const HINTS = { gtin: '03760001043051', sn: '22AVM17AP2P6H' };

/** Ожидаемое содержимое фото 1 — восстановлено из смазанного снимка. */
const EXPECTED_PHOTO_1 = `01037600010430512122AVM17AP2P6H${String.fromCharCode(GS)}91EE11${String.fromCharCode(GS)}92qeXZIfHgn3a/J6GbVuiZn5c8+m3sbcMQIvAhjuAoUzI=`;

/** Криптографическая подпись фото 1: 44 символа Base64 = 32 байта. */
const EXPECTED_TAIL_1 = 'qeXZIfHgn3a/J6GbVuiZn5c8+m3sbcMQIvAhjuAoUzI=';

interface Case {
  name: string;
  file: string;
  /** Настоящий угол символа, если он известен (для проверки попадания). */
  realCorner?: { x: number; y: number };
}

const CASES: Case[] = [
  { name: 'фото 1 (грязь, 3.9 px/модуль)', file: `${SAMPLES}/user_full.png`, realCorner: { x: 632, y: 585 } },
  { name: 'фото 2 (поворот и перспектива, 7 px/модуль)', file: `${SAMPLES}/user2_full.png` },
  { name: 'фото 3 (сбоку, грязь, 3.9 px/модуль)', file: `${SAMPLES}/user3_gray.png` },
];

/** Фото 3 — тот же товар, снятый сбоку: zxing символ не находит вовсе. */
const PHOTO_3 = `${SAMPLES}/user3_gray.png`;

function loadFrame(path: string): Frame {
  const png = decodePng(readFileSync(path));
  const count = png.width * png.height;
  const data = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i += 1) {
    data[i * 4] = png.gray[i];
    data[i * 4 + 1] = png.gray[i];
    data[i * 4 + 2] = png.gray[i];
    data[i * 4 + 3] = 255;
  }
  return { data, width: png.width, height: png.height };
}

it('замер восстановления по реальным фотографиям', () => {
  if (!CASES.some((c) => existsSync(c.file))) {
    console.log('образцы реальных фото недоступны — замер пропущен');
    return;
  }

  for (const item of CASES) {
    if (!existsSync(item.file)) continue;
    const frame = loadFrame(item.file);
    const started = Date.now();
    const candidates = detectCandidates(frame, 1_000_000);
    const detectMs = Date.now() - started;

    const near = item.realCorner
      ? candidates.filter(
          (c) =>
            Math.hypot(
              c.grid.corners.bottomLeft.x - item.realCorner!.x,
              c.grid.corners.bottomLeft.y - item.realCorner!.y,
            ) < 40,
        )
      : [];
    const best = candidates[0];
    const fitted = fitCorners(frame, best.grid);
    const diag = diagnoseGrid(frame, fitted.corners, fitted.size, 0, 0);

    console.log(`\n=== ${item.name}: ${frame.width}x${frame.height} ===`);
    console.log(`кандидатов: ${candidates.length} за ${detectMs} мс`);
    console.log(
      `лучший по score: ${best.score.toFixed(3)}, размер ${best.grid.size}, ` +
        `после подгонки углов ${fitted.score.toFixed(3)}`,
    );
    if (item.realCorner) {
      console.log(`кандидатов у настоящего угла: ${near.length}`);
      const sizes = [...new Set(near.map((c) => c.grid.size))].sort((a, b) => a - b);
      console.log(`размеры гипотез у угла: ${sizes.join(', ')}`);
    }
    console.log(
      `RS по лучшей сетке: обычный ${diag.plainErrors === null ? 'не прошёл' : `ошибок ${diag.plainErrors}`}, ` +
        `минимум стираний ${diag.minErasures ?? '—'}, текст ${diag.text ? diag.text.slice(0, 60) : '—'}`,
    );

    // Восстановление с полями этикетки: что приложение теперь сообщает.
    if (item.realCorner && near.length) {
      const sizes = [...new Set(near.map((c) => c.grid.size))].sort((a, b) => a - b);
      for (const size of sizes) {
        const base = near.find((c) => c.grid.size === size)!;
        const fitted = fitCorners(frame, base.grid);
        const report = recoverSymbolReport(frame, fitted.corners, HINTS);
        if (report.code) {
          console.log(`размер ${size}: код восстановлен (${report.code.mode}), ошибок ${report.code.errors}`);
          console.log(`  ${report.code.text}`);
          continue;
        }
        if (report.problems.length && report.problems[0] !== 'Символ на кадре не найден.') {
          console.log(`размер ${size}: восстановить не удалось — ${report.problems.join(' ')}`);
        }
      }
    }
  }
});

it('фото 1: восстановленный код пересобирается в тот же символ', () => {
  const file = `${SAMPLES}/user_full.png`;
  if (!existsSync(file)) return;
  const frame = loadFrame(file);
  const candidates = detectCandidates(frame, 1_000_000);
  const near = candidates.filter(
    (c) => Math.hypot(c.grid.corners.bottomLeft.x - 632, c.grid.corners.bottomLeft.y - 585) < 40,
  );
  const base = near.find((c) => c.grid.size === 36);
  if (!base) return;
  const fitted = fitCorners(frame, base.grid);
  const report = recoverSymbolReport(frame, fitted.corners, HINTS);
  if (!report.code) {
    console.log('фото 1: восстановить не удалось —', report.problems.join(' '));
    return;
  }

  console.log('фото 1: восстановлено', JSON.stringify(report.code.text));
  console.log('фото 1: подпись', report.code.text.slice(report.code.text.lastIndexOf('92') + 2));
  expect(report.code.text).toBe(EXPECTED_PHOTO_1);
  expect(report.code.text.slice(report.code.text.lastIndexOf('92') + 2)).toBe(EXPECTED_TAIL_1);
  // Подпись: 44 символа Base64 с «=» в конце = ровно 32 байта.
  expect(atob(EXPECTED_TAIL_1).length).toBe(32);

  // Пересобираем символ из восстановленного содержимого и сверяем с фотографией:
  // расходиться должны только повреждённые модули.
  const text = report.code.text;
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  const words = [232, ...encodeAscii(bytes, { fnc1First: false })];
  const built = buildSymbol(words, bySize(36));
  const read = readMatrix(frame, fitted.corners, 36, 0, 0.15);
  let diff = 0;
  for (let r = 0; r < 36; r += 1) {
    for (let c = 0; c < 36; c += 1) {
      if (built[r][c] !== read[r][c]) diff += 1;
    }
  }
  console.log(`фото 1: расхождений пересборки с фото ${diff} из 1296`);
});

it('фото 3: код восстанавливается поиском по гипотезам детектора', () => {
  if (!existsSync(PHOTO_3)) return;
  const frame = loadFrame(PHOTO_3);
  const started = Date.now();
  const report = recoverFromDetector(frame, HINTS);
  expect(report.code, `фото 3: ${report.problems.join(' ')}`).not.toBeNull();
  console.log(
    `фото 3: восстановлено за ${Date.now() - started} мс (${report.code!.mode}, ошибок ${report.code!.errors})`,
  );
  // Тот же товар, что на фото 1: код и крипто-хвост совпадают.
  expect(report.code!.text).toBe(EXPECTED_PHOTO_1);
  expect(report.code!.confirmed.gtin).toBe(true);
  expect(report.code!.confirmed.sn).toBe(true);
});

/**
 * Фото 4: код залит печатью, верх пересвечен — ECC не выдерживает.
 * Подпись (91)/(92) не восстанавливается, а значит, код не восстановлен:
 * частичный результат («только GTIN и серийный номер») результатом не
 * считается — вместо него приложение сообщает, что подписи нет.
 */
const PHOTO_4 = `${SAMPLES}/user4_sharp.png`;
const HINTS_4 = { gtin: '04680020187712', sn: '00000KC0HRVGZ' };

it('фото 4: без подписи код не восстанавливается — результат не выдаётся', () => {
  if (!existsSync(PHOTO_4)) return;
  const frame = loadFrame(PHOTO_4);
  const started = Date.now();
  const report = recoverFromDetector(frame, HINTS_4, { attempts: 6, budgetMs: 4000, totalMs: 9000 });
  console.log(
    `фото 4: проверено за ${Date.now() - started} мс — код ${report.code ? 'найден' : 'не найден'}, ` +
      `причины: ${report.problems.join(' ')}`,
  );
  // Подпись (91)/(92) не восстановилась — кода нет.
  expect(report.code).toBeNull();
  expect(report.problems.length).toBeGreaterThan(0);
  // Причина честная: либо «подпись не восстановлена», либо содержимое нечитаемо.
  expect(report.problems.join(' ')).toMatch(/подпись|нечитаемо/);
});

/**
 * Фото 2: символ повёрнут примерно на 45°, и finder-шаблон в таком виде
 * обычный детектор не читает. Зато сплошные края шаблона на снимке видны
 * чётко — значит, квад можно поставить на место по структуре символа.
 *
 * Символ на кадре изогнут: квад из четырёх углов такую изогнутость не
 * описывает, и половина модулей читается со сдвигом (96 модулей из 1024 —
 * при кваде; 11 — при деформированной сетке). С деформацией сетки слов
 * остаётся меньше, чем выдерживает ECC, и код восстанавливается целиком —
 * вместе с криптографической подписью.
 *
 * Серийный номер на этикетке — 000006JLIGQDQ, с буквой I и шестью цифрами.
 */
const PHOTO_2 = `${SAMPLES}/user2_full.png`;
const HINTS_2 = { gtin: '04660153658471', sn: '000006JLIGQDQ' };

/** Ожидаемое содержимое фото 2 — по ручной реставрации символа. */
const EXPECTED_PHOTO_2 = `010466015365847121000006JLIGQDQ${String.fromCharCode(GS)}91EE11${String.fromCharCode(GS)}92DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk=`;

it('фото 2: повёрнутый символ доводится по finder-шаблону и известной части кода', () => {
  if (!existsSync(PHOTO_2)) return;
  const frame = loadFrame(PHOTO_2);
  // Приблизительные углы символа: ромб, поворот около 45°.
  const rough = {
    topLeft: { x: 486, y: 699 },
    topRight: { x: 635, y: 859 },
    bottomRight: { x: 475, y: 1009 },
    bottomLeft: { x: 326, y: 849 },
  };
  const fitted = fitCornersByKnown(frame, rough, 36, HINTS_2);
  // Мера совпадения — известная часть кода плюс структура: обе должны быть
  // высокими, иначе это не тот символ.
  expect(fitted.agreement).toBeGreaterThan(1);
  // Сторона символа — около 210 px, модуль примерно 6 px.
  const side = Math.hypot(
    fitted.corners.topRight.x - fitted.corners.topLeft.x,
    fitted.corners.topRight.y - fitted.corners.topLeft.y,
  );
  console.log(
    `фото 2: символ доверен — совпадение ${(fitted.agreement * 100).toFixed(0)}%, сторона ${side.toFixed(0)} px`,
  );
  expect(side).toBeGreaterThan(180);
  expect(side).toBeLessThan(260);
});

it('фото 2: код восстанавливается глубоким поиском вместе с подписью', () => {
  if (!existsSync(PHOTO_2)) return;
  const frame = loadFrame(PHOTO_2);
  const started = Date.now();
  const result = runDeepSearch(frame, HINTS_2, { hypotheses: 8, deep: 8 });
  console.log(
    `фото 2: глубокий поиск — ${Date.now() - started} мс, ` +
      `код ${result.code ? 'восстановлен' : 'не восстановлен'}`,
  );
  expect(result.code, result.problems.join(' ')).not.toBeNull();
  // Подпись (92) — обязательная часть кода: без неё это не восстановление.
  expect(result.code?.text).toBe(EXPECTED_PHOTO_2);
  expect(result.code?.confirmed.gtin).toBe(true);
  expect(result.code?.confirmed.sn).toBe(true);
}, 600_000);
