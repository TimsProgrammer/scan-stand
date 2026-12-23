// Распознавание кадров в отдельном потоке: пока идёт разбор кадра, картинка камеры и список не замирают.
// Обычный (не модульный) поток — так он работает и в старых встроенных браузерах.
//
// Распознаватель — zxing-wasm (ZXing-C++ в WebAssembly). Его файл .wasm лежит рядом, на том же адресе, что и
// страница: внешние сети доставки на складе могут быть недоступны, а от их доступности зависел бы весь сканер.
/* global ZXingWASM */

importScripts('../vendor/zxing-wasm/reader.iife.js');

let ready = null;

function init() {
  if (!ready) {
    ready = ZXingWASM.prepareZXingModule({
      overrides: {
        locateFile: (path) => new URL('../vendor/zxing-wasm/' + path, self.location.href).href,
      },
      fireImmediately: true,
    });
  }
  return ready;
}

self.onmessage = async (event) => {
  const m = event.data;
  try {
    if (m.type === 'init') {
      const t0 = performance.now();
      await init();
      self.postMessage({ type: 'ready', id: m.id, ms: performance.now() - t0, version: ZXingWASM.ZXING_WASM_VERSION });
      return;
    }
    if (m.type === 'decode') {
      await init();
      const t0 = performance.now();
      const pixels = new Uint8ClampedArray(m.buffer);
      const image = typeof ImageData === 'function'
        ? new ImageData(pixels, m.width, m.height)
        : { data: pixels, width: m.width, height: m.height };
      const found = await ZXingWASM.readBarcodes(image, m.options);
      const ms = performance.now() - t0;
      self.postMessage({
        type: 'result', id: m.id, ms,
        results: found.map((r) => ({
          text: r.text,
          format: r.format,
          symbologyId: r.symbologyIdentifier,
          contentType: r.contentType,
          points: [r.position.topLeft, r.position.topRight, r.position.bottomRight, r.position.bottomLeft],
        })),
      });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) });
  }
};
