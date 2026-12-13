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

function makeBot() {
  let draft;
  const calls = [];
  const env = {
    ADMIN_ID: '123', BOT_TOKEN: 'synthetic', GEMINI_API_KEY: 'synthetic',
    CONTRACT_SERVICE_TOKEN: 'synthetic', CONTRACT_SERVICE_URL: 'https://contracts.example',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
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
  const pages = [[page[0]], [block('Условия договора')]];
  mockProviders(t, await pdf.save(), pages);
  await bot.press('contract:scan');
  await bot.upload({ document: { file_id: 'pdf', file_name: 'scan.pdf' } });
  const result = bot.calls.find(call => call.method === 'sendDocument').body;
  assert.equal(result.get('caption'), 'Договор распознан.');
  const archive = unzipSync(new Uint8Array(await result.get('document').arrayBuffer()));
  assert.match(strFromU8(archive['word/document.xml']), /w:type="page"/);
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

test('keeps visually separate date words and signature columns in borderless tables', async t => {
  const bot = makeBot();
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 841]);
  const date = {
    ...block(''), runs: [], widths: [30, 30, 40], borders: false, spaceBeforeMm: 5,
    rows: [[cell('первое'), cell('января'), cell('2020 года')]]
  };
  const signatures = {
    ...block(''), runs: [], widths: [45, 10, 45], borders: false, spaceBeforeMm: 12,
    rows: [[cell('________\nСторона А'), cell(''), cell('________\nСторона Б')]]
  };
  t.mock.method(globalThis, 'fetch', async url => new URL(url).hostname === 'api.telegram.org'
    ? new Response(await pdf.save())
    : Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      readable: true, needsReview: false, styles, marginsMm: { top: 24, right: 15, bottom: 20, left: 30 },
      pages: [[block('№ 1', 0, 'right'), date, block('Основной текст'), signatures]]
    }) }] } }] }));
  await bot.press('contract:scan');
  await bot.upload({ document: { file_id: 'pdf', file_name: 'scan.pdf' } });
  const result = bot.calls.find(call => call.method === 'sendDocument').body;
  const archive = unzipSync(new Uint8Array(await result.get('document').arrayBuffer()));
  const xml = strFromU8(archive['word/document.xml']);
  assert.match(xml, /w:pgSz w:w="12240" w:h="16820"/);
  assert.match(xml, /w:pgMar w:top="1361" w:right="850" w:bottom="1134" w:left="1701"/);
  assert.equal((xml.match(/<w:tbl>/g) || []).length, 2);
  assert.match(xml, /<w:top w:val="nil"/);
  assert.match(xml, /Сторона А<\/w:t><\/w:r><\/w:p><\/w:tc>.*<w:tc>.*Сторона Б/);
  assert.match(xml, /w:line="680" w:lineRule="exact"/);
});
