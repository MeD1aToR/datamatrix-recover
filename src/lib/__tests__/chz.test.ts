import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkMarking, chzAvailable, normalizeCode } from '../chz';

const PROXY = 'https://proxy.test/check';

function okResponse(): Response {
  return new Response(
    JSON.stringify({
      codeFounded: true,
      checkResult: true,
      status: 'ok',
      warning: 'ok',
      productName: 'Умифеновир',
      producerName: 'ООО «ОЗОН»',
      batch: '020126',
      expDate: '2028-12-31T00:00:00.000Z',
      codeResolveData: {
        gsOne: true,
        verified: true,
        valid: true,
        ais: { gtin: '04660153658471', serial: '000006JLIGQDQ', cryptoKey: 'EE11' },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('проверка кода в «Честном знаке»', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_CHZ_PROXY_URL', PROXY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('разбирает подтверждённый код', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await checkMarking('010466015365847121000006JLIGQDQ\u001d91EE11');

    expect(result.codeFounded).toBe(true);
    expect(result.status).toBe('ok');
    expect(result.productName).toBe('Умифеновир');
    expect(result.batch).toBe('020126');
    expect(result.gtin).toBe('04660153658471');
    expect(result.cryptoKey).toBe('EE11');
  });

  it('отправляет код в прокси с разделителем GS', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await checkMarking('0104660␟91EE11');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(PROXY);
    const sent = JSON.parse(String(init.body)) as { code: string; codeType: string };
    expect(sent.code).toBe('0104660\u001d91EE11');
    expect(sent.codeType).toBe('datamatrix');
  });

  it('приводит ручные записи разделителя к GS', () => {
    expect(normalizeCode('0104660␟91EE11')).toBe('0104660\u001d91EE11');
    expect(normalizeCode('0104660�91EE11')).toBe('0104660\u001d91EE11');
    expect(normalizeCode('010466091EE11')).toBe('010466091EE11');
  });

  it('ошибку прокси показывает как есть', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'запрос отклонён' }), { status: 403 })),
    );

    await expect(checkMarking('010466091EE11')).rejects.toThrow('запрос отклонён');
  });

  it('не-JSON от прокси — понятная ошибка', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502</html>', { status: 502 })));

    await expect(checkMarking('010466091EE11')).rejects.toThrow('не-JSON');
  });

  it('без адреса прокси проверка не настроена', async () => {
    vi.stubEnv('VITE_CHZ_PROXY_URL', '');
    expect(chzAvailable()).toBe(false);

    await expect(checkMarking('010466091EE11')).rejects.toThrow('не настроена');
  });
});
