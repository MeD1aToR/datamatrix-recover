/**
 * Проверка кода маркировки через сервис проверки публичного API «Честного знака».
 *
 * Адрес сервиса приходит из сборки: VITE_CHZ_PROXY_URL (секрет GitHub Actions).
 * В коде приложения адрес не хранится.
 */

/** Разделитель групп GS — ASCII 029 (0x1D). */
const GS = '\u001d';

/** Разделители, которыми его записывают вручную: «␟» и испорченный байт. */
const GS_ALIASES = /[\u241F\uFFFD]/g;

/** Что вернул «Честный знак». */
export interface ChzResult {
  codeFounded: boolean;
  checkResult: boolean;
  status: string;
  warning?: string;
  productName?: string;
  producerName?: string;
  category?: string;
  batch?: string;
  expDate?: string;
  gtin?: string;
  serial?: string;
  cryptoKey?: string;
  /** Сообщение «Честного знака», если код не разобрался. */
  message?: string;
}

function proxyUrl(): string {
  return (import.meta.env.VITE_CHZ_PROXY_URL ?? '').trim();
}

/** Настроена ли проверка в этой сборке. */
export function chzAvailable(): boolean {
  return proxyUrl().length > 0;
}

/** Приводит код к виду, который понимает «Честный знак»: разделитель GS — байт 0x1D. */
export function normalizeCode(code: string): string {
  return code.replace(GS_ALIASES, GS);
}

/** Проверяет код маркировки. Бросает Error с понятным текстом. */
export async function checkMarking(code: string, codeType = 'datamatrix'): Promise<ChzResult> {
  const url = proxyUrl();
  if (!url) {
    throw new Error('Проверка в «Честном знаке» не настроена в этой сборке.');
  }

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: normalizeCode(code), codeType }),
    });
  } catch (e) {
    throw new Error(`Проверка недоступна: ${(e as Error).message}`);
  }

  const text = await resp.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Сервис проверки вернул не-JSON (HTTP ${resp.status}).`);
  }

  const error = data.error;
  if (typeof error === 'string' && error) throw new Error(error);

  const resolve = (data.codeResolveData ?? {}) as Record<string, unknown>;
  const ais = (resolve.ais ?? {}) as Record<string, unknown>;

  return {
    codeFounded: data.codeFounded === true,
    checkResult: data.checkResult === true,
    status: String(data.status ?? 'unknown'),
    warning: typeof data.warning === 'string' ? data.warning : undefined,
    productName: typeof data.productName === 'string' ? data.productName : undefined,
    producerName: typeof data.producerName === 'string' ? data.producerName : undefined,
    category: typeof data.category === 'string' ? data.category : undefined,
    batch: typeof data.batch === 'string' ? data.batch : undefined,
    expDate: typeof data.expDate === 'string' ? data.expDate : undefined,
    gtin: typeof ais.gtin === 'string' ? ais.gtin : undefined,
    serial: typeof ais.serial === 'string' ? ais.serial : undefined,
    cryptoKey: typeof ais.cryptoKey === 'string' ? ais.cryptoKey : undefined,
    message: typeof resolve.message === 'string' ? resolve.message : undefined,
  };
}
