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

/**
 * Карточка товара: БАДы и спортивное питание.
 *
 * Для этой группы «Честный знак» отдаёт отдельную карточку: что за товар, кто
 * его изготовил, какой бренд, на какой срок и в какой группе он числится.
 */
export interface BioCard {
  /** Название товара. */
  name?: string;
  /** Бренд. */
  brand?: string;
  /** Изготовитель. */
  producer?: string;
  /** ИНН изготовителя. */
  producerInn?: string;
  /** Форма выпуска: «Батончик по 30 г». */
  releaseForm?: string;
  /** Условия хранения. */
  storageConditions?: string;
  /** Срок годности, ISO-строка. */
  expirationDate?: string;
  /** Дата изготовления, ISO-строка. */
  producedDate?: string;
  /** Свидетельство о государственной регистрации. */
  certNumber?: string;
  /** Код ТНВЭД. */
  tnvd?: string;
  /** Товарная группа из национального каталога. */
  catalogCategory?: string;
  /** Состояние карточки в системе: RETIRED и другие. */
  status?: string;
  /** Причина вывода из оборота: RETAIL и другие. */
  withdrawReason?: string;
}

/** Точка продажи: где по этому коду товар продали. */
export interface SalePoint {
  /** Название точки. */
  storeName?: string;
  /** Юридическое лицо. */
  legalEntity?: string;
  /** Адрес точки. */
  address?: string;
  /** Дата чека, ISO-строка. */
  receiptDate?: string;
}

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
  /** Карточка товара: БАДы и спортивное питание. */
  bio?: BioCard;
  /** Точка продажи. */
  salePoint?: SalePoint;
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
  /** Примечание о структуре кода: у БАД она нестандартная, и это не ошибка. */
  note?: string;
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

/** Метка времени в ISO-формате: сервер присылает миллисекунды. */
function stamp(value: unknown): string | undefined {
  const ms = num(value);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

/**
 * Карточка товара БАД.
 *
 * Сервер отдаёт её отдельным объектом `bioData`; часть полей лежит в
 * `productProperty`, часть — в `codeData`. Пустые поля в карточку не идут:
 * в интерфейсе показывается только то, что сервер действительно знает.
 */
function parseBioCard(data: Record<string, unknown>): BioCard | undefined {
  const bio = data.bioData as Record<string, unknown> | undefined;
  if (!bio) return undefined;
  const props = (bio.productProperty ?? {}) as Record<string, unknown>;
  const cert = (bio.certDoc ?? {}) as Record<string, unknown>;
  const cisInfo = (bio.cisInfo ?? {}) as Record<string, unknown>;
  const catalog = Array.isArray(data.catalogData)
    ? (data.catalogData[0] as Record<string, unknown> | undefined)
    : undefined;
  const categories = Array.isArray(catalog?.categories)
    ? (catalog?.categories as Record<string, unknown>[])
    : [];
  const card: BioCard = {
    name: str(bio.name) ?? str(bio.productName),
    brand: str(bio.brand) ?? str(catalog?.brand_name),
    producer: str(bio.producerName) ?? str(bio.manufacturerName) ?? str(catalog?.producer_name),
    producerInn: str(bio.manufacturerInn) ?? str(catalog?.producer_inn),
    releaseForm: str(props.releaseForm),
    storageConditions: str(props.storageConditions),
    expirationDate: str(bio.expirationDate),
    producedDate: stamp(bio.producedDate),
    certNumber: str(cert.number),
    tnvd: str(bio.tnvd),
    status: str(bio.status),
    withdrawReason: str(cisInfo.withdrawReason),
  };
  // Товарная группа из национального каталога: она длиннее и понятнее, чем
  // код ТНВЭД.
  const category = categories.find((item) => str(item.cat_name));
  if (category) card.catalogCategory = str(category.cat_name);
  return card;
}

/** Точка продажи: где по коду товар продали. */
function parseSalePoint(data: Record<string, unknown>): SalePoint | undefined {
  const sale = data.salePointData as Record<string, unknown> | undefined;
  if (!sale) return undefined;
  const point: SalePoint = {
    storeName: str(sale.storeName),
    legalEntity: str(sale.legalEntity),
    address: str(sale.address),
  };
  const bio = data.bioData as Record<string, unknown> | undefined;
  const cisInfo = (bio?.cisInfo ?? {}) as Record<string, unknown>;
  point.receiptDate = stamp(cisInfo.receiptDate);
  return point;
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
    bio: parseBioCard(data),
    salePoint: parseSalePoint(data),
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
  // Структура кода у БАД нестандартная: подпись короткая (93) вместо полной
  // (91)/(92). Это не ошибка чтения, и говорить о ней надо прямо.
  const note =
    result.warning === 'wrong_structure'
      ? 'Структура кода нестандартная: у БАД подпись короткая (93) вместо полной (92) — так «Честный знак» маркирует эту группу.'
      : undefined;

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
        note,
      };
    }
    return {
      tone: 'warn',
      title: 'Код не найден',
      lead: 'Система маркировки не нашла этот код.',
      advice: 'проверьте, что код считан целиком: в «Честном знаке» код ищут по полному содержимому.',
      detail,
      note,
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
      note,
    };
  }

  // Код продан с чеком: товар уже у покупателя, повторное использование кода
  // невозможно. Так отвечает сервер по БАД, у которых подпись короткая.
  if (status === 'item_sold_receipt') {
    const retired = result.outerStatus === 'RETIRED';
    return {
      tone: 'ok',
      title: retired ? 'Код подлинный, продан и выведен из оборота' : 'Код подлинный, продан с чеком',
      lead: retired
        ? 'Код есть в «Честном знаке», криптоподпись верна. Товар продан с чеком и выведен из оборота.'
        : 'Код есть в «Честном знаке», криптоподпись верна. Товар уже продан — чек выбит.',
      advice: retired
        ? 'по этому коду товар уже продан и снят с оборота: повторно его продать нельзя.'
        : 'если товар у вас, а чек не выдавали — обратитесь в магазин: код уже использован.',
      detail,
      note,
    };
  }

  // Код подлинный, но есть ошибка ОФД.
  if (result.outerStatus === 'ofd_retail_error') {
    return {
      tone: 'warn',
      title: 'Ошибка ОФД',
      lead: 'Код подлинный, но при обращении к ОФД произошла ошибка — оборот по коду сейчас не проходит.',
      advice: 'дождитесь, пока оператор ОФД обработает код, или обратитесь в поддержку МДЛП.',
      detail,
      note,
    };
  }

  // Код подлинный, но выведен из оборота: товар уже продан или снят.
  if (result.outerStatus === 'RETIRED') {
    return {
      tone: 'warn',
      title: 'Код подлинный, выведен из оборота',
      lead: 'Код есть в «Честном знаке», криптоподпись верна, но код выведен из оборота.',
      advice: 'товар по этому коду уже снят с оборота — продавать его второй раз нельзя.',
      detail,
      note,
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
      detail,
      note,
    };
  }

  if (status === 'ok' && result.checkResult) {
    return {
      tone: 'ok',
      title: 'Код подлинный, в обороте',
      lead: 'Код есть в «Честном знаке», криптоподпись верна, код в обороте.',
      advice:
        'статус и путь кода лекарства смотрите в личном кабинете МДЛП: лекарства маркируют там.',
      detail,
      note,
    };
  }

  if (status === 'ok') {
    return {
      tone: 'info',
      title: 'Код подлинный',
      lead: 'Код есть в «Честном знаке», криптоподпись верна. Статуса оборота в ответе нет.',
      advice: 'статус и путь кода лекарства смотрите в личном кабинете МДЛП: лекарства маркируют там.',
      detail,
      note,
    };
  }

  return {
    tone: 'info',
    title: 'Статус неизвестен',
    lead: 'Система маркировки ответила неожиданным статусом.',
    advice: 'повторите проверку позже или сверьте код с этикеткой.',
    detail,
    note,
  };
}
