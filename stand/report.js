// Отчёт стенда одним текстом: его копируют и присылают разработчику. Чистая функция — проверяется в Node.
//
// В отчёте нет ни криптохвостов, ни полных номеров: коробка — последние 6 цифр, упаковка — GTIN и 4 знака
// серийного номера. Этого хватает, чтобы понять, что зашито в этикетках и как быстро они читаются.

import { maskKey, shapeOf, kindLabel, formatLabel, expiryLabel } from '../shared/scan-core.js';
import { median, ONE_READ } from '../shared/scan-session.js';

const KIND_ORDER = ['box', 'unit', 'gtin', 'other'];
/** Отчёт присылают одним сообщением Telegram, а в нём 4096 знаков. */
const MAX_CHARS = 4000;
/** Сколько видов этикеток показывать, и сколько из них — постороннего: у каждого чужого кода строение своё. */
const MAX_KINDS = 14;
const MAX_OTHER_KINDS = 6;
/** Сколько знаков виды постороннего оставляют ходу сеанса и последним кодам. */
const ROOM_AFTER_KINDS = 700;

export function num(value, digits = 0) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits).replace('.', ',');
}

/** «1 раз», «2 раза», «5 раз». */
export function plural(n, one, few, many) {
  const tens = Math.abs(n) % 100;
  const units = tens % 10;
  if (tens > 10 && tens < 20) return many;
  if (units === 1) return one;
  if (units >= 2 && units <= 4) return few;
  return many;
}

function stamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getDate())}.${p(date.getMonth() + 1)}.${date.getFullYear()} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** Из чего складывается кадр. Порядок — как идёт работа. */
const PARTS = [
  ['copy', 'копирование'], ['matrix', 'квадратные коды'], ['linear', 'линейные'], ['detect', 'распознавание'], ['wait', 'ожидание'],
];

function partsText(parts) {
  return PARTS.filter(([name]) => parts && parts[name] !== undefined).map(([name, label]) => `${label} ${num(parts[name])}`).join(', ');
}

/** Частота: мелкая — с десятыми, иначе 5,1 и 5,4 не различить. */
function fpsText(fps) {
  return fps === null || fps === undefined ? '—' : num(fps, fps < 9.95 ? 1 : 0);
}

/** Ход сеанса: с какой минуты стало хуже и где теряются кадры. */
function timelineLines(rows) {
  let from = 0;
  return rows.map((r) => {
    const span = `${num(from / 1000)}–${num(r.endMs / 1000)} с`;
    from = r.endMs;
    return ' ' + [
      `${span}: ${fpsText(r.shot)} / ${fpsText(r.came)} / ${fpsText(r.read)}`,
      r.decodeMs ? `${num(r.decodeMs)} мс` : null,
      r.white ? `ярк. ${num(r.white)}` : null,
      r.torch ? 'фонарик' : null,
      ...new Set(r.marks),
    ].filter(Boolean).join('; ');
  });
}

/** Промежутки между кадрами, в процентах. Виды — см. CameraSample.gaps. */
const GAPS = [['1', '33 мс'], ['2', '67 мс'], ['3', '100 мс'], ['more', 'больше'], ['off', 'не кратно 33']];

function gapsText(gaps) {
  const total = gaps ? Object.values(gaps).reduce((sum, n) => sum + n, 0) : 0;
  if (!total) return null;
  return 'между кадрами: ' + GAPS.filter(([kind]) => gaps[kind]).map(([kind, label]) => `${label} — ${num(gaps[kind] * 100 / total)}%`).join(', ');
}

/** Когда кадров стало мало, как они при этом шли, что страница пробовала и что помогло. */
function dropText(d, startHz) {
  const seen = [
    d.shotFps === null || d.shotFps === undefined ? null : `от камеры — ${fpsText(d.shotFps)}`,
    gapsText(d.gaps),
    d.autoMs ? `выдержка телефона — ${num(d.autoMs, d.autoMs < 10 ? 1 : 0)} мс` : null,
    d.screenHz ? `экран обновляется ${num(d.screenHz)} ${plural(Math.round(d.screenHz), 'раз', 'раза', 'раз')} в секунду` + (startHz ? `, в начале — ${num(startHz)}` : '') : null,
  ].filter(Boolean).join('; ');
  const tried = d.tried.map((t) => `${t.name}${t.seen ? ` (${t.seen})` : ''} — ${t.fps === null ? 'не вышло' : fpsText(t.fps)}`).join('; ');
  const end = d.helped ? `Помогло: ${d.helped}` + (d.heldMs ? `, ${d.holds ? 'держится' : 'продержалось'} ${num(d.heldMs / 1000)} с` : '') : 'Не помогло ничего';
  return ` — на ${num(d.atMs / 1000)}-й секунде: ${fpsText(d.fps)} вместо ${fpsText(d.best)}${seen && '; ' + seen}. ` +
    (tried ? `Пробовала: ${tried}. ${end}` : 'Ничего испробовать не успела');
}

function formatsOf(item) {
  return [...item.formats].sort().map(formatLabel).join(' + ');
}

/**
 * @param {object} d
 * @param {string} d.version версия стенда
 * @param {Date} d.when
 * @param {object} d.env среда: telegram ({platform, version} или null), userAgent, model, screen, cores, memory
 * @param {object|null} d.camera камера: label, width, height, fps, torch, zoom, focusModes, iso — если выдержку можно задать, most — наибольшая картинка
 * @param {object} d.decoder распознаватель: kind, version, initMs, source (откуда берётся кадр), canvasReason, nativeSupported, nativeReason
 * @param {object} d.settings настройки: roi, resolution, confirmReads, tryHarder
 * @param {{w: number, h: number}|null} d.area размер распознаваемой области в точках
 * @param {object} d.frames итог FrameStats.summary()
 * @param {{count: number, maxMs: number}|null} [d.stalls] сколько раз замирала сама страница; null — браузер не измеряет
 * @param {{off: number, on: number, offMs: number, onMs: number}} [d.rate] итог CameraRate.summary(): что отдаёт сама камера
 * @param {import('../shared/camera-watch.js').Timeline} [d.line] ход сеанса
 * @param {number} [d.startHz] как часто обновлялся экран в начале работы
 * @param {object[]} [d.drops] когда кадров становилось мало: atMs, итог замера, autoMs, screenHz, tried — что пробовали, helped, heldMs, holds
 * @param {{barPx: number[], boxSide: number[], unitSide: number[]}} [d.sizes] размеры прочитанных кодов в кадре
 * @param {import('../shared/scan-session.js').ScanSession} d.session
 * @param {number|null} d.firstReadMs время от включения камеры до первого принятого кода
 */
export function buildReport(d) {
  const lines = [];
  const s = d.session;
  const counts = s.counts();
  lines.push(`СТЕНД СКАНЕРА ${d.version} · ${stamp(d.when)}`);

  const env = d.env || {};
  lines.push('Среда: ' + (env.telegram
    ? `Telegram ${env.telegram.platform || '?'}, Mini Apps ${env.telegram.version || '?'}`
    : 'браузер, не Telegram'));
  if (env.model) lines.push('Телефон: ' + env.model);
  if (env.userAgent) lines.push('Браузер: ' + env.userAgent);
  const hw = [];
  if (env.screen) hw.push('экран ' + env.screen);
  if (env.cores) hw.push('ядер ' + env.cores);
  if (env.memory) hw.push('память ' + env.memory + ' ГБ');
  if (env.battery) hw.push(`заряд ${num(env.battery.level * 100)}%` + (env.battery.charging ? ', заряжается' : ''));
  if (hw.length) lines.push('Устройство: ' + hw.join(', '));

  if (d.camera) {
    const c = d.camera;
    const parts = [`${c.width}×${c.height}`];
    if (c.fps) parts.push(num(c.fps) + ' к/с');
    parts.push('фонарик ' + (c.torch ? 'есть' : 'нет'));
    parts.push(c.zoom
      ? `приближение ${num(c.zoom.min, 1)}–${num(c.zoom.max, 1)}` + (c.zoomNow ? ` (сейчас ${num(c.zoomNow, 1)})` : '')
      : 'приближения нет');
    parts.push(c.focusModes && c.focusModes.length ? 'фокус: ' + c.focusModes.join('/') : 'фокус не управляется');
    parts.push(c.iso ? `выдержку задать можно (ISO ${num(c.iso.min)}–${num(c.iso.max)})` : 'выдержку задать нельзя');
    if (c.most) parts.push(`умеет до ${c.most.width}×${c.most.height}` + (c.most.fps ? ` и до ${num(c.most.fps)} к/с` : ''));
    lines.push('Камера: ' + parts.join(', ') + (c.label ? ` («${c.label}»)` : ''));
    if (c.count > 1) lines.push(`Камер у телефона: ${c.count}, выбрана №${c.index + 1}`);
  } else {
    lines.push('Камера: не включалась');
  }

  const dec = d.decoder || {};
  lines.push('Распознаватель: ' + (dec.kind === 'native'
    ? 'встроенный в телефон'
    : `zxing-wasm ${dec.version || ''}`.trim()) +
    (dec.initMs ? `, запуск ${num(dec.initMs)} мс` : '') +
    (!dec.source ? '' : dec.source === 'холст'
      ? '; кадр берётся через холст' + (dec.canvasReason ? ` (${dec.canvasReason})` : '')
      : `; кадр берётся прямо из видео (${dec.source})`) +
    (dec.gray === false ? '; серую картинку zxing не берёт, кадр идёт через RGBA' : ''));
  lines.push('Встроенный распознаватель: ' + (dec.nativeSupported && dec.nativeSupported.length
    ? 'читает ' + dec.nativeSupported.join(', ')
    : 'нет' + (dec.nativeReason ? ` (${dec.nativeReason})` : '')));

  const st = d.settings || {};
  const asked = { 720: '1280×720', 1080: '1920×1080', max: 'наибольшее' }[st.resolution];
  lines.push('Настройки: ' + [
    asked ? 'запрошено разрешение ' + asked : null,
    st.roi === false ? 'весь кадр' : 'область в рамке',
    d.area ? `${d.area.w}×${d.area.h} точек` : null,
    `линейный код с ${st.confirmReads || 1}-го чтения`,
    dec.kind === 'native' ? null : (st.tryHarder === false ? 'быстрый поиск' : 'усиленный поиск'),
  ].filter(Boolean).join(', '));

  const f = d.frames || {};
  lines.push('Кадры: ' + (f.activeMs ? `за ${num(f.activeMs / 1000)} с ` : '') +
    `обработано ${f.frames || 0}, с кодом ${f.framesWithCode || 0}; кадров в секунду — ${num(f.fps, 1)}`);
  if (f.frames) lines.push(`Кадр — ${num(f.medianMs)} мс (95% — до ${num(f.p95Ms)} мс): ${partsText(f.parts)}`);
  // Телефон медленный: квадратные и линейные коды пробовали искать одновременно.
  if (dec.threads) {
    const t = dec.threads;
    const cam = t.camera;
    const tries = ((t.earlier && t.earlier.length) || 0) + 1;
    const earlier = (t.earlier || []).map((e) => `${num(e.after)} мс против ${num(e.before)}`).join(', ');
    lines.push(t.helped
      ? `Распознавание в два потока: кадр — ${num(t.after)} мс вместо ${num(t.before)}` +
        (earlier ? ` (${tries === 2 ? 'со' : 'с'} ${tries}-й пробы; до того — ${earlier})` : '')
      : cam
        ? `Второй поток распознавания отключён: с ним камера отдавала ${num(cam.after)} кадров в секунду вместо ${num(cam.before)}`
        : t.again
          ? `Второй поток распознавания пока не помог: кадр — ${num(t.after)} мс против ${num(t.before)} в один; проба повторится`
          : `Второй поток распознавания не помог: кадр — ${num(t.after)} мс против ${num(t.before)} в один` +
            (earlier ? ` (проб: ${tries})` : '') + '; отключён');
  }
  if (f.slowest) {
    const at = f.slowest;
    lines.push(`Самые медленные 3 секунды — на ${num(at.atMs / 1000)}-й: ${num(at.fps, 1)} кадра в секунду` +
      (at.cameraFps ? `, камера отдавала ${num(at.cameraFps, 1)}` : '') + `; кадр — ${num(at.ms)} мс: ${partsText(at.parts)}`);
    lines.push(`Самая долгая заминка между кадрами — ${num(f.longestGapMs / 1000, 1)} с` + (!d.stalls ? '' : d.stalls.count
      ? `; страница замирала дольше чем на 50 мс: ${d.stalls.count} ${plural(d.stalls.count, 'раз', 'раза', 'раз')}, самое долгое — ${num(d.stalls.maxMs)} мс`
      : '; страница ни разу не замирала'));
  }
  // Камера отдаёт больше, чем разобрано, — не успевает страница; столько же — больше взять неоткуда.
  const rate = d.rate || {};
  const rates = [
    rate.off ? `без фонарика — ${num(rate.off, 1)} (за ${num(rate.offMs / 1000)} с)` : null,
    rate.on ? `с фонариком — ${num(rate.on, 1)} (за ${num(rate.onMs / 1000)} с)` : null,
  ].filter(Boolean);
  lines.push('Камера отдаёт кадров в секунду: ' + (rates.join(', ') || 'не измерено'));
  if (d.line && d.line.first.length) {
    lines.push('Кадров в каждую из первых секунд: ' + d.line.first.map((n) => num(n)).join(' '));
  }
  if (d.drops && d.drops.length) {
    // В первый раз страница пробует всё, а последний показывает, чем кончилось.
    const shown = d.drops.length > 2 ? [d.drops[0], d.drops[d.drops.length - 1]] : d.drops;
    lines.push(`Кадров становилось мало — ${d.drops.length} ${plural(d.drops.length, 'раз', 'раза', 'раз')}` +
      (shown.length < d.drops.length ? ', первый и последний:' : ':'), ...shown.map((x) => dropText(x, d.startHz)));
  }

  const sz = d.sizes || {};
  const sizeParts = [];
  if (sz.barPx && sz.barPx.length) {
    sizeParts.push(`штрих номера коробки — ${num(median(sz.barPx), 1)} точки (самый мелкий — ${num(Math.min(...sz.barPx), 1)})`);
  }
  if (sz.boxSide && sz.boxSide.length) {
    sizeParts.push(`квадратный код коробки — сторона ${num(median(sz.boxSide))} точек (от ${num(Math.min(...sz.boxSide))})`);
  }
  if (sz.unitSide && sz.unitSide.length) {
    sizeParts.push(`код упаковки — сторона ${num(median(sz.unitSide))} точек (от ${num(Math.min(...sz.unitSide))})`);
  }
  if (sizeParts.length) lines.push('Размер кодов в кадре: ' + sizeParts.join('; '));

  lines.push(`Принято: коробок ${counts.box}, упаковок ${counts.unit}, штрих-кодов товара ${counts.gtin}, ` +
    `постороннего ${counts.other}; повторов ${counts.duplicates}`);
  const iv = s.stats.intervals;
  lines.push(iv.length
    ? `Темп: между новыми кодами ${num(median(iv) / 1000, 1)} с (промежутков: ${iv.length})`
    : 'Темп: мало данных — нужно хотя бы два кода подряд');
  if (d.firstReadMs !== null && d.firstReadMs !== undefined) {
    lines.push(`Первый код — через ${num(d.firstReadMs / 1000, 1)} с после включения камеры`);
  }

  const rejected = Object.entries(s.stats.rejected);
  const reasons = { 'sscc-check': 'контрольная цифра коробки', 'gtin-check': 'контрольная цифра GTIN', empty: 'пустой код' };
  lines.push('Отброшено: ' + (rejected.length
    ? rejected.map(([r, n]) => `${reasons[r] || r} — ${n}`).join(', ')
    : 'ничего'));
  const u = s.unconfirmedSummary();
  // Что именно не принято: по хвостам видно, были ли это настоящие коды, которым не хватило второго чтения.
  const lost = u.lost.slice(0, 4).map((parsed) => `${kindLabel(parsed.kind)} ${maskKey(parsed)}`).join(', ') +
    (u.lost.length > 4 ? ` и ещё ${u.lost.length - 4}` : '');
  lines.push(`Линейные коды, прочитанные один раз и не подтверждённые: ${u.total}` +
    (u.total ? ` (потом приняты — ${u.later}, так и не приняты — ${u.never.length}${lost ? ': ' + lost : ''}; ` +
      `похожи на принятые — ${u.similar.length})` : ''));
  const single = s.list().filter((item) => item.single).length;
  if (single) {
    lines.push(`Номера коробок, принятые с одного чтения линейного кода: ${single} (телефон медленный; код совпал не меньше чем в ` +
      `${ONE_READ.lines} строках полосы)`);
  }

  if (s.pass === 2) {
    const cmp = s.comparePasses();
    lines.push(`Два прохода: совпало ${cmp.both.length}, только в первом ${cmp.onlyFirst.length}, ` +
      `только во втором ${cmp.onlySecond.length}, похожих пар ${cmp.similar.length}`);
  } else {
    lines.push('Два прохода: второй не делали');
  }

  // Что зашито в этикетках: вид, строение и чем читается.
  const groups = new Map();
  for (const item of s.list()) {
    const key = item.kind + '|' + shapeOf(item.parsed) + '|' + formatsOf(item);
    const g = groups.get(key) || { kind: item.kind, shape: shapeOf(item.parsed), formats: formatsOf(item), n: 0, extra: new Set() };
    g.n++;
    if (item.parsed.batch) g.extra.add('серия');
    if (item.parsed.expiry) g.extra.add('срок');
    if (item.parsed.count) g.extra.add('количество');
    if (item.parsed.contentGtin) g.extra.add('товар');
    groups.set(key, g);
  }
  const ordered = [...groups.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.n - a.n);
  lines.push('Что в этикетках:');
  if (!ordered.length) lines.push(' — пока ничего не отсканировано');
  const roomLeft = () => MAX_CHARS - lines.join('\n').length;
  // Три десятка видов постороннего заняли бы весь отчёт: хода сеанса в нём бы не осталось, а сам он не поместился бы
  // в одно сообщение.
  const hidden = { kinds: 0, n: 0 };
  let shown = 0;
  let shownOther = 0;
  for (const g of ordered) {
    const line = ` — ${kindLabel(g.kind)}: ${g.shape}; ${g.formats} — ${g.n} шт.` +
      (g.extra.size ? '; на этикетке есть: ' + [...g.extra].join(', ') : '');
    const other = g.kind === 'other';
    if (shown >= MAX_KINDS || (other && (shownOther >= MAX_OTHER_KINDS || roomLeft() - line.length < ROOM_AFTER_KINDS))) {
      hidden.kinds++;
      hidden.n += g.n;
      continue;
    }
    shown++;
    if (other) shownOther++;
    lines.push(line);
  }
  if (hidden.kinds) lines.push(` — и ещё ${hidden.kinds} ${plural(hidden.kinds, 'вид', 'вида', 'видов')} — ${hidden.n} шт.: в отчёт не поместились`);

  // Ход сеанса — сколько строк помещается: длинный сворачивается крупнее.
  for (const limit of d.line && d.line.rows.length ? [16, 12, 8, 4] : []) {
    const course = ['Ход сеанса (кадров в секунду: от камеры / дошло / разобрано):', ...timelineLines(d.line.summary(limit))];
    if (course.length > 1 && course.join('\n').length < roomLeft()) {
      lines.push(...course);
      break;
    }
  }

  // Последние коды — на оставшееся место, но не больше 15.
  const list = s.list();
  if (list.length) {
    const shown = [];
    let room = roomLeft() - 40;
    for (const item of list.slice(-15).reverse()) {
      const extra = [];
      if (item.parsed.batch) extra.push('серия ' + item.parsed.batch);
      if (item.parsed.expiry) extra.push('срок ' + (expiryLabel(item.parsed.expiry) || item.parsed.expiry));
      if (item.parsed.count) extra.push(item.parsed.count + ' шт.');
      const line = ` ${item.n}. ${kindLabel(item.kind)} ${maskKey(item.parsed)} · ${formatsOf(item)} · видели ${item.sightings} ${plural(item.sightings, 'раз', 'раза', 'раз')}` +
        (item.single ? ' · с одного чтения' : '') + (extra.length ? ' · ' + extra.join(', ') : '');
      room -= line.length + 1;
      if (room < 0) break;
      shown.push(line);
    }
    if (shown.length) lines.push(`Последние коды (${shown.length} из ${list.length}):`, ...shown);
  }
  return lines.join('\n');
}
