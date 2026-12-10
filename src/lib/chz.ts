/**
 * Проверка кода маркировки через сервис проверки публичного API «Честного знака».
 *
 * Адрес сервиса приходит из сборки: VITE_CHZ_PROXY_URL (секрет GitHub Actions).
 * В коде приложения адрес не хранится.
 *
 * Ответ «Честного знака» описывает три независимые вещи, и их нельзя смешивать:
 *   - статус проверки: status / statusV2 / warning / codeFounded / checkResult;
 *   - состояние оборота: outerStatus (и такой же drugsData.status);
 *   - найден / известен / заблокирован: codeResolveData.found / known / isBlocked.
 * Вердикт собирает их вместе — см. chzVerdict().
 */

/** Разделитель групп GS — ASCII 029 (0x1D). */
const GS = '\u001d';

/** Разделители, которыми его записывают вручную: «␟» и испорченный байт. */
const GS_ALIASES = /[\u241F\uFFFD]/g;

/** Сколько миллисекунд в сутках. */
const DAY_MS = 86_400_000;

/** Что вернул «Честный знак». */
export interface ChzResult {
  /** Код найден в системе маркировки. */
  codeFounded: boolean;
  /** Проверка прошла успешно: код валиден и известен. */
  checkResult: boolean;
  /** Статус проверки: ok / wrong / not_found_dm. */
  status: string;
  /** Статус, обогащённый серверной логикой; в реальных ответах совпадает со status. */
  statusV2?: string;
  /** Состояние оборота: in_circulation / ofd_retail_error. */
  outerStatus?: string;
  /** Предупреждение: ok / not_verified / not_found. */
  warning?: string;
  /** Криптоподпись верна. */
  verified?: boolean;
  /** Код найден в базе маркировки. */
  found?: boolean;
  /** Код известен, то есть находится в обороте. */
  known?: boolean;
  /** Код заблокирован. */
  isBlocked?: boolean;
  /** Код синтаксически корректен. */
  valid?: boolean;
  /** Код соответствует GS1 (AISTR). */
  gsOne?: boolean;
  productName?: string;
  producerName?: string;
  /** Товарная группа кодом: drugs, tobacco, milk… */
  category?: string;
  /** Товарная группа по-русски: «Лекарства». Присылает сервис проверки. */
  categoryName?: string;
  /** Полное название группы: «Пиво и слабоалкогольные напитки». */
  categoryFullName?: string;
  batch?: string;
  /** Срок годности в формате ISO-строки; сервер считает полночь по МСК. */
  expDate?: string;
  /** Остаток до срока годности в миллисекундах — не timestamp. */
  expiration?: number;
  /** Момент проверки, Unix-время в миллисекундах. */
  checkDate?: number;
  gtin?: string;
  serial?: string;
  /** AI(91) — ключ подписи. */
  cryptoKey?: string;
  /** AI(92) — сама подпись. */
  signature?: string;
  /** Сообщение «Честного знака», если код не разобрался. */
  message?: string;
  /** Изготовитель из карточки лекарства. */
  manufacturer?: string;
  /** Страна изготовителя. */
  manufacturerCountry?: string;
  /** Форма выпуска и дозировка. */
  form?: string;
  /** Регистрационное удостоверение. */
  regNumber?: string;
  /** Фармакотерапевтическая группа. */
  ftg?: string;
  /** ATC-коды с наименованиями: «A05AX — желчегонное». */
  atc?: string[];
}

/** Итог проверки: что показать и каким тоном. */
export interface ChzVerdict {
  /** Тон сообщения: ok / warn / danger / info. */
  tone: 'ok' | 'warn' | 'danger' | 'info';
  /** Заголовок статуса. */
  title: string;
  /** Пояснение в одну строку — всегда по-русски. */
  lead: string;
  /** Что делать пользователю. */
  advice: string;
  /** Ответ сервиса дословно: сервер пишет по-английски, поэтому это отдельная строка. */
  detail?: string;
}

/** Адрес сервиса проверки из сборки. */
export function chzProxyUrl(): string {
  return (import.meta.env.VITE_CHZ_PROXY_URL ?? '').trim();
}

/** Настроена ли проверка в этой сборке. */
export function chzAvailable(): boolean {
  return chzProxyUrl().length > 0;
}

/** Приводит код к виду, который понимает «Честный знак»: разделитель GS — байт 0x1D. */
export function normalizeCode(code: string): string {
  return code.replace(GS_ALIASES, GS);
}

/** Строковое поле ответа: пустая строка и undefined — это отсутствие. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Числовое поле ответа. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Проверяет код маркировки. Бросает Error с понятным текстом. */
export async function checkMarking(code: string, codeType = 'datamatrix'): Promise<ChzResult> {
  const url = chzProxyUrl();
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
  if (!resp.ok) {
    throw new Error(`Сервис проверки ответил ошибкой (HTTP ${resp.status}).`);
  }

  return parseChzResponse(data);
}

/** Разбирает ответ «Честного знака» в понятные поля. */
export function parseChzResponse(data: Record<string, unknown>): ChzResult {
  const resolve = (data.codeResolveData ?? {}) as Record<string, unknown>;
  const ais = (resolve.ais ?? {}) as Record<string, unknown>;
  const drugs = (data.drugsData ?? {}) as Record<string, unknown>;
  const foiv = (drugs.foiv ?? {}) as Record<string, unknown>;
  const ath = Array.isArray(drugs.ath) ? (drugs.ath as Record<string, unknown>[]) : [];

  const formParts = [str(foiv.prodFormNormName), str(foiv.prodDNormName)].filter(
    (part): part is string => !!part,
  );

  const category = str(data.category) ?? str(resolve.codeCategory);

  return {
    codeFounded: data.codeFounded === true,
    checkResult: data.checkResult === true,
    status: str(data.status) ?? 'unknown',
    statusV2: str(data.statusV2),
    outerStatus: str(data.outerStatus) ?? str(drugs.status),
    warning: str(data.warning),
    verified: typeof resolve.verified === 'boolean' ? resolve.verified : undefined,
    found: typeof resolve.found === 'boolean' ? resolve.found : undefined,
    known: typeof resolve.known === 'boolean' ? resolve.known : undefined,
    isBlocked: typeof resolve.isBlocked === 'boolean' ? resolve.isBlocked : undefined,
    valid: typeof resolve.valid === 'boolean' ? resolve.valid : undefined,
    gsOne: typeof resolve.gsOne === 'boolean' ? resolve.gsOne : undefined,
    productName: str(data.productName) ?? str(drugs.prodDescLabel),
    producerName: str(data.producerName) ?? str(drugs.packingName),
    category,
    categoryName: str(data.categoryName) ?? str(data.categoryTitle),
    categoryFullName: str(data.categoryFullName),
    batch: str(data.batch) ?? str(drugs.batch),
    expDate: str(data.expDate) ?? str(drugs.expirationDate),
    expiration: num(data.expiration) ?? num(drugs.expiration),
    checkDate: num(data.checkDate),
    gtin: str(ais.gtin) ?? str(resolve.gtin),
    serial: str(ais.serial) ?? str(resolve.cis),
    cryptoKey: str(ais.cryptoKey),
    signature: str(ais.imitoEnd92),
    message: str(resolve.message),
    manufacturer: str(foiv.glfName),
    manufacturerCountry: str(foiv.glfCountry),
    form: formParts.length ? formParts.join(', ') : undefined,
    regNumber: str(foiv.regNumber),
    ftg: str(drugs.ftg),
    atc: ath
      .map((item) => {
        const code = str(item.code);
        const name = str(item.name);
        if (!code && !name) return null;
        return code && name ? `${code} — ${name}` : (code ?? name)!;
      })
      .filter((item): item is string => !!item),
  };
}

/**
 * Сколько миллисекунд осталось до срока годности.
 *
 * Сервер отдаёт остаток на момент своего ответа, поэтому для точного
 * «на сколько просрочено» его надо пересчитать на текущий момент.
 */
export function expirationLeftMs(result: ChzResult, now = Date.now()): number | null {
  if (result.expiration === undefined) return null;
  const elapsed = result.checkDate ? Math.max(0, now - result.checkDate) : 0;
  return result.expiration - elapsed;
}

/** Сколько суток осталось до срока годности. */
export function expirationDays(result: ChzResult, now = Date.now()): number | null {
  const left = expirationLeftMs(result, now);
  if (left === null) return null;
  return Math.floor(left / DAY_MS);
}

/** Ответ сервера дословно, но не длиннее 300 символов. */
function serverDetail(result: ChzResult): string | undefined {
  const message = result.message?.trim();
  if (!message) return undefined;
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

/**
 * Вердикт по ответу «Честного знака».
 *
 * Порядок проверок важен: сначала «код вообще не найден», потом подпись,
 * потом состояние оборота, и только потом «подлинный».
 *
 * Тексты lead и advice — свои, по-русски; дословный ответ сервера (он
 * английский) уходит в отдельную строку detail.
 */
export function chzVerdict(result: ChzResult): ChzVerdict {
  const status = result.statusV2 || result.status;
  const detail = serverDetail(result);

  // Кода нет в системе: либо мусорный серийник, либо код не разобран.
  if (!result.codeFounded || status === 'not_found_dm' || status === 'not_found') {
    const broken = /exception|не разобр/i.test(result.message ?? '');
    if (broken) {
      return {
        tone: 'danger',
        title: 'Код не разобран',
        lead: 'Система маркировки не смогла разобрать код: содержимое повреждено или собрано неверно.',
        advice: 'такой код проверку не проходит — пересчитайте содержимое и попробуйте снова.',
        detail,
      };
    }
    return {
      tone: 'warn',
      title: 'Код не найден',
      lead: 'Система маркировки не нашла этот код.',
      advice: 'проверьте, что код считан целиком: в «Честном знаке» код ищут по полному содержимому.',
      detail,
    };
  }

  // Подпись не сходится: код есть, но криптоподпись неверна.
  if (result.warning === 'not_verified' || result.verified === false) {
    return {
      tone: 'danger',
      title: 'Подпись не сходится',
      lead:
        'Код в системе есть, но криптографическая подпись не подтвердилась: содержимое изменено или собрано неверно.',
      advice: 'сверьте содержимое с этикеткой: подпись (92) не подтверждается — код подделан или собран неверно.',
      detail,
    };
  }

  // Код подлинный, но есть ошибка ОФД.
  if (result.outerStatus === 'ofd_retail_error') {
    return {
      tone: 'warn',
      title: 'Ошибка ОФД',
      lead: 'Код подлинный, но при обращении к ОФД произошла ошибка — оборот по коду сейчас не проходит.',
      advice: 'дождитесь, пока оператор ОФД обработает код, или обратитесь в поддержку МДЛП.',
    };
  }

  // Срок годности истёк.
  const days = expirationDays(result);
  if (days !== null && days < 0) {
    return {
      tone: 'danger',
      title: 'Срок годности истёк',
      lead: 'Код подлинный, но срок годности товара истёк.',
      advice: 'товар с истёкшим сроком годности в оборот не выпускается.',
    };
  }

  if (status === 'ok' && result.checkResult) {
    return {
      tone: 'ok',
      title: 'Код подлинный, в обороте',
      lead: 'Код есть в «Честном знаке», криптоподпись верна, код в обороте.',
      advice:
        'статус и путь кода лекарства смотрите в личном кабинете МДЛП: лекарства маркируют там.',
    };
  }

  if (status === 'ok') {
    return {
      tone: 'info',
      title: 'Код подлинный',
      lead: 'Код есть в «Честном знаке», криптоподпись верна. Статуса оборота в ответе нет.',
      advice: 'статус и путь кода лекарства смотрите в личном кабинете МДЛП: лекарства маркируют там.',
    };
  }

  return {
    tone: 'info',
    title: 'Статус неизвестен',
    lead: 'Система маркировки ответила неожиданным статусом.',
    advice: 'повторите проверку позже или сверьте код с этикеткой.',
  };
}
