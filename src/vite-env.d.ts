/// <reference types="vite/client" />

/** Версия приложения: подставляется из package.json при сборке (vite define). */
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  /** Адрес прокси к API «Честного знака» — задаётся секретом при сборке. */
  readonly VITE_CHZ_PROXY_URL?: string;
}
