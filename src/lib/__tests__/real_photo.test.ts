import { existsSync, readFileSync } from 'node:fs';

import { it } from 'vitest';

import { decodePng } from '../../../tools/png';
import { detectCandidates, fitCorners } from '../dmDetect';
import { diagnoseGrid, recoverSymbolReport } from '../dmRecover';
import { type Frame } from '../pixels';

/**
 * Замер по реальным фотографиям: сколько кандидатов находит детектор,
 * какая геометрия выигрывает и доходит ли дело до Reed-Solomon.
 *
 * Образцы лежат вне репозитория (D:/_TEMP/dm-samples) — если их нет,
 * тест молча ничего не делает.
 */
const SAMPLES = 'D:/_TEMP/dm-samples';

/** Поля с этикетки для фото 1: GTIN и серийный номер. */
const HINTS = { gtin: '03760001043051', sn: '22AYM17AP2P6H' };

interface Case {
  name: string;
  file: string;
  /** Настоящий угол символа, если он известен (для проверки попадания). */
  realCorner?: { x: number; y: number };
}

const CASES: Case[] = [
  { name: 'фото 1 (грязь, 3.9 px/модуль)', file: `${SAMPLES}/user_full.png`, realCorner: { x: 632, y: 585 } },
  { name: 'фото 2 (поворот и перспектива, 7 px/модуль)', file: `${SAMPLES}/user2_full.png` },
];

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
          continue;
        }
        if (report.problems.length && report.problems[0] !== 'Символ на кадре не найден.') {
          console.log(`размер ${size}: восстановить не удалось — ${report.problems.join(' ')}`);
        }
      }
    }
  }
});
