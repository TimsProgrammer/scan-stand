// Что делать с прочитанным кодом: принять, посчитать повтором или подождать второго чтения.
// Чистая логика без браузера и без часов: время приходит снаружи, поэтому всё проверяется тестами в Node.
//
// Правила.
// 1. Одна вещь — одна строка. Ключ не зависит от способа печати: номер коробки из квадратного и из линейного
//    кода одной этикетки — один ключ.
// 2. Линейный код принимается после нескольких одинаковых чтений подряд (по умолчанию двух): одиночное чтение
//    линейного кода бывает ошибочным. У DataMatrix своя защита от ошибок, он принимается с первого чтения.
//    Исключение — номер коробки на медленном телефоне: см. ONE_READ.
// 3. Пока код не уходил из кадра, повторные чтения молчат. Сигнал «уже было» звучит, когда код появился снова
//    после перерыва, — иначе телефон, задержавшийся на этикетке, пищал бы без остановки.

import { parseScan, isLinearFormat, formatId } from './scan-core.js';

export const DEFAULTS = Object.freeze({
  /** Сколько одинаковых чтений нужно линейному коду. 1 — принимать сразу. */
  confirmReads: 2,
  /** За какое время эти чтения должны уложиться, мс. */
  confirmWindowMs: 1500,
  /** Перерыв, после которого повторное появление кода считается повтором, мс. */
  reappearMs: 1500,
  /** Паузы длиннее этой в расчёт «время между кодами» не идут: человек отошёл, а не сканировал. */
  maxIntervalMs: 10000,
});

/** Код не читался столько кадров подряд и прочитан снова — это повтор (когда кадр разбирается дольше полусекунды). */
const REAPPEAR_FRAMES = 3;
/**
 * Сколько кадров ждать второго чтения линейного кода. На быстром телефоне в полторы секунды их умещается два десятка,
 * на медленном — три, а мелкий код читается не в каждом кадре: на слабом телефоне 24.12.2026 два номера коробок со
 * штрихом в 2,2 точки прочитаны по разу и так и не приняты. Совпасть дважды ошибочное чтение не может ни за три
 * кадра, ни за двенадцать, поэтому точность от длины ожидания не зависит.
 */
const CONFIRM_FRAMES = 12;
/** Но не дольше этого, мс: человек над кодом столько не стоит. */
const CONFIRM_MAX_MS = 10000;

/**
 * Когда номеру коробки хватает одного чтения линейного кода. На быстром телефоне второе чтение приходит через десятки
 * миллисекунд, и ждать его ничего не стоит — там всё по-прежнему. На медленном кадр разбирается полсекунды, мелкий
 * код читается в одном кадре из нескольких, и второго чтения человек не дожидается: на слабом телефоне 24.12.2026
 * коробка, у которой только линейный код, за минуту прочитана один раз и осталась непринятой.
 *
 * Верить можно не всякому одному чтению, а такому: код GS1-128 (у него своя проверка), в нём номер коробки с верной
 * контрольной цифрой, и совпал он не меньше чем в четырёх строках полосы. На 64 тысячах кадров на границе читаемости
 * (штрих 1,4–2,8 точки, расфокус, смаз, блики, тени, грязь) из 44,7 тысячи чтений неверного номера коробки не было ни
 * одного; пять неверных чтений отсекла контрольная цифра, и все четыре записанных совпали только в двух строках.
 */
export const ONE_READ = {
  /** Телефон медленный: половина последних кадров разбиралась не быстрее этого, мс. */
  frameMs: 250,
  /** По скольким последним кадрам судим о телефоне. Один долгий кадр быстрого телефона медленным его не делает. */
  frames: 5,
  /** В скольких строках полосы код должен совпасть. */
  lines: 4,
};

export class ScanSession {
  constructor(options = {}) {
    this.opt = { ...DEFAULTS, ...options };
    /** Сколько длится разбор кадра на этом телефоне, мс: наибольшее из недавних. */
    this.frameMs = 0;
    /** Сколько разбирались последние кадры, мс: по ним видно, медленный ли телефон. */
    this.paces = [];
    this.reset();
  }

  /**
   * Очередной кадр разобран за ms. На медленном телефоне между двумя чтениями одного кода проходит больше секунды:
   * без поправки второе чтение линейного кода опаздывало, а код, с которого камеру не уводили, считался повтором.
   */
  frameTook(ms) {
    // Один долгий кадр раздвигает окна сразу, а сходит на нет за десяток быстрых.
    this.frameMs = Math.max(ms, this.frameMs * 0.8);
    this.paces.push(ms);
    if (this.paces.length > ONE_READ.frames) this.paces.shift();
  }

  /** Телефон медленный: второго чтения линейного кода на нём приходится ждать секунды. */
  get slow() {
    return this.paces.length >= ONE_READ.frames && median(this.paces) >= ONE_READ.frameMs;
  }

  /** Одному чтению линейного кода можно верить — см. ONE_READ. */
  sure(read, parsed) {
    return this.slow && parsed.kind === 'box' && parsed.gs1 && formatId(read.format) === 'code128' && read.lines >= ONE_READ.lines;
  }

  /** Окно ms — но не короче трёх кадров этого телефона. */
  span(ms) {
    return Math.max(ms, REAPPEAR_FRAMES * this.frameMs);
  }

  /** Сколько ждать второго чтения линейного кода: обычное время, а на медленном телефоне — двенадцать его кадров. */
  confirmSpan() {
    return Math.max(this.opt.confirmWindowMs, Math.min(CONFIRM_MAX_MS, CONFIRM_FRAMES * this.frameMs));
  }

  reset() {
    /** @type {Map<string, object>} */
    this.items = new Map();
    this.order = [];
    this.pending = new Map();
    this.pass = 1;
    this.lastAcceptedAt = null;
    /** Линейные коды, прочитанные однажды и не подтвердившиеся: ключ → разбор (не больше 200). */
    this.unconfirmedKeys = new Map();
    this.stats = {
      accepted: { box: 0, unit: 0, gtin: 0, other: 0 },
      duplicates: 0,
      rejected: {},
      unconfirmed: 0,
      intervals: [],
      reads: 0,
    };
  }

  /**
   * Очередное чтение.
   * @param {{text: string, format: string, symbologyId?: string, contentType?: string}} read
   * @param {number} now время в миллисекундах (любые монотонные часы)
   * @returns {{type: 'accepted'|'duplicate'|'same'|'pending'|'rejected'|'pass', item?: object, parsed: object, reason?: string}}
   *   parsed — разбор именно этого чтения; item.parsed — сведённое по всем чтениям кода
   */
  offer(read, now) {
    this.stats.reads++;
    this.expirePending(now);
    const parsed = parseScan(read.text, read);
    if (parsed.kind === 'bad') {
      this.stats.rejected[parsed.reason] = (this.stats.rejected[parsed.reason] || 0) + 1;
      return { type: 'rejected', reason: parsed.reason, parsed };
    }
    const key = parsed.key;
    const fmt = formatId(read.format);
    let item = this.items.get(key);

    if (!item) {
      const sure = isLinearFormat(read.format) && this.opt.confirmReads > 1 && this.sure(read, parsed);
      // До этого чтения код уже читали — значит, оно не единственное.
      const single = sure && !this.pending.has(key);
      if (isLinearFormat(read.format) && this.opt.confirmReads > 1 && !sure) {
        let pen = this.pending.get(key);
        if (!pen) {
          pen = { count: 0, first: now, parsed };
          this.pending.set(key, pen);
        }
        pen.count++;
        pen.last = now;
        if (pen.count < this.opt.confirmReads) return { type: 'pending', parsed };
      }
      this.pending.delete(key);
      item = {
        key, kind: parsed.kind, parsed, n: this.order.length + 1,
        first: now, last: now, sightings: 1, duplicates: 0,
        formats: new Set([fmt]), passes: new Set([this.pass]),
      };
      if (single) item.single = true;
      this.items.set(key, item);
      this.order.push(key);
      this.stats.accepted[parsed.kind]++;
      // Темп считается по коробкам и упаковкам: штрих-код товара и посторонние коды в счёт не идут.
      if (parsed.kind === 'box' || parsed.kind === 'unit') {
        if (this.lastAcceptedAt !== null) {
          const gap = now - this.lastAcceptedAt;
          if (gap <= this.opt.maxIntervalMs) this.stats.intervals.push(gap);
        }
        this.lastAcceptedAt = now;
      }
      return { type: 'accepted', item, parsed };
    }

    const gap = now - item.last;
    item.last = now;
    item.sightings++;
    item.formats.add(fmt);
    mergeParsed(item.parsed, parsed);
    this.pending.delete(key);
    if (!item.passes.has(this.pass)) {
      // Второй проход: код уже был в первом, в этом встречен впервые — это не повтор, а подтверждение.
      item.passes.add(this.pass);
      return { type: 'pass', item, parsed };
    }
    if (gap >= this.span(this.opt.reappearMs)) {
      item.duplicates++;
      this.stats.duplicates++;
      return { type: 'duplicate', item, parsed };
    }
    return { type: 'same', item, parsed };
  }

  /** Линейные коды, прочитанные один раз и не подтвердившиеся: камера прошла мимо или чтение было ошибочным. */
  expirePending(now) {
    for (const [key, pen] of this.pending) {
      if (now - pen.last > this.confirmSpan()) {
        this.pending.delete(key);
        this.stats.unconfirmed++;
        if (this.unconfirmedKeys.size < 200) this.unconfirmedKeys.set(key, pen.parsed);
      }
    }
  }

  /**
   * Что стало с неподтверждёнными чтениями. later — код потом всё-таки приняли (камера просто прошла мимо);
   * never — так и не приняли; similar — из них похожи на принятый код (отличие в 1–2 знаках): это ошибки чтения,
   * которые подтверждение не пропустило; lost — разбор непринятых, в том же порядке, что never.
   */
  unconfirmedSummary() {
    let later = 0;
    const never = [];
    const lost = [];
    for (const [key, parsed] of this.unconfirmedKeys) {
      if (this.items.has(key)) later++;
      else {
        never.push(key);
        lost.push(parsed);
      }
    }
    const similar = [];
    for (const key of never) {
      for (const other of this.items.keys()) {
        if (other.length !== key.length) continue;
        const d = hamming(key, other);
        if (d > 0 && d <= 2) { similar.push([key, other, d]); break; }
      }
    }
    return { total: this.stats.unconfirmed, later, never, similar, lost };
  }

  remove(key) {
    const item = this.items.get(key);
    if (!item) return false;
    this.items.delete(key);
    this.order = this.order.filter((k) => k !== key);
    this.stats.accepted[item.kind]--;
    return true;
  }

  /** Второй проход по тем же коробкам: расхождение проходов показывает пропуски и ошибки чтения. */
  startSecondPass() {
    this.pass = 2;
    this.lastAcceptedAt = null;
  }

  /** Сравнение проходов. similar — пары ключей одной длины, различающихся в 1–2 знаках: вероятная ошибка чтения. */
  comparePasses() {
    const both = [];
    const onlyFirst = [];
    const onlySecond = [];
    for (const item of this.items.values()) {
      if (item.kind === 'other' || item.kind === 'gtin') continue;
      const a = item.passes.has(1);
      const b = item.passes.has(2);
      if (a && b) both.push(item.key);
      else if (a) onlyFirst.push(item.key);
      else onlySecond.push(item.key);
    }
    const similar = [];
    const lone = [...onlyFirst, ...onlySecond];
    const all = [...both, ...lone];
    for (const key of lone) {
      for (const other of all) {
        if (other === key || other.length !== key.length) continue;
        const d = hamming(key, other);
        if (d > 0 && d <= 2 && !similar.some((p) => p[0] === other && p[1] === key)) similar.push([key, other, d]);
      }
    }
    return { both, onlyFirst, onlySecond, similar };
  }

  list() {
    return this.order.map((k) => this.items.get(k));
  }

  counts() {
    return { ...this.stats.accepted, duplicates: this.stats.duplicates, total: this.order.length };
  }
}

function mergeParsed(into, from) {
  for (const field of ['batch', 'expiry', 'count', 'contentGtin']) {
    if (from[field] && !into[field]) into[field] = from[field];
  }
  for (const ai of from.ais || []) if (!into.ais.includes(ai)) into.ais.push(ai);
  if (from.gs1) into.gs1 = true;
  if (!from.noAi) delete into.noAi;
  if (from.hasCrypto) into.hasCrypto = true;
}

function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

/** Последние секунды: средняя за весь сеанс не показала бы ни что дал фонарик, ни где телефон начал застревать. */
class Recent {
  constructor(windowMs = 3000) {
    this.windowMs = windowMs;
    this.clear();
  }

  clear() {
    this.items = [];
    this.ms = 0;
  }

  /** @param {number} frames сколько кадров прошло за ms; @param {object} [parts] числа, по которым нужна средняя */
  add(frames, ms, now, parts) {
    this.items.push({ frames, ms, now, parts });
    while (now - this.items[0].now > this.windowMs) this.items.shift();
    this.ms = this.items.reduce((sum, i) => sum + i.ms, 0);
  }

  /** Кадров в секунду; 0 — замеров меньше чем за секунду. */
  fps() {
    return this.ms >= 1000 ? this.items.reduce((sum, i) => sum + i.frames, 0) * 1000 / this.ms : 0;
  }

  average() {
    const sums = {};
    for (const i of this.items) for (const [name, value] of Object.entries(i.parts)) sums[name] = (sums[name] || 0) + value;
    for (const name of Object.keys(sums)) sums[name] /= this.items.length;
    return sums;
  }
}

/**
 * Сколько кадров в секунду отдаёт сама камера — отдельно с фонариком и без него. Без этого замера не различить: кадров
 * мало, потому что их не даёт камера, или потому что не успевает страница. Счёт идёт по номеру показанного кадра
 * видео, поэтому кадры, до которых страница не дошла, тоже учтены.
 */
export class CameraRate {
  constructor() {
    this.reset();
  }

  reset() {
    this.off = { frames: 0, ms: 0 };
    this.on = { frames: 0, ms: 0 };
    this.recent = new Recent();
    this.last = null;
  }

  /** Камеру выключили: время до следующего кадра в счёт не идёт. */
  pause() {
    this.recent.clear();
    this.last = null;
  }

  /** @param {number} presented номер показанного кадра видео (presentedFrames); @param {boolean} torchOn горит ли фонарик */
  frame(presented, now, torchOn) {
    const prev = this.last;
    this.last = { presented, now };
    // Номер пошёл сначала — видео перезапустилось.
    if (!prev || presented <= prev.presented) return;
    const frames = presented - prev.presented;
    const ms = now - prev.now;
    const side = torchOn ? this.on : this.off;
    side.frames += frames;
    side.ms += ms;
    this.recent.add(frames, ms, now);
  }

  recentFps() {
    return this.recent.fps();
  }

  /**
   * @returns {{off: number, on: number, offMs: number, onMs: number}} кадров в секунду без фонарика и с ним и за какое
   * время измерено; 0 кадров — замеров меньше чем за секунду
   */
  summary() {
    const fps = (side) => (side.ms >= 1000 ? side.frames * 1000 / side.ms : 0);
    return { off: fps(this.off), on: fps(this.on), offMs: this.off.ms, onMs: this.on.ms };
  }
}

/** Замеры распознавания: сколько длится кадр и из чего складывается, сколько кадров успевает телефон и где он застревал. */
export class FrameStats {
  constructor(capacity = 3000) {
    this.capacity = capacity;
    this.reset();
  }

  reset() {
    this.times = [];
    this.parts = {};
    this.frames = 0;
    this.framesWithCode = 0;
    this.gaps = 0;
    this.activeMs = 0;
    this.longestGapMs = 0;
    this.slowest = null;
    this.lastFrameAt = null;
    this.recent = new Recent();
  }

  /** Камеру выключили: время до следующего кадра — не работа и не заминка. */
  pause() {
    this.recent.clear();
    this.lastFrameAt = null;
  }

  /**
   * @param {number} ms сколько длился кадр целиком
   * @param {number} found сколько кодов в нём прочитано
   * @param {Record<string, number>} [parts] из чего он сложился: название части → мс
   * @param {number} [cameraFps] сколько кадров в секунду в это время отдавала камера
   */
  frame(ms, found, now, parts = {}, cameraFps = 0) {
    const keep = (list, value) => {
      if (list.length >= this.capacity) list.shift();
      list.push(value);
    };
    this.frames++;
    if (found > 0) this.framesWithCode++;
    keep(this.times, ms);
    for (const [name, value] of Object.entries(parts)) keep(this.parts[name] || (this.parts[name] = []), value);
    if (this.lastFrameAt !== null) {
      const gap = now - this.lastFrameAt;
      this.gaps++;
      this.activeMs += gap;
      this.longestGapMs = Math.max(this.longestGapMs, gap);
      this.recent.add(1, gap, now, { ms, ...parts });
      const fps = this.recent.fps();
      // Самое медленное место: средние числа его прячут — телефон, который поработал и завис, в среднем выглядит сносно.
      if (this.recent.ms >= 2000 && (!this.slowest || fps < this.slowest.fps)) {
        const { ms: whole, ...rest } = this.recent.average();
        this.slowest = { fps, cameraFps, atMs: this.activeMs, ms: whole, parts: rest };
      }
    }
    this.lastFrameAt = now;
  }

  recentFps() {
    return this.recent.fps();
  }

  summary() {
    const sorted = [...this.times].sort((a, b) => a - b);
    return {
      frames: this.frames,
      framesWithCode: this.framesWithCode,
      medianMs: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      parts: Object.fromEntries(Object.entries(this.parts).map(([name, list]) => [name, median(list)])),
      fps: this.activeMs > 0 ? this.gaps * 1000 / this.activeMs : 0,
      activeMs: this.activeMs,
      longestGapMs: this.longestGapMs,
      slowest: this.slowest,
    };
  }
}

export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export function median(values) {
  return percentile([...values].sort((a, b) => a - b), 0.5);
}
