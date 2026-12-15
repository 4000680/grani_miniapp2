import test from 'node:test';
import assert from 'node:assert/strict';
import { isPermanentResultText } from '../src/message-policy.js';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const workerSource = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');

test('recognizes every completed calculation as a permanent result', () => {
  for (const text of [
    '✅ Расчёт утильсбора по декларации',
    '✅ Расчёт утильсбора\nBMW 318 2022',
    '✅ СБКТС распознан',
    '✅ Выписка ЭПТС распознана',
    '✅ Предварительный таможенный расчёт',
    '✅ Полный расчёт автомобиля до 3 лет',
    'Крайний срок уплаты: 22.09.2026'
  ]) assert.equal(isPermanentResultText(text), true, text);

  assert.equal(isPermanentResultText('🔎 Ищу автомобиль в справочнике…'), false);
  assert.equal(isPermanentResultText('✅ Таможенный платёж рассчитан'), false);
});

test('result buttons create a new message and never reuse the completed result', () => {
  assert.match(workerSource, /callback_data: 'calc:result:new'/);
  assert.match(workerSource, /callback_data: 'calc:result:menu'/);
  assert.match(workerSource, /query\.data === 'calc:result:menu'/);
  assert.match(workerSource, /query\.data === 'calc:result:new'/);

  const callbackFlow = workerSource.slice(
    workerSource.indexOf('async function handleCalculationCallback'),
    workerSource.indexOf('async function handleUpdate')
  );
  const permanentMenuBranch = callbackFlow.slice(
    callbackFlow.indexOf("query.data === 'calc:result:menu'"),
    callbackFlow.indexOf("query.data === 'calc:result:new'")
  );
  assert.doesNotMatch(permanentMenuBranch, /deleteMessage|editMessageText/);
});

test('user messages are not registered for automatic cleanup', () => {
  const customsReplyFlow = workerSource.slice(
    workerSource.indexOf('async function handleCustomsReply'),
    workerSource.indexOf('const CATALOG_CCM_BUCKETS')
  );
  const initialTracking = customsReplyFlow.slice(0, customsReplyFlow.indexOf("if (stage === 'catalog-input'"));
  assert.doesNotMatch(initialTracking, /message\.message_id/);
  assert.match(initialTracking, /message\.reply_to_message\?\.message_id/);
});

test('chain navigation clears only bot working cards and keeps final results', () => {
  const temporaryCleanup = workerSource.slice(
    workerSource.indexOf('async function cleanupTemporaryMessages'),
    workerSource.indexOf('function mergeCustomsMessageIds')
  );
  const customsCleanup = workerSource.slice(
    workerSource.indexOf('async function cleanupCustomsMessages'),
    workerSource.indexOf('async function saveApplication')
  );
  const discardFlow = workerSource.slice(
    workerSource.indexOf('async function discardWorkingCard'),
    workerSource.indexOf('async function cleanupTemporaryMessages')
  );
  const catalogBackFlow = workerSource.slice(
    workerSource.indexOf("if (query.data === 'catalog:back:search')"),
    workerSource.indexOf('const variantsBack')
  );

  assert.doesNotMatch(temporaryCleanup, /deleteBotMessage|deleteMessage/);
  assert.match(customsCleanup, /deleteBotMessage/);
  assert.match(discardFlow, /deleteBotMessage/);
  assert.match(catalogBackFlow, /discardWorkingCard/);
  assert.match(workerSource, /else if \(query\.data === 'menu'\) await editMenu\(env, query\.message\)/);
});

test('controlled document errors keep retry, back and main-menu navigation', () => {
  assert.match(workerSource, /📎 Загрузить документ заново/);
  assert.match(workerSource, /callback_data: 'calc:retry:document'/);
  assert.match(workerSource, /callback_data: 'calc:back:document'/);
  assert.match(workerSource, /Отправьте СБКТС или выписку ЭПТС в формате PDF\./);
  assert.match(workerSource, /showInfo\(env, message, 'pdf'\)/);
  assert.doesNotMatch(workerSource, /Убедитесь, что это СБКТС или выписка ЭПТС с текстовым слоем/);
});

test('private SBKTS identity is copyable and group and EPTS identities remain hidden', async () => {
  const calls = [];
  const context = vm.createContext({
    escapeHtml: text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;'),
    telegram: async (_env, method, data) => {
      calls.push({ method, data });
      return { message_id: 1 };
    }
  });
  const start = workerSource.indexOf('async function sendDocumentIdentity');
  const end = workerSource.indexOf('async function sendDeclarationVin', start);
  vm.runInContext(workerSource.slice(start, end), context);
  const vehicle = { type: 'sbkts', vin: 'X7TEST00000000001', surname: 'Тестов' };
  await context.sendDocumentIdentity({}, 10, vehicle, 7);
  assert.equal(calls.at(-1).data.text, 'Тестов / X7TEST00000000001');
  assert.equal(calls.at(-1).data.reply_parameters.message_id, 7);

  await context.sendDocumentIdentity({}, 10, { ...vehicle, surname: null });
  assert.equal(calls.at(-1).data.text, 'фамилия не найдена / X7TEST00000000001');

  await context.sendDocumentIdentity({}, -10, vehicle);
  assert.equal(calls.at(-1).data.text, '<tg-spoiler>X7TEST00000000001 / Тестов</tg-spoiler>');

  await context.sendDocumentIdentity({}, 10, { ...vehicle, type: 'epts' });
  assert.equal(calls.at(-1).data.text, '<tg-spoiler>X7TEST00000000001 / Тестов</tg-spoiler>');
});

test('group conversation and unrelated attachments bypass personal calculation flows', async () => {
  const calls = [];
  const context = vm.createContext({
    isGroupChat: chat => ['group', 'supergroup'].includes(chat?.type),
    offerGroupCalculation: async (_env, message) => {
      if (message.document?.mime_type === 'application/pdf') calls.push('offer');
    },
    handlePassportOcrMessage: async () => { throw new Error('personal flow reached'); },
    handleGroupCalculation: async () => { calls.push('calculate'); },
    telegram: async () => { throw new Error('unexpected group reply'); }
  });
  const start = workerSource.indexOf('async function handleUpdate');
  vm.runInContext(workerSource.slice(start, workerSource.indexOf('\n}', start) + 2), context);
  for (const type of ['group', 'supergroup']) {
    const chat = { id: -10, type };
    for (const payload of [
      { text: 'Коллеги, добрый день!' },
      { text: '1234', reply_to_message: { from: { is_bot: true }, text: 'Укажите объём' } },
      { photo: [{ file_id: 'photo' }] },
      { document: { mime_type: 'application/zip' } }
    ]) await context.handleUpdate({}, { message: { chat, ...payload } });
    assert.equal(calls.length, 0);
  }
  const chat = { id: -10, type: 'supergroup' };
  await context.handleUpdate({}, { message: { chat, document: { mime_type: 'application/pdf' } } });
  await context.handleUpdate({}, { callback_query: { message: { chat }, data: 'group:calculate' } });
  assert.deepEqual(calls, ['offer', 'calculate']);
});

test('group PDF offers are replies only for recognized certificates and extracts', async () => {
  const calls = [];
  let documentType = null;
  const context = vm.createContext({
    createDocumentTask: () => ({ run: async (_stage, action) => action() }),
    readPdf: async () => ({}),
    vehicleDocumentType: () => documentType,
    fetch: async () => new Response(new Uint8Array([37, 80, 68, 70])),
    telegram: async (_env, method, data) => {
      if (method === 'getFile') return { file_path: 'sample.pdf' };
      calls.push({ method, data });
    }
  });
  const start = workerSource.indexOf('function isPdfDocument');
  const end = workerSource.indexOf('async function handleGroupCalculation', start);
  vm.runInContext(workerSource.slice(start, end), context);
  const message = { chat: { id: -10 }, message_id: 17, document: { mime_type: 'application/pdf', file_id: 'sample' } };
  await context.offerGroupCalculation({}, message);
  assert.equal(calls.length, 0);
  documentType = 'sbkts';
  await context.offerGroupCalculation({}, message);
  assert.equal(calls[0].data.text, '📄 СБКТС');
  assert.equal(calls[0].data.reply_parameters.message_id, 17);
  assert.equal(calls[0].data.reply_markup.inline_keyboard[0][0].callback_data, 'group:calculate');
  documentType = 'epts';
  await context.offerGroupCalculation({}, message);
  assert.equal(calls[1].data.text, '📄 Выписка ЭПТС');
  await context.offerGroupCalculation({}, { ...message, document: { ...message.document, file_size: 21 * 1024 * 1024 } });
  assert.equal(calls.length, 2);
});

test('a failed group calculation removes its working message without posting an error', async () => {
  const calls = [];
  const context = vm.createContext({
    isGroupChat: () => true,
    isPdfDocument: () => true,
    createDocumentTask: () => ({}),
    downloadTelegramDocument: async () => { throw new Error('PDF is unreadable'); },
    controlledDocumentError: () => ({ code: 'DOCUMENT_TYPE_NOT_DETECTED' }),
    reportBotIncident: async () => {},
    console: { error() {} },
    telegram: async (_env, method, data) => { calls.push({ method, data }); },
    deleteBotMessage: async (_env, chat, id) => { calls.push({ method: 'deleteMessage', chat, id }); }
  });
  const start = workerSource.indexOf('async function handleGroupCalculation');
  const end = workerSource.indexOf('async function closeBlueInkPrompt', start);
  const issue = workerSource.indexOf('function isVehicleDocumentInputIssue(');
  vm.runInContext(workerSource.slice(issue, workerSource.indexOf('\n}', issue) + 2) + '\n' + workerSource.slice(start, end), context);
  await context.handleGroupCalculation({}, {
    message: { chat: { id: -10 }, message_id: 18, reply_to_message: { document: {} } }
  });
  assert.deepEqual(calls.map(call => call.method), ['answerCallbackQuery', 'editMessageText', 'deleteMessage']);
  assert.equal(calls.at(-1).id, 18);
});
