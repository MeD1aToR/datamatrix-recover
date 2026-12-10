import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Проверка слоёв.
 *
 * Слои в приложении: `lib` (правила) → `app` (сценарии) → `platform` (браузер
 * и сеть) → `components`/`hooks` (представление). Внутренний слой не знает
 * про внешний: правила не знают про сценарии, сценарии — про браузер, платформа
 * — про React.
 *
 * Правило проверяется машинно, а не на словах: иначе первый же новый модуль
 * протащит зависимость наружу, и через полгода слои перестанут существовать.
 */
const SRC = fileURLToPath(new URL('../src', import.meta.url));

/** Слой файла по его пути внутри `src`. */
type Layer = 'lib' | 'app' | 'platform' | 'ui';

function layerOf(file: string): Layer {
  const rel = relative(SRC, file).split('\\').join('/');
  const head = rel.split('/')[0];
  if (head === 'lib') return 'lib';
  if (head === 'app') return 'app';
  if (head === 'platform') return 'platform';
  return 'ui';
}

/** Кому какой слой можно импортировать. */
const ALLOWED: Record<Layer, Layer[]> = {
  lib: ['lib'],
  app: ['lib', 'app'],
  platform: ['lib', 'app', 'platform'],
  ui: ['lib', 'app', 'platform', 'ui'],
};

/** Все исходники под `src`. */
function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSources(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Убирает комментарии из исходника.
 *
 * Пишется разбором по символам, а не регуляркой: регулярка не отличает
 * комментарий от строкового литерала, а в коде встречаются и строки с
 * косой чертой, и регулярные выражения.
 */
function stripComments(source: string): string {
  let out = '';
  let inBlock = false;
  let inLine = false;
  let quote = '';
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (quote) {
      if (char === quote && source[i - 1] !== String.fromCharCode(92)) quote = '';
      out += char;
      continue;
    }
    if (inBlock) {
      if (char === '*' && next === '/') {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inLine) {
      if (char === '\n') {
        inLine = false;
        out += char;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      inLine = true;
      i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlock = true;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** Относительные импорты файла: `from './x'`, `import('./x')`, `new URL('./x', import.meta.url)`. */
function relativeImports(source: string): string[] {
  const code = stripComments(source);
  const pattern = /(?:from\s+|import\s*\(\s*|new\s+URL\s*\(\s*)(['"])(\.[^'"]*)\1/g;
  return [...code.matchAll(pattern)].map((match) => match[2]);
}

/** Файл, на который указывает относительный импорт. */
function resolveImport(from: string, specifier: string): string | null {
  const target = resolve(dirname(from), specifier);
  for (const candidate of [target, `${target}.ts`, `${target}.tsx`, join(target, 'index.ts')]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* следующий вариант */
    }
  }
  return null;
}

const files = listSources(SRC);

describe('слои кода', () => {
  it('внутренний слой не знает про внешний', () => {
    const violations: string[] = [];

    for (const file of files) {
      const from = layerOf(file);
      for (const specifier of relativeImports(readFileSync(file, 'utf8'))) {
        const target = resolveImport(file, specifier);
        if (!target) continue;
        const to = layerOf(target);
        if (!ALLOWED[from].includes(to)) {
          violations.push(
            `${relative(SRC, file).split('\\').join('/')} (${from}) → ` +
              `${relative(SRC, target).split('\\').join('/')} (${to})`,
          );
        }
      }
    }

    expect(violations, `нарушения правила зависимостей:\n${violations.join('\n')}`).toEqual([]);
  });

  it('в правилах нет браузера', () => {
    const violations: string[] = [];
    const browserGlobals = /\b(document|window|localStorage|navigator)\.|(\bfetch\()|\b(atob|btoa)\(/;

    for (const file of files.filter((item) => layerOf(item) === 'lib')) {
      const code = stripComments(readFileSync(file, 'utf8'));
      code.split('\n').forEach((line, index) => {
        if (browserGlobals.test(line)) {
          violations.push(`${relative(SRC, file).split('\\').join('/')}:${index + 1} — ${line.trim()}`);
        }
      });
    }

    expect(violations, `браузерные API в домене:\n${violations.join('\n')}`).toEqual([]);
  });
});
