// Разбор и проверка того, что прочитал сканер. Чистые функции без браузера: работают и в странице, и в Node.
//
// Зачем отдельно от страницы. Телефон решает, принять ли код, ещё до всякой связи с ботом, и от этого решения
// зависят сигнал человеку и счётчики. Неверно прочитанный код хуже непрочитанного, поэтому принимается только
// то, что прошло проверку: контрольная цифра номера коробки и GTIN, строение кода маркировки.
//
// Криптохвост (91, 92) наружу не выходит: разбор говорит лишь, был ли он. Ключ кода — то, по чему одна и та же
// вещь узнаётся при любом способе печати: номер коробки — и из квадратного кода, и из линейного.

export const GS = '\u001d';

/** Виды кодов по способу печати: линейный код принимается только после повторного чтения. */
const LINEAR = new Set([
  'code128', 'code39', 'code93', 'codabar', 'itf', 'itf14', 'ean13', 'ean8', 'upca', 'upce', 'eanupc',
  'databar', 'databarexp', 'databarlimited', 'databarltd', 'databarexpanded',
]);
const MATRIX = new Set(['datamatrix', 'qrcode', 'microqrcode', 'aztec', 'pdf417', 'maxicode']);

/** Имя вида кода в одном написании: «Code128», «code_128» и «CODE 128» — одно и то же. */
export function formatId(format) {
  return String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isLinearFormat(format) {
  return LINEAR.has(formatId(format));
}

export function isMatrixFormat(format) {
  return MATRIX.has(formatId(format));
}

/** Короткое имя для списка и отчёта. */
export function formatLabel(format) {
  const id = formatId(format);
  const names = {
    datamatrix: 'DataMatrix', code128: 'Code 128', itf: 'ITF', itf14: 'ITF-14', ean13: 'EAN-13', ean8: 'EAN-8',
    upca: 'UPC-A', upce: 'UPC-E', qrcode: 'QR', code39: 'Code 39', code93: 'Code 93', pdf417: 'PDF417',
    aztec: 'Aztec', codabar: 'Codabar',
  };
  return names[id] || String(format || '?');
}

/** Контрольная цифра GS1 (последняя цифра строки): GTIN-8/12/13/14 и номер коробки из 18 цифр. */
export function gs1CheckOk(digits) {
  if (typeof digits !== 'string' || digits.length < 2 || !/^\d+$/.test(digits)) return false;
  let sum = 0;
  let weight = 3;
  for (let i = digits.length - 2; i >= 0; i--) {
    sum += (digits.charCodeAt(i) - 48) * weight;
    weight = 4 - weight;
  }
  return (10 - (sum % 10)) % 10 === digits.charCodeAt(digits.length - 1) - 48;
}

// Идентификаторы применения GS1, которые встречаются на упаковках и логистических этикетках.
// fixed — длина значения задана стандартом; max — значение идёт до разделителя GS или до конца.
const AI_FIXED = {
  '00': 18, '01': 14, '02': 14, '03': 14, '11': 6, '12': 6, '13': 6, '15': 6, '16': 6, '17': 6, '20': 2,
};
const AI_VARIABLE = {
  '10': 20, '21': 20, '22': 20, '30': 8, '37': 8, '90': 30,
  '91': 90, '92': 90, '93': 90, '94': 90, '95': 90, '96': 90, '97': 90, '98': 90, '99': 90,
};
const AI3_VARIABLE = { '240': 30, '241': 30, '250': 30, '251': 30, '400': 30, '420': 20 };
const AI3_FIXED = { '410': 13, '411': 13, '412': 13, '413': 13, '414': 13, '415': 13, '416': 13, '422': 3 };

function aiAt(text, pos) {
  const two = text.substr(pos, 2);
  if (two.length < 2 || !/^\d\d$/.test(two)) return null;
  if (two in AI_FIXED) return { ai: two, fixed: AI_FIXED[two] };
  if (two in AI_VARIABLE) return { ai: two, max: AI_VARIABLE[two] };
  const three = text.substr(pos, 3);
  if (/^\d{3}$/.test(three)) {
    if (three in AI3_FIXED) return { ai: three, fixed: AI3_FIXED[three] };
    if (three in AI3_VARIABLE) return { ai: three, max: AI3_VARIABLE[three] };
  }
  // 310n–369n: меры (вес, длина, объём) — идентификатор из 4 цифр и 6 цифр значения.
  const four = text.substr(pos, 4);
  if (/^3[1-6]\d\d$/.test(four)) return { ai: four, fixed: 6 };
  return null;
}

/** Разбор строки GS1 на пары «идентификатор — значение». null — строка не разбирается до конца. */
export function parseGs1(text) {
  const out = [];
  let pos = 0;
  while (pos < text.length) {
    if (text[pos] === GS) { pos++; continue; }
    const def = aiAt(text, pos);
    if (!def) return null;
    const start = pos + def.ai.length;
    let value;
    if (def.fixed !== undefined) {
      value = text.substr(start, def.fixed);
      if (value.length !== def.fixed || value.includes(GS)) return null;
      pos = start + def.fixed;
    } else {
      let end = text.indexOf(GS, start);
      if (end < 0) end = text.length;
      value = text.slice(start, end);
      if (value.length === 0 || value.length > def.max) return null;
      pos = end;
    }
    if (!/^[\x21-\x7e]+$/.test(value)) return null;
    out.push({ ai: def.ai, value });
  }
  return out.length ? out : null;
}

// Признак вида кода, который сканер ставит перед текстом: «]d2» — DataMatrix GS1, «]C1» — GS1-128 и так далее.
const SYMBOLOGY_PREFIX = /^\][A-Za-z][0-9A-Za-z]/;
const GS1_SYMBOLOGY = /^\](C1|d2|Q3|e0|J1)/;
// Код маркировки без разделителей: 01 + GTIN, 21 + 13 знаков серийного номера и, если есть, хвост 91 (4) + 92 (44).
// Так код выглядит, когда разделители потерялись по дороге; длины взяты из действующих кодов лекарств.
const UNIT_NO_GS = /^01(\d{14})21([\x21-\x7e]{13})(?:(91)[\x21-\x7e]{4}(?:(92)[\x21-\x7e]{44})?)?$/;

/**
 * Что прочитано: коробка, упаковка, штрих-код товара или что-то постороннее.
 *
 * @param {string} raw текст кода, как его отдал распознаватель (разделители — знак GS)
 * @param {{format?: string, symbologyId?: string, contentType?: string}} [hint]
 * @returns {{kind: 'box'|'unit'|'gtin'|'other'|'bad', key?: string, reason?: string, gs1: boolean, ais: string[],
 *   sscc?: string, gtin?: string, serial?: string, hasCrypto?: boolean, batch?: string, expiry?: string,
 *   count?: string, contentGtin?: string, noAi?: boolean, length: number}}
 */
export function parseScan(raw, hint = {}) {
  let text = typeof raw === 'string' ? raw : '';
  let gs1 = hint.contentType === 'GS1' || GS1_SYMBOLOGY.test(hint.symbologyId || '');
  const prefix = text.match(SYMBOLOGY_PREFIX);
  if (prefix) {
    if (GS1_SYMBOLOGY.test(prefix[0])) gs1 = true;
    text = text.slice(3);
  }
  text = text.trim();
  // Ведущий разделитель — так некоторые сканеры передают признак GS1 (знак FNC1 в начале кода).
  if (text.startsWith(GS)) {
    gs1 = true;
    text = text.replace(/^\u001d+/, '');
  }
  text = text.replace(/\u001d+$/, '');
  const base = { gs1, ais: [], length: text.length };
  if (!text) return { ...base, kind: 'bad', reason: 'empty' };

  const digitsOnly = /^\d+$/.test(text);

  // Номер коробки без идентификатора применения: ровно 18 цифр с верной контрольной.
  if (digitsOnly && text.length === 18 && !gs1) {
    return gs1CheckOk(text)
      ? { ...base, kind: 'box', key: '00' + text, sscc: text, noAi: true }
      : { ...base, kind: 'other', key: otherKey(hint.format, text), pattern: textPattern(text) };
  }

  // Штрих-код товара: только цифры, длина GTIN, верная контрольная цифра. Число той же длины с неверной
  // контрольной — не товар и не ошибка чтения, а чей-то внутренний номер: показываем как постороннее.
  if (digitsOnly && !gs1 && [8, 12, 13, 14].includes(text.length)) {
    return gs1CheckOk(text)
      ? { ...base, kind: 'gtin', key: 'gtin:' + text.padStart(14, '0'), gtin: text.padStart(14, '0') }
      : { ...base, kind: 'other', key: otherKey(hint.format, text), pattern: textPattern(text) };
  }

  let elements = parseGs1(text);
  if (!elements) {
    const m = text.match(UNIT_NO_GS);
    if (m) {
      elements = [{ ai: '01', value: m[1] }, { ai: '21', value: m[2] }];
      if (m[3]) elements.push({ ai: '91', value: '' });
      if (m[4]) elements.push({ ai: '92', value: '' });
    }
  }
  if (!elements) return { ...base, kind: 'other', key: otherKey(hint.format, text), pattern: textPattern(text) };

  const ais = elements.map((e) => e.ai);
  const get = (ai) => elements.find((e) => e.ai === ai)?.value;
  const info = { ...base, ais };
  const batch = get('10');
  const expiry = get('17') || get('15');
  if (batch) info.batch = batch;
  if (expiry) info.expiry = expiry;

  const sscc = get('00');
  if (sscc !== undefined) {
    if (!gs1CheckOk(sscc)) return { ...info, kind: 'bad', reason: 'sscc-check' };
    const box = { ...info, kind: 'box', key: '00' + sscc, sscc };
    const contentGtin = get('02');
    if (contentGtin && gs1CheckOk(contentGtin)) box.contentGtin = contentGtin;
    const count = get('37');
    if (count && /^\d+$/.test(count)) box.count = count;
    return box;
  }

  const gtin = get('01');
  const serial = get('21');
  if (gtin !== undefined && serial !== undefined) {
    if (!gs1CheckOk(gtin)) return { ...info, kind: 'bad', reason: 'gtin-check' };
    return {
      ...info, kind: 'unit', key: '01' + gtin + '21' + serial, gtin, serial,
      hasCrypto: ais.includes('92') || ais.includes('93'),
    };
  }
  if (gtin !== undefined && elements.length === 1) {
    return gs1CheckOk(gtin)
      ? { ...info, kind: 'gtin', key: 'gtin:' + gtin, gtin }
      : { ...info, kind: 'bad', reason: 'gtin-check' };
  }

  // Строка GS1 без номера коробки и без кода упаковки: например, «товар + количество + серия + срок».
  const other = { ...info, kind: 'other', key: otherKey(hint.format, text) };
  const contentGtin = get('02') || gtin;
  if (contentGtin && gs1CheckOk(contentGtin)) other.contentGtin = contentGtin;
  const count = get('37');
  if (count && /^\d+$/.test(count)) other.count = count;
  return other;
}

function otherKey(format, text) {
  return 'x:' + formatId(format) + ':' + text;
}

/**
 * Вид постороннего текста без самого текста: буквы — «A», цифры — «9», прочие знаки как есть; длинный ряд
 * одинаковых — «9×18». По нему видно, что это за код (номер из 10 цифр, артикул «AAA-999»), а что в нём — нет.
 */
export function textPattern(text) {
  const classes = Array.from(String(text), (ch) => {
    if (ch >= '0' && ch <= '9') return '9';
    if (/\p{L}/u.test(ch)) return 'A';
    return ch < ' ' ? '␣' : ch;
  });
  let out = '';
  for (let i = 0; i < classes.length;) {
    let j = i;
    while (j < classes.length && classes[j] === classes[i]) j++;
    const run = j - i;
    out += run > 4 ? classes[i] + '×' + run : classes[i].repeat(run);
    i = j;
  }
  return out.length > 40 ? out.slice(0, 40) + '…' : out;
}

/** Ключ для показа человеку: номер коробки и серийный номер — хвостом, без лишних цифр на экране. */
export function maskKey(parsed) {
  switch (parsed.kind) {
    case 'box': return '…' + parsed.sscc.slice(-6);
    case 'unit': return parsed.gtin + ' …' + parsed.serial.slice(-4);
    case 'gtin': return parsed.gtin.replace(/^0+(?=\d{8})/, '');
    default: return parsed.length + ' зн.';
  }
}

export function kindLabel(kind) {
  return { box: 'Коробка', unit: 'Упаковка', gtin: 'Штрих-код товара', other: 'Не код маркировки' }[kind] || '—';
}

/** Строение кода словами — для отчёта стенда: что зашито в этикетке, без самих значений. */
export function shapeOf(parsed) {
  if (parsed.kind === 'box') {
    const extra = parsed.ais.filter((a) => a !== '00');
    return (parsed.noAi ? 'номер коробки, 18 цифр без признака GS1' : 'номер коробки (00)') +
      (extra.length ? ' + ' + extra.map((a) => '(' + a + ')').join('') : '');
  }
  if (parsed.kind === 'unit') {
    return parsed.ais.map((a) => '(' + a + ')').join('') + ', серийный номер ' + parsed.serial.length + ' зн.' +
      (parsed.hasCrypto ? ', с криптохвостом' : ', без криптохвоста');
  }
  if (parsed.kind === 'gtin') return 'GTIN';
  if (parsed.ais.length) return 'GS1: ' + parsed.ais.map((a) => '(' + a + ')').join('');
  return 'текст, ' + parsed.length + ' зн.' + (parsed.pattern ? ', вид «' + parsed.pattern + '»' : '');
}

/** Срок годности из (17)/(15) «ГГММДД» в «ММ.ГГГГ»; пусто — не дата. */
export function expiryLabel(yymmdd) {
  if (!/^\d{6}$/.test(yymmdd || '')) return '';
  const mm = yymmdd.slice(2, 4);
  if (mm < '01' || mm > '12') return '';
  return mm + '.20' + yymmdd.slice(0, 2);
}
