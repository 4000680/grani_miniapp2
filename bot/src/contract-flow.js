import { extractContractApplicant, readPdf } from './document-processing.js';
import { contractScanAttachment, scanContractToWord } from './contract-scan.js';
import { hasContractAccess } from './contract-access.js';
import { maxPassportBytes, recognizeContractPassport } from './contract-passport-gemini.js';
import { extractRbSbkts, normalizeRbField, rbCallback, rbMessage, showRbHome } from './contract-rb.js';

const labels = {
  full_name: 'ФИО',
  address: 'Адрес регистрации',
  series: 'Серия паспорта',
  number: 'Номер паспорта',
  issued: 'Дата выдачи',
  issuer: 'Кем выдан'
};
const missingAddress = 'Адрес не определён. Заполните его в ДКП вручную.';
const keys = Object.keys(labels);
const passportKeys = keys.slice(2);

export async function canFillContract(env, userId) {
  return Boolean(env.APPLICATIONS && env.CONTRACT_SERVICE_URL && env.CONTRACT_SERVICE_TOKEN
    && await hasContractAccess(env, userId));
}

function flowStore(env, userId) {
  return env.APPLICATIONS.getByName(`contract:${userId}`);
}

export async function closeContractDraft(env, userId, send) {
  if (!await canFillContract(env, userId)) return;
  const store = flowStore(env, userId);
  const draft = await store.getContractDraft();
  if (!draft) return;
  await store.clearContractDraft(draft.id);
  if (draft.preview) await send(env, 'deleteMessage', { chat_id: userId, message_id: draft.preview }).catch(() => {});
}

function isPrivateOwner(message, userId) {
  return message?.chat?.type === 'private' && String(message.chat.id) === String(userId);
}

function valid(key, value) {
  if (!value || value.length > 350) return false;
  if (key === 'series') return /^[0-9]{4}$/.test(value);
  if (key === 'number') return /^[0-9]{6}$/.test(value);
  if (key === 'full_name') return /^[\p{L}–-]+(?: +[\p{L}–-]+){1,2}$/u.test(value);
  if (key === 'issued') {
    const match = value.match(/^([0-9]{2})\.([0-9]{2})\.([0-9]{4})$/);
    if (!match) return false;
    const [, day, month, year] = match;
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === `${year}-${month}-${day}`;
  }
  return true;
}

function requiredFields(draft) {
  return draft.fromEpts ? keys.filter(key => key !== 'address') : keys;
}

function contractComplete(draft) {
  return requiredFields(draft).every(key => valid(key, draft.fields[key]));
}

function manualFields(draft) {
  const applicantFields = draft.fromEpts ? ['full_name']
    : ['full_name', 'address'].filter(key => !valid(key, draft.fields[key]));
  return ['passport', 'issuer', 'issued', ...applicantFields];
}

const manualLabels = { ...labels, passport: 'Серия и номер', issued: 'Дата выдачи (ДД.ММ.ГГГГ)' };

export function parseManualContract(text, fields) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== fields.length) return { error: 'Отправьте все строки одним сообщением.' };
  const values = {};
  for (const [index, key] of fields.entries()) {
    let value = lines[index];
    if (key === 'passport') {
      value = value.replace(/^серия и номер\s*:\s*/i, '').replace(/[\s-]+/g, '');
      if (!/^[0-9]{10}$/.test(value)) return { error: 'В первой строке должно быть 10 цифр: 4 для серии и 6 для номера.' };
      values.series = value.slice(0, 4);
      values.number = value.slice(4);
      continue;
    }
    value = value.replace(new RegExp(`^${labels[key]}\\s*:\\s*`, 'i'), '');
    if (key === 'issued') {
      const date = value.match(/^([0-9]{1,2})[. /-]([0-9]{1,2})[. /-]([0-9]{4})$/);
      if (date) value = `${date[1].padStart(2, '0')}.${date[2].padStart(2, '0')}.${date[3]}`;
    }
    if (!valid(key, value)) return { error: `Проверьте строку «${manualLabels[key]}».` };
    values[key] = value;
  }
  return { values };
}

async function deleteContractMessages(send, env, chatId, draft) {
  const ids = [...new Set([...(draft.messageIds || []), draft.preview].filter(Number.isInteger))];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    await send(env, 'deleteMessages', { chat_id: chatId, message_ids: batch }).catch(() =>
      Promise.all(batch.map(message_id => send(env, 'deleteMessage', { chat_id: chatId, message_id }).catch(() => {})))
    );
  }
}

function contractErrorCode(error, fallback) {
  const code = error?.message || '';
  return /^(TIMEOUT|NETWORK|HTTP [0-9]{3})$/.test(code) ? code : fallback;
}

async function service(env, path, body, contentType) {
  const url = new URL(path, env.CONTRACT_SERVICE_URL);
  if (url.protocol !== 'https:') throw new Error('Contract service requires HTTPS');
  let response;
  try {
    response = await fetch(url.toString(), {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(52000),
      headers: { authorization: `Bearer ${env.CONTRACT_SERVICE_TOKEN}`, 'content-type': contentType }
    });
  } catch (error) {
    const code = ['TimeoutError', 'AbortError'].includes(error?.name) ? 'TIMEOUT' : 'NETWORK';
    const detail = String(error?.message || '')
      .split(env.CONTRACT_SERVICE_TOKEN).join('[redacted]')
      .replace(/https?:[^\s]+/gi, '[url]')
      .replace(/[\r\n]/g, ' ')
      .slice(0, 240);
    console.error('Contract service request failed', { path, code, detail });
    throw new Error(code);
  }
  if (!response.ok) {
    const code = `HTTP ${response.status}`;
    console.error('Contract service request failed', { path, code });
    throw new Error(code);
  }
  return response;
}

function button(draft, text, action) {
  return { text, callback_data: `contract:${draft.id}:${action}` };
}

async function show(send, env, chatId, draft, text, rows, previous) {
  const markup = { inline_keyboard: [...rows, [button(draft, 'Отмена', 'cancel')]] };
  if (previous) await send(env, 'deleteMessage', { chat_id: chatId, message_id: previous }).catch(() => {});
  const sent = await send(env, 'sendMessage', { chat_id: chatId, text, reply_markup: markup });
  return { ...draft, preview: sent.message_id };
}

function promptPassport(send, env, userId, draft) {
  return show(send, env, userId, { ...draft, stage: 'photo' },
    'Загрузите паспорт или введите данные вручную. Принимаю фото и PDF с разворотом на первой странице.',
    [[button(draft, 'Ввести вручную', 'manual')]], draft.preview);
}

async function review(send, env, chatId, draft, note = '') {
  const complete = contractComplete(draft);
  return show(send, env, chatId, { ...draft, stage: 'review', field: null }, [
    note, draft.template === 'tr24' ? 'Договор TR-24' : 'Договор ЛОГ', '',
    ...requiredFields(draft).map(key => `${labels[key]}: ${draft.fields[key] || 'не заполнено'}`),
    draft.fromEpts ? missingAddress : ''
  ].filter(Boolean).join('\n'), [
    ...(complete ? [[button(draft, 'Подтвердить и получить Word', 'confirm')]] : []),
    [button(draft, complete ? 'Изменить паспортные данные' : 'Ввести вручную', 'manual'), button(draft, 'Загрузить паспорт', 'photo')],
    ...(draft.applicantFromScan ? [[button(draft, 'Изменить ФИО и адрес', 'applicant')]] : [])
  ], draft.preview);
}

export async function offerContractFromEpts(env, userId) {
  return await canFillContract(env, userId)
    ? { text: '📝 Заполнить договор', callback_data: 'contract:epts' } : null;
}

export async function offerContractFromSbkts(env, userId, document) {
  if (!await canFillContract(env, userId)) return null;
  let rbVehicle;
  try {
    const fields = extractRbSbkts(document);
    rbVehicle = { make_model: fields.make_model, vin: fields.vin, vehicle_year: fields.vehicle_year };
  } catch { /* Vehicle data can be entered manually. */ }
  return saveSbktsContractOffer(env, userId, extractContractApplicant(document), false, rbVehicle);
}

export async function offerContractFromApplicant(env, userId, applicant) {
  if (!applicant || !await canFillContract(env, userId)) return null;
  const fields = {};
  for (const key of ['full_name', 'address']) {
    if (valid(key, applicant[key])) fields[key] = applicant[key];
  }
  return saveSbktsContractOffer(env, userId, fields, true);
}

async function saveSbktsContractOffer(env, userId, fields, applicantFromScan = false, rbVehicle) {
  const id = crypto.randomUUID();
  const context = env.APPLICATIONS.getByName(`contract-sbkts:${userId}:${id}`);
  await context.saveContractDraft({ id, fields, applicantFromScan, ...(rbVehicle ? { rbVehicle } : {}) });
  return { text: '📝 Заполнить договор', callback_data: `contract:sbkts:${id}` };
}

const scanErrors = {
  SIZE: 'Файл больше 8 МБ. Уменьшите размер и отправьте его снова.',
  PAGES: 'В PDF должно быть от 1 до 8 страниц. Отправьте документ по частям.',
  FORMAT: 'Не удалось прочитать файл. Пришлите фото в JPEG, PNG или WebP либо PDF без пароля.',
  UNREADABLE: 'Не удалось распознать договор целиком. Пришлите более чёткий скан или разделите PDF на части.',
  DOWNLOAD: 'Не удалось загрузить файл из Telegram. Отправьте его ещё раз. Код SCAN_DOWNLOAD.',
  OPENAI_TIMEOUT: 'OpenAI не успел распознать договор. Попробуйте отправить PDF по одной странице. Код SCAN_OPENAI_TIMEOUT.',
  OPENAI_QUOTA: 'Исчерпан лимит OpenAI. Обратитесь к администратору. Код SCAN_OPENAI_QUOTA.',
  OPENAI_ACCESS: 'OpenAI отклонил доступ. Обратитесь к администратору. Код SCAN_OPENAI_ACCESS.',
  OPENAI_RATE_LIMIT: 'Слишком много запросов к OpenAI. Попробуйте позже. Код SCAN_OPENAI_RATE_LIMIT.',
  OPENAI_REQUEST: 'OpenAI отклонил запрос на распознавание. Обратитесь к администратору. Код SCAN_OPENAI_REQUEST.',
  OPENAI_UNAVAILABLE: 'OpenAI временно недоступен. Попробуйте позже. Код SCAN_OPENAI_UNAVAILABLE.'
};

async function handleScanUpload(env, message, send, store, draft) {
  const attachment = contractScanAttachment(message);
  const chat_id = message.chat.id;
  if (!attachment) {
    await send(env, 'sendMessage', { chat_id, text: 'Пришлите фото договора или PDF.' });
    return;
  }
  if (!await store.claimContractDraft(draft.id, 'scan', 'scan-reading')) return;
  let stage = 'scan-reading';
  const progress = await send(env, 'sendMessage', { chat_id, text: 'Файл загружен. Обрабатываю…' }).catch(() => null);
  try {
    const { word, needsReview } = await scanContractToWord(env, attachment, send);
    if (!await store.claimContractDraft(draft.id, stage, 'scan-sending')) return;
    stage = 'scan-sending';
    const body = new FormData();
    body.set('chat_id', String(chat_id));
    body.set('document', new Blob([word], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }), 'Распознанный договор.docx');
    body.set('caption', needsReview ? 'Договор распознан. Сверьте текст с оригиналом, возможны неточности.' : 'Договор распознан.');
    body.set('reply_markup', JSON.stringify({ inline_keyboard: [
      [{ text: 'Сканировать ещё', callback_data: 'contract:scan' }],
      [{ text: '← Договор', callback_data: 'contract:open' }, { text: 'Главное меню', callback_data: 'calc:result:menu' }]
    ] }));
    await send(env, 'sendDocument', body);
  } catch (error) {
    const code = Object.hasOwn(scanErrors, error?.message) ? error.message
      : stage === 'scan-sending' ? 'DELIVERY' : 'WORD';
    console.warn('contract_scan_failed', { code });
    if (await store.claimContractDraft(draft.id, stage, 'scan')) {
      const text = scanErrors[code] || (code === 'DELIVERY'
        ? 'Word готов, но не удалось отправить его через Telegram. Код SCAN_DELIVERY.'
        : 'Не удалось подготовить Word. Попробуйте ещё раз. Код SCAN_WORD.');
      await send(env, 'sendMessage', { chat_id, text });
    }
    return;
  } finally {
    if (progress?.message_id) await send(env, 'deleteMessage', { chat_id, message_id: progress.message_id }).catch(() => {});
  }
  const done = await store.clearContractDraft(draft.id);
  if (done?.preview) await send(env, 'deleteMessage', { chat_id, message_id: done.preview }).catch(() => {});
}

export async function handleContractCallback(env, query, send) {
  if (!query.data?.startsWith('contract:')) return false;
  const userId = query.from?.id;
  if (!isPrivateOwner(query.message, userId) || !await canFillContract(env, userId)) return true;
  const store = flowStore(env, userId);
  const sbkts = query.data.match(/^contract:sbkts:([0-9a-f-]{36})$/);
  const fromEpts = query.data === 'contract:epts';
  if (query.data === 'contract:scan') {
    if (!env.OPENAI_API_KEY && !env.GEMINI_API_KEY) return true;
    const previous = await store.getContractDraft();
    const draft = await show(send, env, userId, { id: crypto.randomUUID().slice(0, 12), stage: 'scan' },
      'Загрузите документ, и я преобразую его в Word.',
      [[{ text: '← Договор', callback_data: 'contract:open' }, { text: 'Главное меню', callback_data: 'calc:result:menu' }]],
      previous?.preview);
    await store.saveContractDraft(draft);
    return true;
  }
  if (query.data === 'contract:open' || sbkts || fromEpts) {
    const source = sbkts
      ? await env.APPLICATIONS.getByName(`contract-sbkts:${userId}:${sbkts[1]}`).getContractDraft()
      : null;
    if (sbkts && !source) {
      await send(env, 'sendMessage', { chat_id: userId, text: 'Срок действия кнопки истёк. Отправьте СБКТС ещё раз.' });
      return true;
    }
    const previous = await store.getContractDraft();
    const initial = {
      id: crypto.randomUUID().slice(0, 12), stage: source || fromEpts ? 'template' : 'choose-template', fromEpts,
      fields: source?.fields || {}, applicantFromScan: source?.applicantFromScan === true,
      ...(source?.rbVehicle ? { rbVehicle: source.rbVehicle } : {})
    };
    const draft = await show(send, env, userId, initial, 'Какой договор заполнить?', [
      [button(initial, 'TR-24', 'tr24'), button(initial, 'ЛОГ', 'log')],
      ...(env.ANALYTICS_DB && (query.data === 'contract:open' || sbkts)
        ? [[button(initial, 'ДКП РБ', 'rb-open')]] : []),
      ...(query.data === 'contract:open' && (env.OPENAI_API_KEY || env.GEMINI_API_KEY)
        ? [[{ text: '📄 Скан ДКП', callback_data: 'contract:scan' }]] : [])
    ], previous?.preview);
    await store.saveContractDraft({ ...draft, messageIds: [draft.preview] });
    return true;
  }
  const match = query.data.match(/^contract:([^:]+):(.+)$/);
  if (!match) return true;
  let draft = await store.getContractDraft();
  if (!draft || draft.id !== match[1]) {
    await send(env, 'sendMessage', { chat_id: userId, text: 'Сессия договора завершена. Чтобы начать заново, откройте «Договор» в разделе «Работа».' });
    return true;
  }
  const action = match[2];
  if (action === 'cancel') {
    const cancelled = await store.clearContractDraft(draft.id);
    if (cancelled) await deleteContractMessages(send, env, userId, cancelled);
    return true;
  }
  if (action === 'rb-open' && env.ANALYTICS_DB && ['choose-template', 'template'].includes(draft.stage) && !draft.fromEpts) {
    const fields = { buyer_name: normalizeRbField('buyer_name', draft.fields.full_name),
      buyer_address: normalizeRbField('buyer_address', draft.fields.address), ...draft.rbVehicle };
    draft = await showRbHome(show, send, env, userId, { ...draft, fields });
    await store.updateContractDraft(draft);
    return true;
  }
  if (draft.stage.startsWith('rb-')) {
    if (action.startsWith('rb-')) await rbCallback({ show, send, env, userId, draft, store, action, cleanup: deleteContractMessages });
    return true;
  }
  if (action === 'start' && draft.stage !== 'sbkts' && draft.stage !== 'reading-sbkts') {
    draft = await show(send, env, userId, { ...draft, stage: 'template' }, 'Выберите договор.', [
      [button(draft, 'TR-24', 'tr24'), button(draft, 'ЛОГ', 'log')]
    ], draft.preview);
  } else if (draft.stage === 'choose-template' && ['tr24', 'log'].includes(action)) {
    draft = await show(send, env, userId, { ...draft, template: action, stage: 'sbkts' },
      'Отправьте СБКТС в формате PDF для заполнения договора.', [], draft.preview);
  } else if ((draft.stage === 'template' && ['tr24', 'log'].includes(action)) || (draft.template && action === 'photo' && ['review', 'manual', 'field', 'edit'].includes(draft.stage))) {
    draft = await promptPassport(send, env, userId, { ...draft, template: action === 'photo' ? draft.template : action });
  } else if (draft.template && (['manual', 'edit'].includes(action) || (action === 'applicant' && draft.applicantFromScan))
      && ['photo', 'review', 'manual', 'field', 'edit'].includes(draft.stage)) {
    const fields = action === 'applicant' ? ['full_name', 'address'] : manualFields(draft);
    draft = await show(send, env, userId, { ...draft, stage: 'manual', manualFields: fields },
      ['Отправьте одним сообщением, по одной строке на пункт:', ...fields.map(key => manualLabels[key])].join('\n'),
      [[button(draft, 'Загрузить паспорт', 'photo')]], draft.preview);
  } else if (draft.stage === 'review' && action === 'confirm' && contractComplete(draft)) {
    if (!await store.claimContractDraft(draft.id, 'review', 'sending')) return true;
    try {
      const fields = draft.fromEpts ? { ...draft.fields, address: '________________________' } : draft.fields;
      const response = await service(env, '/render', JSON.stringify({ template: draft.template, fields }), 'application/json');
      const body = new FormData();
      body.set('chat_id', String(userId));
      if (draft.fromEpts) body.set('caption', missingAddress);
      body.set('reply_markup', JSON.stringify({ inline_keyboard: [[
        { text: '📝 Заполнить новый', callback_data: 'contract:open' },
        { text: '🏠 Главное меню', callback_data: 'calc:result:menu' }
      ]] }));
      body.set('document', await response.blob(), draft.template === 'log' ? 'Договор ЛОГ.docx' : 'Договор TR-24.docx');
      await send(env, 'sendDocument', body);
    } catch (error) {
      const code = contractErrorCode(error, 'DELIVERY');
      if (await store.claimContractDraft(draft.id, 'sending', 'review')) {
        const notice = await send(env, 'sendMessage', { chat_id: userId, text: `Не удалось выдать договор. Код: ${code}.` });
        if (!await store.trackContractMessage(draft.id, notice.message_id)) {
          await send(env, 'deleteMessage', { chat_id: userId, message_id: notice.message_id }).catch(() => {});
        }
      }
      return true;
    }
    const completed = await store.clearContractDraft(draft.id);
    if (completed) await deleteContractMessages(send, env, userId, completed);
    return true;
  } else {
    return true;
  }
  await store.updateContractDraft(draft);
  return true;
}

export async function handleContractMessage(env, message, send) {
  const userId = message.from?.id;
  if (!isPrivateOwner(message, userId) || !await canFillContract(env, userId) || message.text?.startsWith('/')) return false;
  const store = flowStore(env, userId);
  let draft = await store.getContractDraft();
  if (!draft) return false;
  const document = message.document;
  if (draft.stage === 'review' && document &&
      (document.mime_type === 'application/pdf' || /\.pdf$/i.test(document.file_name || ''))) return false;
  if (draft.stage === 'scan') {
    if (env.OPENAI_API_KEY || env.GEMINI_API_KEY) await handleScanUpload(env, message, send, store, draft);
    return true;
  }
  if (['scan-reading', 'scan-sending'].includes(draft.stage)) return true;
  if (Number.isInteger(message.message_id) && !await store.trackContractMessage(draft.id, message.message_id)) return true;
  const tell = async text => {
    const sent = await send(env, 'sendMessage', { chat_id: userId, text });
    if (!await store.trackContractMessage(draft.id, sent.message_id)) {
      await send(env, 'deleteMessage', { chat_id: userId, message_id: sent.message_id }).catch(() => {});
    }
  };
  if (draft.stage.startsWith('rb-')) {
    await rbMessage({ show, send, env, userId, draft, store, tell, message });
    return true;
  }
  if (draft.stage === 'sbkts' && message.document) {
    const fileInfo = message.document;
    if (fileInfo.mime_type !== 'application/pdf' && !/\.pdf$/i.test(fileInfo.file_name || '')) {
      await tell('Отправьте СБКТС в формате PDF.');
      return true;
    }
    if (!await store.claimContractDraft(draft.id, 'sbkts', 'reading-sbkts')) return true;
    let fields;
    try {
      const file = await send(env, 'getFile', { file_id: fileInfo.file_id }, { signal: AbortSignal.timeout(6000) });
      const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Telegram PDF unavailable');
      const document = await readPdf(new Uint8Array(await response.arrayBuffer()));
      if (!/СВИДЕТЕЛЬСТВО О БЕЗОПАСНОСТИ КОНСТРУКЦИИ/i.test(document.text.replace(/\s+/g, ' '))) {
        throw new Error('СБКТС не найден');
      }
      fields = extractContractApplicant(document);
    } catch {
      if (await store.claimContractDraft(draft.id, 'reading-sbkts', 'sbkts')) {
        await tell('Не удалось прочитать СБКТС. Отправьте другой PDF с текстовым слоем.');
      }
      return true;
    }
    const nextStage = draft.template ? 'photo' : 'template';
    if (!await store.claimContractDraft(draft.id, 'reading-sbkts', nextStage)) return true;
    draft = draft.template
      ? await promptPassport(send, env, userId, { ...draft, fields })
      : await show(send, env, userId, { ...draft, fields, stage: 'template' }, 'Выберите договор.', [
        [button(draft, 'TR-24', 'tr24'), button(draft, 'ЛОГ', 'log')]
      ], draft.preview);
    await store.updateContractDraft(draft);
    return true;
  }
  if (message.text && ['photo', 'manual', 'field', 'edit'].includes(draft.stage)) {
    const result = parseManualContract(message.text, draft.manualFields || manualFields(draft));
    if (result.error) {
      await tell(result.error);
      return true;
    }
    draft.fields = { ...draft.fields, ...result.values };
  } else if (draft.stage === 'photo' && (message.photo?.length || message.document)) {
    const source = message.document || message.photo.at(-1);
    const isPdf = source.mime_type === 'application/pdf' || /\.pdf$/i.test(source.file_name || '');
    if (message.document && !isPdf && !source.mime_type?.startsWith('image/') && !/\.(jpe?g|png|webp|tiff?)$/i.test(source.file_name || '')) {
      await tell('Пришлите фото или PDF-скан паспорта.');
      return true;
    }
    if (source.file_size > maxPassportBytes) {
      await tell('Файл больше 8 МБ. Пришлите файл меньшего размера или введите данные вручную.');
      return true;
    }
    if (!await store.claimContractDraft(draft.id, 'photo', 'reading')) return true;
    let failureMessage = 'Не удалось обработать файл паспорта. Попробуйте заново или введите данные вручную.';
    try {
      const file = await send(env, 'getFile', { file_id: source.file_id }, { signal: AbortSignal.timeout(6000) });
      const photo = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, { signal: AbortSignal.timeout(10000) });
      if (!photo.ok || Number(photo.headers.get('content-length')) > maxPassportBytes) {
        throw new Error('Telegram image unavailable or too large');
      }
      const bytes = await photo.arrayBuffer();
      if (bytes.byteLength > maxPassportBytes) throw new Error('Image too large');
      failureMessage = 'Сервис распознавания не смог обработать файл. Попробуйте фото или введите данные вручную.';
      const fields = await recognizeContractPassport(env, bytes, { includeFullName: draft.fromEpts === true });
      if (!await store.claimContractDraft(draft.id, 'reading', 'photo')) return true;
      const expected = draft.fromEpts ? [...passportKeys, 'full_name'] : passportKeys;
      const recognized = expected.filter(key => typeof fields[key] === 'string' && valid(key, fields[key]));
      for (const key of recognized) {
        if (!draft.fields[key]) draft.fields[key] = fields[key];
      }
      if (!recognized.length) {
        draft = await review(send, env, userId, draft, 'Файл обработан, но паспортные данные не прочитались. Пришлите более чёткий разворот или введите данные вручную.');
        await store.updateContractDraft(draft);
        return true;
      }
    } catch (error) {
      const code = ['FORMAT', 'CONFIG'].includes(error?.message) ? error.message : contractErrorCode(error, 'OCR');
      console.error('Passport recognition failed', { code });
      failureMessage += ` Код: ${code}.`;
      if (!await store.claimContractDraft(draft.id, 'reading', 'photo')) return true;
      draft = await review(send, env, userId, draft, failureMessage);
      await store.updateContractDraft(draft);
      return true;
    }
  } else {
    const hint = {
      sbkts: 'Отправьте СБКТС в формате PDF.',
      photo: 'Пришлите фото или PDF-скан паспорта.',
      manual: 'Отправьте паспортные данные одним сообщением, по одной строке на пункт.',
      template: 'Выберите шаблон договора кнопкой.',
      'choose-template': 'Выберите шаблон договора кнопкой.',
      method: 'Выберите загрузку паспорта или ручной ввод.',
      edit: 'Введите паспортные данные одним сообщением.',
      review: 'Проверьте данные и выберите действие кнопкой.'
    }[draft.stage];
    if (hint) await tell(hint);
    return true;
  }
  draft = await review(send, env, userId, draft);
  await store.updateContractDraft(draft);
  return true;
}
