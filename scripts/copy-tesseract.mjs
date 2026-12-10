/**
 * Копирует распознаватель текста в public/tesseract, чтобы он отдавался с
 * GitHub Pages вместе с приложением и работал офлайн: снимок никуда не
 * уходит, а сама модель уже лежит рядом с приложением.
 *
 * Копируются три варианта ядра: браузер сам выбирает нужный по поддержке
 * SIMD. Без этого файл не подошёл бы части устройств.
 *
 * Запускается автоматически через predev / prebuild.
 */
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = join(root, 'public', 'tesseract');

/** Файлы, которые нужны приложению. */
const files = [
  {
    from: join(root, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js'),
    to: 'worker.min.js',
  },
  {
    from: join(root, 'node_modules', 'tesseract.js-core', 'tesseract-core-relaxedsimd-lstm.wasm.js'),
    to: 'tesseract-core-relaxedsimd-lstm.wasm.js',
  },
  {
    from: join(root, 'node_modules', 'tesseract.js-core', 'tesseract-core-simd-lstm.wasm.js'),
    to: 'tesseract-core-simd-lstm.wasm.js',
  },
  {
    from: join(root, 'node_modules', 'tesseract.js-core', 'tesseract-core-lstm.wasm.js'),
    to: 'tesseract-core-lstm.wasm.js',
  },
  {
    from: join(
      root,
      'node_modules',
      '@tesseract.js-data',
      'eng',
      '4.0.0_best_int',
      'eng.traineddata.gz',
    ),
    to: 'eng.traineddata.gz',
  },
];

mkdirSync(targetDir, { recursive: true });

let total = 0;
try {
  for (const file of files) {
    copyFileSync(file.from, join(targetDir, file.to));
    const { size } = statSync(join(targetDir, file.to));
    total += size;
    console.log(`[ocr] ${file.to} -> public/tesseract (${(size / 1024 / 1024).toFixed(1)} МБ)`);
  }
  console.log(`[ocr] всего в поставке: ${(total / 1024 / 1024).toFixed(1)} МБ`);
} catch (error) {
  console.error('[ocr] не удалось скопировать распознаватель:', error.message);
  console.error('[ocr] выполните npm install, затем npm run prepare:ocr');
  process.exitCode = 1;
}
