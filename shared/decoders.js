// Два распознавателя за одним видом: встроенный в телефон (BarcodeDetector) и zxing-wasm в отдельном потоке.
// Оба отдают одно и то же: список { text, format, symbologyId?, contentType?, points } и время разбора кадра.

/** Имена видов кодов у встроенного распознавателя и у zxing. */
const NATIVE_FORMATS = { datamatrix: 'data_matrix', code128: 'code_128', ean13: 'ean_13', ean8: 'ean_8', itf: 'itf', qrcode: 'qr_code' };
const ZXING_FORMATS = { datamatrix: 'DataMatrix', code128: 'Code128', ean13: 'EAN13', ean8: 'EAN8', itf: 'ITF', qrcode: 'QRCode' };

/**
 * Настройки zxing — одни и те же в странице и в замерах на компьютере.
 * @param {string[]} formats виды кодов: datamatrix, code128, …
 */
export function zxingOptions(formats, tryHarder) {
  return {
    formats: formats.map((f) => ZXING_FORMATS[f]).filter(Boolean),
    // Текст как есть, с разделителями GS: вид «(01)…(21)…» пришлось бы разбирать обратно.
    textMode: 'Plain',
    tryHarder: tryHarder !== false,
    // Линейные коды на коробках наклеены вертикально.
    tryRotate: true,
    tryInvert: false,
    tryDownscale: true,
    // Этикетка с квадратным и линейным кодом, соседние коробки в кадре.
    maxNumberOfSymbols: 6,
  };
}

/** Что умеет встроенный распознаватель этого телефона. supported пуст — его нет. */
export async function probeNative() {
  if (typeof self.BarcodeDetector !== 'function') return { available: false, supported: [], reason: 'нет в этом браузере' };
  try {
    const supported = await self.BarcodeDetector.getSupportedFormats();
    return { available: supported.length > 0, supported, reason: supported.length ? '' : 'не отдаёт ни одного вида кодов' };
  } catch (err) {
    return { available: false, supported: [], reason: String((err && err.message) || err) };
  }
}

export class NativeDecoder {
  /** @param {string[]} formats виды кодов в написании без знаков: datamatrix, code128, … */
  constructor(formats, supported) {
    this.name = 'встроенный';
    this.kind = 'native';
    this.formats = formats.map((f) => NATIVE_FORMATS[f]).filter((f) => f && supported.includes(f));
    this.detector = new self.BarcodeDetector({ formats: this.formats });
  }

  /** Годится ли встроенный распознаватель для склада: без DataMatrix и Code 128 он бесполезен. */
  static usable(supported) {
    return supported.includes('data_matrix') && supported.includes('code_128');
  }

  async ready() {
    return { ms: 0, version: '' };
  }

  /** @param {{canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D}} frame кадр — область распознавания */
  async decode(frame) {
    const t0 = performance.now();
    const found = await this.detector.detect(frame.canvas);
    const ms = performance.now() - t0;
    return {
      ms, innerMs: ms,
      results: found.map((b) => ({ text: b.rawValue, format: b.format, points: b.cornerPoints || [] })),
    };
  }

  dispose() {}
}

export class ZxingDecoder {
  /**
   * @param {string[]} formats виды кодов: datamatrix, code128, …
   * @param {{tryHarder?: boolean, workerUrl: string}} options
   */
  constructor(formats, options) {
    this.name = 'zxing';
    this.kind = 'zxing';
    this.version = '';
    this.readerOptions = zxingOptions(formats, options.tryHarder);
    this.worker = new Worker(options.workerUrl);
    this.pending = new Map();
    this.seq = 0;
    this.worker.onmessage = (event) => {
      const m = event.data;
      const waiter = this.pending.get(m.id);
      if (!waiter) return;
      this.pending.delete(m.id);
      if (m.type === 'error') waiter.reject(new Error(m.message));
      else waiter.resolve(m);
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'поток распознавания не запустился');
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    };
  }

  call(message, transfer) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id }, transfer || []);
    });
  }

  async ready() {
    const m = await this.call({ type: 'init' });
    this.version = m.version;
    return { ms: m.ms, version: m.version };
  }

  /**
   * @param {{canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D}} frame кадр — область распознавания
   * @returns ms — всё вместе с копированием кадра в поток; innerMs — само распознавание.
   */
  async decode(frame) {
    const t0 = performance.now();
    const image = frame.ctx.getImageData(0, 0, frame.canvas.width, frame.canvas.height);
    const m = await this.call(
      { type: 'decode', buffer: image.data.buffer, width: image.width, height: image.height, options: this.readerOptions },
      [image.data.buffer]);
    return { ms: performance.now() - t0, innerMs: m.ms, results: m.results };
  }

  dispose() {
    this.worker.terminate();
    for (const waiter of this.pending.values()) waiter.reject(new Error('распознаватель остановлен'));
    this.pending.clear();
  }
}

/**
 * Какой распознаватель взять.
 * @param {'auto'|'native'|'zxing'} mode
 * @param {{available: boolean, supported: string[]}} native итог probeNative()
 * @returns {'native'|'zxing'}
 */
export function chooseDecoder(mode, native) {
  const nativeOk = native.available && NativeDecoder.usable(native.supported);
  if (mode === 'native') return nativeOk ? 'native' : 'zxing';
  if (mode === 'zxing') return 'zxing';
  return nativeOk ? 'native' : 'zxing';
}
