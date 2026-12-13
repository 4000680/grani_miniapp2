import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { extractContractApplicant, parseVehicleDocument, readPdf } from './document-processing.js';

const groups = {
  seller: { title: 'Комитент из Беларуси', fields: ['seller_name', 'seller_passport', 'seller_issuer', 'seller_issue_date', 'seller_address'] },
  buyer: { title: 'Покупатель из РФ', fields: ['buyer_name', 'buyer_passport', 'buyer_issuer', 'buyer_issue_date', 'buyer_address'] },
  car: { title: 'Автомобиль', fields: ['make_model', 'vehicle_year', 'vin'] },
  terms: { title: 'Дата и стоимость', fields: ['contract_date', 'price_rub'] }
};
const labels = {
  seller_name: 'ФИО комитента', seller_passport: 'Паспорт комитента', seller_issuer: 'Кем выдан паспорт комитента',
  seller_issue_date: 'Дата выдачи паспорта комитента', seller_address: 'Адрес комитента',
  buyer_name: 'ФИО покупателя', buyer_passport: 'Серия и номер паспорта покупателя', buyer_issuer: 'Кем выдан паспорт покупателя',
  buyer_issue_date: 'Дата выдачи паспорта покупателя', buyer_address: 'Адрес покупателя',
  make_model: 'Марка и модель', vehicle_year: 'Год выпуска', vin: 'VIN',
  contract_date: 'Дата договора', price_rub: 'Стоимость в российских рублях (целое число)'
};
const uploadKinds = { sbkts: 'СБКТС', passport: 'Паспорт РФ', tpo: 'ТПО Беларуси', sts: 'СТС Беларуси' };
const months = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const maxBytes = 8 * 1024 * 1024;
const button = (draft, text, action) => ({ text, callback_data: `contract:${draft.id}:${action}` });
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', dateStyle: 'short' });

function isoDate(value) {
  const parts = value.match(/^([0-9]{1,2})\.([0-9]{1,2})\.([0-9]{4})$/);
  if (!parts) return '';
  const iso = `${parts[3]}-${parts[2].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
  const date = new Date(iso);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === iso && iso >= '1997-01-01' && iso <= dateFormat.format(new Date()) ? iso : '';
}

export function normalizeRbField(key, input) {
  if (typeof input !== 'string') return '';
  const value = input.trim().replace(/\s+/gu, ' ');
  if (!value || value.length > 350 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return '';
  if (key === 'vin') return /^[A-HJ-NPR-Z0-9]{17}$/i.test(value) ? value.toUpperCase() : '';
  if (key === 'vehicle_year') return /^\d{4}$/.test(value) && +value >= 1886 && +value <= new Date().getUTCFullYear() + 1 ? value : '';
  if (key === 'price_rub') {
    const amount = value.replace(/ /g, '');
    return /^[1-9][0-9]{0,11}$/.test(amount) ? amount : '';
  }
  if (key.endsWith('_date')) {
    const iso = isoDate(value);
    return iso ? iso.split('-').reverse().join('.') : '';
  }
  if (key.endsWith('_name')) return /^[\p{L}’'-]+(?: [\p{L}’'-]+){1,4}$/u.test(value) ? value : '';
  if (key === 'buyer_passport') {
    const digits = value.replace(/[ -]/g, '');
    return /^\d{10}$/.test(digits) ? `${digits.slice(0, 4)} ${digits.slice(4)}` : '';
  }
  if (key === 'seller_passport') return /^[\p{L}\d /-]{5,35}$/u.test(value) && /\d{5}/.test(value) ? value : '';
  return /\p{L}/u.test(value) ? value : '';
}

const units = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const teens = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const tens = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const hundreds = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
const scales = [[], ['тысяча','тысячи','тысяч'], ['миллион','миллиона','миллионов'], ['миллиард','миллиарда','миллиардов']];

export function rbAmountWords(amount) {
  const groups = [];
  for (let scale = 0; amount > 0; scale++, amount = Math.floor(amount / 1000)) {
    const part = amount % 1000;
    if (!part) continue;
    const tail = part % 100;
    const last = tail % 10;
    const words = [hundreds[Math.floor(part / 100)]];
    if (tail >= 10 && tail <= 19) words.push(teens[tail - 10]);
    else words.push(tens[Math.floor(tail / 10)], scale === 1 && last === 1 ? 'одна' : scale === 1 && last === 2 ? 'две' : units[last]);
    if (scale) words.push(scales[scale][tail >= 11 && tail <= 14 ? 2 : last === 1 ? 0 : last >= 2 && last <= 4 ? 1 : 2]);
    groups.unshift(...words.filter(Boolean));
  }
  return groups.join(' ') || 'ноль';
}

export async function quoteRbAmount(fields) {
  const day = isoDate(fields.contract_date);
  if (!day) throw new Error('RATE');
  const url = new URL('https://api.nbrb.by/exrates/rates/RUB');
  url.search = new URLSearchParams({ parammode: '2', ondate: day });
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('RATE');
  const rate = await response.json();
  const parts = String(rate.Cur_OfficialRate).match(/^([0-9]{1,4})(?:\.([0-9]{1,8}))?$/);
  if (rate.Cur_Abbreviation !== 'RUB' || rate.Date?.slice(0, 10) !== day || !parts ||
      !Number.isSafeInteger(rate.Cur_Scale) || rate.Cur_Scale < 1) throw new Error('RATE');
  const fraction = parts[2] || '';
  const value = BigInt(parts[1] + fraction);
  if (value === 0n) throw new Error('RATE');
  const divisor = BigInt(rate.Cur_Scale) * 10n ** BigInt(fraction.length);
  const raw = BigInt(fields.price_rub) * value;
  const thousand = divisor * 1000n;
  const rounded = ((2n * raw + thousand) / (2n * thousand)) * 1000n;
  if (rounded < 1000n || rounded >= 1000000000000n) throw new Error('AMOUNT');
  return { amount: Number(rounded), rate: rate.Cur_OfficialRate, scale: rate.Cur_Scale };
}

const priceText = amount => String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
const initials = name => {
  const [surname, ...rest] = name.split(' ');
  return [surname, ...rest.map(part => part[0] + '.')].join(' ');
};
const xmlEscape = text => String(text).replace(/[&<>]/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;' })[char]);

export function renderRbContract(template, fields, quote) {
  const [day, month, year] = fields.contract_date.split('.');
  const values = {
    ...fields, contract_date: `«${day}» ${months[+month - 1]} ${year} г.`,
    seller_initials: initials(fields.seller_name), buyer_initials: initials(fields.buyer_name),
    price_rub: priceText(fields.price_rub), price_rub_words: rbAmountWords(+fields.price_rub),
    price_byn: priceText(quote.amount), price_byn_words: rbAmountWords(quote.amount)
  };
  const files = unzipSync(template);
  const part = 'word/document.xml';
  let vinCells = 0;
  let placeholders = 0;
  const xml = strFromU8(files[part]).replace(/\{\{([a-z_]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key) || !values[key]) throw new Error('TEMPLATE');
    placeholders++;
    return xmlEscape(values[key]);
  }).replace(/<w:sdt>(?:(?!<\/w:sdt>)[\s\S])*?<\/w:sdt>/g, control => {
    const tag = control.match(/<w:tag w:val="vin_(\d{2})"\/>/);
    if (!tag) return control;
    const digit = fields.vin[Number(tag[1]) - 1];
    if (!digit || !control.includes('<w:t xml:space="preserve">X</w:t>')) throw new Error('TEMPLATE');
    vinCells++;
    return control.replace('>X</w:t>', `>${digit}</w:t>`);
  });
  if (vinCells !== 51 || !placeholders || /\{\{[a-z_]+\}\}/.test(xml)) throw new Error('TEMPLATE');
  files[part] = strToU8(xml);
  return zipSync(files, { level: 0 });
}

async function loadTemplate(env) {
  const result = await env.ANALYTICS_DB.prepare('SELECT encoded FROM contract_rb_template ORDER BY part').all();
  const encoded = result.results.map(row => row.encoded).join('');
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !==
      '8a66c61da515c4a73fb32c3ae386691492fe50178a252465b9d46e66bff700c9') throw new Error('TEMPLATE');
  return bytes;
}

function sellerFromPdf(text, kind) {
  const lines = text.split(/\n/).map(line => line.trim());
  if (kind === 'tpo') {
    const start = lines.findIndex(line => /(?:^|\s)плательщик(?:\s|[:：]|$)/i.test(line));
    if (start < 0) return {};
    const section = lines.slice(start + 1).findIndex(line => /^(?:таможенные платежи|начисление|получатель|товар|способ уплаты)\b/i.test(line));
    const body = lines.slice(start, section < 0 ? start + 10 : start + 1 + section).join('\n');
    const match = pattern => body.match(pattern)?.[1]?.trim() || '';
    return {
      seller_name: match(/(?:Ф\.?\s*И\.?\s*О\.?|Плательщик)\s*[:：]\s*([^\n,;]+)/i),
      seller_passport: match(/(?:паспорт|документ)\s*[:：]\s*([^\n,;]+)/i),
      seller_issue_date: match(/(?:дата выдачи|выдан)\s*[:：]?\s*(\d{1,2}\.\d{1,2}\.\d{4})/i),
      seller_issuer: match(/кем выдан\s*[:：]\s*([^\n;]+)/i),
      seller_address: match(/(?:место жительства|адрес(?: регистрации)?)\s*[:：]\s*([^\n;]+)/i)
    };
  }
  const body = lines.join('\n');
  return {
    seller_name: body.match(/(?:Ф\.?\s*И\.?\s*О\.?|владелец|собственник)\s*[:：]\s*([^\n,;]+)/i)?.[1],
    seller_address: body.match(/(?:место жительства|адрес(?: регистрации)?)\s*[:：]\s*([^\n;]+)/i)?.[1]
  };
}

async function fieldsFromUpload(env, send, attachment, kind) {
  if (attachment.file_size > maxBytes) throw new Error('FILE');
  const file = await send(env, 'getFile', { file_id: attachment.file_id }, { signal: AbortSignal.timeout(6000) });
  if (!file.file_path || file.file_size > maxBytes) throw new Error('FILE');
  const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) throw new Error('FILE');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error('FILE');
  if (kind === 'passport') {
    const url = new URL('/ocr-paddle', env.CONTRACT_SERVICE_URL);
    if (url.protocol !== 'https:') throw new Error('FILE');
    const ocr = await fetch(url, {
      method: 'POST', body: bytes, redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { authorization: `Bearer ${env.CONTRACT_SERVICE_TOKEN}`, 'content-type': 'application/octet-stream' }
    });
    if (!ocr.ok) throw new Error('FILE');
    const data = await ocr.json();
    return { buyer_passport: data.series && data.number ? `${data.series} ${data.number}` : '',
      buyer_issuer: data.issuer, buyer_issue_date: data.issued, buyer_name: data.full_name, buyer_address: data.address };
  }
  const document = await readPdf(bytes);
  if (kind !== 'sbkts') return sellerFromPdf(document.text, kind);
  return extractRbSbkts(document);
}

export function extractRbSbkts(document) {
  const vehicle = parseVehicleDocument(document);
  if (vehicle.type !== 'sbkts') throw new Error('FILE');
  const applicant = extractContractApplicant(document);
  return {
    buyer_name: normalizeRbField('buyer_name', applicant.full_name),
    buyer_address: normalizeRbField('buyer_address', applicant.address),
    make_model: vehicle.brand && vehicle.model ? normalizeRbField('make_model', `${vehicle.brand} ${vehicle.model}`) : '',
    vehicle_year: normalizeRbField('vehicle_year', String(vehicle.year || '')),
    vin: normalizeRbField('vin', vehicle.vin)
  };
}

export function showRbHome(show, send, env, userId, draft, note = '') {
  const missing = Object.keys(labels).filter(key => !draft.fields[key]);
  const conflicts = Object.keys(draft.conflicts || {});
  return show(send, env, userId, { ...draft, stage: 'rb-home', quote: null }, [
    'ДКП РБ', note,
    ...Object.entries(labels).map(([key, label]) => `${label}: ${draft.fields[key] || '—'}${conflicts.includes(key) ? ' · расхождение' : ''}`),
    missing.length ? `Осталось заполнить полей: ${missing.length}.` : '',
    conflicts.length ? 'Выберите раздел и укажите верное значение для полей с расхождениями.' : ''
  ].filter(Boolean).join('\n'), [
    [button(draft, 'СБКТС', 'rb-upload-sbkts'), button(draft, 'Паспорт РФ', 'rb-upload-passport')],
    [button(draft, 'ТПО Беларуси', 'rb-upload-tpo'), button(draft, 'СТС Беларуси', 'rb-upload-sts')],
    [button(draft, 'Комитент', 'rb-edit-seller'), button(draft, 'Покупатель', 'rb-edit-buyer')],
    [button(draft, 'Автомобиль', 'rb-edit-car'), button(draft, 'Дата и стоимость', 'rb-edit-terms')],
    ...(!missing.length && !conflicts.length ? [[button(draft, 'Проверить суммы', 'rb-quote')]] : []),
    [{ text: '← Договор', callback_data: 'contract:open' }, { text: 'Главное меню', callback_data: 'calc:result:menu' }]
  ], draft.preview);
}

const backRows = draft => [[button(draft, '← Назад', 'rb-back'), { text: 'Главное меню', callback_data: 'calc:result:menu' }]];

export async function rbCallback({ show, send, env, userId, draft, store, action, cleanup }) {
  if (!['rb-home', 'rb-input', 'rb-upload', 'rb-review'].includes(draft.stage)) return;
  const [verb, key] = action.slice(3).split('-');
  if (verb === 'back') {
    draft = await showRbHome(show, send, env, userId, draft);
  } else if (verb === 'edit' && Object.hasOwn(groups, key) && draft.stage === 'rb-home') {
    const group = groups[key];
    draft = await show(send, env, userId, { ...draft, stage: 'rb-input', rbGroup: key }, [
      group.title, 'Отправьте значения одним сообщением, каждое с новой строки. «–» сохраняет текущее значение. Даты в формате ДД.ММ.ГГГГ.',
      ...group.fields.map((field, i) => `${i + 1}. ${labels[field]}${draft.fields[field] ? ` (${draft.fields[field]})` : ''}${draft.conflicts?.[field] ? ` · из файла: ${draft.conflicts[field]}` : ''}`)
    ].join('\n'), backRows(draft), draft.preview);
  } else if (verb === 'upload' && Object.hasOwn(uploadKinds, key) && draft.stage === 'rb-home') {
    draft = await show(send, env, userId, { ...draft, stage: 'rb-upload', rbKind: key },
      `Отправьте ${uploadKinds[key]}. ${key === 'passport' ? 'Подойдёт фото или PDF.' : 'Подойдёт PDF с выделяемым текстом.'}`,
      backRows(draft), draft.preview);
  } else if (verb === 'quote' && draft.stage === 'rb-home' && Object.keys(labels).every(key => draft.fields[key]) && !Object.keys(draft.conflicts || {}).length) {
    if (!await store.claimContractDraft(draft.id, 'rb-home', 'rb-working')) return;
    let quote;
    try { quote = await quoteRbAmount(draft.fields); } catch (error) {
      if (!await store.claimContractDraft(draft.id, 'rb-working', 'rb-home')) return;
      const note = error?.message === 'AMOUNT' ? 'После округления сумма вне допустимого диапазона. Проверьте стоимость.'
        : 'Не удалось получить курс НБРБ на дату договора. Проверьте дату или попробуйте снова.';
      draft = await showRbHome(show, send, env, userId, draft, note);
      await store.updateContractDraft(draft);
      return;
    }
    if (!await store.claimContractDraft(draft.id, 'rb-working', 'rb-review')) return;
    draft = await show(send, env, userId, { ...draft, stage: 'rb-review', quote },
      `ДКП РБ от ${draft.fields.contract_date}\nДКП: ${priceText(draft.fields.price_rub)} RUB\nДКП и комиссия: ${priceText(quote.amount)} BYN после округления до 1 000 BYN\nКурс НБРБ: ${quote.scale} RUB = ${quote.rate} BYN`,
      [[button(draft, 'Подтвердить и получить Word', 'rb-confirm')], ...backRows(draft)], draft.preview);
  } else if (verb === 'confirm' && draft.stage === 'rb-review' && draft.quote) {
    if (!await store.claimContractDraft(draft.id, 'rb-review', 'rb-working')) return;
    try {
      const word = renderRbContract(await loadTemplate(env), draft.fields, draft.quote);
      if (!await store.claimContractDraft(draft.id, 'rb-working', 'rb-sending')) return;
      const body = new FormData();
      body.set('chat_id', String(userId));
      body.set('document', new Blob([word], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'ДКП РБ.docx');
      body.set('caption', 'Договор комиссии, договор купли-продажи и акт к ДКП.');
      body.set('reply_markup', JSON.stringify({ inline_keyboard: [[{ text: '← Договор', callback_data: 'contract:open' },
        { text: 'Главное меню', callback_data: 'calc:result:menu' }]] }));
      await send(env, 'sendDocument', body);
    } catch {
      if (await store.claimContractDraft(draft.id, 'rb-working', 'rb-review') ||
          await store.claimContractDraft(draft.id, 'rb-sending', 'rb-review')) {
        await send(env, 'sendMessage', { chat_id: userId, text: 'Не удалось подготовить Word. Попробуйте подтвердить ещё раз.' });
      }
      return;
    }
    const completed = await store.clearContractDraft(draft.id);
    if (completed) await cleanup(send, env, userId, completed);
    return;
  } else return;
  await store.updateContractDraft(draft);
}

export async function rbMessage({ show, send, env, userId, draft, store, tell, message }) {
  if (['rb-working', 'rb-sending'].includes(draft.stage)) return;
  const fields = { ...draft.fields };
  const conflicts = { ...draft.conflicts };
  let note = '';
  if (draft.stage === 'rb-input' && message.text) {
    const keys = groups[draft.rbGroup].fields;
    const lines = message.text.trim().split(/\r?\n/);
    if (lines.length !== keys.length) return tell(`Отправьте ровно ${keys.length} строк. Чтобы оставить поле как есть, отправьте «–» в этой строке.`);
    for (const [i, key] of keys.entries()) {
      const value = lines[i].trim();
      if (value === '–' || value === '-') continue;
      const normalized = normalizeRbField(key, value);
      if (!normalized) return tell(`Проверьте поле «${labels[key]}».`);
      fields[key] = normalized;
      delete conflicts[key];
    }
    if (!await store.claimContractDraft(draft.id, 'rb-input', 'rb-working')) return;
  } else if (draft.stage === 'rb-upload' && (message.document || message.photo?.length)) {
    if (!await store.claimContractDraft(draft.id, 'rb-upload', 'rb-working')) return;
    try {
      const extracted = await fieldsFromUpload(env, send, message.document || message.photo.at(-1), draft.rbKind);
      let found = 0;
      for (const [key, value] of Object.entries(extracted)) {
        const normalized = normalizeRbField(key, value);
        if (!normalized) continue;
        found++;
        if (fields[key] && fields[key] !== normalized) conflicts[key] = normalized;
        else fields[key] = normalized;
      }
      note = found ? `Из файла прочитано полей: ${found}. Сверьте значения с оригиналом.` : 'Поля не распознаны. Укажите данные вручную.';
    } catch {
      note = 'Не удалось прочитать документ. Попробуйте другой файл или введите данные вручную.';
    }
  } else {
    if (draft.stage === 'rb-upload') await tell('Прикрепите файл для выбранного раздела или нажмите «Назад».');
    return;
  }
  if (!await store.claimContractDraft(draft.id, 'rb-working', 'rb-home')) return;
  await store.updateContractDraft(await showRbHome(show, send, env, userId, { ...draft, fields, conflicts }, note));
}
