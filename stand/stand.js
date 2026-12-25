// Стенд сканера: камера, распознавание, список и отчёт. С ботом не связан и ничего никуда не отправляет.
//
// Зачем он. До того как строить приёмку и инвентаризацию, нужно измерить на настоящих коробках и телефонах
// склада: как быстро читаются этикетки, не бывает ли неверных чтений, что зашито в каждом виде этикеток и
// работает ли камера внутри Telegram. Всё это показывает кнопка «Отчёт».

import { maskKey, kindLabel, formatLabel, expiryLabel, parseScan, isLinearFormat, formatId } from '../shared/scan-core.js';
import { ScanSession, FrameStats, CameraRate, median } from '../shared/scan-session.js';
import { probeNative, NativeDecoder, ZxingDecoder, computeArea } from '../shared/decoders.js';
import { CameraSample, DropWatch, OwnExposure, Timeline } from '../shared/camera-watch.js';
import { buildReport, num } from './report.js';

const VERSION = '0.12';
/** Свои файлы страницы: когда выходит новая версия, они берутся заново все сразу. */
const PAGE_FILES = [
  './', 'stand.css', 'stand.js', 'report.js', '../shared/scan-core.js', '../shared/scan-session.js', '../shared/decoders.js',
  '../shared/decoder-worker.js', '../shared/stripes.js', '../shared/camera-watch.js',
];
const $ = (id) => document.getElementById(id);

const DEFAULT_SETTINGS = {
  decoder: 'zxing', resolution: '1080', roi: true, confirmReads: 2, tryHarder: true, extra: true, sound: true, vibrate: true,
};
const RESOLUTIONS = { 720: [1280, 720], 1080: [1920, 1080], max: [3840, 2160] };

/** Распознаём не чаще 16 раз в секунду: чтению этого хватает, а телефон греется меньше. */
const READ_GAP_MS = 60;
const RARE_READ_GAP_MS = 200;
/** Насколько темнее просим снимать: вчетверо. Выдержка короче — кадров больше, если мешает темнота. */
const DARKER = -2;
/** Средство начинает действовать; потом — замер. */
const SETTLE_MS = 1500;
/** Включённая заново камера первые 4 секунды снимает хорошо в любом случае (Xiaomi 14) — этим секундам не верим. */
const FRESH_MS = 5000;
const MEASURE_MS = 3000;
/** Во столько раз больше кадров — значит, помогло. Почти столько, сколько было вначале, — искать дальше незачем. */
const BETTER = 1.5;
const ENOUGH = 0.8;
/** Помогло меньше чем на минуту — это не средство. Дольше — размер картинки запоминается: дальше камера сразу включается с ним. */
const HOLD_MS = 60000;
/** Ничего не помогло — следующая попытка через 3 минуты, потом через 6, 12: дело, видимо, в самом телефоне. */
const REST_MS = 180000;

/** Другой размер картинки. Телефон такого не даёт — средство не подошло. */
const sizeRemedy = (size, name) => ({
  name,
  size,
  fits: () => state.size !== size && !(state.caps.width && Math.max(state.caps.width.max, state.caps.height.max) < RESOLUTIONS[size][0]),
  on: async () => {
    const before = pictureSize();
    await askSize(size);
    if (pictureSize() === before) throw new Error('такой картинки у камеры нет');
  },
  off: () => askSize(usualSize()),
  seen: pictureSize,
});

/**
 * Что делать, когда кадров стало мало. Их недодаёт сама камера, а у страницы на неё два настоящих рычага: размер
 * картинки и выдержка. Страница пробует средства по одному, оставляет лучшее и всё это пишет в отчёт.
 * on — применить, off — вернуть как было (нет — средство разовое), fits — есть ли смысл пробовать, seen — что получилось,
 * works — годится ли с ним кадр.
 */
const REMEDIES = [
  {
    name: 'включить камеру заново',
    // Только если картинка замерла: когда кадров мало, перезапуск помогает на 4 секунды.
    fits: (d) => d.fps === 0,
    on: async () => {
      const size = state.size;
      await askSize(size === '720' ? '1080' : '720');
      await askSize(size);
    },
  },
  // Chrome на Android всегда просит камеру стабилизировать картинку. Xiaomi 14 делает это для размеров примерно до
  // 6 мегапикселей и через 3–4 секунды не успевает: вместо 30 кадров остаётся 5–8. Для 3840×2160 стабилизации у него
  // нет, и камера держит 30 (измерено на самом телефоне 24.12.2026).
  sizeRemedy('max', 'картинка 3840×2160'),
  {
    name: 'чаще обновлять экран',
    fits: (d) => d.screenHz < 45,
    on: () => el.cam.classList.add('lively'),
    off: () => el.cam.classList.remove('lively'),
  },
  {
    name: 'своя выдержка',
    // Яркость кадра сообщает только наш распознаватель, а без неё выдержку не подобрать.
    fits: () => state.decoderInfo.kind === 'zxing' && OwnExposure.fits(state.caps),
    on: () => askExposure(new OwnExposure(state.caps)),
    off: () => askExposure(null),
    seen: () => {
      const { exposureTime, iso } = state.own.setting();
      return `${num(exposureTime / 10, exposureTime < 100 ? 1 : 0)} мс, ISO ${iso}, яркость ${state.white}`;
    },
    // Кадров много, но они чёрные — телефон ручную выдержку не выполнил.
    works: () => state.white >= 80,
  },
  sizeRemedy('720', 'картинка 1280×720'),
  {
    name: 'распознавать реже',
    on: () => { state.readGap = RARE_READ_GAP_MS; },
    off: () => { state.readGap = READ_GAP_MS; },
  },
  {
    name: 'снимать темнее',
    fits: () => !!state.caps.exposureCompensation && !OwnExposure.fits(state.caps),
    on: () => askDarker(Math.max(DARKER, state.caps.exposureCompensation.min)),
    off: () => askDarker(0),
  },
];

const el = {
  cam: $('cam'), video: $('video'), overlay: $('overlay'), guide: $('guide'), camControls: $('camControls'),
  torchBtn: $('torchBtn'), zoomBtns: $('zoomBtns'), cameraBtn: $('cameraBtn'), placeholder: $('camPlaceholder'),
  startBtn: $('startBtn'), camHint: $('camHint'), now: $('now'), env: $('env'), error: $('error'),
  cBox: $('cBox'), cUnit: $('cUnit'), cOther: $('cOther'), cDup: $('cDup'),
  sFrame: $('sFrame'), sFps: $('sFps'), sGap: $('sGap'), passLine: $('passLine'),
  camNote: $('camNote'), stopBtn: $('stopBtn'), passBtn: $('passBtn'), reportBtn: $('reportBtn'), settingsBtn: $('settingsBtn'),
  resetBtn: $('resetBtn'), list: $('list'), listEmpty: $('listEmpty'),
  reportPanel: $('reportPanel'), reportText: $('reportText'), copyBtn: $('copyBtn'), shareBtn: $('shareBtn'),
  reportClose: $('reportClose'), copyNote: $('copyNote'),
  settingsPanel: $('settingsPanel'), setDecoder: $('setDecoder'), nativeNote: $('nativeNote'),
  setResolution: $('setResolution'), setRoi: $('setRoi'), setConfirm: $('setConfirm'), setHarder: $('setHarder'),
  setExtra: $('setExtra'), setSound: $('setSound'), setVibrate: $('setVibrate'), settingsClose: $('settingsClose'),
  fileInput: $('fileInput'), fileResult: $('fileResult'), version: $('version'),
  updateBar: $('updateBar'), updateText: $('updateText'), updateBtn: $('updateBtn'),
};

const state = {
  settings: loadSettings(),
  session: null,
  frames: new FrameStats(),
  rate: new CameraRate(),
  /** Сколько раз страница замирала: основной поток был занят дольше 50 мс подряд. null — браузер этого не измеряет. */
  stalls: null,
  /** Размер кодов в кадре, каким его видит распознаватель: по нему понятно, хватает ли камере разрешения. */
  sizes: { barPx: [], boxSide: [], unitSide: [] },
  /** Ход сеанса по времени. */
  line: new Timeline(),
  /** Как часто обновлялся экран в начале работы: есть с чем сравнить, когда кадров станет мало. */
  startHz: 0,
  watch: new DropWatch(),
  /** Когда кадров становилось мало, что страница пробовала и что помогло. */
  drops: [],
  /** Сейчас подбирается средство: { sample }. */
  rescue: null,
  /** Средства, которые действуют сейчас; то, что помогло последним, и с какого времени оно держится; и те, что не держатся. */
  active: new Set(),
  helped: null,
  kept: null,
  useless: new Set(),
  /** Ничего не помогло: сколько раз подряд и до какого времени больше не пробуем. */
  failures: 0,
  restUntil: 0,
  /** Какую картинку просим у камеры: из настроек или ту, что помогла. */
  size: '',
  /** Насколько темнее обычного просим снимать; null — ни разу не просили, и камеру не трогаем. */
  darker: null,
  /** Своя выдержка; кто распоряжается выдержкой — manual (страница), continuous (телефон), null — ни разу не просили. */
  own: null,
  exposureMode: null,
  /** Новые числа выдержки ещё в пути. */
  ownBusy: false,
  /** Яркость светлого в последнем разобранном кадре, 0–255. */
  white: 0,
  /** Когда камера включилась в последний раз и посылали ли ей с тех пор настройки. */
  freshAt: 0,
  sent: false,
  readGap: READ_GAP_MS,
  nextReadAt: 0,
  /** Номер последнего показанного кадра и сколько кадров разобрано. */
  presented: 0,
  read: 0,
  native: { supported: [], reason: 'не проверялся' },
  decoder: null,
  decoderInfo: { kind: '', version: '', initMs: 0 },
  /** Откуда берётся кадр: вид кадра видео или «холст». */
  source: '',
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

const rows = new Map();
let idleTimer = 0;
let flashTimer = 0;
let noteTimer = 0;
let lastBadSignalAt = 0;
let audio = null;
let wakeLock = null;
let building = null;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Кадров много, а текст меняется редко: лишняя работа греет телефон. */
function setText(node, value) {
  const text = String(value);
  if (node.textContent !== text) node.textContent = text;
}

// ---------- настройки ----------

function loadSettings() {
  try {
    const saved = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('stand.settings') || '{}') };
    // До версии 0.3 распознаватель можно было «выбрать самому», и на Android это был встроенный.
    if (saved.decoder === 'auto') saved.decoder = 'zxing';
    return saved;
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

/** @param {boolean} [stay] держать, пока не появится что-то новое */
function say(text, tone, stay) {
  setText(el.now, text);
  el.now.className = 'now ' + (tone || 'idle');
  clearTimeout(idleTimer);
  if (tone && !stay) {
    idleTimer = setTimeout(() => {
      el.now.textContent = 'Наведите камеру на код';
      el.now.className = 'now idle';
      clearOverlay();
    }, 1500);
  }
}

/** Что происходит с самой камерой — отдельной строкой, чтобы не затирать прочитанное. @param {number} [ms] сколько держать */
function note(text, ms) {
  clearTimeout(noteTimer);
  setText(el.camNote, text);
  el.camNote.hidden = !text;
  if (ms) noteTimer = setTimeout(() => note(''), ms);
}

function showError(text) {
  el.error.textContent = text;
  el.error.hidden = !text;
}

// ---------- распознаватель ----------

function wantedFormats() {
  return ['datamatrix', 'code128'].concat(state.settings.extra ? ['ean13', 'ean8', 'itf'] : []);
}

/** Запуск длится около секунды. Кто просит распознаватель в это время, ждёт тот же запуск, а не начинает второй. */
function ensureDecoder(rebuild = false) {
  if (building) return rebuild ? building.catch(() => {}).then(() => ensureDecoder(true)) : building;
  if (state.decoder && !rebuild) return Promise.resolve();
  building = buildDecoder().finally(() => { building = null; });
  return building;
}

async function buildDecoder() {
  if (state.decoder) state.decoder.dispose();
  state.decoder = null;
  const formats = wantedFormats();
  const native = state.settings.decoder === 'native' && NativeDecoder.usable(state.native.supported);
  const decoder = native ? new NativeDecoder(formats, state.native.supported) : new ZxingDecoder(formats, {
    tryHarder: state.settings.tryHarder,
    workerUrl: new URL('../shared/decoder-worker.js', import.meta.url).href,
  });
  const info = await decoder.ready();
  state.decoder = decoder;
  state.decoderInfo = { kind: decoder.kind, version: info.version, initMs: info.ms, gray: info.gray };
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

function wantedSize(resolution) {
  const [w, h] = RESOLUTIONS[resolution] || RESOLUTIONS[1080];
  return { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } };
}

async function openStream() {
  const video = wantedSize(state.settings.resolution);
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
    await ensureDecoder();
    const stream = await openStream();
    forgetRemedies();
    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    state.sent = false;
    state.track.addEventListener('ended', () => { if (state.stream === stream) pauseScanning('Камера отключилась.'); });
    el.video.srcObject = stream;
    await el.video.play();
    await refreshCameras();
    await readCapabilities();
    // Android отдаёт фонарик и приближение не сразу после включения.
    setTimeout(() => { if (state.stream === stream) readCapabilities(); }, 700);
    setTimeout(async () => { if (state.stream === stream && !state.startHz) state.startHz = await screenRate(); }, 3000);
    el.placeholder.hidden = true;
    el.camControls.hidden = false;
    el.stopBtn.hidden = false;
    el.stopBtn.textContent = 'Стоп';
    state.cameraStartedAt = performance.now();
    if (state.line.rows.length) state.line.mark('включили');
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
  state.frames.pause();
  state.rate.pause();
  state.line.pause();
  state.rescue = null;
  state.presented = 0;
  note('');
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
async function applyCameraSettings(force = false) {
  const track = state.track;
  if (!track || !track.applyConstraints) return;
  const caps = state.caps || {};
  const focus = Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous');
  // Непрерывный фокус без фонарика и приближения у камеры и так. Зря её не просим: после первой же просьбы Chrome на
  // Android перестаёт сообщать, с какой выдержкой она снимает (см. autoExposure).
  const usual = !state.torchOn && !state.zoom && state.darker === null && !state.exposureMode &&
    (!focus || track.getSettings().focusMode === 'continuous');
  if (usual && !state.sent && !force) return;
  const sets = [];
  if (focus) sets.push({ focusMode: 'continuous' });
  if (hasZoom(caps) && state.zoom) sets.push({ zoom: state.zoom });
  if (caps.torch) sets.push({ torch: state.torchOn });
  if (state.darker !== null && caps.exposureCompensation) sets.push({ exposureCompensation: state.darker });
  if (state.exposureMode) sets.push({ exposureMode: state.exposureMode, ...(state.own ? state.own.setting() : {}) });
  if (!sets.length) return;
  state.sent = true;
  await track.applyConstraints({ advanced: sets });
}

/** Выдержкой распоряжается страница (own) или снова сам телефон (null). */
async function askExposure(own) {
  state.own = own;
  state.exposureMode = own ? 'manual' : 'continuous';
  await applyCameraSettings();
}

/** Кадр разобран. Со своей выдержкой за яркостью следит страница. */
function keepBright(white) {
  if (white === undefined) return;
  state.white = white;
  if (!state.own || state.ownBusy || !state.own.seen(white, state.presented)) return;
  state.ownBusy = true;
  applyCameraSettings().catch(() => { /* останется прежняя выдержка */ }).finally(() => { state.ownBusy = false; });
}

/**
 * С какой выдержкой снимает автоматика телефона, мс. Кадров мало, а выдержка короткая — дело не в свете. Верный ответ
 * Chrome на Android даёт один раз после включения камеры: на первую посланную ей настройку.
 */
async function autoExposure() {
  if (state.sent || !state.caps.exposureTime) return null;
  await applyCameraSettings(true);
  const { exposureTime } = state.track.getSettings();
  return state.sent && exposureTime > 0 ? exposureTime / 10 : null;
}

/** Снимаем темнее — показываем как обычно: человеку нужно видеть, куда он навёл. Распознаватель берёт сам кадр, а не экран. */
async function askDarker(level) {
  state.darker = level;
  await applyCameraSettings();
  el.video.style.filter = level < 0 ? `brightness(${(2 ** (-level / 2.2)).toFixed(2)})` : '';
}

/**
 * Другой размер картинки. Камера при этом останавливается и запускается снова, а разрешения не спрашивает: на новое
 * включение камеры Telegram в Android каждый раз отвечает вопросом.
 */
async function askSize(resolution) {
  state.size = resolution;
  // Только из размеров, которые камера снимает сама: иначе браузер взял бы кадр побольше и ужимал его.
  await state.track.applyConstraints({ ...wantedSize(resolution), resizeMode: { exact: 'none' } });
  // Запущенная заново камера не помнит ни фонарика, ни приближения, ни выдержки.
  state.freshAt = performance.now();
  state.sent = false;
  await applyCameraSettings();
}

/** Какой размер вернуть после неудачной пробы: тот, что уже помог, или обычный. */
function usualSize() {
  const kept = [...state.active].find((r) => r.size);
  return kept ? kept.size : state.settings.resolution;
}

function pictureSize() {
  const { width, height } = state.track.getSettings();
  return `${width}×${height}`;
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

// ---------- кадров стало мало ----------

/** Камеру включил человек: она снова снимает как обычно. Что помогало раньше, страница помнит. */
function forgetRemedies() {
  state.watch.reset();
  state.active.clear();
  state.useless.clear();
  state.kept = null;
  state.own = null;
  state.exposureMode = null;
  state.ownBusy = false;
  state.failures = 0;
  state.restUntil = 0;
  state.size = state.settings.resolution;
  state.readGap = READ_GAP_MS;
  state.darker = null;
  el.video.style.filter = '';
  el.cam.classList.remove('lively');
}

/** Сколько кадров браузер получил от камеры. Больше, чем дошло до страницы, — кадры теряются по дороге. */
function shotFrames() {
  try { return state.track.stats.totalFrames; } catch { return undefined; }
}

/** Как часто обновляется экран: телефон, которого не касаются, обновляет его реже. */
function screenRate() {
  return new Promise((resolve) => {
    let first = 0;
    let count = 0;
    const step = (now) => {
      if (count++) {
        if (now - first >= 300) return resolve((count - 1) * 1000 / (now - first));
      } else {
        first = now;
      }
      return requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** Кадров стало мало: пробуем средства по одному и оставляем лучшее. Сканирование при этом идёт. */
async function rescue(drop) {
  const run = { sample: new CameraSample() };
  // Камеру выключили — дальше пробовать не на чем; включат — она начнёт с обычных настроек.
  const alive = () => state.rescue === run && state.running;
  const attempt = async (action) => {
    let timer = 0;
    try {
      await Promise.race([action(), new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('нет ответа')), 6000); })]);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  state.rescue = run;
  const entry = { atMs: state.line.activeMs, ...drop, tried: [], helped: '' };
  state.drops.push(entry);
  state.line.mark('мало кадров');
  const said = `Камера стала отдавать меньше кадров: ${num(drop.fps)} в секунду.`;
  note(said + ' Ищу, что поможет, — сканируйте дальше.');
  await attempt(async () => { entry.autoMs = await autoExposure(); });
  entry.screenHz = await screenRate();
  if (state.kept) await letGo(state.kept, attempt);
  const usable = REMEDIES.filter((r) => !state.active.has(r) && !state.useless.has(r) && (!r.fits || r.fits(entry)));
  // Помогло в прошлый раз — начинаем с этого.
  usable.sort((a, b) => (b === state.helped) - (a === state.helped));
  let best = null;
  for (const [i, r] of usable.entries()) {
    if (!alive()) return;
    note(`${said} Пробую: ${r.name}. Сканируйте дальше.`);
    let fps = null;
    if (await attempt(async () => r.on())) {
      // Камеру мог перезапустить и возврат прежнего размера после неудачной пробы.
      await sleep(Math.max(SETTLE_MS, state.freshAt + FRESH_MS - performance.now()));
      run.sample.restart();
      await sleep(MEASURE_MS);
      fps = run.sample.summary(performance.now()).fps;
    }
    if (!alive()) return;
    entry.tried.push({ name: r.name, fps, seen: fps !== null && r.seen ? r.seen() : '' });
    const better = fps !== null && fps >= Math.max(drop.fps * BETTER, 5) && (!r.works || r.works());
    if (better && (!best || fps > best.fps)) best = { remedy: r, fps, on: false };
    if (better && fps >= drop.best * ENOUGH) {
      best.on = true;
      break;
    }
    // Следом пробуем другой размер — возвращаться к обычному незачем: это лишний перезапуск камеры.
    const next = usable[i + 1];
    if (r.off && !(r.size && next && next.size)) await attempt(async () => r.off());
  }
  if (best && !best.on && alive() && !await attempt(async () => best.remedy.on())) best = null;
  if (!alive()) return;
  if (best) {
    const { remedy, fps } = best;
    if (remedy.size) for (const r of state.active) if (r.size) state.active.delete(r);
    if (remedy.off) state.active.add(remedy);
    state.helped = remedy;
    state.kept = { remedy, entry, since: performance.now() };
    state.failures = 0;
    entry.helped = remedy.name;
    // Теперь «мало» — это меньше, чем с найденным средством.
    state.watch.best = fps;
    state.line.mark('помогло');
    note(`Помогло: ${remedy.name}. Кадров в секунду — ${num(fps)}.`, 6000);
  } else {
    const rest = REST_MS * 2 ** state.failures++;
    state.restUntil = performance.now() + rest;
    note('Кадров всё ещё мало: всё, что умеет страница, не помогло. Нажмите «Отчёт» и пришлите его.', rest);
  }
  state.rescue = null;
  state.watch.pause();
}

/** Кадров снова мало, хотя средство найдено. Продержалось оно меньше минуты — больше к нему не возвращаемся. */
async function letGo({ remedy, entry, since }, attempt) {
  state.kept = null;
  entry.heldMs = performance.now() - since;
  if (entry.heldMs >= HOLD_MS) return;
  state.useless.add(remedy);
  state.active.delete(remedy);
  if (remedy.off) await attempt(async () => remedy.off());
}

/** Другая картинка помогла и держится: в следующий раз камера включится сразу с ней, без просадки в начале. */
function rememberSize(now) {
  const size = state.kept && state.kept.remedy.size;
  if (!size || size === state.settings.resolution || now - state.kept.since < HOLD_MS) return;
  state.settings.resolution = size;
  saveSettings();
}

/** Очередной кадр камеры, дошедший до страницы. */
function cameraFrame(meta, now) {
  state.presented = meta.presentedFrames;
  state.rate.frame(meta.presentedFrames, now, state.torchOn);
  if (state.rescue) {
    state.rescue.sample.arrived(meta.presentedFrames, meta.mediaTime, now);
  } else if (state.decoder && state.decoder.trying) {
    // Проба второго потока распознавания: кадры идут неровно из-за неё, а не из-за камеры.
    state.watch.pause();
  } else if (now > state.restUntil) {
    const drop = state.watch.frame(meta.presentedFrames, meta.mediaTime, now, shotFrames());
    if (drop) rescue(drop);
  }
}

function everySecond() {
  refreshSpeed();
  // Номеров кадров нет — браузер старый: ни хода сеанса, ни наблюдения.
  if (!state.running || !state.presented) return;
  const now = performance.now();
  state.line.tick(now, { shot: shotFrames(), came: state.presented, read: state.read }, state.torchOn);
  rememberSize(now);
  if (state.rescue || now <= state.restUntil) return;
  const drop = state.watch.silent(now);
  if (drop) rescue(drop);
}

// ---------- кадр ----------

function schedule(loop) {
  if (!state.running || loop !== state.loop) return;
  if (el.video.requestVideoFrameCallback) el.video.requestVideoFrameCallback((_, meta) => tick(loop, meta));
  else requestAnimationFrame(() => tick(loop));
}

async function tick(loop, meta) {
  if (!state.running || loop !== state.loop) return;
  const cameAt = performance.now();
  if (meta && meta.presentedFrames) cameraFrame(meta, cameAt);
  if (state.busy || el.video.readyState < 2 || cameAt < state.nextReadAt) { schedule(loop); return; }
  const area = computeArea(el.video, state.settings.roi ? el.guide : null);
  if (!area || !state.decoder) { schedule(loop); return; }
  state.nextReadAt = Math.max(state.nextReadAt + state.readGap, cameAt);
  state.busy = true;
  // Кадры считаются и во время разбора: иначе долгий разбор не отличить от замершей камеры.
  schedule(loop);
  try {
    const out = await state.decoder.decodeVideo(el.video, area);
    // Пока кадр разбирался, камеру могли выключить — этот кадр уже не к месту.
    if (!state.running || loop !== state.loop) return;
    const now = performance.now();
    state.area = area;
    state.source = out.source;
    state.read++;
    state.line.decoded(out.ms, out.results.length ? out.white : undefined);
    state.session.frameTook(out.ms);
    noteThreads();
    keepBright(out.white);
    state.frames.frame(out.ms, out.results.length, now, out.parts, state.rate.recentFps());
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
  }
}

/** Проба второго потока распознавания закончилась — отметка в ходе сеанса. */
function noteThreads() {
  const note = state.decoder && state.decoder.twinNote;
  if (!note || note === state.threadsNote) return;
  state.threadsNote = note;
  state.line.mark(note.helped ? 'два потока' : note.again ? 'второй поток пока не помог' : 'второй поток не помог');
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
  const main = li.children[1];
  main.append(document.createElement('span'), document.createElement('span'));
  main.lastElementChild.className = 'sub';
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
  setText(n, item.n);
  const p = item.parsed;
  const extra = [[...item.formats].sort().map(formatLabel).join(' + ')];
  if (p.batch) extra.push('серия ' + p.batch);
  if (p.expiry) extra.push('срок ' + (expiryLabel(p.expiry) || p.expiry));
  if (p.count) extra.push(p.count + ' шт.');
  setText(main.firstElementChild, `${ICON[item.kind] || ''} ${describe(item)}`);
  setText(main.lastElementChild, extra.join(' · '));
  setText(seen, '×' + item.sightings);
  li.classList.toggle('second', item.passes.size > 1);
}

function refreshCounters() {
  const c = state.session.counts();
  setText(el.cBox, c.box);
  setText(el.cUnit, c.unit);
  setText(el.cOther, c.gtin + c.other);
  setText(el.cDup, c.duplicates);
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
  setText(el.sFrame, f.frames ? num(f.medianMs) : '—');
  // Сколько отдаёт камера за последние секунды: по этому числу видно, плавная ли картинка. В отчёте — весь сеанс.
  const fps = state.rate.recentFps() || state.frames.recentFps();
  setText(el.sFps, fps ? num(fps, 1) : '—');
  const iv = state.session.stats.intervals;
  setText(el.sGap, iv.length ? num(median(iv) / 1000, 1) : '—');
}

/** Замеры начинаются заново: после сброса и после смены распознавателя. */
function resetMeasures() {
  state.frames.reset();
  state.rate.reset();
  if (state.stalls) state.stalls = { count: 0, maxMs: 0 };
  state.sizes = { barPx: [], boxSide: [], unitSide: [] };
  state.line.reset();
  state.drops = [];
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
  try {
    // На исходе заряда телефон экономит, и камера может работать медленнее.
    const { level, charging } = await navigator.getBattery();
    env.battery = { level, charging };
  } catch { /* заряд узнать не дали */ }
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
    iso: OwnExposure.fits(caps) ? { min: caps.iso.min, max: caps.iso.max } : null,
    most: caps.width && caps.height ? { width: caps.width.max, height: caps.height.max, fps: caps.frameRate ? caps.frameRate.max : 0 } : null,
    count: state.cameras.length,
    index: Math.max(0, state.cameraIndex),
  };
}

async function makeReport() {
  return buildReport({
    version: VERSION,
    when: new Date(),
    env: await environment(),
    camera: cameraInfo() || state.lastCamera || null,
    decoder: {
      ...state.decoderInfo, source: state.source,
      canvasReason: (state.decoder && state.decoder.directError) || '',
      threads: (state.decoder && state.decoder.twinNote) || null,
      nativeSupported: state.native.supported, nativeReason: state.native.reason,
    },
    settings: state.settings,
    area: state.area ? { w: state.area.dw, h: state.area.dh } : null,
    frames: state.frames.summary(),
    stalls: state.stalls,
    rate: state.rate.summary(),
    line: state.line,
    startHz: state.startHz,
    // Средство, которое ещё держится: сколько — известно только сейчас.
    drops: state.drops.map((x) => (state.kept && state.kept.entry === x ? { ...x, heldMs: performance.now() - state.kept.since, holds: true } : x)),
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
    if (NativeDecoder.usable(state.native.supported)) {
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
  el.nativeNote.textContent = state.native.supported.length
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
      await ensureDecoder(true);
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
    if (!document.hidden) {
      checkForUpdate();
    } else if (state.running) {
      state.lastCamera = cameraInfo();
      pauseScanning('Страницу свернули — камера остановлена. Список и счётчики сохранены.');
    }
  });
  window.addEventListener('load', initTelegram);
  el.updateBtn.addEventListener('click', () => location.reload());
  setInterval(refreshCounters, 300);
  setInterval(everySecond, 1000);
  watchStalls();
}

/** Сколько раз страница замирала. Картинка камеры и кнопки в это время стоят — это и есть «виснет». */
function watchStalls() {
  if (!window.PerformanceObserver || !(PerformanceObserver.supportedEntryTypes || []).includes('longtask')) return;
  state.stalls = { count: 0, maxMs: 0 };
  new PerformanceObserver((list) => {
    if (!state.running) return;
    for (const task of list.getEntries()) {
      state.stalls.count++;
      state.stalls.maxMs = Math.max(state.stalls.maxMs, task.duration);
    }
  }).observe({ type: 'longtask' });
}

// ---------- новая версия ----------

/**
 * Вкладка в телефоне живёт днями, и отчёты приходили от прежней версии, хотя новая уже вышла. Поэтому страница сама
 * сверяет себя с выложенной: ничего не отсканировано — обновляется сразу, иначе предлагает.
 */
async function checkForUpdate() {
  try {
    const text = await (await fetch('stand.js', { cache: 'no-store' })).text();
    const found = /^const VERSION = '([^']+)'/m.exec(text);
    if (!found || found[1] === VERSION) return;
    // Мимо кэша и все разом: страница из новых и старых файлов вперемешку не заработала бы.
    await Promise.all(PAGE_FILES.map((file) => fetch(file, { cache: 'reload' })));
    if (!state.running && !state.session.counts().total && sessionStorage.getItem('stand.updated') !== found[1]) {
      sessionStorage.setItem('stand.updated', found[1]);
      location.reload();
      return;
    }
    el.updateText.textContent = `Вышла версия ${found[1]}. Если нужен отчёт, сначала скопируйте его: после обновления список будет пуст.`;
    el.updateBar.hidden = false;
  } catch { /* нет связи — работает та версия, что есть */ }
}

async function main() {
  wire();
  initTelegram();
  refreshCounters();
  checkForUpdate();
  state.native = await probeNative();
  try {
    await ensureDecoder();
  } catch (err) {
    showError('Распознаватель не запустился: ' + ((err && err.message) || err));
  }
}

// Для проверок страницы из тестов: состояние и отчёт без нажатий.
window.__stand = { version: VERSION, state, makeReport, startCamera, resetAll, checkForUpdate };

main();
