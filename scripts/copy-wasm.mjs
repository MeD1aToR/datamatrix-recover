/**
 * Копирует wasm-файл zxing-wasm в public/wasm, чтобы он отдавался с GitHub Pages
 * вместе с приложением (без обращения к CDN jsDelivr).
 *
 * Запускается автоматически через predev / prebuild.
 */
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'node_modules', 'zxing-wasm', 'dist', 'reader', 'zxing_reader.wasm');
const targetDir = join(root, 'public', 'wasm');
const target = join(targetDir, 'zxing_reader.wasm');

mkdirSync(targetDir, { recursive: true });

try {
  copyFileSync(source, target);
  const { size } = statSync(target);
  console.log(`[wasm] zxing_reader.wasm -> public/wasm (${(size / 1024).toFixed(0)} КБ)`);
} catch (error) {
  console.error('[wasm] не удалось скопировать zxing_reader.wasm:', error.message);
  console.error('[wasm] выполните npm install, затем npm run prepare:wasm');
  process.exitCode = 1;
}
