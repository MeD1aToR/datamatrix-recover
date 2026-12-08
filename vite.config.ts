import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base: './' — приложение работает и на https://<user>.github.io/<repo>/,
// и на собственном домене (dm.forquest.ru) без правки конфигурации.
export default defineConfig({
  plugins: [react()],
  base: './',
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
