import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { handleContractCallback, handleContractMessage } from '../src/contract-flow.js';

const styles = [
  { font: 'Times New Roman', halfPoints: 22, bold: false, italic: false, underline: false },
  { font: 'Arial', halfPoints: 28, bold: true, italic: false, underline: true }
];
const para = (text, style = 0, align = 'left') => ({ align, indent: 0, runs: [{ text, style }] });
const block = (text, style, align) => ({ ...para(text, style, align), widths: [], rows: [], borders: false });
const cell = (text, style, span = 1) => ({ ...para(text, style), span });
const page = [
  block('Договор купли-продажи', 1, 'center'),
  {
    align: 'left', indent: 0, runs: [], widths: [30, 70], borders: true,
    rows: [[cell('Транспортное средство', 1, 2)], [cell('Марка'), cell('TEST & Co <1>')]]
  },
  block('Сумма: [неразборчиво]')
];
const jpeg = Uint8Array.of(255, 216, 255, 217);
const message = { chat: { type: 'private', id: 123 }, from: { id: 123 }, message_id: 47 };

function makeBot(overrides = {}) {
  let draft;
  const calls = [];
  const env = {
    ADMIN_ID: '123', BOT_TOKEN: 'synthetic', GEMINI_API_KEY: 'synthetic',
    CONTRACT_SERVICE_TOKEN: 'synthetic', CONTRACT_SERVICE_URL: 'https://contracts.example',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
    ...overrides,
    APPLICATIONS: { getByName: () => ({
      getContractDraft: async () => structuredClone(draft),
      saveContractDraft: async value => { draft = value; },
      claimContractDraft: async (id, from, to) => {
        if (draft?.id !== id || draft.stage !== from) return false;
        draft.stage = to;
        return true;
      },
      clearContractDraft: async id => {
        if (draft?.id !== id) return null;
        const previous = draft;
        draft = undefined;
        return previous;
      }
    }) }
  };
  let id = 100;
  const send = async (_env, method, body) => {
    calls.push({ method, body });
    return method === 'getFile' ? { file_path: 'synthetic' } : { message_id: id++ };
  };
  return {
    calls, draft: () => draft,
    press(data, origin = message) { return handleContractCallback(env, { ...origin, message: origin, data }, send); },
    upload(attachment) { return handleContractMessage(env, { ...message, ...attachment }, send); }
  };
}

function mockProviders(t, bytes, pages) {
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(bytes);
    assert.equal(new URL(url).hostname, 'generativelanguage.googleapis.com');
    assert.equal(options.redirect, 'manual');
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      readable: true, needsReview: false, styles, pages
    }) }] } }] });
  });
}

test('authorized contract menu opens scan, produces editable Word and retains only navigation during processing', async t => {
  const bot = makeBot();
  const request = mockProviders(t, jpeg, [page]);
  await bot.press('contract:open');
  const menu = bot.calls.at(-1).body.reply_markup.inline_keyboard.flat();
  assert.ok(menu.some(button => button.text === 'TR-24'));
  assert.ok(menu.some(button => button.text === 'ЛОГ'));
  const scan = menu.find(button => button.callback_data === 'contract:scan');
  await bot.press(scan.callback_data);
  assert.equal(bot.calls.at(-1).body.text, 'Загрузите документ, и я преобразую его в Word.');
  assert.deepEqual(Object.keys(bot.draft()).sort(), ['id', 'preview', 'stage']);
  const photo = { photo: [{ file_id: 'photo' }] };
  await Promise.all([bot.upload(photo), bot.upload(photo)]);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(bot.draft(), undefined);
  const documents = bot.calls.filter(call => call.method === 'sendDocument');
  assert.equal(documents.length, 1);
  const progress = bot.calls.findIndex(call => call.body.text === 'Файл загружен. Обрабатываю…');
  assert.ok(progress >= 0 && progress < bot.calls.findIndex(call => call.method === 'getFile'));
  assert.ok(progress < bot.calls.findIndex(call => call.method === 'sendDocument'));
  const body = documents[0].body;
  assert.match(body.get('caption'), /неточности/);
  const archive = unzipSync(new Uint8Array(await body.get('document').arrayBuffer()));
  const xml = strFromU8(archive['word/document.xml']);
  assert.match(xml, /Договор купли-продажи/);
  assert.match(xml, /<w:tbl>/);
  assert.match(xml, /<w:rFonts w:ascii="Arial"/);
  assert.match(xml, /<w:b\/><w:sz w:val="28"\/><w:szCs w:val="28"\/><w:u w:val="single"\/>/);
  assert.match(xml, /<w:gridCol w:w="2722"\/><w:gridCol w:w="6350"\/>/);
  assert.match(xml, /<w:gridSpan w:val="2"\/>/);
  assert.match(xml, /TEST &amp; Co &lt;1&gt;/);
  assert.ok(!bot.calls.some(call => call.method === 'deleteMessage' && call.body.message_id === message.message_id));
});

test('accepts a multipage PDF with page breaks and a clean caption', async t => {
  const bot = makeBot();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  const box = { x: 120, y: 145, width: 760, height: 50 };
  const pages = [[{ ...page[0], box }], [{ ...block('Условия договора'), box: { ...box, x: 105, y: 90 } }]];
  mockProviders(t, await pdf.save(), pages);
  await bot.press('contract:scan');
  await bot.upload({ document: { file_id: 'pdf', file_name: 'scan.pdf' } });
  const result = bot.calls.find(call => call.method === 'sendDocument').body;
  assert.equal(result.get('caption'), 'Договор распознан.');
  const archive = unzipSync(new Uint8Array(await result.get('document').arrayBuffer()));
  const xml = strFromU8(archive['word/document.xml']);
  assert.match(xml, /w:type="page"/);
  assert.match(xml, /w:tblInd w:w="1429"/);
  assert.match(xml, /w:line="2442" w:lineRule="exact"/);
  assert.match(xml, /w:trHeight w:val="842" w:hRule="atLeast"/);
  assert.match(xml, /w:pgMar w:top="0"/);
});

test('refuses unauthorized access and keeps the scan prompt available if recognition is incomplete', async t => {
  const bot = makeBot();
  const request = mockProviders(t, jpeg, []);
  const unauthorized = { ...message, chat: { ...message.chat, id: 124 }, from: { id: 124 } };
  await bot.press('contract:scan', unauthorized);
  assert.equal(bot.calls.length, 0);
  await bot.press('contract:scan');
  await bot.upload({ document: { file_id: 'big', file_name: 'scan.pdf', file_size: 9 * 1024 * 1024 } });
  assert.equal(request.mock.callCount(), 0);
  assert.ok(bot.calls.some(call => /8 МБ/.test(call.body.text || '')));
  await bot.upload({ photo: [{ file_id: 'photo' }] });
  assert.ok(bot.calls.some(call => /распознать договор целиком/.test(call.body.text || '')));
  assert.equal(bot.draft().stage, 'scan');
  assert.ok(!bot.calls.some(call => call.method === 'sendDocument'));
});

test('overlapping geometry falls back to readable Word and requests review', async t => {
  const bot = makeBot();
  const box = { x: 100, y: 200, width: 800, height: 130 };
  mockProviders(t, jpeg, [[{ ...page[0], box }, { ...block('Отдельное условие'), box }]]);
  await bot.press('contract:scan');
  await bot.upload({ photo: [{ file_id: 'photo' }] });
  const result = bot.calls.find(call => call.method === 'sendDocument').body;
  assert.match(result.get('caption'), /Сверьте/);
  const archive = unzipSync(new Uint8Array(await result.get('document').arrayBuffer()));
  const xml = strFromU8(archive['word/document.xml']);
  assert.match(xml, /Договор купли-продажи/);
  assert.match(xml, /Отдельное условие/);
  assert.doesNotMatch(xml, /w:tblInd/);
});

test('contract scans prefer OpenAI without sending a second request to Gemini', async t => {
  const bot = makeBot({ OPENAI_API_KEY: 'synthetic-openai' });
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(jpeg);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, 'Bearer synthetic-openai');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'gpt-6.1-terra');
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.equal(body.store, false);
    assert.match(body.input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: JSON.stringify({ readable: true, needsReview: true, styles, pages: [page] }) }
    ] }] });
  });
  await bot.press('contract:scan');
  await bot.upload({ photo: [{ file_id: 'photo' }] });
  assert.equal(request.mock.callCount(), 2);
  assert.ok(bot.calls.some(call => call.method === 'sendDocument'));
});

test('OpenAI-only contract scans accept a PDF without any Gemini key', async t => {
  const bot = makeBot({ OPENAI_API_KEY: 'synthetic-openai', GEMINI_API_KEY: undefined });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(bytes);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const file = JSON.parse(options.body).input[0].content[1];
    assert.equal(file.type, 'input_file');
    assert.match(file.file_data, /^data:application\/pdf;base64,/);
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: JSON.stringify({ readable: true, needsReview: true, styles, pages: [page] }) }
    ] }] });
  });
  await bot.press('contract:open');
  assert.ok(bot.calls.at(-1).body.reply_markup.inline_keyboard.flat().some(button => button.callback_data === 'contract:scan'));
  await bot.press('contract:scan');
  await bot.upload({ document: { file_id: 'pdf', file_name: 'test.pdf' } });
  assert.ok(bot.calls.some(call => call.method === 'sendDocument'));
});

test('reports OpenAI quota failures without exposing provider details or retrying', async t => {
  const bot = makeBot({ OPENAI_API_KEY: 'synthetic' });
  const request = t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(jpeg);
    return Response.json({ error: {
      code: 'insufficient_quota', message: 'private provider detail'
    } }, { status: 429 });
  });
  const log = t.mock.method(console, 'warn', () => {});
  await bot.press('contract:scan');
  await bot.upload({ photo: [{ file_id: 'photo' }] });
  assert.equal(request.mock.callCount(), 2);
  assert.match(bot.calls.find(call => call.body.text?.includes('SCAN_OPENAI_QUOTA'))?.body.text || '', /лимит OpenAI/);
  assert.equal(bot.draft().stage, 'scan');
  assert.deepEqual(log.mock.calls[0].arguments, ['contract_scan_failed', { code: 'OPENAI_QUOTA' }]);
});

test('reports an OpenAI timeout separately from a Word generation failure', async t => {
  const bot = makeBot({ OPENAI_API_KEY: 'synthetic' });
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).hostname === 'api.telegram.org') return new Response(jpeg);
    throw new DOMException('request timed out', 'TimeoutError');
  });
  t.mock.method(console, 'warn', () => {});
  await bot.press('contract:scan');
  await bot.upload({ photo: [{ file_id: 'photo' }] });
  assert.ok(bot.calls.some(call => call.body.text?.includes('SCAN_OPENAI_TIMEOUT')));
  assert.equal(bot.draft().stage, 'scan');
});
