import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { handleContractCallback, handleContractMessage } from '../src/contract-flow.js';
import { quoteRbAmount, rbAmountWords, renderRbContract } from '../src/contract-rb.js';

const fields = {
  seller_name: 'Тестов Иван Иванович', seller_passport: 'AA 1234567', seller_issuer: 'Отдел МВД',
  seller_issue_date: '20.06.2019', seller_address: 'Минск, ул. Тестовая & дом 8',
  buyer_name: 'Тестова Анна Ивановна', buyer_passport: '0012 003456', buyer_issuer: 'Отдел МВД',
  buyer_issue_date: '19.05.2022', buyer_address: 'Москва, ул. Тестовая',
  make_model: 'Toyota Corolla', vehicle_year: '2021', vin: 'TEST0000000000001',
  contract_date: '13.12.2025', price_rub: '1500000'
};

function rateResponse(date, rate = 3.6688) {
  return Response.json({ Cur_Abbreviation: 'RUB', Date: date + 'T00:00:00', Cur_Scale: 100, Cur_OfficialRate: rate });
}

test('reads historical NBRB rate using the contract date and rounds BYN to the nearest thousand', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(url.hostname, 'api.nbrb.by');
    assert.equal(url.searchParams.get('ondate'), '2025-12-13');
    return rateResponse('2025-12-13');
  });
  assert.deepEqual(await quoteRbAmount(fields), { amount: 55000, rate: 3.6688, scale: 100 });
  assert.equal((await quoteRbAmount({ ...fields, price_rub: '15000000' })).amount, 550000);
  assert.equal(rbAmountWords(55000), 'пятьдесят пять тысяч');
  assert.equal(rbAmountWords(1022001), 'один миллион двадцать две тысячи один');
});

test('rejects rate response for another day', async t => {
  t.mock.method(globalThis, 'fetch', async () => rateResponse('2025-12-12'));
  await assert.rejects(quoteRbAmount(fields), /RATE/);
});

test('fills three VIN tables and both currencies while preserving image bytes', () => {
  const part = 'word/document.xml';
  const picture = 'word/media/example.png';
  const image = Uint8Array.of(137, 80, 78, 71);
  const controls = Array.from({ length: 17 }, (_, i) =>
    `<w:sdt><w:sdtPr><w:tag w:val="vin_${String(i + 1).padStart(2, '0')}"/></w:sdtPr><w:t xml:space="preserve">X</w:t></w:sdt>`).join('');
  const input = zipSync({ [part]: strToU8('{{seller_address}} {{price_byn}} {{price_byn_words}} {{price_rub}} {{contract_date}}' + controls.repeat(3)), [picture]: image });
  const result = unzipSync(renderRbContract(input, fields, { amount: 55000 }));
  const xml = strFromU8(result[part]);
  assert.match(xml, /Тестовая &amp; дом 8 55\u00a0000 пятьдесят пять тысяч 1\u00a0500\u00a0000 «13» декабря 2025 г\./);
  assert.equal([...xml.matchAll(/>([A-Z0-9])<\/w:t>/g)].map(match => match[1]).join(''), fields.vin.repeat(3));
  assert.deepEqual(result[picture], image);
});

test('renders missing fields as editable blanks without fabricating a VIN, date or price', () => {
  const part = 'word/document.xml';
  const controls = Array.from({ length: 17 }, (_, i) =>
    `<w:sdt><w:sdtPr><w:tag w:val="vin_${String(i + 1).padStart(2, '0')}"/></w:sdtPr><w:t xml:space="preserve">X</w:t></w:sdt>`).join('');
  const input = zipSync({ [part]: strToU8('{{buyer_name}} {{seller_initials}} {{contract_date}} {{price_rub_words}} {{price_byn_words}}' + controls.repeat(3)) });
  const result = unzipSync(renderRbContract(input, { buyer_name: fields.buyer_name }, null));
  const xml = strFromU8(result[part]);
  assert.ok(xml.startsWith(`${fields.buyer_name} ________ ________ ________ ________`));
  assert.equal((xml.match(/<w:t xml:space="preserve"> <\/w:t>/g) || []).length, 51);
  assert.doesNotMatch(xml, /\{\{|>X<|ноль/);
});

function rbBot(overrides = {}) {
  let draft;
  const messages = [];
  const env = {
    ADMIN_ID: '123', CONTRACT_SERVICE_URL: 'https://contracts.example', CONTRACT_SERVICE_TOKEN: 'synthetic',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
    ...overrides,
    APPLICATIONS: { getByName: () => ({
      getContractDraft: async () => structuredClone(draft),
      saveContractDraft: async value => { draft = value; },
      updateContractDraft: async value => { draft = value; },
      trackContractMessage: async () => true,
      claimContractDraft: async (id, from, to) => {
        if (draft?.id !== id || draft.stage !== from) return false;
        draft.stage = to;
        return true;
      }
    }) }
  };
  const msg = { from: { id: 123 }, chat: { id: 123, type: 'private' }, message_id: 7 };
  const send = async (_env, method, body) => {
    if (method === 'getFile') return { file_path: 'sample' };
    if (method === 'sendMessage') messages.push(body);
    return { message_id: messages.length + 100 };
  };
  const callback = data => handleContractCallback(env, { from: msg.from, message: msg, data }, send);
  const press = action => callback(`contract:${draft.id}:${action}`);
  return { callback, press, messages, draft: () => draft,
    sendMessage: input => handleContractMessage(env, { ...msg, ...input }, send) };
}

test('ДКП РБ is in the existing contract menu and supports a full manual draft', async t => {
  const { callback, press, messages, draft, sendMessage } = rbBot();
  t.mock.method(globalThis, 'fetch', async () => rateResponse('2025-12-13'));
  await callback('contract:open');
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'ДКП РБ'));
  await press('rb-open');
  assert.deepEqual(messages.at(-1).reply_markup.inline_keyboard.flat().map(button => button.text),
    ['Получить договор', '← Договор', 'Главное меню', 'Отмена']);
  assert.match(messages.at(-1).text, /Осталось заполнить полей: 15/);
  const manual = [
    `ФИО комитента: ${fields.seller_name}`, `Паспорт комитента: ${fields.seller_passport}`,
    `Кем выдан паспорт комитента: ${fields.seller_issuer}`, `Дата выдачи паспорта комитента: ${fields.seller_issue_date}`,
    `Адрес комитента: ${fields.seller_address}`, `ФИО покупателя: ${fields.buyer_name}`,
    `Серия и номер паспорта покупателя: ${fields.buyer_passport}`, `Кем выдан паспорт покупателя: ${fields.buyer_issuer}`,
    `Дата выдачи паспорта покупателя: ${fields.buyer_issue_date}`, `Адрес покупателя: ${fields.buyer_address}`,
    `Марка и модель: ${fields.make_model}`, `Год выпуска: ${fields.vehicle_year}`, `VIN: ${fields.vin}`,
    `Дата: ${fields.contract_date}`, 'Стоимость: 1 500 000'
  ];
  await sendMessage({ text: manual.join('\n') });
  await press('rb-quote');
  assert.deepEqual(draft().fields, fields);
  assert.match(messages.at(-1).text, /55\u00a0000 BYN/);
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(':rb-confirm')));
});

test('OpenAI identifies documents in a mixed PDF, separates roles, and accepts a photo', async t => {
  const { recognizeRbUpload } = await import('../src/contract-rb.js');
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  const pdfBytes = await pdf.save();
  const jpeg = Uint8Array.of(255, 216, 255, 217);
  const documents = {
    passport: ['buyer_name', 'buyer_passport', 'buyer_issuer', 'buyer_issue_date', 'buyer_address'],
    sbkts: ['buyer_name', 'buyer_address', 'make_model', 'vehicle_year', 'vin'],
    tpo: ['seller_name', 'seller_passport', 'seller_issuer', 'seller_issue_date', 'seller_address', 'make_model', 'vehicle_year', 'vin'],
    sts: ['seller_name', 'seller_address', 'make_model', 'vehicle_year', 'vin']
  };
  let fileIsPdf = true;
  let providerCalls = 0;
  let kinds = Object.keys(documents);
  const env = { BOT_TOKEN: 'synthetic', OPENAI_API_KEY: 'synthetic', GEMINI_API_KEY: 'unused' };
  const send = async () => ({ file_path: 'sample' });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(fileIsPdf ? pdfBytes : jpeg);
    providerCalls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, 'Bearer synthetic');
    const payload = JSON.parse(options.body);
    assert.equal(payload.store, false);
    assert.equal(payload.text.format.strict, true);
    const schema = payload.text.format.schema.properties.documents.items.properties;
    assert.deepEqual(schema.document_type.enum, Object.keys(documents));
    assert.ok(!schema.contract_date && !schema.price_rub);
    const attachment = payload.input[0].content[1];
    if (fileIsPdf) {
      assert.equal(attachment.type, 'input_file');
      assert.deepEqual(Buffer.from(attachment.file_data.split(',')[1], 'base64'), Buffer.from(pdfBytes));
    } else {
      assert.equal(attachment.type, 'input_image');
      assert.equal(attachment.detail, 'high');
    }
    assert.match(payload.instructions, /«Продавец».*«Плательщик»/);
    const result = kinds.map(kind => ({
      ...Object.fromEntries(documents[kind].map(field => [field, fields[field] ?? null])),
      document_type: kind, ignored: 'чужая роль', contract_date: '20.06.2019',
      ...(kind === 'passport' ? { seller_name: fields.buyer_name } : {})
    }));
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({ documents: result }) }] }] });
  });
  const result = await recognizeRbUpload(env, send, { document: { file_id: 'pdf', file_name: 'example.pdf' } });
  assert.deepEqual(result.map(({ kind }) => kind), Object.keys(documents));
  for (const { kind, fields: found } of result) assert.deepEqual(Object.keys(found), documents[kind]);
  fileIsPdf = false;
  kinds = ['passport'];
  const photo = { photo: [{ file_id: 'jpg' }] };
  const [passport] = await recognizeRbUpload(env, send, photo);
  assert.equal(passport.fields.buyer_name, fields.buyer_name);
  assert.ok(!passport.fields.seller_name);
  kinds = [];
  await assert.rejects(recognizeRbUpload(env, send, photo), /DOCUMENT_TYPE/);
  await assert.rejects(recognizeRbUpload({ ...env, OPENAI_API_KEY: '' }, send, photo), /OPENAI_CONFIG/);
  assert.equal(providerCalls, 3);
});


test('the checklist accepts files directly and holds conflicting identity for manual review', async t => {
  const { callback, press, messages, draft, sendMessage } = rbBot({ OPENAI_API_KEY: 'synthetic', BOT_TOKEN: 'synthetic' });
  let documents;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(Uint8Array.of(255, 216, 255, 217));
    assert.equal(url, 'https://api.openai.com/v1/responses');
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({ documents }) }] }] });
  });
  await callback('contract:open');
  await press('rb-open');
  documents = [{ document_type: 'sbkts', buyer_name: fields.buyer_name, buyer_address: fields.buyer_address,
    make_model: fields.make_model, vehicle_year: fields.vehicle_year, vin: fields.vin }];
  await sendMessage({ photo: [{ file_id: 'photo1' }] });
  assert.equal(draft().stage, 'rb-home');
  assert.match(messages.at(-1).text, /Распознано: СБКТС/);
  assert.equal(draft().fields.vin, fields.vin);
  assert.equal(draft().fields.buyer_name, fields.buyer_name);

  documents = [{ document_type: 'passport', buyer_name: 'Другой Тестов', buyer_address: null,
    buyer_passport: fields.buyer_passport, buyer_issuer: fields.buyer_issuer, buyer_issue_date: fields.buyer_issue_date }];
  await sendMessage({ photo: [{ file_id: 'photo2' }] });
  assert.equal(draft().fields.buyer_name, fields.buyer_name);
  assert.equal(draft().fields.buyer_passport, undefined);
  assert.equal(draft().conflicts.buyer_name, 'Другой Тестов');
  await sendMessage({ text: `ФИО покупателя: ${fields.buyer_name}\nДата: ${fields.contract_date}\nСтоимость: 1 500 000` });
  assert.deepEqual(draft().conflicts, {});
  assert.equal(draft().fields.price_rub, fields.price_rub);
});


test('a partial checklist opens Word confirmation without a price or a date', async t => {
  const { callback, press, draft, sendMessage, messages } = rbBot();
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No call expected'); });
  await callback('contract:open');
  await press('rb-open');
  await sendMessage({ text: `ФИО покупателя: ${fields.buyer_name}` });
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'Получить договор'));
  await sendMessage({ text: 'Получить договор' });
  assert.equal(draft().stage, 'rb-review');
  assert.equal(draft().quote, null);
  assert.match(messages.at(-1).text, /Полей для ручного заполнения в Word: 14/);
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(':rb-confirm')));
  assert.equal(fetch.mock.callCount(), 0);
});

test('confirmation remains available when the official currency quote fails', async t => {
  const { callback, press, draft, sendMessage, messages } = rbBot();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await callback('contract:open');
  await press('rb-open');
  await sendMessage({ text: `Дата: ${fields.contract_date}\nСтоимость: ${fields.price_rub}` });
  await press('rb-quote');
  assert.equal(draft().stage, 'rb-review');
  assert.equal(draft().quote, null);
  assert.match(messages.at(-1).text, /1 500 000 RUB/);
  assert.match(messages.at(-1).text, /Не удалось получить курс НБРБ/);
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(':rb-confirm')));
});
