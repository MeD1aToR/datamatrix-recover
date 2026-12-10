import { defineConfig } from 'vitest/config';

/**
 * Конфигурация тестов.
 *
 * Отдельный файл нужен, чтобы тесты не тянули за собой сборочные плагины:
 * проверяются чистые правила, без браузера и без файлов сборки.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
