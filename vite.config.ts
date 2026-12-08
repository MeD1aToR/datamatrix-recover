import { readFileSync } from 'node:fs';

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

// base: './' — приложение работает и на https://<user>.github.io/<repo>/,
// и на собственном домене (dm.forquest.ru) без правки конфигурации.
export default defineConfig({
  plugins: [react()],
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
