import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import UTIF from 'utif';
import { handleContractCallback, handleContractMessage, offerContractFromEpts } from '../src/contract-flow.js';

const passport = { series: '0012', number: '003456', issued: '17.02.2020', issuer: 'Тестовый отдел МВД' };
const applicant = { full_name: 'Тестов Иван Иванович', address: 'Москва, Тестовая улица, дом 1' };
const jpeg = Uint8Array.of(255, 216, 255, 217);

function flow() {
  let draft = { id: 'test-draft', stage: 'photo', template: 'tr24', fields: { ...applicant } };
  const notices = [];
  const env = {
    ADMIN_ID: '123', BOT_TOKEN: 'test-bot', GEMINI_API_KEY: 'test-gemini',
    CONTRACT_SERVICE_TOKEN: 'test-vps', CONTRACT_SERVICE_URL: 'https://contracts.example',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
    APPLICATIONS: { getByName: () => ({
      getContractDraft: async () => structuredClone(draft),
      trackContractMessage: async () => true,
      claimContractDraft: async (id, from, to) => {
        if (draft?.id !== id || draft.stage !== from) return false;
        draft.stage = to;
        return true;
      },
      saveContractDraft: async saved => { draft = saved; },
      updateContractDraft: async updated => { draft = updated; },
      clearContractDraft: async () => { const prior = draft; draft = null; return prior; }
    }) }
  };
  let messageId = 20;
  const send = async (_env, method, body) => {
    if (method === 'getFile') return { file_path: 'passport' };
    notices.push({ method, body });
    return { message_id: messageId++ };
  };
  const message = {
    chat: { type: 'private', id: 123 }, from: { id: 123 }, message_id: 1
  };
  return {
    upload(document) {
      return handleContractMessage(env, { ...message, ...(document ? { document } : { photo: [{ file_id: 'photo' }] }) }, send);
    },
    press(action) {
      return handleContractCallback(env, { from: message.from, message, data: action }, send);
    },
    confirm() {
      return this.press(`contract:${draft.id}:confirm`);
    },
    get draftId() { return draft.id; },
    env,
    notices,
    fields: () => draft.fields
  };
}

function mockProviders(t, bytes, providerResponse) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.telegram.org') return new Response(bytes);
    calls.push({ url, options });
    if (url.hostname === 'generativelanguage.googleapis.com') return providerResponse;
    return new Response('mock Word document');
  });
  return calls;
}

function geminiResponse(fields) {
  return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
    { thought: true, text: 'not the output' },
    { text: JSON.stringify(fields) }
  ] } }] });
}

test('reads passport in Worker and renders Word on VPS only after confirmation', async t => {
  const bot = flow();
  const calls = mockProviders(t, jpeg, geminiResponse({ ...passport, series: '00 12' }));
  assert.equal(await bot.upload(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.hostname, 'generativelanguage.googleapis.com');
  assert.match(calls[0].url.pathname, /gemini-3\.1-flash-lite:generateContent$/);
  assert.equal(new Headers(calls[0].options.headers).get('x-goog-api-key'), 'test-gemini');
  const input = JSON.parse(calls[0].options.body);
  assert.equal(input.contents[0].parts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(Object.hasOwn(input.generationConfig.responseJsonSchema.properties, 'full_name'), false);
  assert.equal(input.contents[0].parts[0].inlineData.data, '/9j/2Q==');
  assert.deepEqual(bot.fields(), { ...applicant, ...passport });
  assert.match(bot.notices.at(-1).body.text, /0012/);
  assert.ok(bot.notices.at(-1).body.reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(':confirm')));

  await bot.confirm();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.href, 'https://contracts.example/render');
  assert.equal(new Headers(calls[1].options.headers).get('authorization'), 'Bearer test-vps');
  assert.equal(new Headers(calls[1].options.headers).get('x-goog-api-key'), null);
  assert.deepEqual(JSON.parse(calls[1].options.body), { template: 'tr24', fields: { ...applicant, ...passport } });
  assert.ok(bot.notices.some(event => event.method === 'sendDocument'));
});

test('sends only the first PDF page and leaves invalid or unreadable fields for manual input', async t => {
  const pdf = await PDFDocument.create();
  pdf.addPage([180, 240]);
  pdf.addPage([400, 500]);
  const bot = flow();
  const calls = mockProviders(t, await pdf.save(), geminiResponse({ ...passport, number: null, issued: '31.02.2020' }));
  await bot.upload({ file_id: 'pdf', file_name: 'scan.pdf' });
  assert.equal(calls[0].url.hostname, 'generativelanguage.googleapis.com');
  const media = JSON.parse(calls[0].options.body).contents[0].parts[0].inlineData;
  assert.equal(media.mimeType, 'application/pdf');
  const sent = await PDFDocument.load(Buffer.from(media.data, 'base64'));
  assert.equal(sent.getPageCount(), 1);
  assert.equal(sent.getPage(0).getWidth(), 180);
  assert.deepEqual(bot.fields(), { ...applicant, series: passport.series, issuer: passport.issuer });
  assert.doesNotMatch(JSON.stringify(bot.notices.at(-1).body.reply_markup), /:confirm/);
  assert.match(JSON.stringify(bot.notices.at(-1).body.reply_markup), /:manual/);
});

test('converts a TIFF scan to PNG in Worker', async t => {
  const tiff = UTIF.encodeImage(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const bot = flow();
  const calls = mockProviders(t, tiff, geminiResponse(passport));
  await bot.upload({ file_id: 'tiff', file_name: 'scan.tiff' });
  assert.equal(calls[0].url.hostname, 'generativelanguage.googleapis.com');
  const media = JSON.parse(calls[0].options.body).contents[0].parts[0].inlineData;
  assert.equal(media.mimeType, 'image/png');
  assert.deepEqual(bot.fields(), { ...applicant, ...passport });
});

test('Gemini HTTP failure preserves the draft and allows manual entry', async t => {
  const bot = flow();
  t.mock.method(console, 'error', () => {});
  const calls = mockProviders(t, jpeg, new Response('provider detail', { status: 429 }));
  await bot.upload();
  assert.equal(calls[0].url.hostname, 'generativelanguage.googleapis.com');
  assert.deepEqual(bot.fields(), applicant);
  assert.match(bot.notices.at(-1).body.text, /HTTP 429/);
  assert.doesNotMatch(bot.notices.at(-1).body.text, /provider detail/);
  assert.match(JSON.stringify(bot.notices.at(-1).body.reply_markup), /:manual/);
});

test('the EPTS button opens a contract that gets the full name from the passport and leaves a line for the address', async t => {
  const bot = flow();
  assert.equal(await offerContractFromEpts(bot.env, 456), null);
  const offer = await offerContractFromEpts(bot.env, 123);
  await bot.press(offer.callback_data);
  await bot.press(`contract:${bot.draftId}:log`);
  assert.match(bot.notices.at(-1).body.text, /Загрузите паспорт/);
  const fields = { ...passport, full_name: applicant.full_name };
  const calls = mockProviders(t, jpeg, geminiResponse(fields));
  await bot.upload();
  const schema = JSON.parse(calls[0].options.body).generationConfig.responseJsonSchema;
  assert.ok(schema.required.includes('full_name'));
  assert.equal(Object.hasOwn(schema.properties, 'address'), false);
  assert.deepEqual(bot.fields(), fields);
  assert.match(bot.notices.at(-1).body.text, /Адрес не определён/);
  assert.match(JSON.stringify(bot.notices.at(-1).body.reply_markup), /:confirm/);
  await bot.confirm();
  const request = JSON.parse(calls[1].options.body);
  assert.equal(request.template, 'log');
  assert.match(request.fields.address, /^_+$/);
  assert.equal(request.fields.full_name, applicant.full_name);
  const delivered = bot.notices.find(event => event.method === 'sendDocument');
  assert.match(delivered.body.get('caption'), /Заполните его в ДКП вручную/);
});

test('a missing full name still prevents issuing the EPTS contract', async t => {
  const bot = flow();
  await bot.press((await offerContractFromEpts(bot.env, 123)).callback_data);
  await bot.press(`contract:${bot.draftId}:tr24`);
  const calls = mockProviders(t, jpeg, geminiResponse({ ...passport, full_name: null }));
  await bot.upload();
  assert.doesNotMatch(JSON.stringify(bot.notices.at(-1).body.reply_markup), /:confirm/);
  await bot.confirm();
  assert.equal(calls.length, 1);
});
