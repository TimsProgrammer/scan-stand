// Распознаватели кодов. Рабочий — zxing-wasm в отдельном потоке. Встроенный в телефон (BarcodeDetector) остался только
// в стенде, для сравнения: на складе (Xiaomi 14, 24.12.2026) он не прочитал ни одного линейного кода.
// Оба берут кадр видео и отдают одно и то же: { ms, parts, source, white?, results: [{ text, format, symbologyId?, contentType?, points }] }.
// white — яркость светлого в кадре, 0–255; встроенный распознаватель её не отдаёт.

/** Имена видов кодов у встроенного распознавателя и у zxing. */
const NATIVE_FORMATS = { datamatrix: 'data_matrix', code128: 'code_128', ean13: 'ean_13', ean8: 'ean_8', itf: 'itf', qrcode: 'qr_code' };
const ZXING_FORMATS = { datamatrix: 'DataMatrix', code128: 'Code128', ean13: 'EAN13', ean8: 'EAN8', itf: 'ITF', qrcode: 'QRCode' };

/** Линейные коды читаются по выпрямленной полосе (stripes.js), остальные zxing ищет по всему кадру сам. */
const LINEAR = new Set(['code128', 'ean13', 'ean8', 'itf']);

// Настройки zxing — одни и те же в странице и в замерах на компьютере. Текст просим как есть, с разделителями GS:
// вид «(01)…(21)…» пришлось бы разбирать обратно.

/**
 * Квадратные коды: ищутся по всему кадру, под любым углом.
 * @param {string[]} formats виды кодов: datamatrix, code128, …
 * @returns {object|null} null — квадратных среди них нет
 */
export function matrixOptions(formats, tryHarder) {
  const wanted = formats.filter((f) => !LINEAR.has(f)).map((f) => ZXING_FORMATS[f]).filter(Boolean);
  return wanted.length ? {
    formats: wanted, textMode: 'Plain', tryHarder: tryHarder !== false, tryRotate: true, tryInvert: false, tryDownscale: true,
    // Соседние коробки в одном кадре.
    maxNumberOfSymbols: 6,
  } : null;
}

/** Линейные коды: zxing получает ровную полосу, поворачивать и уменьшать её незачем. null — линейных среди видов нет. */
export function linearOptions(formats) {
  const wanted = formats.filter((f) => LINEAR.has(f)).map((f) => ZXING_FORMATS[f]).filter(Boolean);
  return wanted.length ? {
    formats: wanted, textMode: 'Plain', tryHarder: true, tryRotate: false, tryInvert: false, tryDownscale: false,
    maxNumberOfSymbols: 3,
  } : null;
}

/** Кадр крупнее 1920×1080 разбирается уменьшенным до него: иначе на каждый кадр уходило бы вчетверо больше времени. */
const LONG_SIDE = 1920;

/**
 * Какая часть кадра камеры распознаётся и как её точки ложатся на экран. Картинка камеры заполняет окно с обрезкой
 * краёв (object-fit: cover).
 * @param {HTMLVideoElement} video
 * @param {HTMLElement|null} guide рамка прицела; null — распознаётся всё, что видно в окне
 */
export function computeArea(video, guide) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const box = video.getBoundingClientRect();
  if (!vw || !vh || !box.width || !box.height) return null;
  const scale = Math.max(box.width / vw, box.height / vh);
  const visX = (vw - box.width / scale) / 2;
  const visY = (vh - box.height / scale) / 2;
  let sx = visX;
  let sy = visY;
  let sw = box.width / scale;
  let sh = box.height / scale;
  const aim = guide && guide.getBoundingClientRect();
  if (aim && aim.width && aim.height) {
    sx = visX + (aim.left - box.left) / scale;
    sy = visY + (aim.top - box.top) / scale;
    sw = aim.width / scale;
    sh = aim.height / scale;
  }
  // Чётные координаты: цвет в кадре камеры хранится по одному на две точки, и нечётную область из него не вырезать.
  sx = Math.max(0, 2 * Math.round(sx / 2));
  sy = Math.max(0, 2 * Math.round(sy / 2));
  sw = Math.max(16, 2 * Math.floor(Math.min(vw - sx, sw + 1) / 2));
  sh = Math.max(16, 2 * Math.floor(Math.min(vh - sy, sh + 1) / 2));
  // В целое число раз: так кадр ужимает сам поток распознавания.
  const step = Math.max(1, Math.round(Math.max(vw, vh) / LONG_SIDE));
  return {
    sx, sy, sw, sh, step, dw: Math.floor(sw / step), dh: Math.floor(sh / step),
    scale, visX, visY, boxW: box.width, boxH: box.height,
  };
}

/** Холст, через который кадр видео становится точками: запасной путь zxing. */
class Canvas {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  grab(video, area) {
    if (this.canvas.width !== area.dw || this.canvas.height !== area.dh) {
      this.canvas.width = area.dw;
      this.canvas.height = area.dh;
    }
    this.ctx.drawImage(video, area.sx, area.sy, area.sw, area.sh, 0, 0, area.dw, area.dh);
    return this;
  }
}

/** Что умеет встроенный распознаватель этого телефона. supported пуст — его нет. */
export async function probeNative() {
  if (typeof self.BarcodeDetector !== 'function') return { supported: [], reason: 'нет в этом браузере' };
  try {
    const supported = await self.BarcodeDetector.getSupportedFormats();
    return { supported, reason: supported.length ? '' : 'не отдаёт ни одного вида кодов' };
  } catch (err) {
    return { supported: [], reason: String((err && err.message) || err) };
  }
}

export class NativeDecoder {
  /** @param {string[]} formats виды кодов в написании без знаков: datamatrix, code128, … */
  constructor(formats, supported) {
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

  /**
   * Не через холст: из картинки 3840×2160 он вырезал область 141 мс, и всё это время страница стояла. Так — 16 мс
   * (Xiaomi 14, 24.12.2026).
   * @param {object} area часть кадра видео: computeArea()
   */
  async decodeVideo(video, area) {
    const t0 = performance.now();
    const image = await createImageBitmap(video, area.sx, area.sy, area.sw, area.sh, { resizeWidth: area.dw, resizeHeight: area.dh, resizeQuality: 'low' });
    try {
      return await this.detect(image, t0, 'ImageBitmap');
    } finally {
      image.close();
    }
  }

  /** @param {{canvas: HTMLCanvasElement}} image картинка на холсте */
  decode({ canvas }) {
    return this.detect(canvas, performance.now(), 'холст');
  }

  /** @param {number} t0 когда взялись за кадр; @param {string} source откуда он */
  async detect(image, t0, source) {
    const copied = performance.now();
    const found = await this.detector.detect(image);
    const done = performance.now();
    return {
      ms: done - t0, parts: { copy: copied - t0, detect: done - copied }, source,
      results: found.map((b) => ({ text: b.rawValue, format: b.format, points: b.cornerPoints || [] })),
    };
  }

  dispose() {}
}

/**
 * Второй поток распознавания. На быстром телефоне он не нужен. На медленном квадратные и линейные коды одного кадра
 * ищутся одновременно, каждый в своём потоке, — если это на деле сокращает кадр: ядра могут быть заняты камерой.
 */
export const THREADS = {
  /** Кадр разбирается дольше этого — телефон медленный, мс. */
  slowMs: 120,
  /** По скольким кадрам судить: медленно ли, и стало ли быстрее. */
  judge: 5,
  /** Второй поток остаётся, если кадр стал короче хотя бы на пятую часть. */
  gain: 0.8,
  /** Меньше ядер — второй поток только отнимет время у камеры. */
  minCores: 4,
  /** Первые кадры нового потока не в счёт: он ещё разгоняется. */
  warmUp: 2,
  /**
   * С двумя потоками камера должна отдавать не меньше этой доли прежних кадров: иначе они отняты у неё. Порог тот же,
   * с которого страница и сама считает, что кадров стало мало (DropWatch.fallen). Строже нельзя: счётчик кадров на
   * слабом телефоне под нагрузкой идёт рывками — 24.12.2026 он показал 13 кадров в секунду против 17, хотя камера всё
   * это время снимала 28, и второй поток был отключён зря, на весь сеанс.
   */
  camera: 0.6,
  /**
   * Проба не помогла — ещё две: через столько миллисекунд разбора после первой и после второй. В первые секунды
   * телефон занят запуском страницы, и проба выходит хуже, чем было бы потом: на слабом телефоне 24.12.2026 в только
   * что обновившейся странице — 462 мс против 571 в один поток, через семь минут — 320 против 676.
   */
  retryAfterMs: [20000, 60000],
};

/** Сколько кадров камера уже отдала этому видео; null — браузер не говорит. */
function shotsOf(video) {
  try {
    return video.getVideoPlaybackQuality().totalVideoFrames;
  } catch {
    return null;
  }
}

/** Кадров камеры в секунду за время замера; null — замер короче полусекунды или счёта кадров нет. */
function cameraRate(seen) {
  return seen.ms >= 500 && Number.isFinite(seen.shots) ? (seen.shots * 1000) / seen.ms : null;
}

function median(values) {
  return [...values].sort((a, b) => a - b)[values.length >> 1];
}

/** Ответы двух потоков об одном кадре — как один: квадратные коды нашёл первый, линейные — второй. */
function together(square, lines) {
  return {
    ...square, results: [...square.results, ...lines.results], linearMs: lines.linearMs,
    copyMs: Math.max(square.copyMs, lines.copyMs),
    // Потоки работали одновременно: кадр занял столько, сколько дольший из них.
    busyMs: Math.max(square.copyMs + square.matrixMs, lines.copyMs + lines.linearMs),
  };
}

export class ZxingDecoder {
  /**
   * @param {string[]} formats виды кодов: datamatrix, code128, …
   * @param {{tryHarder?: boolean, workerUrl: string}} options
   */
  constructor(formats, options) {
    this.kind = 'zxing';
    this.matrix = matrixOptions(formats, options.tryHarder);
    this.linear = linearOptions(formats);
    this.workerUrl = options.workerUrl;
    this.pending = new Map();
    this.seq = 0;
    this.worker = this.spawn();
    this.canvas = null;
    /** Брать ли кадр прямо из видео; directError — почему нет. */
    this.direct = typeof self.VideoFrame === 'function';
    this.directError = this.direct ? '' : 'браузер не умеет';
    this.directFails = 0;
    /** Второй поток: { worker, ready, kept, turn, warm, pair, single, … }. Появляется, когда телефон оказался медленным. */
    this.twin = null;
    /**
     * Чем кончилась последняя проба второго потока: { before, after, helped, camera, again, earlier } — кадр в один
     * поток и в два, мс; camera — { before, after }, кадров камеры в секунду, если поток отключён из-за неё;
     * again — проба повторится; earlier — пробы до этой, которые не помогли: [{ before, after, camera? }].
     */
    this.twinNote = null;
    /** Пробы, которые не помогли. */
    this.tried = [];
    /** Сколько ещё разбирать в один поток до новой пробы, мс. */
    this.rest = 0;
    /** Последний кадр разбирали два потока. */
    this.paired = false;
    this.recent = [];
    const cores = (self.navigator && self.navigator.hardwareConcurrency) || 0;
    /** Второй поток не пробуем: делить нечего, ядер мало или проба уже была. */
    this.noTwin = !(this.matrix && this.linear) || cores < THREADS.minCores;
  }

  spawn() {
    const worker = new Worker(this.workerUrl);
    worker.onmessage = (event) => {
      const m = event.data;
      const waiter = this.pending.get(m.id);
      if (!waiter) return;
      this.pending.delete(m.id);
      if (m.type === 'error') waiter.reject(Object.assign(new Error(m.message), { stage: m.stage }));
      else waiter.resolve(m);
    };
    worker.onerror = (event) => this.fail(worker, new Error(event.message || 'поток распознавания не запустился'));
    return worker;
  }

  /** Поток сломался или остановлен: того, чего от него ждали, не будет. */
  fail(worker, error) {
    for (const [id, waiter] of this.pending) {
      if (waiter.worker !== worker) continue;
      this.pending.delete(id);
      waiter.reject(error);
    }
    if (this.twin && this.twin.worker === worker) this.dropTwin();
  }

  call(message, transfer = [], worker = this.worker) {
    const id = ++this.seq;
    worker.postMessage({ ...message, id }, transfer);
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, worker }); });
  }

  /** gray — берёт ли zxing серую картинку как есть (false — кадр идёт через RGBA). */
  async ready() {
    const m = await this.call({ type: 'init' });
    return { ms: m.ms, version: m.version, gray: m.gray };
  }

  /** Сколько потоков разбирает кадр сейчас. */
  get threads() {
    return this.twin && this.twin.ready ? 2 : 1;
  }

  /** Идёт проба второго потока: кадры камеры в это время приходят неровно, и судить по ним о самой камере нельзя. */
  get trying() {
    return !!this.twin && this.twin.ready && !this.twin.kept;
  }

  /**
   * Кадр разобран за ms. Медленно — запускается второй поток, и дальше кадры идут через один: то в два потока, то в
   * один. Так сравниваются одни и те же секунды, и от того, на что в это время смотрит камера, итог не зависит.
   * @param {number|null} shots сколько кадров отдала за это время камера
   */
  judge(ms, shots) {
    const twin = this.twin;
    if (!twin) {
      if (this.noTwin) return;
      if (this.rest > 0) {
        this.rest -= ms;
        return;
      }
      this.recent.push(ms);
      if (this.recent.length > THREADS.judge) this.recent.shift();
      if (this.recent.length === THREADS.judge && median(this.recent) > THREADS.slowMs) this.startTwin();
      return;
    }
    if (!twin.ready || twin.kept) return;
    if (twin.warm > 0) {
      // Кадр, во время которого поток только запустился, шёл ещё в один поток: разгоном он не считается.
      if (this.paired) twin.warm--;
      return;
    }
    (this.paired ? twin.pair : twin.single).push(ms);
    const seen = this.paired ? twin.pairSeen : twin.singleSeen;
    seen.ms += ms;
    seen.shots += shots === null ? NaN : shots;
    twin.turn = !this.paired;
    if (twin.pair.length < THREADS.judge || twin.single.length < THREADS.judge) return;
    const before = median(twin.single);
    const after = median(twin.pair);
    // Кадр мог стать короче за счёт камеры: ядер мало, и второй поток отнимает их у неё.
    const camera = { before: cameraRate(twin.singleSeen), after: cameraRate(twin.pairSeen) };
    const starved = camera.before !== null && camera.after !== null && camera.after < THREADS.camera * camera.before;
    const helped = !starved && after <= THREADS.gain * before;
    // Проба повторяется и тогда, когда кадры отняты у камеры: один замер её кадров бывает ошибочным.
    const again = !helped && this.tried.length < THREADS.retryAfterMs.length;
    this.twinNote = { before, after, helped, camera: starved ? camera : null, again, earlier: this.tried.slice() };
    if (helped) twin.kept = true;
    else if (again) {
      this.rest = THREADS.retryAfterMs[this.tried.length];
      this.tried.push(starved ? { before, after, camera } : { before, after });
      // Медленный ли телефон, после передышки решается заново.
      this.recent = [];
      this.stopTwin();
    } else this.dropTwin();
  }

  startTwin() {
    const twin = {
      worker: this.spawn(), ready: false, kept: false, turn: true, warm: THREADS.warmUp, pair: [], single: [],
      pairSeen: { ms: 0, shots: 0 }, singleSeen: { ms: 0, shots: 0 },
    };
    this.twin = twin;
    this.call({ type: 'init' }, [], twin.worker).then(() => { twin.ready = true; }, () => {
      // Не запустился: работа идёт как шла, в один поток.
      if (this.twin === twin) this.dropTwin();
    });
  }

  /** Второй поток больше не нужен и пробоваться не будет. */
  dropTwin() {
    this.noTwin = true;
    this.stopTwin();
  }

  /** Второй поток остановлен; будет ли новая проба, решает вызвавший. */
  stopTwin() {
    const twin = this.twin;
    if (!twin) return;
    this.twin = null;
    twin.worker.terminate();
    this.fail(twin.worker, new Error('второй поток остановлен'));
  }

  /**
   * Кадр видео. Страница его только передаёт: копирует и разбирает поток распознавания. Копия через холст занимала
   * страницу на 48 мс из 72 (Xiaomi 14, 24.12.2026) — кадров выходило вдвое меньше, а картинка подвисала.
   * @param {object} area часть кадра: computeArea()
   * @returns ms — кадр целиком; parts — из чего он сложился; source — откуда взят: вид кадра видео или «холст»
   */
  async decodeVideo(video, area) {
    const t0 = performance.now();
    if (this.direct) {
      try {
        const shots = this.trying ? shotsOf(video) : null;
        const out = this.output(await this.sendFrame(video, area), t0);
        this.directFails = 0;
        this.judge(out.ms, shots === null ? null : shotsOf(video) - shots);
        return out;
      } catch (err) {
        if (err.stage !== 'frame') throw err;
        // Один сбой бывает, когда камеру переключили; три подряд — так устроен этот телефон.
        if (++this.directFails >= 3) {
          this.direct = false;
          this.directError = err.message;
          // Кадр с холста один, второму потоку дать нечего.
          this.dropTwin();
        }
      }
    }
    if (!this.canvas) this.canvas = new Canvas();
    return this.decode(this.canvas.grab(video, area), t0);
  }

  /** Ошибка с пометкой stage: 'frame' — кадр взять не вышло, но тот же кадр ещё можно прочитать через холст. */
  async sendFrame(video, area) {
    const frames = [];
    const replies = [];
    const twin = this.twin;
    this.paired = !!twin && twin.ready && (twin.kept || twin.turn);
    try {
      const frame = new self.VideoFrame(video);
      frames.push(frame);
      const seen = frame.visibleRect;
      // Бывает, что кадр лежит на боку и поворачивается только при показе: координаты области ему не подходят.
      if (frame.rotation || frame.flip || seen.width !== video.videoWidth || seen.height !== video.videoHeight) {
        throw new Error('кадр повёрнут');
      }
      const job = { type: 'decode', rect: { x: seen.x + area.sx, y: seen.y + area.sy, width: area.sw, height: area.sh }, step: area.step };
      if (this.paired) {
        // Второму потоку — тот же кадр: точки при этом не копируются.
        const same = frame.clone();
        frames.push(same);
        replies.push(this.call({ ...job, frame, matrix: this.matrix, linear: null }, [frame]));
        replies.push(this.call({ ...job, frame: same, matrix: null, linear: this.linear }, [same], twin.worker));
      } else {
        replies.push(this.call({ ...job, frame, matrix: this.matrix, linear: this.linear }, [frame]));
      }
    } catch (err) {
      for (const frame of frames) frame.close();
      for (const reply of replies) reply.catch(() => {});
      throw Object.assign(new Error((err && err.message) || String(err)), { stage: 'frame' });
    }
    // Ждём оба потока и при ошибке: иначе ответ второго пришёл бы уже к следующему кадру.
    const done = await Promise.allSettled(replies);
    const failed = done.find((d) => d.status === 'rejected');
    if (failed) {
      // С двумя потоками кадр не вышел — дальше как раньше, в один: он проверен на всех телефонах.
      if (this.paired) this.dropTwin();
      throw failed.reason;
    }
    return done.length === 1 ? done[0].value : together(done[0].value, done[1].value);
  }

  /** @param {{canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D}} image картинка на холсте; @param {number} t0 когда за неё взялись */
  async decode({ canvas, ctx }, t0 = performance.now()) {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const copied = performance.now() - t0;
    const m = await this.call(
      { type: 'decode', buffer: image.data.buffer, width: image.width, height: image.height, matrix: this.matrix, linear: this.linear },
      [image.data.buffer]);
    return this.output(m, t0, copied);
  }

  output(m, t0, copied = 0) {
    const ms = performance.now() - t0;
    const copy = copied + m.copyMs;
    // wait — передача туда и обратно: растёт, когда занята сама страница.
    const wait = Math.max(0, ms - (m.busyMs === undefined ? copy + m.matrixMs + m.linearMs : m.busyMs));
    return { ms, parts: { copy, matrix: m.matrixMs, linear: m.linearMs, wait }, source: m.source || 'холст', white: m.white, results: m.results };
  }

  dispose() {
    this.worker.terminate();
    if (this.twin) this.twin.worker.terminate();
    this.twin = null;
    for (const waiter of this.pending.values()) waiter.reject(new Error('распознаватель остановлен'));
    this.pending.clear();
  }
}
