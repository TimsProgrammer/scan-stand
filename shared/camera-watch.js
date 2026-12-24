// Камера, которая устаёт. На складе (Xiaomi 14, 24.12.2026) первые минуты кадров достаточно, а потом телефон отдаёт их
// всё реже. Здесь — как это заметить, как измерить, помогло ли средство, и как записать ход сеанса.

const at = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
const ascending = (list) => [...list].sort((a, b) => a - b);

/** Замер камеры: сколько кадров доходит до страницы, сколько их было у камеры и ровно ли они идут. */
export class CameraSample {
  constructor() {
    this.restart();
  }

  restart() {
    this.first = null;
    this.last = null;
    this.steps = [];
  }

  /**
   * @param {number} presented номер показанного кадра видео (presentedFrames)
   * @param {number} mediaTime когда он снят, в секундах
   * @param {number} [shot] сколько кадров браузер получил от камеры с её включения; undefined — браузер этого не считает
   */
  arrived(presented, mediaTime, now, shot) {
    const prev = this.last;
    this.last = { presented, mediaTime, now, shot };
    // Номер пошёл сначала — видео перезапустилось.
    if (!prev || presented <= prev.presented) {
      this.first = this.last;
      this.steps = [];
      return;
    }
    // Промежуток между соседними кадрами: ровный — столько снимает камера, рваный — кадры теряются по дороге.
    if (presented === prev.presented + 1 && mediaTime > prev.mediaTime) this.steps.push((mediaTime - prev.mediaTime) * 1000);
  }

  /** @param {number} now конец замера: если под конец кадров не было, это тоже время */
  summary(now) {
    const ms = this.first ? now - this.first.now : 0;
    const steps = ascending(this.steps);
    const rate = (name) => (ms >= 500 ? Math.max(0, this.last[name] - this.first[name]) * 1000 / ms : 0);
    return {
      ms, fps: rate('presented'), shotFps: this.first && this.first.shot !== undefined ? rate('shot') : null,
      stepMs: at(steps, 0.5), stepFrom: at(steps, 0.1), stepTo: at(steps, 0.9),
    };
  }
}

/** Замечает, что кадров стало мало. Только замечает: что с этим делать, решает страница. */
export class DropWatch {
  /**
   * @param {object} [options] windowMs — за сколько меряется частота; fallen — какая доля от лучшей уже мало;
   *   tooFew — мало в любом случае, даже если лучше и не было; inARow — сколько замеров подряд: один бывает случайным
   */
  constructor(options = {}) {
    this.opt = { windowMs: 3000, fallen: 0.6, tooFew: 12, inARow: 2, ...options };
    this.sample = new CameraSample();
    this.reset();
  }

  reset() {
    /** Лучшая частота с тех пор, как камеру включил человек. */
    this.best = 0;
    this.pause();
  }

  /** Условия поменялись: начатый замер не годится. */
  pause() {
    this.sample.restart();
    this.low = 0;
    this.heardAt = null;
  }

  /** Очередной кадр камеры, как в CameraSample.arrived. @returns {object|null} кадров стало мало: итог замера и best */
  frame(presented, mediaTime, now, shot) {
    this.heardAt = now;
    this.sample.arrived(presented, mediaTime, now, shot);
    const seen = this.sample.summary(now);
    if (seen.ms < this.opt.windowMs) return null;
    this.sample.restart();
    this.best = Math.max(this.best, seen.fps);
    this.low = seen.fps < Math.max(this.best * this.opt.fallen, this.opt.tooFew) ? this.low + 1 : 0;
    if (this.low < this.opt.inARow) return null;
    this.pause();
    return { ...seen, best: this.best };
  }

  /** Раз в секунду: если камера замерла совсем, кадры об этом не скажут. @returns как у frame */
  silent(now) {
    if (this.heardAt === null) this.heardAt = now;
    if (now - this.heardAt < this.opt.windowMs) return null;
    const seen = new CameraSample().summary(now);
    this.pause();
    return { ...seen, best: this.best };
  }
}

/** Ход сеанса по времени. Средние за всё время прячут, что к концу стало хуже. */
export class Timeline {
  constructor(stepMs = 15000) {
    this.stepMs = stepMs;
    this.reset();
  }

  reset() {
    this.rows = [];
    /** Сколько камера проработала; паузы не в счёт. */
    this.activeMs = 0;
    this.pause();
  }

  /** Камеру выключили: пауза в счёт не идёт. */
  pause() {
    this.prev = null;
  }

  /**
   * Раз в секунду.
   * @param {object} counters счётчики с включения камеры: shot — получено от камеры (undefined — браузер не считает),
   *   came — дошло до страницы, read — разобрано
   */
  tick(now, counters, torch) {
    const prev = this.prev;
    this.prev = { now, ...counters };
    if (!prev) return;
    const ms = now - prev.now;
    // Счёт пошёл сначала — камеру включили заново; секунда растянулась — страницу усыпили.
    if (counters.came < prev.came || counters.read < prev.read || ms > 5000) return;
    const row = this.row();
    this.activeMs += ms;
    row.ms += ms;
    row.came += counters.came - prev.came;
    row.read += counters.read - prev.read;
    if (counters.shot >= prev.shot) {
      row.shot += counters.shot - prev.shot;
      row.shotMs += ms;
    }
    if (torch) row.torch = true;
  }

  row() {
    const last = this.rows[this.rows.length - 1];
    if (last && last.ms < this.stepMs) return last;
    const row = { ms: 0, came: 0, read: 0, shot: 0, shotMs: 0, torch: false, times: [], whites: [], marks: [] };
    this.rows.push(row);
    return row;
  }

  /** Кадр разобран. @param {number} ms сколько искали коды; @param {number} [white] яркость этикетки, 0–255 */
  decoded(ms, white) {
    const row = this.row();
    row.times.push(ms);
    if (white !== undefined) row.whites.push(white);
  }

  /** Что произошло в это время. */
  mark(text) {
    this.row().marks.push(text);
  }

  /** @param {number} limit больше строк не отдаёт: длинный сеанс сворачивается крупнее */
  summary(limit = 16) {
    const every = Math.ceil(this.rows.length / limit);
    const out = [];
    let endMs = 0;
    for (let i = 0; i < this.rows.length; i += every) {
      const group = this.rows.slice(i, i + every);
      const sum = (name) => group.reduce((total, row) => total + row[name], 0);
      const middle = (name) => at(ascending(group.flatMap((row) => row[name])), 0.5);
      const ms = sum('ms');
      endMs += ms;
      if (ms < 1000) continue;
      out.push({
        endMs, came: sum('came') * 1000 / ms, read: sum('read') * 1000 / ms, shot: sum('shotMs') ? sum('shot') * 1000 / sum('shotMs') : null,
        decodeMs: middle('times'), white: middle('whites'), torch: group.some((row) => row.torch), marks: group.flatMap((row) => row.marks),
      });
    }
    return out;
  }
}
