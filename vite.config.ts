import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

/**
 * Кладёт рядом с index.json файл version.json с версией сборки.
 * По нему приложение узнаёт, что на сервере есть новая сборка, и предлагает
 * обновление (см. src/platform/pwa.ts).
 */
function versionJson(): Plugin {
  let outDir = 'dist';
  return {
    name: 'dm-version-json',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      writeFileSync(join(outDir, 'version.json'), `${JSON.stringify({ version: pkg.version })}\n`, 'utf8');
    },
  };
}

// base: './' — приложение работает и на https://<user>.github.io/<repo>/,
// и на собственном домене (dm.forquest.ru) без правки конфигурации.
export default defineConfig({
  plugins: [react(), versionJson()],
  base: './',
  define: {
    // Версия в подвале страницы — из package.json, одна точка правки.
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    target: 'es2020',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    chunkSizeWarningLimit: 1600,
  },
  server: {
    host: true,
    port: 5173,
  },
});
