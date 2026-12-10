import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveryHints, SymbolCorners } from '../lib/dmRecover';
import { adaptFrame } from '../lib/dmFrame';
import { detectionStatus } from '../lib/detectStatus';
import type { OcrResult } from '../lib/ocr';
import { orientCorners } from '../lib/dmPrefix';
import { estimateSharpness } from '../lib/preprocess';
import { isGs1, scannerWasmUrl, type RecoveredResult } from '../lib/scan';
import { useCameraScanner, type CameraScanner } from '../hooks/useCameraScanner';
import { useDeepSearch } from '../hooks/useDeepSearch';
import { usePairSearch } from '../hooks/usePairSearch';
import { useRecover } from '../hooks/useRecover';
import { useRepair } from '../hooks/useRepair';
import { scaleCorners } from '../lib/dmPairFrames';
import type { ModuleRef } from '../lib/dmRepair';
import BusyButton from './BusyButton';
import OcrPanel from './OcrPanel';
import PairRecovery from './PairRecovery';
import SymbolCornersPicker from './SymbolCornersPicker';
import SymbolReference from './SymbolReference';
import SymbolRepairPicker from './SymbolRepairPicker';
import type { ReadResult } from 'zxing-wasm/reader';

/**
 * Типовые размеры символа Data Matrix: квадратные, от 10 до 48 модулей.
 *
 * Размер подтверждается читаемостью кода, а не структурной оценкой: на
 * размытом снимке структура врёт и лучше всего «совпадает» неверный размер.
 */
const SYMBOL_SIZES = [36, 32, 26, 22, 16, 40, 44, 48];

/**
 * Ключ углов и размера символа.
 *
 * Отметки починки относятся к конкретной сетке модулей: сменились углы или
 * размер — отметки больше не про те модули, и их нужно сбросить.
 */
function cornersKey(corners: SymbolCorners, size: number): string {
  return (
    `${corners.topLeft.x},${corners.topLeft.y},${corners.topRight.x},${corners.topRight.y},` +
    `${corners.bottomRight.x},${corners.bottomRight.y},` +
    `${corners.bottomLeft.x},${corners.bottomLeft.y},${size}`
  );
}

/**
 * Рабочий кадр по указанному положению символа.
 *
 * Снимок — это вся этикетка, а код занимает на ней малую часть: на таком
 * масштабе сетка ложится неточно и модули читаются с ошибкой. Поэтому символ
 * выпрямляется по перспективе и увеличивается, а дальше приложение работает
 * уже с ним: модуль крупный, сетка встаёт ровно.
 */
function workingFrame(
  frame: ImageData,
  corners: SymbolCorners,
  size: number,
): { frame: ImageData; corners: SymbolCorners; modulePx: number } {
  const adapted = adaptFrame(
    { data: frame.data, width: frame.width, height: frame.height },
    corners,
    size,
  );
  return {
    frame: new ImageData(adapted.frame.data, adapted.frame.width, adapted.frame.height),
    corners: adapted.corners,
    modulePx: adapted.modulePx,
  };
}

export interface ScannedCode {
  text: string;
  symbologyIdentifier: string | null;
  contentType: string | null;
  source: 'camera' | 'file' | 'manual';
  /** Код восстановлен исправлением ошибок, а не прочитан как есть. */
  recovered?: boolean;
  /** Как восстановлено: по стёртым словам, по подсказкам, мягким чтением или по двум кадрам. */
  recovery?: 'erasures' | 'hints' | 'structure' | 'soft' | 'pair';
  /** Подтверждено ли введённым GTIN. */
  gtinConfirmed?: boolean;
}

interface ScannerTabProps {
  onCode: (code: ScannedCode) => void;
}

/**
 * Состояния сканирования.
 *
 * Раньше здесь была лестница из пяти шагов, и человек видел «Шаг 3 из 5» —
 * хотя переходы между шагами происходили автоматически и прыгали: то сразу
 * на углы, то сразу на починку. Счётчик шагов показывал положение в лестнице,
 * а не то, что происходит с его кодом.
 *
 * Теперь состояние называет происходящее: код читается, нужен GTIN, нужен
 * угол символа. Переходы остались теми же, но человек видит, что делает
 * приложение и что нужно от него.
 */
type Stage = 'empty' | 'reading' | 'needHints' | 'searching' | 'needCorners' | 'repairing';

/** Что показывает строка состояния: заголовок и тон плашки. */
const STAGE_STATUS: Record<Stage, { title: string; tone: 'info' | 'warn' }> = {
  empty: { title: 'Ждём кадр', tone: 'info' },
  reading: { title: 'Читаем код…', tone: 'info' },
  needHints: { title: 'Нужен GTIN и серийный номер', tone: 'warn' },
  searching: { title: 'Ищем код…', tone: 'info' },
  needCorners: { title: 'Нужны углы символа', tone: 'warn' },
  repairing: { title: 'Починка символа', tone: 'warn' },
};

function toCode(result: ReadResult, source: ScannedCode['source']): ScannedCode {
  return {
    text: result.text,
    symbologyIdentifier: result.symbologyIdentifier ?? null,
    contentType: result.contentType ?? null,
    source,
  };
}

/**
 * Понятное объяснение ошибки чтения файла.
 *
 * Браузер на битый файл отвечает служебным текстом на английском («The source
 * image could not be decoded»), и человек не понимает, что с ним не так.
 * Здесь причина называется своими словами.
 */
function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/could not be decoded|decode/i.test(message)) {
    return 'файл не читается как картинка — возможно, он повреждён или это не изображение.';
  }
  if (/memory|allocation/i.test(message)) {
    return 'файл слишком большой — попробуйте снимок поменьше.';
  }
  return message || 'неизвестная ошибка';
}

/**
 * Предупреждение о серийном номере.
 *
 * Совпадение по похожим символам («l» вместо «1») — это не то же самое, что
 * точное совпадение: в коде мог остаться ошибочный символ, и такой код стоит
 * сверить с этикеткой.
 */
function snNote(confirmed: { sn: boolean; snExact?: boolean }): string {
  if (!confirmed.sn || confirmed.snExact !== false) return '';
  return ' Серийный номер совпал с указанным только по похожим символам — сверьте с этикеткой.';
}

function toRecoveredCode(result: RecoveredResult, source: ScannedCode['source']): ScannedCode {  return {
    text: result.text,
    symbologyIdentifier: result.gs1 ? ']d2' : null,
    contentType: null,
    source,
    recovered: true,
    recovery: result.mode === 'decoded' ? 'erasures' : result.mode,
    gtinConfirmed: result.confirmed.gtin,
  };
}

export default function ScannerTab({ onCode }: ScannerTabProps) {
  const [gtin, setGtin] = useState('');
  const [sn, setSn] = useState('');
  const [stage, setStage] = useState<Stage>('empty');
  /** Открыта ли панель распознавания текста с этикетки. */
  const [ocrOpen, setOcrOpen] = useState(false);
  /** Идёт ли чтение фото. */
  const [reading, setReading] = useState(false);
  /** Идёт ли восстановление кода. */
  const [recovering, setRecovering] = useState(false);
  /** Идёт ли полный прогон по указанным углам. */
  const [fullRun, setFullRun] = useState(false);
  /** Что сейчас делает полный прогон: видно, какая стадия идёт. */
  const [runStage, setRunStage] = useState<string | null>(null);
  /** Идёт ли подготовка починки: поиск символа и его размера. */
  const [preparing, setPreparing] = useState(false);
  const [photoNote, setPhotoNote] = useState<{ text: string; kind: 'warn' | 'danger' } | null>(
    null,
  );
  const [sharpness, setSharpness] = useState<number | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [recoveryNote, setRecoveryNote] = useState<string | null>(null);
  /** Текущий рабочий кадр: его сканер обрабатывает прямо сейчас. */
  const [preview, setPreview] = useState<ImageData | null>(null);
  const [previewName, setPreviewName] = useState('');
  /** Кадр, снятый с камеры: по нему восстанавливаем по подсказкам. */
  const [cameraFrame, setCameraFrame] = useState<ImageData | null>(null);
  /** Второй кадр — реставрация размытого снимка. */
  const [pairFrame, setPairFrame] = useState<ImageData | null>(null);
  const [pairName, setPairName] = useState('');
  /** Углы символа, указанные пользователем: на первом кадре и на втором. */
  const [manualFirst, setManualFirst] = useState<SymbolCorners | null>(null);
  const [manualSecond, setManualSecond] = useState<SymbolCorners | null>(null);
  /** На каком кадре идёт разметка сейчас: реставрация показывается по кнопке. */
  const [pickerTarget, setPickerTarget] = useState<'second' | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pairFileRef = useRef<HTMLInputElement>(null);
  /**
   * Отдельный кадр для распознавания текста. Он не участвует в поиске кода:
   * нужен, чтобы прочитать GTIN и SN крупным планом, когда рабочий кадр для
   * этого не годится.
   */
  const [ocrFrame, setOcrFrame] = useState<ImageData | null>(null);
  const [ocrFrameName, setOcrFrameName] = useState('');
  const ocrFileRef = useRef<HTMLInputElement>(null);
  const lastPhotoRef = useRef<ImageData | null>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const pairPreviewRef = useRef<HTMLCanvasElement>(null);
  const scannerRef = useRef<CameraScanner | null>(null);
  /** Переход к шагу подсказок делается один раз за попытку. */
  const needsHintsRef = useRef(false);
  /**
   * Разобран ли уже итог глубокого поиска.
   *
   * Поиск завершается один раз, и его итог нужно разобрать один раз: иначе
   * переход «поиск не нашёл → укажите углы» сработает повторно, когда человек
   * вернётся к шагу с углами, и перепрыгнет сразу к починке.
   */
  const deepHandledRef = useRef(false);
  /** Углы, по которым шёл последний глубокий поиск: null — поиск шёл по детектору. */
  const deepCornersRef = useRef<SymbolCorners | null>(null);
  /** Открывалась ли починка для текущего шага: в StrictMode эффекты выполняются дважды. */
  const repairOpenedRef = useRef(false);

  /** Восстановление по двум кадрам: перебор контрольных слов, с прогрессом. */
  const pair = usePairSearch();

  /** Рисуем второй кадр, чтобы было видно, что приложение возьмёт в пару. */
  useEffect(() => {
    const canvas = pairPreviewRef.current;
    if (!canvas || !pairFrame) return;
    canvas.width = pairFrame.width;
    canvas.height = pairFrame.height;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.putImageData(pairFrame, 0, 0);
  }, [pairFrame]);

  /** Рисуем текущий кадр, чтобы было видно, с чем работает сканер. */
  useEffect(() => {
    const canvas = previewRef.current;
    if (!canvas || !preview) return;
    canvas.width = preview.width;
    canvas.height = preview.height;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.putImageData(preview, 0, 0);
  }, [preview]);

  /** Подсказки, введённые пользователем: помогают исправить ошибки. */
  const hints = useCallback((): RecoveryHints => {
    const out: RecoveryHints = {};
    const cleanGtin = gtin.replace(/\D/g, '');
    if (cleanGtin.length >= 8) out.gtin = cleanGtin;
    if (sn.trim().length >= 2) out.sn = sn.trim();
    return out;
  }, [gtin, sn]);

  /**
   * Значение из распознавания попадает в поле.
   *
   * Человек нажал кнопку — значит, доверяет. Подставляем как есть: если символ
   * распознан неверно, человек поправит поле вручную, у него перед глазами
   * снимок с рамками вокруг найденных строк.
   */
  const pickOcr = useCallback((kind: 'gtin' | 'sn', value: string) => {
    if (kind === 'gtin') setGtin(value);
    else setSn(value);
    setRecoveryNote('Значение подставлено из распознавания. Сверьте его с этикеткой.');
  }, []);

  /**
   * Распознавание закончилось: пустые поля заполняются найденным.
   *
   * Заполняются только пустые: введённое руками значение человек знает лучше
   * машины, и молча перебивать его нельзя.
   */
  const onOcrResult = useCallback(
    (result: OcrResult) => {
      const found = result.analysis.gtin;
      const serial = result.analysis.sn;
      if (found && !gtin.trim()) setGtin(found.value);
      if (serial && !sn.trim()) setSn(serial.value);
      const notes: string[] = [];
      if (found || serial) {
        notes.push(
          'Распознано с этикетки. Сверьте значения с этикеткой и поправьте, если нужно: ' +
            'распознавание ошибается в похожих символах — «l» вместо «1», «O» вместо «0».',
        );
      }
      // Расхождение штрихкода и текста — об этом нужно сказать сразу.
      for (const warning of found?.warnings ?? []) notes.push(warning);
      if (notes.length) setRecoveryNote(notes.join(' '));
    },
    [gtin, sn],
  );

  const handleDetected = (result: ReadResult) => {
    onCode(toCode(result, 'camera'));
  };

  /**
   * Камера нашла символ, но прочитать не смогла: переходим к вводу GTIN и SN.
   *
   * Кадр снимается до остановки камеры — по нему потом восстанавливаем код.
   */
  const handleNeedsHints = useCallback((text: string) => {
    if (needsHintsRef.current) return;
    needsHintsRef.current = true;
    const frame = scannerRef.current?.capture() ?? null;
    if (frame) {
      setCameraFrame(frame);
      setPreview(frame);
      setPreviewName('кадр с камеры');
    }
    scannerRef.current?.stop();
    setPhotoNote({
      text:
        `${text} Введите GTIN и серийный номер с этикетки — по ним код восстанавливается ` +
        'точно, вместе с криптографической подписью.',
      kind: 'warn',
    });
    setStage('needHints');
  }, []);

  const scanner = useCameraScanner(handleDetected, setHint, {
    getHints: hints,
    onNeedsHints: handleNeedsHints,
  });
  scannerRef.current = scanner;

  /** Глубокий поиск: перебор сеток в отдельном потоке, с прогрессом. */
  const deep = useDeepSearch();
  /** Починка символа: отметка повреждённых мест, счёт в отдельном потоке. */
  const repair = useRepair();
  /**
   * Восстановление: чтение кадра, восстановление по подсказкам и по указанным
   * углам — в отдельном потоке, главный поток не замирает.
   */
  const recover = useRecover();
  /**
   * Идёт ли хоть одна тяжёлая работа.
   *
   * Пока она идёт, кнопки заблокированы: иначе можно запустить вторую копию
   * той же работы и получить вдвое больше нагрузки.
   */
  const busy =
    reading ||
    recovering ||
    fullRun ||
    preparing ||
    deep.state.running ||
    pair.state.running ||
    repair.state.running ||
    recover.state.running;
  /** Открыта ли разметка повреждённых мест. */
  const [repairTarget, setRepairTarget] = useState<{
    corners: SymbolCorners;
    size: number;
    /** Рабочий кадр: символ выпрямлен и увеличен. */
    frame: ImageData;
    /** Сколько пикселей на модуль в рабочем кадре. */
    modulePx: number;
    /** Углы символа на исходном снимке — по ним кадр собирается заново. */
    source: SymbolCorners;
  } | null>(null);
  /**
   * Отмеченные при починке модули.
   *
   * Починка часто не сходится с первого раза, и размечать заново не нужно:
   * отметки живут здесь, а не внутри разметчика, и переживают её перезапуск.
   */
  const [repairMarks, setRepairMarks] = useState<ModuleRef[]>([]);
  /** Углы и размер, к которым относятся отметки: сменились — отметки сброшены. */
  const repairKeyRef = useRef('');

  // Найденный глубоким поиском код показываем как обычное восстановление.
  useEffect(() => {
    const found = deep.state.code;
    if (!found) return;
    onCode(
      toRecoveredCode(
        {
          text: found.text,
          gs1: found.gs1,
          mode: found.mode,
          errors: found.errors,
          size: found.size,
          confirmed: found.confirmed,
        },
        lastPhotoRef.current ? 'file' : 'camera',
      ),
    );
  }, [deep.state.code]);

  // Код, восстановленный по двум кадрам, показываем как обычное восстановление.
  useEffect(() => {
    const found = pair.state.code;
    if (!found) return;
    onCode(
      toRecoveredCode(
        {
          text: found.text,
          gs1: found.gs1,
          mode: found.mode,
          errors: found.errors,
          size: found.size,
          confirmed: found.confirmed,
        },
        'file',
      ),
    );
  }, [pair.state.code]);

  // Код, восстановленный починкой, показываем как обычное восстановление.
  useEffect(() => {
    const found = repair.state.code;
    if (!found) return;
    setRepairTarget(null);
    onCode(
      toRecoveredCode(
        {
          text: found.text,
          gs1: found.gs1,
          mode: found.mode,
          errors: found.errors,
          size: found.size,
          confirmed: found.confirmed,
        },
        lastPhotoRef.current ? 'file' : 'camera',
      ),
    );
    setRecoveryNote(
      `Код восстановлен починкой: исправлено ${found.errors} слов` +
        (found.confirmed.gtin ? ', GTIN подтверждён.' : '.'),
    );
  }, [repair.state.code]);

  // Не сошлось — объясняем, что делать дальше.
  useEffect(() => {
    if (repair.state.running) return;
    const problems = repair.state.problems;
    if (!problems.length) return;
    setRecoveryNote(`Починка не сошлась: ${problems[0]}`);
  }, [repair.state.problems, repair.state.running]);

  /**
   * Глубокий поиск закончился ничем — ведём дальше по лестнице.
   *
   * Поиск по детектору ничего не нашёл: место символа на снимке приложение
   * определить не смогло, и дальше идти может только человек — он указывает
   * углы. Если и по указанным углам ничего не вышло, остаётся ручная починка.
   */
  useEffect(() => {
    if (deep.state.running || deepHandledRef.current) return;
    if (deep.state.code) return;
    if (!deep.state.problems.length && !deep.state.cancelled) return;
    deepHandledRef.current = true;
    if (deepCornersRef.current) {
      setStage('repairing');
      setRecoveryNote(
        'По указанным углам код не восстановился. Остаётся ручная починка: ' +
          'отметьте на снимке испорченные модули, а рядом откроется референс.',
      );
      return;
    }
    setStage('needCorners');
    setRecoveryNote(
      'Глубокий поиск ничего не нашёл. Укажите углы символа вручную — приложение ' +
        'прогонит по ним скан, восстановление по GTIN и SN и глубокий поиск заново.',
    );
  }, [deep.state.cancelled, deep.state.code, deep.state.problems, deep.state.running]);

  /** Камера в браузере доступна только в защищённом контексте (https или localhost). */
  const cameraAvailable = window.isSecureContext;

  const startCamera = () => {
    if (!cameraAvailable) {
      setPhotoNote({
        text:
          'Камера требует защищённого соединения (https). Откройте сайт по https-адресу ' +
          '(например, dm.forquest.ru) или загрузите фото кода.',
        kind: 'danger',
      });
      return;
    }
    void scanner.start();
  };

  /**
   * Отдельный кадр для распознавания текста.
   *
   * Он не участвует в поиске кода: нужен, чтобы прочитать GTIN и SN крупным
   * планом, когда рабочий кадр для этого не годится (например, надписи на
   * этикетке мелкие или сняты сбоку).
   */
  const handleOcrFile = async (file: File) => {
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('2D-контекст недоступен');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      bitmap.close?.();
      setOcrFrame(imageData);
      setOcrFrameName(file.name);
      setRecoveryNote('Отдельный кадр для распознавания загружен. Нажмите «Распознать текст».');
    } catch (error) {
      setRecoveryNote(`Не удалось прочитать файл: ${readableError(error)}`);
    }
  };

  /** Чтение кадра как есть. Не прочиталось — идём к вводу GTIN и SN. */
  const handleFile = async (file: File) => {
    setReading(true);
    setPhotoNote(null);
    setRecoveryNote(null);
    setStage('reading');
    needsHintsRef.current = false;
    // Камера больше не нужна: она только мешает, держать её включённой нельзя.
    scannerRef.current?.stop();
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('2D-контекст недоступен');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      bitmap.close?.();

      setSharpness(estimateSharpness(imageData));
      lastPhotoRef.current = imageData;
      setPreview(imageData);
      setPreviewName(file.name);

      // Чтение идёт в отдельном потоке: исходный кадр, улучшенные варианты
      // и разные бинаризаторы — это тяжело, интерфейс не должен замирать.
      const answer = await recover.run({
        kind: 'read',
        data: imageData.data.slice().buffer,
        width: imageData.width,
        height: imageData.height,
        wasmUrl: scannerWasmUrl(),
      });
      const found = answer && answer.kind === 'read' ? answer.found : null;
      if (found) {
        onCode({
          text: found.text,
          symbologyIdentifier: found.symbologyIdentifier,
          contentType: found.contentType,
          source: 'file',
        });
        // Код прочитан, но без режима GS1 (]d2): zxing-cpp не умеет ставить
        // FNC1 в первую позицию, поэтому читает его обычным текстом. Для
        // «Честного знака» такой код не подходит, а с GTIN и SN из этикетки
        // приложение восстанавливает настоящий код — с подписью. Значит,
        // переходим к вводу подсказок сами, без лишнего клика.
        if (!isGs1(found)) {
          setPhotoNote({
            text:
              'Код прочитан, но как обычный текст — без режима GS1 (метка FNC1). ' +
              'Введите GTIN и серийный номер с этикетки: по ним код восстанавливается ' +
              'в настоящем виде, вместе с криптографической подписью.',
            kind: 'warn',
          });
          setStage('needHints');
        }
        return;
      }

      // Не прочиталось: показываем, что делать дальше. Символ на кадре может
      // быть — тогда это предупреждение («код найден, но не читается»), а не
      // ошибка «кода нет»: их различать нужно, чтобы не спутать.
      const failure = answer && answer.kind === 'read' ? answer.failure : null;
      const symbol = answer && answer.kind === 'read' ? answer.symbol : null;
      const status = detectionStatus({ errors: null, decodeError: failure, symbol });
      setPhotoNote({
        text: `${status.title} ${status.advice}`,
        kind: status.tone === 'danger' ? 'danger' : 'warn',
      });
      setStage('needHints');
    } catch (e) {
      setPhotoNote({
        text: `Не удалось обработать фото: ${readableError(e)}`,
        kind: 'danger',
      });
      setStage('needHints');
    } finally {
      setReading(false);
    }
  };

  /** Восстановление по введённым GTIN и SN: известная часть кода подставляется. */
  const runRecovery = async () => {
    const fromPhoto = lastPhotoRef.current;
    const frame = fromPhoto ?? cameraFrame ?? scanner.capture();
    if (!frame) {
      setRecoveryNote('Нет кадра: загрузите фото кода или включите камеру.');
      return;
    }
    setRecoveryNote(null);
    setRecovering(true);
    try {
      // Восстановление считается в отдельном потоке: перебор сеток и стираний
      // слов занимает секунды, интерфейс должен оставаться живым.
      const answer = await recover.run({
        kind: 'hints',
        data: frame.data.slice().buffer,
        width: frame.width,
        height: frame.height,
        hints: hints(),
        wasmUrl: scannerWasmUrl(),
      });
      if (!answer || answer.kind !== 'hints') {
        setRecoveryNote('Восстановить не удалось: восстановление не ответило.');
        setStage('searching');
        return;
      }
      const outcome = answer.outcome;
      if (!outcome.result) {
        // Обычное восстановление не справилось. Разбираемся, что с кадром:
        // символ найден, но не читается — или символа на кадре нет вовсе.
        // И сразу включаем глубокий поиск: он перебирает варианты сетки и
        // находит трудночитаемые коды, а ждать отдельного нажатия незачем.
        const symbol = answer.symbol;
        const status = detectionStatus({ errors: null, decodeError: null, symbol });
        const why = outcome.problems.length ? ` Причина: ${outcome.problems[0]}` : '';
        setRecoveryNote(
          `${status.title}${why} ${status.advice} ` +
            'Включаем глубокий поиск — он идёт в отдельном потоке и показывает ход работы.',
        );
        setStage('searching');
        // Новый запуск поиска: его итог нужно разобрать заново, иначе после
        // неудачи приложение не предложит указать углы символа.
        deepCornersRef.current = null;
        deepHandledRef.current = false;
        deep.start(frame, hints());
        return;
      }
      const recovered = outcome.result;
      onCode(toRecoveredCode(recovered, fromPhoto ? 'file' : 'camera'));
      const how =
        recovered.mode === 'structure'
          ? 'по структуре кода: известная часть подставлена, крипто-хвост посчитан по ECC'
          : recovered.mode === 'soft'
            ? 'мягким чтением: подозрительные слова стёрты по вероятности, остальное исправлено по ECC'
            : recovered.mode === 'hints'
              ? 'по подсказкам'
              : 'по стёртым словам';
      setRecoveryNote(
        `Код восстановлен ${how}: исправлено ${recovered.errors} слов` +
          (recovered.confirmed.gtin ? ', GTIN подтверждён.' : '.') +
          snNote(recovered.confirmed) +
          (outcome.ms ? ` Заняло ${(outcome.ms / 1000).toFixed(1)} с.` : ''),
      );
    } catch (e) {
      setRecoveryNote(`Не удалось восстановить код: ${(e as Error).message}`);
      setStage('searching');
    } finally {
      setRecovering(false);
    }
  };

  /** Шаг 4: глубокий поиск — перебор всех вариантов сетки. */
  const runDeepSearch = () => {
    const frame = lastPhotoRef.current ?? scanner.capture();
    if (!frame) {
      setRecoveryNote('Нет кадра: загрузите фото кода или включите камеру.');
      return;
    }
    setRecoveryNote(null);
    // Поиск идёт по детектору: место символа приложение ищет само.
    deepCornersRef.current = null;
    deepHandledRef.current = false;
    deep.start(frame, hints());
  };

  /** Второй кадр: реставрация размытого снимка. */
  const handlePairFile = async (file: File) => {
    setReading(true);
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('2D-контекст недоступен');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      bitmap.close?.();
      setPairFrame(imageData);
      setPairName(file.name);
      setPhotoNote(null);
      setRecoveryNote(
        'Второй кадр загружен. Нажмите «Восстановить по двум кадрам» — перебор идёт в отдельном потоке.',
      );
    } catch (e) {
      setRecoveryNote(`Не удалось загрузить второй кадр: ${readableError(e)}`);
    } finally {
      setReading(false);
    }
  };

  /** Углы символа на первом кадре: свои или перенесённые со второго. */
  const firstCorners = useCallback((): SymbolCorners | null => {
    if (manualFirst) return manualFirst;
    const first = lastPhotoRef.current ?? cameraFrame;
    if (manualSecond && pairFrame && first) {
      return scaleCorners(manualSecond, pairFrame, first);
    }
    return null;
  }, [manualFirst, manualSecond, pairFrame, cameraFrame]);

  /** Восстановление по двум кадрам: перебор контрольных слов, решение — Reed-Solomon. */
  const runPairSearch = async () => {
    const first = lastPhotoRef.current ?? cameraFrame;
    if (!first) {
      setRecoveryNote('Нет первого кадра: загрузите фото кода или включите камеру.');
      return;
    }
    if (!pairFrame) {
      setRecoveryNote('Нет второго кадра: выберите реставрацию размытого снимка.');
      return;
    }
    setPreparing(true);
    setRecoveryNote(null);
    try {
      // Подготовка тяжёлая: гипотезы о положении символа и размеры, при которых
      // код читается, считаются в отдельном потоке.
      const corners = firstCorners();
      const answer = await recover.run({
        kind: 'pairPrep',
        first: {
          data: first.data.slice().buffer,
          width: first.width,
          height: first.height,
        },
        corners: corners ?? undefined,
        second: {
          data: pairFrame.data.slice().buffer,
          width: pairFrame.width,
          height: pairFrame.height,
        },
        secondCorners: manualSecond ?? undefined,
        sizes: SYMBOL_SIZES,
        hints: hints(),
        wasmUrl: scannerWasmUrl(),
      });
      if (!answer || answer.kind !== 'pairPrep') {
        setRecoveryNote('Не удалось подготовить кадры к восстановлению.');
        return;
      }
      const hypotheses = answer.hypotheses;
      if (!hypotheses.length) {
        setRecoveryNote(
          'На первом кадре не нашлось символа — укажите его углы вручную.',
        );
        return;
      }
      const frames = [first, pairFrame].map((imageData, index) => ({
        label: index === 0 ? 'снимок' : pairName || 'реставрация',
        data: imageData.data.slice().buffer,
        width: imageData.width,
        height: imageData.height,
        corners: index === 0 ? corners ?? undefined : manualSecond ?? undefined,
      }));
      pair.start(frames, { hypotheses, hints: hints(), maxSpots: 16, timeLimitMs: 180_000 });
    } catch (e) {
      setRecoveryNote(`Не удалось запустить восстановление по двум кадрам: ${(e as Error).message}`);
    } finally {
      setPreparing(false);
    }
  };

  /**
   * Полный прогон по указанным углам.
   *
   * Человек показал, где стоит символ, — и приложение повторяет по этому
   * месту весь поиск: сначала читает символ как есть, потом восстанавливает по
   * введённым GTIN и SN, и если и это не вышло — глубоко перебирает сетку
   * вокруг указанных углов. Три стадии подряд, а не по одной: место символа
   * на снимке неизвестно, и пока оно не названо, каждый следующий заход
   * повторяет одну и ту же ошибку.
   */
  const runFullRun = async () => {
    const frame = lastPhotoRef.current ?? cameraFrame;
    const corners = firstCorners();
    if (!frame || !corners) {
      setRecoveryNote('Сначала укажите углы символа.');
      return;
    }
    setFullRun(true);
    setRecoveryNote(null);
    const payload = {
      data: frame.data.slice().buffer,
      width: frame.width,
      height: frame.height,
      corners,
      wasmUrl: scannerWasmUrl(),
    };
    const source = lastPhotoRef.current ? 'file' : 'camera';
    try {
      // Стадия 1: скан по указанным углам — как есть, без подсказок.
      setRunStage('Стадия 1 из 3 — читаем символ по указанным углам…');
      const scan = await recover.run({ kind: 'corners', ...payload });
      const scanned = scan && scan.kind === 'corners' ? scan.report.code : null;
      if (scanned?.gs1) {
        onCode(toRecoveredCode(scanned, source));
        setRecoveryNote(`Код прочитан по указанным углам: исправлено ${scanned.errors} слов.`);
        return;
      }

      // Стадия 2: те же углы, но с введёнными GTIN и SN.
      setRunStage('Стадия 2 из 3 — восстанавливаем по введённым GTIN и SN…');
      const withHints = await recover.run({ kind: 'corners', ...payload, hints: hints() });
      const restored = withHints && withHints.kind === 'corners' ? withHints.report.code : null;
      if (restored) {
        onCode(toRecoveredCode(restored, source));
        setRecoveryNote(
          `Код восстановлен по указанным углам: исправлено ${restored.errors} слов` +
            (restored.confirmed.gtin ? ', GTIN подтверждён.' : '.') +
            snNote(restored.confirmed),
        );
        return;
      }

      // Прочитан без режима GS1 (метка FNC1): код показываем, но честно
      // говорим, что настоящий код с подписью восстановится по GTIN и SN.
      if (scanned) {
        onCode(toRecoveredCode(scanned, source));
        setRecoveryNote(
          'Код прочитан по указанным углам, но как обычный текст — без режима GS1. ' +
            'Введите GTIN и серийный номер, и приложение восстановит код с подписью.',
        );
        return;
      }

      // Стадия 3: глубокий поиск по указанным углам.
      setRunStage('Стадия 3 из 3 — глубокий поиск по указанным углам…');
      setRecoveryNote(
        'По указанным углам код не восстановился. Включаем глубокий поиск по ним — ' +
          'он идёт в отдельном потоке и показывает ход работы.',
      );
      deepCornersRef.current = corners;
      deepHandledRef.current = false;
      deep.start(frame, hints(), { corners });
    } catch (e) {
      setRecoveryNote(`Не удалось прогнать поиск по указанным углам: ${(e as Error).message}`);
    } finally {
      setFullRun(false);
      setRunStage(null);
    }
  };

  /** Починка: открыть разметку повреждённых мест на снимке. */
  const openRepair = async () => {
    const first = lastPhotoRef.current ?? cameraFrame;
    if (!first) {
      setRecoveryNote('Нет кадра: загрузите фото кода или включите камеру.');
      return;
    }
    setPreparing(true);
    setRecoveryNote(null);
    try {
      const manual = firstCorners();
      if (manual) {
        // Размер символа подтверждаем читаемостью: на размытом снимке
        // структурная оценка выбирает неверный размер, и сетка ложится мимо
        // символа — отметки уходят в finder-зону, а слова не находятся.
        // Подсчёт идёт в отдельном потоке: он перебирает сетки и правит слова.
        const frames: {
          data: ArrayBuffer;
          width: number;
          height: number;
          corners?: SymbolCorners;
        }[] = [
          {
            data: first.data.slice().buffer,
            width: first.width,
            height: first.height,
            corners: manual,
          },
        ];
        if (pairFrame) {
          // Символ один и тот же: размер подтверждает читаемый второй кадр.
          frames.push({
            data: pairFrame.data.slice().buffer,
            width: pairFrame.width,
            height: pairFrame.height,
            corners: manualSecond ?? undefined,
          });
        }
        const answer = await recover.run({
          kind: 'sizes',
          frames,
          transfer: { corners: manual, width: first.width, height: first.height },
          sizes: SYMBOL_SIZES,
          hints: hints(),
          wasmUrl: scannerWasmUrl(),
        });
        const readable = answer && answer.kind === 'sizes' ? answer.sizes : [];
        let size = readable.find((list) => list.length)?.[0] ?? null;
        if (size === null) {
          // Размер не подтвердился читаемостью: у маркировки «Честного знака»
          // он всегда 36×36, и структурная оценка на размытом снимке врёт.
          size = SYMBOL_SIZES[0];
        }
        // Символ показывается в канонической ориентации: finder-полосы слева и
        // снизу. На фото символ может быть повёрнут, и тогда модули кода со
        // сдвигом — отметка попала бы не в то место.
        const oriented = orientCorners(
          { data: first.data, width: first.width, height: first.height },
          manual,
          size,
        );
        // Рабочий кадр: символ выпрямляется по указанным углам и увеличивается.
        // Дальше вся починка идёт на нём — модуль крупный, сетка встаёт точнее.
        const working = workingFrame(first, oriented, size);
        // Отметки относятся к конкретным углам и размеру: сменились — сброс.
        const key = cornersKey(working.corners, size);
        if (repairKeyRef.current !== key) {
          repairKeyRef.current = key;
          setRepairMarks([]);
        }
        setRepairTarget({
          corners: working.corners,
          size,
          frame: working.frame,
          modulePx: working.modulePx,
          source: oriented,
        });
        return;
      }
      // Углов нет: символ ищет детектор — это тоже считается в отдельном потоке.
      const answer = await recover.run({
        kind: 'pairPrep',
        first: {
          data: first.data.slice().buffer,
          width: first.width,
          height: first.height,
        },
        sizes: SYMBOL_SIZES,
        hints: hints(),
        wasmUrl: scannerWasmUrl(),
      });
      const best = answer && answer.kind === 'pairPrep' ? answer.hypotheses[0] : null;
      if (!best) {
        setRecoveryNote('Символ не найден — укажите его углы вручную, потом почините.');
        return;
      }
      const oriented = orientCorners(
        { data: first.data, width: first.width, height: first.height },
        best.corners,
        best.size,
      );
      // Символ найден сервисом: рабочий кадр готовится по его положению.
      const working = workingFrame(first, oriented, best.size);
      setRepairTarget({
        corners: working.corners,
        size: best.size,
        frame: working.frame,
        modulePx: working.modulePx,
        source: oriented,
      });
    } catch (e) {
      setRecoveryNote(`Не удалось открыть починку: ${(e as Error).message}`);
    } finally {
      setPreparing(false);
    }
  };

  /**
   * Состояние починки открывается сразу: человек пришёл сюда именно затем,
   * чтобы чинить.
   *
   * Рабочий кадр собирается в отдельном потоке — это занимает секунды, и на
   * телефоне интерфейс при этом не должен замирать.
   */
  useEffect(() => {
    if (stage !== 'repairing') return;
    if (repairOpenedRef.current) return;
    repairOpenedRef.current = true;
    void openRepair();
  }, [stage]);

  /**
   * Человек выбрал другой размер символа.
   *
   * Отметки относятся к конкретной сетке модулей, поэтому при смене размера
   * они сбрасываются, а ориентация пересчитывается: структура символа при
   * другом размере читается иначе. Рабочий кадр собирается заново — с новым
   * размером модуль на нём другой.
   */
  const changeRepairSize = (size: number) => {
    const first = lastPhotoRef.current ?? cameraFrame;
    const current = repairTarget;
    if (!current || !first) return;
    // Ориентация считается по исходному снимку: углы рабочего кадра — это уже
    // выпрямленный квад, по нему поворот не определить.
    const oriented = orientCorners(
      { data: first.data, width: first.width, height: first.height },
      current.source,
      size,
    );
    const working = workingFrame(first, oriented, size);
    const key = cornersKey(working.corners, size);
    if (repairKeyRef.current !== key) {
      repairKeyRef.current = key;
      setRepairMarks([]);
    }
    setRepairTarget({
      corners: working.corners,
      size,
      frame: working.frame,
      modulePx: working.modulePx,
      source: oriented,
    });
  };

  /** Починка: стереть отмеченные слова и достроить код по контрольным словам. */
  const runRepair = (marks: ModuleRef[]) => {
    if (!repairTarget) return;
    // Разметку не закрываем: если починка не сойдётся, отметки останутся на
    // месте, и их можно будет поправить или повторить.
    setRecoveryNote('Починка идёт в отдельном потоке…');
    repair.start(repairTarget.frame, repairTarget.corners, repairTarget.size, marks, hints());
  };

  /** Начать заново: другой кадр, другой код. */
  const restart = () => {
    setStage('empty');
    setPhotoNote(null);
    setRecoveryNote(null);
    setPreview(null);
    setPreviewName('');
    setCameraFrame(null);
    setPairFrame(null);
    setPairName('');
    setManualFirst(null);
    setManualSecond(null);
    setPickerTarget(null);
    setRepairTarget(null);
    setRepairMarks([]);
    repairKeyRef.current = '';
    lastPhotoRef.current = null;
    setOcrFrame(null);
    setOcrFrameName('');
    needsHintsRef.current = false;
    deepHandledRef.current = false;
    deepCornersRef.current = null;
    repairOpenedRef.current = false;
  };

  /** Блок восстановления по двум кадрам: нужен на шагах подсказок, углов и починки. */
  const pairBlock = (
    <>
      <PairRecovery
        hasSecond={!!pairFrame}
        secondName={pairName}
        secondPreview={
          pairFrame ? (
            <canvas
              ref={pairPreviewRef}
              style={{
                width: '100%',
                maxHeight: 160,
                objectFit: 'contain',
                borderRadius: 8,
                background: '#f2f0ec',
                marginTop: 8,
              }}
            />
          ) : undefined
        }
        running={pair.state.running}
        progress={pair.state.progress}
        problems={pair.state.problems}
        disabled={busy}
        onChoose={() => pairFileRef.current?.click()}
        onRun={() => void runPairSearch()}
        onCancel={pair.cancel}
      />
      <input
        ref={pairFileRef}
        className="file-input"
        type="file"
        accept="image/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handlePairFile(file);
          e.target.value = '';
        }}
      />
    </>
  );

  /**
   * Разметка углов символа вручную.
   *
   * Пикер снимка показывается сразу: человек пришёл сюда именно затем, чтобы
   * показать место символа. Разметка реставрации — по кнопке: второй кадр
   * нужен не всегда.
   */
  const cornersBlock = (
    <div className="stack" style={{ marginTop: 12 }}>
      <p className="hint">
        Покажите, где стоит символ: кликните по четырём его углам по часовой стрелке.
      </p>
      {(lastPhotoRef.current ?? cameraFrame) && (
        <SymbolCornersPicker
          frame={lastPhotoRef.current ?? cameraFrame!}
          onCancel={() => setManualFirst(null)}
          onDone={(corners) => {
            setManualFirst(corners);
            setRecoveryNote('Углы указаны. Теперь можно прогнать весь поиск по ним.');
          }}
        />
      )}
      <div className="button-row">
        <button
          className="btn"
          onClick={() => setPickerTarget((value) => (value === 'second' ? null : 'second'))}
          disabled={busy || !pairFrame}
        >
          {pickerTarget === 'second' ? 'Закрыть разметку' : 'Углы на реставрации'}
        </button>
        {(manualFirst || manualSecond) && (
          <span className="hint">
            Углы указаны: {manualFirst ? 'на снимке' : ''}
            {manualFirst && manualSecond ? ' и ' : ''}
            {manualSecond ? 'на реставрации' : ''}.
          </span>
        )}
      </div>
      {pickerTarget === 'second' && pairFrame && (
        <SymbolCornersPicker
          frame={pairFrame}
          onCancel={() => setPickerTarget(null)}
          onDone={(corners) => {
            setManualSecond(corners);
            setPickerTarget(null);
            setRecoveryNote('Углы на реставрации указаны.');
          }}
        />
      )}
      <details className="reference">
        <summary>Подробнее</summary>
        <div className="hint" style={{ marginTop: 8 }}>
          По указанным углам приложение прогонит весь поиск заново: скан, восстановление по GTIN и
          SN, глубокий поиск. Точнее всего указывать углы на том кадре, где символ видно резко —
          обычно это реставрация. Углы с одного кадра переносятся на другой, если кадры отличаются
          только размером.
        </div>
      </details>
    </div>
  );

  /**
   * Ручная починка символа и референс рядом.
   *
   * Референс свёрнут: на телефоне он большой и мешает разметке, а на
   * компьютере — наоборот, там с ним сравнивают повреждения.
   */
  const repairBlock = (
    <div className="stack" style={{ marginTop: 12 }}>
      {!repairTarget && (
        <>
          <p className="hint">
            Отметьте на снимке явно неверные модули — приложение стерет слова, к которым они
            относятся, и достроит код по контрольным словам.
          </p>
          <div className="button-row">
            <BusyButton
              onClick={() => void openRepair()}
              busy={preparing}
              busyText="Готовим…"
              disabled={busy || !(lastPhotoRef.current ?? cameraFrame)}
            >
              Починить вручную
            </BusyButton>
          </div>
        </>
      )}
      {repairTarget && (
        <SymbolRepairPicker
          frame={repairTarget.frame}
          corners={repairTarget.corners}
          size={repairTarget.size}
          modulePx={repairTarget.modulePx}
          marks={repairMarks}
          onMarksChange={setRepairMarks}
          onSizeChange={changeRepairSize}
          hints={hints()}
          running={repair.state.running}
          onCancel={() => setRepairTarget(null)}
          onDone={runRepair}
        />
      )}
      {repair.state.running && (
        <div className="notice info">
          Починка идёт: перебираются положения сетки и наборы стёртых слов.
        </div>
      )}
      {repairTarget && (
        <div className="button-row">
          <BusyButton
            onClick={() => void openRepair()}
            busy={preparing}
            busyText="Готовим…"
            disabled={busy}
          >
            Пересобрать рабочий кадр
          </BusyButton>
          <button
            className="btn"
            onClick={() => setPickerTarget((value) => (value === 'second' ? null : 'second'))}
            disabled={busy || !pairFrame}
          >
            {pickerTarget === 'second' ? 'Закрыть разметку' : 'Углы на реставрации'}
          </button>
        </div>
      )}
      {pickerTarget === 'second' && pairFrame && (
        <SymbolCornersPicker
          frame={pairFrame}
          onCancel={() => setPickerTarget(null)}
          onDone={(corners) => {
            setManualSecond(corners);
            setPickerTarget(null);
            setRecoveryNote('Углы на реставрации указаны. Пересоберите рабочий кадр.');
          }}
        />
      )}
      <SymbolReference
        frame={lastPhotoRef.current ?? cameraFrame}
        corners={manualFirst}
        size={repairTarget?.size ?? SYMBOL_SIZES[0]}
        hints={hints()}
        working={repairTarget?.frame ?? null}
        second={pairFrame}
        secondName={pairName}
      />
      {pairBlock}
    </div>
  );

  /**
   * Панель распознавания текста.
   *
   * Живёт отдельно от состояний: прочитать GTIN и серийный номер нужно и до
   * сканирования, и после. Отдельный кадр для распознавания не влияет на
   * поиск кода — это разные вещи, и человек может снимать надписи крупно,
   * не теряя кадр, на котором ищется символ.
   *
   * Показывается панель только когда она нужна: постоянно висящая карточка с
   * тремя кнопками перебивала главное действие.
   */
  const ocrBlock = (
    <>
      <OcrPanel
        frame={ocrFrame ?? lastPhotoRef.current ?? cameraFrame}
        separate={!!ocrFrame}
        separateName={ocrFrameName}
        onPickSeparate={() => ocrFileRef.current?.click()}
        onCameraFrame={() => {
          const frame = cameraFrame ?? scanner.capture();
          if (!frame) {
            setRecoveryNote('Нет кадра с камеры: включите камеру или загрузите фото.');
            return;
          }
          setOcrFrame(frame);
          setOcrFrameName('кадр с камеры');
        }}
        onClearSeparate={() => {
          setOcrFrame(null);
          setOcrFrameName('');
        }}
        onPick={pickOcr}
        onResult={onOcrResult}
        knownGtin={gtin}
      />
      {/* Отдельный кадр для распознавания: выбор файла живёт здесь же, чтобы
          кнопка работала в любой момент, а не только после неудачного скана. */}
      <input
        ref={ocrFileRef}
        className="file-input"
        type="file"
        accept="image/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleOcrFile(file);
          e.target.value = '';
        }}
      />
    </>
  );

  /** Поля GTIN и SN: нужны, когда код не прочитан и его надо восстановить. */
  const hintsFields = (
    <>
      <div className="field-grid" style={{ marginTop: 12 }}>
        <label className="field">
          <span>GTIN</span>
          <input
            type="text"
            value={gtin}
            onChange={(e) => setGtin(e.target.value)}
            inputMode="numeric"
            placeholder="04660153658471"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
        <label className="field">
          <span>Серийный номер (SN)</span>
          <input
            type="text"
            value={sn}
            onChange={(e) => setSn(e.target.value)}
            placeholder="000006JLIGQDQ"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
      </div>
      <details className="reference" style={{ marginTop: 10 }}>
        <summary>Как работает восстановление</summary>
        <div className="hint" style={{ marginTop: 8 }}>
          GTIN подставляется в код как достоверное значение, по серийному номеру проверяется
          результат. Крипто-хвост (91)/(92) считается по контрольным словам ECC — без знания
          алгоритма подписи. Без подписи код не считается восстановленным.
        </div>
        <div className="hint" style={{ marginTop: 6 }}>
          GTIN не обязательно искать глазами: если на этикетке есть штрихкод, приложение прочитает
          его в панели распознавания — цифры в штрихкоде не путаются с буквами, а контрольную
          цифру проверяет декодер. Напечатанное рядом число должно совпасть со штрихкодом — если не
          совпало, приложение об этом скажет.
        </div>
      </details>
    </>
  );

  /** Что показывает строка состояния. */
  const status = STAGE_STATUS[stage];

  return (
    <div className={ocrOpen ? 'split' : 'split solo'}>
      <div className="split-main">
        <div className="card">
          <div className="spread">
            <h2 style={{ margin: 0 }}>Скан</h2>
            <span className={`badge ${status.tone}`}>{status.title}</span>
          </div>

          {/* Кадр: камера — пока кадра нет, превью — когда кадр уже взят. */}
          {stage === 'empty' && (
            <div className="scan-viewport" style={{ marginTop: 12 }}>
              <video ref={scanner.videoRef} playsInline muted />
              {scanner.state !== 'running' && (
                <div className="scan-placeholder">
                  {scanner.state === 'starting'
                    ? 'Включаем камеру…'
                    : 'Наведите камеру на код Data Matrix'}
                </div>
              )}
              {scanner.state === 'running' && <div className="scan-frame" />}
            </div>
          )}

          {preview && (
            <div style={{ marginTop: 12 }}>
              <canvas
                ref={previewRef}
                style={{
                  display: 'block',
                  margin: '0 auto',
                  width: 'auto',
                  height: 'auto',
                  maxWidth: '100%',
                  maxHeight: 280,
                  borderRadius: 8,
                  background: '#f2f0ec',
                }}
              />
              {previewName && <div className="hint">{previewName}</div>}
            </div>
          )}

          {/* Главное действие — одно на состояние; остальное живёт под «Другими способами». */}
          {stage === 'empty' && (
            <div className="button-row" style={{ marginTop: 12 }}>
              {scanner.state === 'running' ? (
                <button className="btn" onClick={scanner.stop}>
                  Остановить
                </button>
              ) : (
                <button className="btn primary" onClick={startCamera}>
                  Открыть камеру
                </button>
              )}
              <BusyButton
                onClick={() => fileRef.current?.click()}
                busy={reading}
                busyText="Обработка…"
                disabled={busy}
              >
                Выбрать фото
              </BusyButton>
            </div>
          )}

          {/* Файл выбирается кнопкой выше, но input живёт в DOM всегда — иначе
              кнопка не сработает, когда кадр уже взят. */}
          <input
            ref={fileRef}
            className="file-input"
            type="file"
            accept="image/*"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFile(file);
              e.target.value = '';
            }}
          />

          {/* Свет и зум — не действия, а значения: они не тяжелят строку кнопок. */}
          {scanner.state === 'running' && (
            <div className="chip-row" style={{ marginTop: 8 }}>
              {scanner.torchAvailable && (
                <button className="chip" onClick={scanner.toggleTorch}>
                  {scanner.torchOn ? 'Выключить свет' : 'Включить свет'}
                </button>
              )}
              {scanner.zoomAvailable &&
                [1, 2, 4].map((value) => (
                  <button
                    key={value}
                    className="chip"
                    aria-pressed={scanner.zoom === value}
                    onClick={() => scanner.setZoom(value)}
                  >
                    {value}×
                  </button>
                ))}
            </div>
          )}

          {stage === 'reading' && (
            <div className="notice info" style={{ marginTop: 12 }}>
              Читаем код как есть — пробуем исходный кадр и улучшенные варианты…
            </div>
          )}

          {stage === 'needHints' && (
            <>
              {hintsFields}
              <div className="button-row" style={{ marginTop: 10 }}>
                <BusyButton
                  className="btn primary"
                  onClick={runRecovery}
                  busy={recovering}
                  busyText="Восстанавливаем…"
                  disabled={busy}
                >
                  Восстановить по GTIN и SN
                </BusyButton>
                {!ocrOpen && (
                  <button className="btn" onClick={() => setOcrOpen(true)}>
                    Распознать с этикетки
                  </button>
                )}
              </div>
            </>
          )}

          {stage === 'searching' && (
            <>
              <div className="button-row" style={{ marginTop: 12 }}>
                <BusyButton
                  className="btn primary"
                  onClick={runDeepSearch}
                  busy={deep.state.running}
                  busyText="Ищем…"
                  disabled={busy}
                >
                  Глубокий поиск
                </BusyButton>
              </div>
              <details className="reference" style={{ marginTop: 10 }}>
                <summary>Что делает глубокий поиск</summary>
                <div className="hint" style={{ marginTop: 8 }}>
                  Поиск перебирает варианты сетки — находит трудночитаемые и сильно повреждённые
                  коды, но идёт долго. Он считается в отдельном потоке, его можно прервать. Если
                  ничего не найдётся, приложение попросит указать углы символа вручную.
                </div>
              </details>
            </>
          )}

          {stage === 'needCorners' && (
            <>
              {hintsFields}
              {cornersBlock}
              <div className="button-row" style={{ marginTop: 10 }}>
                <BusyButton
                  className="btn primary"
                  onClick={() => void runFullRun()}
                  busy={fullRun}
                  busyText="Прогоняем…"
                  disabled={busy || !firstCorners()}
                >
                  Прогнать поиск по углам
                </BusyButton>
              </div>
            </>
          )}

          {stage === 'repairing' && repairBlock}

          {/* Прогресс и ошибка — в одном месте: что происходит и что делать дальше. */}
          <div className="status">
            {deep.state.running && deep.state.progress && (
              <div className="deep-progress">
                <div className="deep-bar">
                  <div
                    className="deep-bar-fill"
                    style={{
                      width: `${
                        deep.state.progress.total
                          ? Math.round((deep.state.progress.done / deep.state.progress.total) * 100)
                          : 0
                      }%`,
                    }}
                  />
                </div>
                <div className="hint">
                  {deep.state.progress.phase}: {deep.state.progress.current}
                  {deep.state.progress.etaMs !== null && deep.state.progress.etaMs > 0
                    ? ` · осталось примерно ${Math.max(1, Math.round(deep.state.progress.etaMs / 1000))} с`
                    : ''}
                </div>
                <button className="btn" onClick={deep.cancel}>
                  Прервать
                </button>
              </div>
            )}
            {runStage && <div className="notice info">{runStage}</div>}
            {scanner.error && <div className="notice warn">{scanner.error}</div>}
            {hint && <div className="notice warn">{hint}</div>}
            {photoNote && <div className={`notice ${photoNote.kind}`}>{photoNote.text}</div>}
            {recoveryNote && <div className="notice info">{recoveryNote}</div>}
            {sharpness !== null && (
              <div className="hint">
                {sharpness < 30
                  ? 'Кадр заметно размыт — распознавание может не удаться.'
                  : 'Резкость кадра в норме.'}
              </div>
            )}
            {!cameraAvailable && stage === 'empty' && (
              <div className="notice info">
                Камера в браузере доступна только по <strong>https</strong> (или на самом компьютере по
                localhost). С телефона по http — загрузите фото или откройте сайт по защищённому
                адресу.
              </div>
            )}
          </div>

          {/* Второстепенные способы — под раскрытием: на экране остаётся одно главное действие. */}
          <details className="reference" style={{ marginTop: 12 }}>
            <summary>Другими способами</summary>
            <div className="stack" style={{ marginTop: 10 }}>
              <div className="button-row">
                {stage !== 'searching' && (
                  <button className="btn" onClick={runDeepSearch} disabled={busy}>
                    Глубокий поиск
                  </button>
                )}
                {stage !== 'needCorners' && (
                  <button className="btn" onClick={() => setStage('needCorners')} disabled={busy}>
                    Указать углы вручную
                  </button>
                )}
                {stage !== 'repairing' && (
                  <button className="btn" onClick={() => setStage('repairing')} disabled={busy}>
                    Починить вручную
                  </button>
                )}
                {!ocrOpen && (
                  <button className="btn" onClick={() => setOcrOpen(true)} disabled={busy}>
                    Распознать с этикетки
                  </button>
                )}
                <button className="btn" onClick={restart} disabled={busy}>
                  Другой кадр
                </button>
              </div>
              <details className="reference">
                <summary>Восстановить по двум кадрам</summary>
                {pairBlock}
              </details>
            </div>
          </details>
        </div>
      </div>

      <div className="split-side">
        {ocrOpen && (
          <div className="card">
            <div className="spread">
              <h2 style={{ margin: 0 }}>Распознать с этикетки</h2>
              <button className="btn ghost" onClick={() => setOcrOpen(false)}>
                Закрыть
              </button>
            </div>
            {ocrBlock}
          </div>
        )}
      </div>
    </div>
  );
}
