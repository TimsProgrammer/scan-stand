// Линейные коды под любым углом. Находит в кадре полосатые участки, выпрямляет их и отдаёт ровной полосой —
// её читает zxing.
//
// Зачем. zxing ищет линейный код вдоль строк и столбцов кадра. У номера коробки штрихи впятеро короче самого кода,
// поэтому уже при наклоне градусов в десять ни одна строка не пересекает их все, и код не читается. Коробки же
// лежат как попало, и поворачивать каждую под телефон — это не сканер.
//
// Как. У линейного кода перепады яркости все идут в одну сторону — поперёк штрихов. Кадр делится на клетки, в каждой
// считается, есть ли такое общее направление и какое оно. Соседние клетки с одним направлением — участок; его угол
// уточняется, и участок переписывается в полосу, где штрихи стоят прямо. Повёрнутый на 37° и вверх ногами код
// после этого ничем не отличается от ровного.
//
// Файл — обычный скрипт, а не модуль: его загружает поток распознавания (importScripts), в тестах — import.
(function (root) {
  'use strict';

  const LIMITS = {
    /** Сторона клетки, точек. Меньше — точнее края участка, больше — устойчивее направление. */
    cell: 16,
    /** Сила перепадов, с которой клетка считается: ниже — шум камеры и ребра картона. */
    minEnergy: 1500,
    /** Насколько перепады в клетке одного направления: 1 — идеальные полосы, 0 — в разные стороны (текст, DataMatrix). */
    minCoherence: 0.5,
    /** Участок короче этого кодом быть не может, точек. */
    minLength: 80,
    minCells: 5,
    /** Сколько участков проверять в одном кадре. */
    maxRegions: 6,
  };

  /**
   * Полосатые участки кадра, сильные — первыми.
   * @param {Uint8Array|Uint8ClampedArray} gray яркость, w×h
   * @returns {{cx: number, cy: number, angle: number, length: number, height: number}[]}
   *   angle — куда идёт код (поперёк штрихов), радианы; length — вдоль кода, height — вдоль штрихов
   */
  function find(gray, w, h) {
    const o = LIMITS;
    const S = o.cell;
    const cols = Math.floor((w - 2) / S);
    const rows = Math.floor((h - 2) / S);
    if (cols < 2 || rows < 1) return [];
    const n = cols * rows;
    const energy = new Float32Array(n);
    const c2 = new Float32Array(n);
    const s2 = new Float32Array(n);
    const good = new Uint8Array(n);
    const perCell = Math.ceil(S / 2) * Math.ceil(S / 2);
    const seeds = [];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        let xx = 0;
        let yy = 0;
        let xy = 0;
        // Каждая вторая точка по строкам и столбцам, строки со сдвигом: направление то же, работы вчетверо меньше.
        for (let dy = 0; dy < S; dy += 2) {
          let i = (row * S + dy + 1) * w + col * S + 1 + ((dy >> 1) & 1);
          for (let dx = 0; dx < S; dx += 2, i += 2) {
            const a = gray[i - w - 1];
            const b = gray[i - w + 1];
            const c = gray[i + w - 1];
            const d = gray[i + w + 1];
            const gx = 2 * (gray[i + 1] - gray[i - 1]) + b - a + d - c;
            const gy = 2 * (gray[i + w] - gray[i - w]) + c - a + d - b;
            xx += gx * gx;
            yy += gy * gy;
            xy += gx * gy;
          }
        }
        const k = row * cols + col;
        const e = (xx + yy) / perCell;
        if (e < o.minEnergy) continue;
        const dc = (xx - yy) / perCell;
        const ds = (2 * xy) / perCell;
        if (Math.sqrt(dc * dc + ds * ds) < o.minCoherence * e) continue;
        energy[k] = e;
        c2[k] = dc;
        s2[k] = ds;
        good[k] = 1;
        seeds.push(k);
      }
    }
    seeds.sort((a, b) => energy[b] - energy[a]);

    const regions = [];
    const stack = [];
    const members = [];
    for (const seed of seeds) {
      if (good[seed] !== 1) continue;
      let sumC = c2[seed];
      let sumS = s2[seed];
      stack.length = 0;
      members.length = 0;
      stack.push(seed);
      good[seed] = 2;
      while (stack.length) {
        const k = stack.pop();
        members.push(k);
        const row = (k / cols) | 0;
        const col = k - row * cols;
        // Через одну клетку: блик или заломленный скотч не должны разрывать код на части.
        for (let r = Math.max(0, row - 2); r <= Math.min(rows - 1, row + 2); r++) {
          for (let c = Math.max(0, col - 2); c <= Math.min(cols - 1, col + 2); c++) {
            const q = r * cols + c;
            if (good[q] !== 1) continue;
            // Направление клетки — в пределах 20° от направления участка (углы здесь удвоены).
            const dot = c2[q] * sumC + s2[q] * sumS;
            if (dot < 0.766 * Math.hypot(c2[q], s2[q]) * Math.hypot(sumC, sumS)) continue;
            good[q] = 2;
            sumC += c2[q];
            sumS += s2[q];
            stack.push(q);
          }
        }
      }
      if (members.length < o.minCells) continue;
      const angle = 0.5 * Math.atan2(sumS, sumC);
      const ux = Math.cos(angle);
      const uy = Math.sin(angle);
      let u0 = Infinity;
      let u1 = -Infinity;
      let v0 = Infinity;
      let v1 = -Infinity;
      let total = 0;
      for (const k of members) {
        const row = (k / cols) | 0;
        const x = (k - row * cols + 0.5) * S + 1;
        const y = (row + 0.5) * S + 1;
        const u = x * ux + y * uy;
        const v = -x * uy + y * ux;
        if (u < u0) u0 = u;
        if (u > u1) u1 = u;
        if (v < v0) v0 = v;
        if (v > v1) v1 = v;
        total += energy[k];
      }
      const length = u1 - u0 + S;
      const height = v1 - v0 + S;
      if (length < o.minLength) continue;
      const u = (u0 + u1) / 2;
      const v = (v0 + v1) / 2;
      regions.push({ cx: u * ux - v * uy, cy: u * uy + v * ux, angle, length, height, score: total * Math.min(1, length / (2 * height)) });
    }
    regions.sort((a, b) => b.score - a.score);
    return regions.slice(0, o.maxRegions);
  }

  /** Какая часть длины участка измеряется: крайние клетки захватывают поля этикетки. */
  const MIDDLE = 0.84;

  /**
   * Яркость поперёк штрихов: участок высотой band вокруг своей середины складывается вдоль направления angle. У верного
   * угла штрихи в сумме резкие, у неверного — расплываются.
   */
  function profile(gray, w, h, region, angle, band, lines) {
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const n = Math.floor(region.length * MIDDLE);
    const out = new Float32Array(n);
    for (let l = 0; l < lines; l++) {
      const v = band * ((l + 0.5) / lines - 0.5);
      let x = region.cx - (n / 2) * ux - v * uy + 0.5;
      let y = region.cy - (n / 2) * uy + v * ux + 0.5;
      for (let i = 0; i < n; i++, x += ux, y += uy) {
        const px = x < 0 ? 0 : x >= w ? w - 1 : x | 0;
        const py = y < 0 ? 0 : y >= h ? h - 1 : y | 0;
        out[i] += gray[py * w + px];
      }
    }
    return out;
  }

  function sharpness(p) {
    let sum = 0;
    for (let i = 1; i < p.length; i++) sum += (p[i] - p[i - 1]) * (p[i] - p[i - 1]);
    return sum;
  }

  /** Сколько раз тёмное сменяется светлым и обратно: у номера коробки — около 80, у края этикетки — единицы. */
  function countBars(p) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of p) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const step = (hi - lo) * 0.12;
    if (step < 2) return 0;
    let count = 0;
    let peak = p[0];
    let up = true;
    for (const v of p) {
      if (up ? v > peak : v < peak) peak = v;
      else if (Math.abs(v - peak) > step) {
        count++;
        up = !up;
        peak = v;
      }
    }
    return count;
  }

  /** Меньше перепадов, чем столько, у линейного кода не бывает: в самом коротком, EAN-8, их 44. С запасом на размытие. */
  const MIN_BARS = 16;

  /**
   * Полосы, похожие на коды, внутри участка. В участок попадают и соседние строки текста, и края этикетки, а на
   * заводской этикетке — два кода один под другим. Участок режется на слои вдоль кода, и соседние слои, где идут
   * штрихи, собираются в отдельные полосы.
   * @returns {{cx: number, cy: number, angle: number, length: number, height: number, sharp: number}[]}
   */
  function split(gray, w, h, region) {
    const n = Math.max(1, Math.round(region.height / 20));
    const step = region.height / n;
    /** Полоса из слоёв from…to: та же длина и угол, своя середина. */
    const band = (from, to) => {
      const v = ((from + to) / 2) * step - region.height / 2;
      return {
        cx: region.cx - v * Math.sin(region.angle), cy: region.cy + v * Math.cos(region.angle),
        angle: region.angle, length: region.length, height: (to - from) * step, sharp: 0,
      };
    };
    const layers = [];
    let top = 0;
    for (let i = 0; i < n; i++) {
      const p = profile(gray, w, h, band(i, i + 1), region.angle, Math.min(12, step), 5);
      const sharp = sharpness(p);
      top = Math.max(top, sharp);
      layers.push({ sharp, bars: countBars(p) });
    }
    const codes = [];
    let from = -1;
    for (let i = 0; i <= n; i++) {
      const striped = i < n && layers[i].bars >= MIN_BARS && layers[i].sharp >= top * 0.22;
      if (striped && from < 0) from = i;
      if (striped || from < 0) continue;
      const code = band(from, i);
      for (let j = from; j < i; j++) code.sharp += layers[j].sharp;
      codes.push(code);
      from = -1;
    }
    return codes;
  }

  /**
   * Угол точнее: у частых штрихов направление перепадов на сетке точек уходит на несколько градусов.
   * @returns {boolean} есть ли в полосе штрихи — false у края этикетки, который под верным углом один
   */
  function refine(gray, w, h, code) {
    const deg = Math.PI / 180;
    const height = Math.min(code.height * 0.8, 70);
    let best = profile(gray, w, h, code, code.angle, height, 12);
    let bestValue = sharpness(best);
    for (const [step, reach] of [[3, 3], [1, 2], [0.5, 2]]) {
      const from = code.angle;
      for (let i = -reach; i <= reach; i++) {
        if (i === 0) continue;
        const p = profile(gray, w, h, code, from + i * step * deg, height, 12);
        const value = sharpness(p);
        if (value <= bestValue) continue;
        bestValue = value;
        best = p;
        code.angle = from + i * step * deg;
      }
    }
    code.bars = countBars(best);
    return code.bars >= MIN_BARS;
  }

  /**
   * Чёткому коду резкость вредит, размытому без неё не прочитаться, а каков он — заранее не известно. Поэтому строки
   * полосы идут вперемешку: без резкости и с четырьмя её видами — [сила, на сколько точек кадра]. zxing читает каждую
   * строку сам по себе и берёт код, который совпал хотя бы в двух.
   */
  const SHARPEN = [[0, 1], [0.6, 1], [1.5, 1], [1, 2], [3, 2]];

  /** Мягкая резкость. Сильная вытягивает и то, чего в размытом коде уже нет; мягкая почти не ошибается. */
  const MILD = [[0, 1], [0.3, 1], [0.6, 1]];

  /**
   * По скольку точек вдоль штриха складывать. Вдоль него яркость одна и та же, поэтому сумма гасит шум — а в полумраке
   * кадр шумный, и без длинных сумм код не прочитать. Но у этикетки, снятой сбоку, штрихи наклонены, и длинная сумма их
   * смазывает: тогда выручает короткая. Что нужно этому кадру, заранее не известно, поэтому в полосе есть все три.
   */
  const SUMS = [3, 9, 27];

  /** Больше строк кадра на один код не берём: шум и так погашен, а время идёт. */
  const MAX_LINES = 120;

  /** Накопленные суммы строк. Память выделяется один раз: новая на каждый кадр — это мегабайты мусора в секунду. */
  let sums = new Float32Array(0);

  /** Резкость вдоль кода: узкие штрихи, которые размыла камера, снова отделяются от соседних. */
  function sharpen(line, r, amount) {
    const src = line.slice();
    for (let i = r; i < line.length - r; i++) line[i] = src[i] + amount * (2 * src[i] - src[i - r] - src[i + r]);
  }

  /**
   * Ровный контраст: самое тёмное рядом — 0, самое светлое — 255. zxing делит строку на чёрное и белое одним порогом
   * на всю длину, поэтому тень от телефона, блик на скотче или картон рядом с этикеткой сбивали бы его.
   * @param {number} reach шаг, с которым измеряется контраст: около двух штрихов. Больше — граница тени портит соседние
   *   штрихи, меньше — внутри широкого штриха не с чем сравнивать.
   */
  function level(line, reach) {
    const n = Math.ceil(line.length / reach);
    const lo = new Float32Array(n + 2).fill(Infinity);
    const hi = new Float32Array(n + 2).fill(-Infinity);
    for (let i = 0; i < line.length; i++) {
      const b = ((i / reach) | 0) + 1;
      if (line[i] < lo[b]) lo[b] = line[i];
      if (line[i] > hi[b]) hi[b] = line[i];
    }
    let top = 0;
    const from = new Float32Array(n + 2);
    const to = new Float32Array(n + 2);
    for (let b = 1; b <= n; b++) {
      top = Math.max(top, hi[b] - lo[b]);
      from[b] = Math.min(lo[b - 1], lo[b], lo[b + 1]);
      to[b] = Math.max(hi[b - 1], hi[b], hi[b + 1]);
    }
    from[0] = from[1];
    to[0] = to[1];
    from[n + 1] = from[n];
    to[n + 1] = to[n];
    for (let i = 0; i < line.length; i++) {
      // Между серединами соседних отрезков границы меняются плавно.
      const q = i / reach + 0.5;
      const b = q | 0;
      const f = q - b;
      const dark = from[b] * (1 - f) + from[b + 1] * f;
      const light = to[b] * (1 - f) + to[b + 1] * f;
      // Ровное место без штрихов остаётся ровным, а не превращается в растянутый шум.
      line[i] = 255 * (1 - (light - line[i]) / Math.max(light - dark, top * 0.35, 1));
    }
  }

  /**
   * Код, переписанный ровной полосой: слева направо, штрихи сверху вниз.
   * @param {object} code полоса из split() после refine()
   * @param {number[][]} kinds виды резкости, строки чередуются по ним: SHARPEN или MILD
   * @returns {{data: Uint8ClampedArray, width: number, height: number, toFrame: (x: number, y: number) => {x: number, y: number}}}
   *   data — RGBA, как его принимает zxing; toFrame переводит точку полосы обратно в кадр
   */
  function straighten(gray, w, h, code, kinds) {
    const ux = Math.cos(code.angle);
    const uy = Math.sin(code.angle);
    // Поля: zxing нужны чистые поля по краям кода, а крайние клетки участка могли в него не попасть.
    const margin = Math.max(28, code.length * 0.16);
    const span = code.length + 2 * margin;
    // Мелкий код растягивается: по штриху в полторы точки распознаватель промахивается, по штриху в три — нет.
    const k = code.length < 520 ? 2 : code.length < 900 ? 1.5 : 1;
    const width = Math.round(span * k);
    const height = Math.max(15, Math.min(40, Math.round(code.height / 3)));
    const tall = code.height * 0.94;
    // Строка sums — сумма всех строк кода выше неё: сложить любой их ряд — это одно вычитание.
    const lines = Math.max(height, Math.min(MAX_LINES, Math.round(tall)));
    if (sums.length < (lines + 1) * width) sums = new Float32Array((lines + 1) * width);
    sums.fill(0, 0, width);
    for (let l = 0; l < lines; l++) {
      const v = tall * ((l + 0.5) / lines - 0.5);
      let x = code.cx - (span / 2) * ux - v * uy;
      let y = code.cy - (span / 2) * uy + v * ux;
      const dx = ux / k;
      const dy = uy / k;
      for (let i = l * width, end = i + width; i < end; i++, x += dx, y += dy) {
        const cx = x < 0 ? 0 : x > w - 1.001 ? w - 1.001 : x;
        const cy = y < 0 ? 0 : y > h - 1.001 ? h - 1.001 : y;
        const x0 = cx | 0;
        const y0 = cy | 0;
        const fx = cx - x0;
        const fy = cy - y0;
        const p = y0 * w + x0;
        sums[i + width] = sums[i] + (gray[p] * (1 - fx) + gray[p + 1] * fx) * (1 - fy) + (gray[p + w] * (1 - fx) + gray[p + w + 1] * fx) * fy;
      }
    }
    const reach = 2 * k * code.length * MIDDLE / code.bars;
    const data = new Uint8ClampedArray(width * height * 4);
    const line = new Float32Array(width);
    for (let row = 0; row < height; row++) {
      const middle = ((row + 0.5) / height) * lines;
      const half = (SUMS[((row / kinds.length) | 0) % SUMS.length] * lines) / tall / 2;
      const from = Math.max(0, Math.round(middle - half));
      const to = Math.max(from + 1, Math.min(lines, Math.round(middle + half)));
      for (let i = 0, a = from * width, b = to * width; i < width; i++, a++, b++) line[i] = sums[b] - sums[a];
      const [amount, wide] = kinds[row % kinds.length];
      if (amount) sharpen(line, Math.round(k * wide), amount);
      level(line, reach);
      let q = row * width * 4;
      for (let i = 0; i < width; i++, q += 4) {
        const value = line[i];
        data[q] = value;
        data[q + 1] = value;
        data[q + 2] = value;
        data[q + 3] = 255;
      }
    }
    return {
      data, width, height,
      toFrame(x, y) {
        const u = x / k - span / 2;
        const v = tall * (y / height - 0.5);
        return { x: code.cx + u * ux - v * uy, y: code.cy + u * uy + v * ux };
      },
    };
  }

  /** Сколько полос кадра проверять. На фото коробок со склада настоящий код всегда был самой сильной из них. */
  const MAX_CODES = 5;

  /**
   * Все линейные коды кадра.
   *
   * У Code 128 своя надёжная проверка, а контрольная цифра штрих-кода товара пропускает каждую десятую ошибку, и размытый
   * код может раз за разом читаться одинаково неверно. Поэтому такой код принимается, если он совпал больше чем в трети
   * строк (на 34 тысячах кадров ложный набирал не больше 29%) или если то же самое прочитала мягкая резкость.
   * @param {Uint8Array|Uint8ClampedArray} gray яркость, w×h
   * @param {(strip: {data: Uint8ClampedArray, width: number, height: number}) => Promise<object[]>} readStrip
   *   чем читать ровную полосу: zxing с настройками linearOptions()
   * @returns {Promise<{read: object, points: {x: number, y: number}[]}[]>} прочитанное и четыре угла кода в кадре
   */
  async function read(gray, w, h, readStrip) {
    const codes = find(gray, w, h).flatMap((region) => split(gray, w, h, region));
    codes.sort((a, b) => b.sharp - a.sharp);
    const found = new Map();
    for (const code of codes.slice(0, MAX_CODES)) {
      if (!refine(gray, w, h, code)) continue;
      const strip = straighten(gray, w, h, code, SHARPEN);
      let mild = null;
      for (const r of await readStrip(strip)) {
        const key = r.format + ' ' + r.text;
        if (found.has(key)) continue;
        if (r.format !== 'Code128' && r.lineCount <= strip.height / 3) {
          mild = mild || await readStrip(straighten(gray, w, h, code, MILD));
          if (!mild.some((m) => m.format === r.format && m.text === r.text)) continue;
        }
        const x0 = r.position.topLeft.x;
        const x1 = r.position.topRight.x;
        found.set(key, {
          read: r,
          points: [strip.toFrame(x0, 0), strip.toFrame(x1, 0), strip.toFrame(x1, strip.height), strip.toFrame(x0, strip.height)],
        });
      }
    }
    return [...found.values()];
  }

  root.Stripes = { read };
})(globalThis);
