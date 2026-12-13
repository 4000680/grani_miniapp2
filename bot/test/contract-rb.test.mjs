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
  t.mock.method(globalThis, 'fetch', async url => {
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

test('ДКП РБ is in the existing contract menu and supports a full manual draft', async t => {
  let draft;
  const messages = [];
  const env = {
    ADMIN_ID: '123', CONTRACT_SERVICE_URL: 'https://contracts.example', CONTRACT_SERVICE_TOKEN: 'synthetic',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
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
    if (method === 'sendMessage') messages.push(body);
    return { message_id: messages.length + 100 };
  };
  const callback = data => handleContractCallback(env, { from: msg.from, message: msg, data }, send);
  const press = action => callback(`contract:${draft.id}:${action}`);
  const edit = async (group, data) => {
    await press('rb-edit-' + group);
    await handleContractMessage(env, { ...msg, text: data.join('\n') }, send);
  };
  t.mock.method(globalThis, 'fetch', async () => rateResponse('2025-12-13'));
  await callback('contract:open');
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'ДКП РБ'));
  await press('rb-open');
  await edit('seller', [fields.seller_name, fields.seller_passport, fields.seller_issuer, fields.seller_issue_date, fields.seller_address]);
  await edit('buyer', [fields.buyer_name, fields.buyer_passport, fields.buyer_issuer, fields.buyer_issue_date, fields.buyer_address]);
  await edit('car', [fields.make_model, fields.vehicle_year, fields.vin]);
  await edit('terms', [fields.contract_date, '1 500 000']);
  await press('rb-quote');
  assert.deepEqual(draft.fields, fields);
  assert.match(messages.at(-1).text, /55\u00a0000 BYN/);
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(':rb-confirm')));
});

test('OpenAI extracts only fields allowed for the selected document and preserves photos and PDF', async t => {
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
  let kind;
  let providerCalls = 0;
  let wrongType = false;
  const env = { BOT_TOKEN: 'synthetic', OPENAI_API_KEY: 'synthetic', GEMINI_API_KEY: 'unused' };
  const send = async () => ({ file_path: 'sample' });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(kind === 'sbkts' ? pdfBytes : jpeg);
    providerCalls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, 'Bearer synthetic');
    const payload = JSON.parse(options.body);
    assert.equal(payload.store, false);
    assert.equal(payload.text.format.strict, true);
    assert.deepEqual(payload.text.format.schema.required, ['matches_document', ...documents[kind]]);
    const source = payload.input[0].content[1];
    if (kind === 'sbkts') {
      assert.equal(source.type, 'input_file');
      assert.deepEqual(Buffer.from(source.file_data.split(',')[1], 'base64'), Buffer.from(pdfBytes));
    } else {
      assert.equal(source.type, 'input_image');
      assert.equal(source.detail, 'high');
    }
    if (kind === 'tpo') assert.match(payload.instructions, /«Продавец».*«Плательщик»/);
    const fields = Object.fromEntries(documents[kind].map(field => [field, field.endsWith('name') ? 'Тестов Иван' : null]));
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({ ...fields, matches_document: !wrongType, ignored: 'чужая роль' }) }] }] });
  });
  for (kind of Object.keys(documents)) {
    const message = kind === 'sbkts' ? { document: { file_id: 'pdf', file_name: 'example.pdf' } }
      : { photo: [{ file_id: 'jpg' }] };
    assert.deepEqual(Object.keys(await recognizeRbUpload(env, send, message, kind)), documents[kind]);
  }
  kind = 'passport';
  const photo = { photo: [{ file_id: 'jpg' }] };
  wrongType = true;
  await assert.rejects(recognizeRbUpload(env, send, photo, kind), /DOCUMENT_TYPE/);
  await assert.rejects(recognizeRbUpload({ ...env, OPENAI_API_KEY: '' }, send, photo, kind), /OPENAI_CONFIG/);
  assert.equal(providerCalls, 5);
});
