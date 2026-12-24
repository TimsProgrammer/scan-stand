// Распознавание кадров в отдельном потоке: пока идёт разбор кадра, картинка камеры и список не замирают.
// Обычный (не модульный) поток — так он работает и в старых встроенных браузерах.
//
// Квадратные коды zxing ищет по всему кадру сам. Линейные сначала находит и выпрямляет stripes.js — иначе код читался
// бы только у коробки, стоящей ровно.
//
// Распознаватель — zxing-wasm (ZXing-C++ в WebAssembly). Его файл .wasm лежит рядом, на том же адресе, что и
// страница: внешние сети доставки на складе могут быть недоступны, а от их доступности зависел бы весь сканер.
/* global ZXingWASM, Stripes */

importScripts('../vendor/zxing-wasm/reader.iife.js');
importScripts('./stripes.js');

let ready = null;
/** Берёт ли этот zxing серую картинку как есть: проверяется при запуске. */
let grayOk = false;

function init() {
  if (!ready) {
    ready = ZXingWASM.prepareZXingModule({
      overrides: {
        locateFile: (path) => new URL('../vendor/zxing-wasm/' + path, self.location.href).href,
      },
      fireImmediately: true,
    }).then(async () => { grayOk = await readsGray(); });
  }
  return ready;
}

// Память под кадр выделяется один раз. Новая на каждый кадр — это десятки мегабайт мусора в секунду, и телефон
// начинает замирать на его уборке.
let planes = null;
let gray = null;
let rgba = null;
let pgm = null;

function grayBuffer(size) {
  if (!gray || gray.length !== size) gray = new Uint8Array(size);
  return gray;
}

/**
 * Кадр видео → яркость. У кадра камеры она лежит отдельно (YUV), цвет сканеру не нужен.
 * @param {number} step во сколько раз уменьшить
 */
async function grayOfFrame(frame, rect, step) {
  const format = String(frame.format || '');
  const yuv = /^(I420|I422|I444|NV12)A?$/.test(format);
  const packed = /^(RGBA|RGBX|BGRA|BGRX)$/.test(format);
  if (!yuv && !packed) throw new Error('незнакомый вид кадра: ' + (format || 'не назван'));
  const size = frame.allocationSize({ rect });
  if (!planes || planes.byteLength < size) planes = new ArrayBuffer(size);
  const layout = await frame.copyTo(planes, { rect });
  const { offset, stride } = layout[0];
  const width = Math.floor(rect.width / step);
  const height = Math.floor(rect.height / step);
  if (yuv && step === 1 && stride === width) return new Uint8Array(planes, offset, width * height);
  const src = new Uint8Array(planes, offset);
  const out = grayBuffer(width * height);
  if (yuv) {
    // Точка — среднее по углам своего квадрата: при уменьшении вдвое это все его четыре точки.
    const far = step - 1;
    for (let y = 0, q = 0; y < height; y++) {
      const top = y * step * stride;
      const low = top + far * stride;
      for (let x = 0, p = 0; x < width; x++, p += step) {
        out[q++] = (src[top + p] + src[top + p + far] + src[low + p] + src[low + p + far] + 2) >> 2;
      }
    }
    return out;
  }
  // Красный и синий входят в яркость с разным весом, а стоят у RGBA и BGRA наоборот.
  const [r, b] = format[0] === 'R' ? [77, 29] : [29, 77];
  for (let y = 0, q = 0; y < height; y++) {
    for (let x = 0, p = y * step * stride; x < width; x++, p += 4 * step) out[q++] = (src[p] * r + src[p + 1] * 150 + src[p + 2] * b) >> 8;
  }
  return out;
}

function grayOfPixels(pixels, size) {
  const out = grayBuffer(size);
  for (let i = 0, p = 0; i < size; i++, p += 4) out[i] = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8;
  return out;
}

/** Яркость светлого в кадре, то есть самой этикетки: темнее неё 95% точек. По ней видно, не слишком ли темно снимает камера. */
function whiteOf(light) {
  const bins = new Uint32Array(256);
  const step = Math.max(1, light.length >> 12) | 1;
  for (let i = 0; i < light.length; i += step) bins[light[i]]++;
  let brighter = Math.ceil(light.length / step) * 0.05;
  let level = 255;
  while (level > 0 && (brighter -= bins[level]) > 0) level--;
  return level;
}

function toImage(pixels, width, height) {
  return typeof ImageData === 'function' ? new ImageData(pixels, width, height) : { data: pixels, width, height };
}

/** Яркость → цветная картинка. Запасной путь: если zxing не берёт серую. */
function imageOfGray(light, width, height) {
  if (!rgba || rgba.length !== width * height * 4) rgba = new Uint8ClampedArray(width * height * 4);
  const px = new Uint32Array(rgba.buffer);
  for (let i = 0; i < px.length; i++) px[i] = 0xff000000 | (light[i] * 0x010101);
  return toImage(rgba, width, height);
}

/**
 * Яркость → файл PGM: из него zxing берёт серую картинку как есть. Цветную он сам сводит обратно в серую, и вместе с
 * нашим переводом в цвет это два лишних прохода по кадру — седьмая часть времени на квадратные коды. Точки те же.
 */
function pgmOfGray(light, width, height) {
  const head = `P5\n${width} ${height}\n255\n`;
  const size = head.length + width * height;
  if (!pgm || pgm.length < size) pgm = new Uint8Array(size);
  for (let i = 0; i < head.length; i++) pgm[i] = head.charCodeAt(i);
  pgm.set(light, head.length);
  return pgm.length === size ? pgm : pgm.subarray(0, size);
}

/** Маленький DataMatrix со словом «OK». */
const PROBE = ['1010101010', '1010010111', '1001110110', '1100100011', '1001010010', '1001011001', '1100100000', '1001010011', '1000000010', '1111111111'];

/**
 * Читает ли этот zxing серую картинку. Если нет, он не скажет об ошибке, а просто ничего не найдёт — и сканер молча
 * не прочёл бы ни одного квадратного кода. Поэтому при запуске проверяем на известном коде.
 */
async function readsGray() {
  const k = 4;
  const quiet = 3;
  const side = (PROBE.length + 2 * quiet) * k;
  const light = new Uint8Array(side * side).fill(255);
  PROBE.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '1') continue;
      for (let dy = 0; dy < k; dy++) {
        const from = ((y + quiet) * k + dy) * side + (x + quiet) * k;
        light.fill(0, from, from + k);
      }
    }
  });
  try {
    const found = await ZXingWASM.readBarcodes(pgmOfGray(light, side, side), { formats: ['DataMatrix'], textMode: 'Plain' });
    return found.length === 1 && found[0].text === 'OK';
  } catch {
    return false;
  }
}

/** lines — в скольких строках полосы совпал линейный код: по ним видно, насколько чтению можно верить. */
function plain(r, points) {
  return { text: r.text, format: r.format, symbologyId: r.symbologyIdentifier, contentType: r.contentType, points, lines: r.lineCount || 0 };
}

self.onmessage = async (event) => {
  const m = event.data;
  let stage = '';
  try {
    if (m.type === 'init') {
      const t0 = performance.now();
      await init();
      self.postMessage({ type: 'ready', id: m.id, ms: performance.now() - t0, version: ZXingWASM.ZXING_WASM_VERSION, gray: grayOk });
      return;
    }
    if (m.type !== 'decode') return;
    await init();
    const started = performance.now();
    let width;
    let height;
    let light;
    let image = null;
    let source = '';
    if (m.frame) {
      stage = 'frame';
      source = String(m.frame.format || '');
      width = Math.floor(m.rect.width / m.step);
      height = Math.floor(m.rect.height / m.step);
      try {
        light = await grayOfFrame(m.frame, m.rect, m.step);
      } finally {
        // Незакрытые кадры держат память камеры, и она останавливается.
        m.frame.close();
      }
      stage = '';
    } else {
      ({ width, height } = m);
      const pixels = new Uint8ClampedArray(m.buffer);
      image = toImage(pixels, width, height);
      light = grayOfPixels(pixels, width * height);
    }
    const copied = performance.now();
    const results = [];
    if (m.matrix) {
      const found = await ZXingWASM.readBarcodes(image || (grayOk ? pgmOfGray(light, width, height) : imageOfGray(light, width, height)), m.matrix);
      for (const r of found) results.push(plain(r, [r.position.topLeft, r.position.topRight, r.position.bottomRight, r.position.bottomLeft]));
    }
    const matrixDone = performance.now();
    if (m.linear) {
      const found = await Stripes.read(light, width, height,
        (strip) => ZXingWASM.readBarcodes(toImage(strip.data, strip.width, strip.height), m.linear));
      for (const f of found) results.push(plain(f.read, f.points));
    }
    self.postMessage({
      type: 'result', id: m.id, results, source, white: whiteOf(light),
      copyMs: copied - started, matrixMs: matrixDone - copied, linearMs: performance.now() - matrixDone,
    });
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, stage, message: String((err && err.message) || err) });
  }
};
