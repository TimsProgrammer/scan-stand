// Стенд сканера: камера, распознавание, список и отчёт. С ботом не связан и ничего никуда не отправляет.
//
// Зачем он. До того как строить приёмку и инвентаризацию, нужно измерить на настоящих коробках и телефонах
// склада: как быстро читаются этикетки, не бывает ли неверных чтений, что зашито в каждом виде этикеток и
// работает ли камера внутри Telegram. Всё это показывает кнопка «Отчёт».

import { maskKey, kindLabel, formatLabel, expiryLabel, parseScan, isLinearFormat, formatId } from '../shared/scan-core.js';
import { ScanSession, FrameStats, CameraRate, median } from '../shared/scan-session.js';
import { probeNative, NativeDecoder, ZxingDecoder, chooseDecoder } from '../shared/decoders.js';
import { buildReport, num } from './report.js';

const VERSION = '0.2';
const $ = (id) => document.getElementById(id);

const DEFAULT_SETTINGS = {
  decoder: 'auto', resolution: '1080', roi: true, confirmReads: 2, tryHarder: true, extra: true, sound: true, vibrate: true,
};
/** Больше этого точек в кадр распознавания не берём: дальше скорость падает, а коды читаются не лучше. */
const MAX_AREA_PIXELS = 3_000_000;
const RESOLUTIONS = { 720: [1280, 720], 1080: [1920, 1080], max: [3840, 2160] };
/** Камера просит 30 кадров в секунду. Если отдаёт меньше этого числа, ей, скорее всего, не хватает света. */
const LOW_CAMERA_FPS = 15;

const el = {
  cam: $('cam'), video: $('video'), overlay: $('overlay'), guide: $('guide'), camControls: $('camControls'),
  torchBtn: $('torchBtn'), zoomBtns: $('zoomBtns'), cameraBtn: $('cameraBtn'), placeholder: $('camPlaceholder'),
  startBtn: $('startBtn'), camHint: $('camHint'), now: $('now'), env: $('env'), error: $('error'),
  cBox: $('cBox'), cUnit: $('cUnit'), cOther: $('cOther'), cDup: $('cDup'),
  sFrame: $('sFrame'), sFps: $('sFps'), sGap: $('sGap'), lightHint: $('lightHint'), passLine: $('passLine'),
  stopBtn: $('stopBtn'), passBtn: $('passBtn'), reportBtn: $('reportBtn'), settingsBtn: $('settingsBtn'),
  resetBtn: $('resetBtn'), list: $('list'), listEmpty: $('listEmpty'),
  reportPanel: $('reportPanel'), reportText: $('reportText'), copyBtn: $('copyBtn'), shareBtn: $('shareBtn'),
  reportClose: $('reportClose'), copyNote: $('copyNote'),
  settingsPanel: $('settingsPanel'), setDecoder: $('setDecoder'), nativeNote: $('nativeNote'),
  setResolution: $('setResolution'), setRoi: $('setRoi'), setConfirm: $('setConfirm'), setHarder: $('setHarder'),
  setExtra: $('setExtra'), setSound: $('setSound'), setVibrate: $('setVibrate'), settingsClose: $('settingsClose'),
  fileInput: $('fileInput'), fileResult: $('fileResult'), version: $('version'),
};

const state = {
  settings: loadSettings(),
  session: null,
  frames: new FrameStats(),
  rate: new CameraRate(),
  /** Сколько секунд подряд камера отдаёт мало кадров. */
  darkSeconds: 0,
  innerTimes: [],
  /** Кадр целиком: копирование картинки с камеры и распознавание. */
  wholeTimes: [],
  /** Размер кодов в кадре, каким его видит распознаватель: по нему понятно, хватает ли камере разрешения. */
  sizes: { barPx: [], boxSide: [], unitSide: [] },
  native: { available: false, supported: [], reason: 'не проверялся' },
  decoder: null,
  decoderInfo: { kind: '', version: '', initMs: 0 },
  stream: null,
  track: null,
  caps: {},
  cameras: [],
  cameraIndex: -1,
  running: false,
  /** Номер запуска цикла кадров: обратный вызов от прежнего запуска камеры себя узнаёт и молчит. */
  loop: 0,
  busy: false,
  area: null,
  cameraStartedAt: null,
  firstReadMs: null,
  torchOn: false,
  zoom: null,
  decodeErrors: 0,
};
state.session = new ScanSession({ confirmReads: state.settings.confirmReads });

const frame = { canvas: document.createElement('canvas'), ctx: null };
frame.ctx = frame.canvas.getContext('2d', { willReadFrequently: true });
const rows = new Map();
let idleTimer = 0;
let flashTimer = 0;
let lastBadSignalAt = 0;
let audio = null;
let wakeLock = null;

// ---------- настройки ----------

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('stand.settings') || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('stand.settings', JSON.stringify(state.settings));
  } catch { /* хранилище недоступно — настройки проживут до закрытия страницы */ }
}

// ---------- Telegram ----------

/** Объект мини-приложения, если страница открыта внутри Telegram; иначе null. */
function telegram() {
  const tg = window.Telegram && window.Telegram.WebApp;
  return tg && tg.initData ? tg : null;
}

let telegramReady = false;

function initTelegram() {
  const tg = telegram();
  el.env.textContent = tg ? `Telegram · ${tg.platform || '?'} ${tg.version || ''}`.trim() : 'браузер';
  if (!tg || telegramReady) return;
  telegramReady = true;
  try {
    tg.ready();
    tg.expand();
    if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    if (tg.enableClosingConfirmation) tg.enableClosingConfirmation();
    // Этикетки наклеены и вдоль, и поперёк: телефон крутят в руке, а страница переворачиваться не должна.
    if (tg.lockOrientation) tg.lockOrientation();
  } catch { /* старая версия Telegram: без этих удобств страница работает */ }
}

// ---------- сигналы ----------

const TONES = {
  ok: [[1320, 0, 0.07]],
  info: [[520, 0, 0.05]],
  dup: [[740, 0, 0.06], [740, 0.11, 0.06]],
  bad: [[240, 0, 0.22]],
};

/**
 * Звук в телефоне разрешается только из нажатия, поэтому готовится прямо в обработчике кнопки:
 * созданный позже, на iPhone он молчал бы.
 */
function primeAudio() {
  try {
    // iPhone с выключенным звонком глушит звук страницы; вид «playback» это снимает (есть не на всех версиях).
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
  } catch { /* нет такого — остаётся как есть */ }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audio = audio || new Ctx();
    if (audio.state !== 'running') {
      const resumed = audio.resume();
      if (resumed && resumed.catch) resumed.catch(() => {});
    }
  } catch { /* звук — удобство, а не условие работы */ }
}

function beep(kind) {
  if (!state.settings.sound) return;
  try {
    primeAudio();
    // Пока звук не разрешён, сигналы не копим: иначе после разрешения они прозвучали бы все разом.
    if (!audio || audio.state !== 'running') return;
    for (const [freq, at, len] of TONES[kind]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      const t = audio.currentTime + at;
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + len);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(t);
      osc.stop(t + len + 0.02);
    }
  } catch { /* звук — удобство, а не условие работы */ }
}

function buzz(kind) {
  if (!state.settings.vibrate || kind === 'info') return;
  try {
    const tg = telegram();
    if (tg && tg.HapticFeedback) {
      tg.HapticFeedback.notificationOccurred({ ok: 'success', dup: 'warning', bad: 'error' }[kind]);
    } else if (navigator.vibrate) {
      navigator.vibrate({ ok: 40, dup: [30, 60, 30], bad: 200 }[kind]);
    }
  } catch { /* то же */ }
}

function flash(kind) {
  el.cam.classList.remove('flash-ok', 'flash-dup', 'flash-bad');
  el.cam.classList.add('flash-' + (kind === 'info' ? 'dup' : kind));
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.cam.classList.remove('flash-ok', 'flash-dup', 'flash-bad'), 350);
}

function say(text, tone) {
  el.now.textContent = text;
  el.now.className = 'now ' + (tone || 'idle');
  clearTimeout(idleTimer);
  if (tone) {
    idleTimer = setTimeout(() => {
      el.now.textContent = 'Наведите камеру на код';
      el.now.className = 'now idle';
      clearOverlay();
    }, 1500);
  }
}

function showError(text) {
  el.error.textContent = text;
  el.error.hidden = !text;
}

// ---------- распознаватель ----------

function wantedFormats() {
  return ['datamatrix', 'code128'].concat(state.settings.extra ? ['ean13', 'ean8', 'itf'] : []);
}

async function buildDecoder() {
  if (state.decoder) state.decoder.dispose();
  state.decoder = null;
  const formats = wantedFormats();
  let decoder = null;
  if (chooseDecoder(state.settings.decoder, state.native) === 'native') {
    try {
      decoder = new NativeDecoder(formats, state.native.supported);
    } catch { decoder = null; }
  }
  if (!decoder) {
    decoder = new ZxingDecoder(formats, {
      tryHarder: state.settings.tryHarder,
      workerUrl: new URL('../shared/decoder-worker.js', import.meta.url).href,
    });
  }
  const info = await decoder.ready();
  state.decoder = decoder;
  state.decoderInfo = { kind: decoder.kind, version: info.version, initMs: info.ms };
}

// ---------- камера ----------

function cameraErrorText(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Доступ к камере запрещён. Разрешите камеру для этого приложения в настройках телефона и откройте страницу заново.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Камера не найдена.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'Камера занята другим приложением.';
  return 'Камера не включилась: ' + ((err && err.message) || name || 'неизвестная причина');
}

async function openStream() {
  const [w, h] = RESOLUTIONS[state.settings.resolution] || RESOLUTIONS[1080];
  const video = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } };
  const chosen = state.cameras[state.cameraIndex];
  if (chosen && chosen.deviceId) video.deviceId = { exact: chosen.deviceId };
  else video.facingMode = { ideal: 'environment' };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: false, video });
  } catch (err) {
    if (err && err.name === 'OverconstrainedError') {
      // Телефон не дал запрошенное разрешение или камеру — берём заднюю как есть.
      return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
    }
    throw err;
  }
}

async function startCamera() {
  showError('');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError('Этот браузер не даёт странице камеру. Страница должна открываться по адресу https://');
    return;
  }
  el.startBtn.disabled = true;
  el.camHint.textContent = 'Включаю камеру…';
  try {
    stopStream();
    if (!state.decoder) await buildDecoder();
    const stream = await openStream();
    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    state.track.addEventListener('ended', () => { if (state.stream === stream) pauseScanning('Камера отключилась.'); });
    el.video.srcObject = stream;
    await el.video.play();
    await refreshCameras();
    await readCapabilities();
    // Android отдаёт фонарик и приближение не сразу после включения.
    setTimeout(() => { if (state.stream === stream) readCapabilities(); }, 700);
    el.placeholder.hidden = true;
    el.camControls.hidden = false;
    el.stopBtn.hidden = false;
    el.stopBtn.textContent = 'Стоп';
    state.cameraStartedAt = performance.now();
    state.decodeErrors = 0;
    state.running = true;
    state.loop++;
    requestWakeLock();
    schedule(state.loop);
  } catch (err) {
    stopStream();
    el.placeholder.hidden = false;
    el.camHint.textContent = 'Камеру нужно разрешить один раз. Изображение никуда не передаётся.';
    showError(err && err.name ? cameraErrorText(err) : 'Не получилось начать: ' + ((err && err.message) || err));
  } finally {
    el.startBtn.disabled = false;
  }
}

function stopStream() {
  state.running = false;
  if (state.stream) for (const t of state.stream.getTracks()) t.stop();
  state.stream = null;
  state.track = null;
  state.torchOn = false;
  el.video.srcObject = null;
}

function pauseScanning(reason) {
  stopStream();
  releaseWakeLock();
  clearOverlay();
  el.placeholder.hidden = false;
  el.camControls.hidden = true;
  el.stopBtn.hidden = true;
  el.camHint.textContent = reason || 'Камера остановлена. Список и счётчики сохранены.';
  el.startBtn.textContent = 'Включить камеру';
}

async function refreshCameras() {
  try {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const back = all.filter((d) => /back|rear|environment|задн|основн/i.test(d.label));
    state.cameras = back.length ? back : all;
    const current = state.track && state.track.getSettings ? state.track.getSettings().deviceId : null;
    const idx = state.cameras.findIndex((d) => d.deviceId && d.deviceId === current);
    state.cameraIndex = idx;
  } catch {
    state.cameras = [];
  }
  el.cameraBtn.hidden = state.cameras.length < 2;
}

/** Что камера умеет: фонарик, приближение, непрерывный фокус. Android отдаёт это не сразу после включения. */
async function readCapabilities() {
  const track = state.track;
  if (!track) return;
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch { caps = {}; }
  state.caps = caps;
  try { await applyCameraSettings(); } catch { /* камера не приняла настройки — работает как есть */ }
  renderCameraControls();
}

function hasZoom(caps) {
  return !!(caps && caps.zoom && caps.zoom.max > caps.zoom.min);
}

/**
 * Фокус, приближение и фонарик задаются одним вызовом, но каждый своим набором. Одним вызовом — потому что
 * телефон, получив одну только настройку, вправе сбросить остальные. Своим набором — потому что набор,
 * который телефон выполнить не может, он молча пропускает целиком.
 */
async function applyCameraSettings() {
  const track = state.track;
  if (!track || !track.applyConstraints) return;
  const caps = state.caps || {};
  const sets = [];
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) sets.push({ focusMode: 'continuous' });
  if (hasZoom(caps) && state.zoom) sets.push({ zoom: state.zoom });
  if (caps.torch) sets.push({ torch: state.torchOn });
  if (sets.length) await track.applyConstraints({ advanced: sets });
}

function renderCameraControls() {
  const caps = state.caps || {};
  el.torchBtn.hidden = !caps.torch;
  el.torchBtn.classList.toggle('on', state.torchOn);
  el.zoomBtns.textContent = '';
  if (!hasZoom(caps)) return;
  const base = Math.max(1, caps.zoom.min);
  const current = state.zoom || base;
  for (const factor of [1, 2, 3]) {
    const value = Math.min(caps.zoom.max, base * factor);
    if (factor > 1 && value <= base * (factor - 1) + 0.01) break;
    const btn = document.createElement('button');
    btn.type = 'button';
    // Подпись — настоящая кратность: при пределе 2,5 третья кнопка называется «2,5×», а не «3×».
    btn.textContent = String(Math.round((value / base) * 10) / 10).replace('.', ',') + '×';
    btn.classList.toggle('on', Math.abs(current - value) < 0.01);
    btn.addEventListener('click', () => setZoom(value));
    el.zoomBtns.appendChild(btn);
  }
}

async function setZoom(value) {
  if (!state.track) return;
  const before = state.zoom;
  state.zoom = value;
  try {
    await applyCameraSettings();
    showError('');
  } catch {
    state.zoom = before;
    showError('Телефон не дал изменить приближение.');
  }
  renderCameraControls();
}

async function toggleTorch() {
  if (!state.track) return;
  state.torchOn = !state.torchOn;
  try {
    await applyCameraSettings();
    showError('');
  } catch {
    state.torchOn = !state.torchOn;
    showError('Телефон не дал включить фонарик.');
  }
  renderCameraControls();
}

async function nextCamera() {
  if (state.cameras.length < 2) return;
  state.cameraIndex = (Math.max(0, state.cameraIndex) + 1) % state.cameras.length;
  state.zoom = null;
  await startCamera();
}

async function requestWakeLock() {
  try {
    if (navigator.wakeLock && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { wakeLock = null; }
}

function releaseWakeLock() {
  try { if (wakeLock) wakeLock.release(); } catch { /* уже отпущен */ }
  wakeLock = null;
}

// ---------- кадр ----------

/** Какая часть кадра камеры распознаётся и как её точки ложатся на экран. */
function computeArea() {
  const vw = el.video.videoWidth;
  const vh = el.video.videoHeight;
  const box = el.video.getBoundingClientRect();
  if (!vw || !vh || !box.width || !box.height) return null;
  // Картинка камеры заполняет окно с обрезкой краёв (object-fit: cover).
  const scale = Math.max(box.width / vw, box.height / vh);
  const visW = box.width / scale;
  const visH = box.height / scale;
  const visX = (vw - visW) / 2;
  const visY = (vh - visH) / 2;
  let sx = visX;
  let sy = visY;
  let sw = visW;
  let sh = visH;
  if (state.settings.roi) {
    const g = el.guide.getBoundingClientRect();
    sx = visX + (g.left - box.left) / scale;
    sy = visY + (g.top - box.top) / scale;
    sw = g.width / scale;
    sh = g.height / scale;
  }
  sx = Math.max(0, Math.round(sx));
  sy = Math.max(0, Math.round(sy));
  sw = Math.max(16, Math.min(vw - sx, Math.round(sw)));
  sh = Math.max(16, Math.min(vh - sy, Math.round(sh)));
  const shrink = Math.min(1, Math.sqrt(MAX_AREA_PIXELS / (sw * sh)));
  const dw = Math.max(16, Math.round(sw * shrink));
  const dh = Math.max(16, Math.round(sh * shrink));
  return { sx, sy, sw, sh, dw, dh, scale, visX, visY, boxW: box.width, boxH: box.height };
}

function grab(area) {
  if (frame.canvas.width !== area.dw || frame.canvas.height !== area.dh) {
    frame.canvas.width = area.dw;
    frame.canvas.height = area.dh;
  }
  frame.ctx.drawImage(el.video, area.sx, area.sy, area.sw, area.sh, 0, 0, area.dw, area.dh);
}

function schedule(loop) {
  if (!state.running || loop !== state.loop) return;
  if (el.video.requestVideoFrameCallback) el.video.requestVideoFrameCallback((_, meta) => tick(loop, meta));
  else requestAnimationFrame(() => tick(loop));
}

async function tick(loop, meta) {
  if (!state.running || loop !== state.loop) return;
  const started = performance.now();
  if (meta && meta.presentedFrames) state.rate.frame(meta.presentedFrames, started, state.torchOn);
  if (state.busy || el.video.readyState < 2) { schedule(loop); return; }
  const area = computeArea();
  if (!area || !state.decoder) { schedule(loop); return; }
  state.busy = true;
  try {
    grab(area);
    const out = await state.decoder.decode(frame);
    const now = performance.now();
    state.area = area;
    state.frames.frame(out.ms, out.results.length, now);
    if (state.innerTimes.length >= 3000) state.innerTimes.shift();
    state.innerTimes.push(out.innerMs);
    if (state.wholeTimes.length >= 3000) state.wholeTimes.shift();
    state.wholeTimes.push(now - started);
    state.decodeErrors = 0;
    handleResults(out.results, area, now);
  } catch (err) {
    state.decodeErrors++;
    if (state.decodeErrors >= 5) {
      pauseScanning('Распознавание остановлено.');
      showError('Распознаватель не работает: ' + ((err && err.message) || err));
    }
  } finally {
    state.busy = false;
    schedule(loop);
  }
}

// ---------- что делать с прочитанным ----------

/** Модулей в линейном коде, где только номер коробки: с признаком GS1 «(00)» и без него. */
const SSCC_MODULES = { gs1: 156, plain: 134 };

/**
 * Запоминает размер прочитанного кода: у номера коробки — сколько точек кадра приходится на самый узкий штрих,
 * у квадратного кода — длину стороны. Чем мельче прочитанный код, тем дальше от коробки работает сканер.
 */
function recordSize(read, parsed) {
  const p = read.points;
  if (!parsed || !p || p.length < 4) return;
  const side = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const a = side(p[0], p[1]);
  const b = side(p[1], p[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return;
  const push = (list, value) => {
    if (list.length >= 3000) list.shift();
    list.push(value);
  };
  if (isLinearFormat(read.format)) {
    // Длина кода известна только там, где в нём один номер коробки.
    if (parsed.kind !== 'box' || formatId(read.format) !== 'code128') return;
    if (parsed.noAi) push(state.sizes.barPx, Math.max(a, b) / SSCC_MODULES.plain);
    else if (parsed.ais.length === 1) push(state.sizes.barPx, Math.max(a, b) / SSCC_MODULES.gs1);
  } else if (formatId(read.format) === 'datamatrix') {
    if (parsed.kind === 'box') push(state.sizes.boxSide, (a + b) / 2);
    else if (parsed.kind === 'unit') push(state.sizes.unitSide, (a + b) / 2);
  }
}

const RANK = { accepted: 5, pass: 4, duplicate: 3, rejected: 2, pending: 1, same: 0 };
const REASONS = {
  'sscc-check': 'не сходится контрольная цифра номера коробки',
  'gtin-check': 'не сходится контрольная цифра GTIN',
  empty: 'пустой код',
};

function describe(item) {
  return `${kindLabel(item.kind)} ${maskKey(item.parsed)}`;
}

function handleResults(results, area, now) {
  if (!results.length) return;
  let top = null;
  const outlines = [];
  for (const r of results) {
    const ev = state.session.offer(r, now);
    if (ev.type !== 'rejected') recordSize(r, ev.parsed);
    if (ev.type === 'accepted') addRow(ev.item);
    else if (ev.item) updateRow(ev.item);
    outlines.push({ points: r.points, type: ev.type });
    if (!top || RANK[ev.type] > RANK[top.type]) top = ev;
  }
  drawOverlay(outlines, area);
  announce(top, now);
}

function announce(ev, now) {
  switch (ev.type) {
    case 'accepted': {
      if (state.firstReadMs === null && state.cameraStartedAt !== null) state.firstReadMs = now - state.cameraStartedAt;
      const counted = ev.item.kind === 'box' || ev.item.kind === 'unit';
      if (counted) {
        beep('ok'); buzz('ok'); flash('ok');
        say('✅ ' + describe(ev.item), 'ok');
      } else {
        beep('info'); flash('info');
        say(`ℹ️ ${describe(ev.item)} — в счёт не идёт`, 'dup');
      }
      break;
    }
    case 'pass':
      beep('ok'); buzz('ok'); flash('ok');
      say('✅ Есть и в первом проходе: ' + describe(ev.item), 'ok');
      break;
    case 'duplicate':
      beep('dup'); buzz('dup'); flash('dup');
      say('🟡 Уже было: ' + describe(ev.item), 'dup');
      break;
    case 'rejected':
      if (now - lastBadSignalAt > 1500) {
        lastBadSignalAt = now;
        beep('bad'); buzz('bad'); flash('bad');
      }
      say('⛔ Код не принят: ' + (REASONS[ev.reason] || ev.reason), 'bad');
      break;
    case 'pending':
      say('… читаю линейный код', 'ok');
      break;
    default:
      say(`✅ ${describe(ev.item)} — уже в списке`, 'ok');
  }
}

// ---------- обводка кодов поверх камеры ----------

const OUTLINE = { accepted: '#2fbf71', pass: '#2fbf71', same: '#2fbf71', duplicate: '#e6b422', rejected: '#e5484d', pending: '#ffffff' };

function drawOverlay(outlines, area) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(area.boxW * dpr);
  const h = Math.round(area.boxH * dpr);
  if (el.overlay.width !== w || el.overlay.height !== h) {
    el.overlay.width = w;
    el.overlay.height = h;
  }
  const ctx = el.overlay.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = 3 * dpr;
  ctx.lineJoin = 'round';
  for (const o of outlines) {
    if (!o.points || o.points.length < 3) continue;
    ctx.strokeStyle = OUTLINE[o.type] || '#ffffff';
    ctx.beginPath();
    o.points.forEach((p, i) => {
      const vx = area.sx + p.x * (area.sw / area.dw);
      const vy = area.sy + p.y * (area.sh / area.dh);
      const x = (vx - area.visX) * area.scale * dpr;
      const y = (vy - area.visY) * area.scale * dpr;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
  }
}

function clearOverlay() {
  const ctx = el.overlay.getContext('2d');
  ctx.clearRect(0, 0, el.overlay.width, el.overlay.height);
}

// ---------- список ----------

const ICON = { box: '📦', unit: '💊', gtin: '🏷', other: '❔' };

function addRow(item) {
  el.listEmpty.hidden = true;
  const li = document.createElement('li');
  for (const cls of ['n', 'main', 'seen']) {
    const span = document.createElement('span');
    span.className = cls;
    li.appendChild(span);
  }
  rows.set(item.key, li);
  el.list.prepend(li);
  updateRow(item);
  // На экране — последние 300 строк; в счётчиках и в отчёте — все.
  while (el.list.children.length > 300) {
    const last = el.list.lastElementChild;
    for (const [key, row] of rows) if (row === last) { rows.delete(key); break; }
    last.remove();
  }
}

function updateRow(item) {
  const li = rows.get(item.key);
  if (!li) return;
  const [n, main, seen] = li.children;
  n.textContent = item.n;
  const p = item.parsed;
  const extra = [[...item.formats].sort().map(formatLabel).join(' + ')];
  if (p.batch) extra.push('серия ' + p.batch);
  if (p.expiry) extra.push('срок ' + (expiryLabel(p.expiry) || p.expiry));
  if (p.count) extra.push(p.count + ' шт.');
  main.textContent = `${ICON[item.kind] || ''} ${describe(item)}`;
  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = extra.join(' · ');
  main.appendChild(sub);
  seen.textContent = '×' + item.sightings;
  li.classList.toggle('second', item.passes.size > 1);
}

function refreshCounters() {
  const c = state.session.counts();
  el.cBox.textContent = c.box;
  el.cUnit.textContent = c.unit;
  el.cOther.textContent = c.gtin + c.other;
  el.cDup.textContent = c.duplicates;
  if (state.session.pass === 2) {
    const cmp = state.session.comparePasses();
    const first = cmp.both.length + cmp.onlyFirst.length;
    el.passLine.hidden = false;
    el.passLine.textContent = `Второй проход: подтверждено ${cmp.both.length} из ${first}` +
      (cmp.onlySecond.length ? `, новых ${cmp.onlySecond.length}` : '') +
      (cmp.similar.length ? `, похожих пар ${cmp.similar.length}` : '');
  } else {
    el.passLine.hidden = true;
  }
}

function refreshSpeed() {
  const f = state.frames.summary();
  el.sFrame.textContent = f.frames ? num(f.medianMs) : '—';
  // Пока камера работает — за последние секунды: сразу видно, что дал фонарик. В отчёте — среднее за всё время.
  const fps = (state.running && state.frames.recentFps()) || f.fps;
  el.sFps.textContent = f.frames > 1 ? num(fps, 1) : '—';
  const iv = state.session.stats.intervals;
  el.sGap.textContent = iv.length ? num(median(iv) / 1000, 1) : '—';
}

/** Подсказка про свет: камера три секунды подряд отдаёт мало кадров, а фонарик выключен. */
function refreshLight() {
  const fps = state.running && !state.torchOn ? state.rate.recentFps() : 0;
  // Гаснет с запасом, чтобы у самой границы не мигать.
  const limit = el.lightHint.hidden ? LOW_CAMERA_FPS : LOW_CAMERA_FPS + 3;
  state.darkSeconds = fps > 0 && fps < limit ? state.darkSeconds + 1 : 0;
  el.lightHint.hidden = state.darkSeconds < 3;
  if (el.lightHint.hidden) return;
  el.lightHint.textContent = `Камера отдаёт мало кадров — ${num(fps)} в секунду. Похоже, не хватает света: ` +
    (state.caps && state.caps.torch ? 'попробуйте фонарик 🔦.' : 'подойдите ближе к свету.');
}

/** Замеры начинаются заново: после сброса и после смены распознавателя. */
function resetMeasures() {
  state.frames.reset();
  state.rate.reset();
  state.innerTimes = [];
  state.wholeTimes = [];
  state.sizes = { barPx: [], boxSide: [], unitSide: [] };
}

// ---------- кнопки с подтверждением вторым нажатием ----------

function armed(button, label, action) {
  const original = button.textContent;
  let timer = 0;
  button.addEventListener('click', () => {
    if (button.classList.contains('armed')) {
      clearTimeout(timer);
      button.classList.remove('armed');
      button.textContent = original;
      action();
      return;
    }
    button.classList.add('armed');
    button.textContent = label;
    timer = setTimeout(() => {
      button.classList.remove('armed');
      button.textContent = original;
    }, 3000);
  });
}

function resetAll() {
  state.session.reset();
  state.session.opt.confirmReads = state.settings.confirmReads;
  resetMeasures();
  state.firstReadMs = null;
  state.cameraStartedAt = state.running ? performance.now() : null;
  rows.clear();
  el.list.textContent = '';
  el.listEmpty.hidden = false;
  el.passBtn.disabled = false;
  refreshCounters();
  refreshSpeed();
  say('Наведите камеру на код');
}

// ---------- отчёт ----------

async function environment() {
  const tg = telegram();
  const env = {
    telegram: tg ? { platform: tg.platform, version: tg.version } : null,
    userAgent: navigator.userAgent,
    screen: `${screen.width}×${screen.height}, плотность ${num(window.devicePixelRatio || 1, 1)}`,
    cores: navigator.hardwareConcurrency || 0,
    memory: navigator.deviceMemory || 0,
    model: '',
  };
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      const hi = await navigator.userAgentData.getHighEntropyValues(['model', 'platform', 'platformVersion']);
      env.model = [hi.model, hi.platform, hi.platformVersion].filter(Boolean).join(', ');
    }
  } catch { /* модель телефона узнать не дали */ }
  return env;
}

function cameraInfo() {
  if (!state.track) return null;
  let s = {};
  try { s = state.track.getSettings ? state.track.getSettings() : {}; } catch { s = {}; }
  const caps = state.caps || {};
  return {
    label: state.track.label || '',
    width: el.video.videoWidth,
    height: el.video.videoHeight,
    fps: s.frameRate || 0,
    torch: !!caps.torch,
    zoom: hasZoom(caps) ? { min: caps.zoom.min, max: caps.zoom.max } : null,
    zoomNow: hasZoom(caps) ? (typeof s.zoom === 'number' ? s.zoom : state.zoom || null) : null,
    focusModes: Array.isArray(caps.focusMode) ? caps.focusMode : [],
    count: state.cameras.length,
    index: Math.max(0, state.cameraIndex),
  };
}

async function makeReport() {
  const frames = state.frames.summary();
  frames.innerMedianMs = median(state.innerTimes);
  frames.wholeMedianMs = median(state.wholeTimes);
  frames.activeMs = state.frames.activeMs;
  return buildReport({
    version: VERSION,
    when: new Date(),
    env: await environment(),
    camera: cameraInfo() || state.lastCamera || null,
    decoder: {
      kind: state.decoderInfo.kind, version: state.decoderInfo.version, initMs: state.decoderInfo.initMs,
      nativeSupported: state.native.supported, nativeReason: state.native.reason,
    },
    settings: state.settings,
    area: state.area ? { w: state.area.dw, h: state.area.dh } : null,
    frames,
    rate: state.rate.summary(),
    sizes: state.sizes,
    session: state.session,
    firstReadMs: state.firstReadMs,
  });
}

async function openReport() {
  el.reportText.value = await makeReport();
  el.copyNote.hidden = true;
  el.shareBtn.hidden = !navigator.share;
  el.reportPanel.hidden = false;
}

async function copyReport() {
  const text = el.reportText.value;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    try {
      el.reportText.focus();
      el.reportText.select();
      ok = document.execCommand('copy');
    } catch { ok = false; }
  }
  el.copyNote.hidden = false;
  el.copyNote.textContent = ok
    ? 'Скопировано. Вставьте текст в сообщение.'
    : 'Скопировать не получилось: выделите текст вручную или сделайте снимок экрана.';
}

// ---------- проверка фото ----------

async function checkFile(file) {
  el.fileResult.hidden = false;
  el.fileResult.textContent = 'Читаю снимок…';
  try {
    const bitmap = await createImageBitmap(file);
    const shrink = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
    const shot = { canvas: document.createElement('canvas'), ctx: null };
    shot.canvas.width = Math.round(bitmap.width * shrink);
    shot.canvas.height = Math.round(bitmap.height * shrink);
    shot.ctx = shot.canvas.getContext('2d', { willReadFrequently: true });
    shot.ctx.drawImage(bitmap, 0, 0, shot.canvas.width, shot.canvas.height);
    const lines = [`Снимок ${bitmap.width}×${bitmap.height}, распознаётся ${shot.canvas.width}×${shot.canvas.height}`];
    const decoders = [];
    const zx = new ZxingDecoder(wantedFormats(), {
      tryHarder: true, workerUrl: new URL('../shared/decoder-worker.js', import.meta.url).href,
    });
    decoders.push(zx);
    if (state.native.available && NativeDecoder.usable(state.native.supported)) {
      decoders.push(new NativeDecoder(wantedFormats(), state.native.supported));
    }
    for (const decoder of decoders) {
      await decoder.ready();
      const out = await decoder.decode(shot);
      lines.push(`${decoder.kind === 'native' ? 'Встроенный' : 'zxing'}: ${num(out.ms)} мс, кодов — ${out.results.length}`);
      for (const r of out.results) {
        const parsed = parseScan(r.text, r);
        lines.push(parsed.kind === 'bad'
          ? ` — не принят (${REASONS[parsed.reason] || parsed.reason}), ${formatLabel(r.format)}`
          : ` — ${kindLabel(parsed.kind)} ${maskKey(parsed)}, ${formatLabel(r.format)}`);
      }
      decoder.dispose();
    }
    el.fileResult.textContent = lines.join('\n');
  } catch (err) {
    el.fileResult.textContent = 'Снимок не прочитан: ' + ((err && err.message) || err);
  }
}

// ---------- панель настроек ----------

function openSettings() {
  const s = state.settings;
  el.setDecoder.value = s.decoder;
  el.setResolution.value = s.resolution;
  el.setRoi.value = s.roi ? '1' : '0';
  el.setConfirm.value = String(s.confirmReads);
  el.setHarder.checked = s.tryHarder;
  el.setExtra.checked = s.extra;
  el.setSound.checked = s.sound;
  el.setVibrate.checked = s.vibrate;
  el.nativeNote.textContent = state.native.available
    ? 'Встроенный распознаватель читает: ' + state.native.supported.join(', ') +
      (NativeDecoder.usable(state.native.supported) ? '.' : '. Нужных видов (DataMatrix и Code 128) среди них нет — будет zxing.')
    : 'Встроенного распознавателя нет (' + state.native.reason + ') — работает zxing.';
  el.fileResult.hidden = true;
  el.settingsPanel.hidden = false;
}

async function closeSettings() {
  const before = { ...state.settings };
  const s = state.settings;
  s.decoder = el.setDecoder.value;
  s.resolution = el.setResolution.value;
  s.roi = el.setRoi.value === '1';
  s.confirmReads = Number(el.setConfirm.value) || 2;
  s.tryHarder = el.setHarder.checked;
  s.extra = el.setExtra.checked;
  s.sound = el.setSound.checked;
  s.vibrate = el.setVibrate.checked;
  saveSettings();
  el.settingsPanel.hidden = true;
  el.cam.classList.toggle('full', !s.roi);
  state.session.opt.confirmReads = s.confirmReads;
  const decoderChanged = before.decoder !== s.decoder || before.tryHarder !== s.tryHarder || before.extra !== s.extra;
  try {
    if (decoderChanged) {
      // Замеры старого распознавателя к новому не относятся.
      resetMeasures();
      await buildDecoder();
    }
    if (before.resolution !== s.resolution && state.running) await startCamera();
  } catch (err) {
    showError('Распознаватель не запустился: ' + ((err && err.message) || err));
  }
}

// ---------- запуск ----------

function wire() {
  el.version.textContent = 'Версия ' + VERSION + '.';
  el.cam.classList.toggle('full', !state.settings.roi);
  el.startBtn.addEventListener('click', () => {
    primeAudio();
    startCamera();
  });
  el.stopBtn.addEventListener('click', () => {
    state.lastCamera = cameraInfo();
    pauseScanning();
  });
  el.torchBtn.addEventListener('click', toggleTorch);
  el.cameraBtn.addEventListener('click', nextCamera);
  el.reportBtn.addEventListener('click', openReport);
  el.reportClose.addEventListener('click', () => { el.reportPanel.hidden = true; });
  el.copyBtn.addEventListener('click', copyReport);
  el.shareBtn.addEventListener('click', () => {
    navigator.share({ text: el.reportText.value }).catch(() => {});
  });
  el.settingsBtn.addEventListener('click', openSettings);
  el.settingsClose.addEventListener('click', closeSettings);
  el.fileInput.addEventListener('change', () => {
    if (el.fileInput.files && el.fileInput.files[0]) checkFile(el.fileInput.files[0]);
  });
  armed(el.passBtn, 'Начать второй проход?', () => {
    state.session.startSecondPass();
    el.passBtn.disabled = true;
    refreshCounters();
    say('Второй проход: сканируйте те же коробки ещё раз', 'ok');
  });
  armed(el.resetBtn, 'Стереть всё?', resetAll);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state.running) {
        state.lastCamera = cameraInfo();
        pauseScanning('Страницу свернули — камера остановлена. Список и счётчики сохранены.');
      }
    }
  });
  window.addEventListener('load', initTelegram);
  setInterval(refreshCounters, 300);
  setInterval(refreshSpeed, 1000);
  setInterval(refreshLight, 1000);
}

async function main() {
  wire();
  initTelegram();
  refreshCounters();
  state.native = await probeNative();
  try {
    await buildDecoder();
  } catch (err) {
    showError('Распознаватель не запустился: ' + ((err && err.message) || err));
  }
}

// Для проверок страницы из тестов: состояние и отчёт без нажатий.
window.__stand = { version: VERSION, state, makeReport, startCamera, resetAll };

main();
