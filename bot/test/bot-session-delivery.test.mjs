import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const worker = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const storeSource = readFileSync(new URL('../src/applications-store.js', import.meta.url), 'utf8');
function section(source, first, next) {
  const start = source.indexOf(first);
  return source.slice(start, source.indexOf(next, start));
}

test('active draft expires five minutes after the last step and unused offers keep their original lifetime', async () => {
  let now = 100_000;
  let alarm;
  const data = new Map();
  const storage = {
    transaction: fn => fn(storage),
    put: (key, value) => data.set(key, value),
    get: key => data.get(key),
    delete: key => data.delete(key),
    setAlarm: time => { alarm = time; }
  };
  const helper = section(storeSource, 'const CONTRACT_IDLE_MS', 'function cleanText');
  const methods = section(storeSource, '  async saveContractDraft(', '  async saveFtsContext(');
  const Store = vm.runInNewContext(`${helper}\n(class { ctx = { storage }; ${methods} })`, {
    storage, Date: { now: () => now }
  });
  const store = new Store();
  await store.saveContractDraft({ id: 'draft', stage: 'waiting' });
  assert.equal(alarm, now + 300_000);
  now += 240_000;
  await store.claimContractDraft('draft', 'waiting', 'review');
  assert.equal(alarm, now + 300_000);
  now += 299_999;
  assert.equal((await store.getContractDraft()).stage, 'review');
  now += 1;
  assert.equal(await store.getContractDraft(), null);
  assert.equal(await store.trackContractMessage('draft', 123), false);
  await store.saveContractDraft({ id: 'offer', fields: {} });
  assert.equal(alarm, now + 1_800_000);
});

test('the ordinary calculation emits signature, result and vehicle identity in that order', async () => {
  const messages = [];
  let id = 100;
  const context = vm.createContext({
    signatureStatusText: () => 'Электронная подпись',
    telegram: async (_env, method, data) => {
      if (method === 'editMessageText') messages.find(message => message.id === data.message_id).text = data.text;
      else messages.push({ id: ++id, text: data.text });
      return { message_id: id };
    },
    deleteBotMessage: async () => {},
    trackTemporaryMessage: async () => {},
    releaseTemporaryMessage: async () => {},
    formatDocumentResult: () => 'Расчёт',
    peniCases: () => [],
    calculationResultKeyboard: () => ({}),
    todayUtc: () => new Date(),
    saveApplication: async () => {},
    applicationFromVehicle: () => ({}),
    sendDocumentIdentity: async () => { messages.push({ text: 'VIN' }); },
    saveUtilYearContext: async () => {}
  });
  vm.runInContext(
    section(worker, 'async function separateDocumentSignature(', 'function formatDocumentResult(') +
    section(worker, 'async function finishDocumentCalculation(', 'async function resolveDocumentClarification('), context
  );
  await context.finishDocumentCalculation({}, { chat: { id: 1 }, from: { id: 1 } }, { message_id: 1 },
    null, { issueDate: '2026-12-01', signatureCheck: { status: 'verified' } }, [], null);
  assert.deepEqual(messages.map(x => x.text), ['Электронная подпись', 'Расчёт', 'VIN']);
});

test('unreadable document fields do not count as outages while provider and timeout errors do', () => {
  const context = vm.createContext({});
  vm.runInContext(section(worker, 'function isVehicleDocumentInputIssue(', 'function documentErrorText('), context);
  for (const code of ['PDF_NO_TEXT', 'SCAN_TYPE', 'SCAN_FIELDS', 'HYBRID_TYPE_NOT_DETECTED']) {
    assert.equal(context.isVehicleDocumentInputIssue(code), true);
  }
  for (const code of ['SCAN_OPENAI_ACCESS', 'SCAN_OPENAI_TIMEOUT', 'DOCUMENT_TIMEOUT', 'SCAN_NETWORK']) {
    assert.equal(context.isVehicleDocumentInputIssue(code), false);
  }
});

test('scan error context gives safe file facts and does not guess the document type', async () => {
  const { vehicleFileContext } = await import('../src/bot-monitoring.js');
  const file = { mimeType: 'application/pdf', file_size: 10_499_787, file_name: 'confidential.pdf' };
  const unknown = vehicleFileContext(file);
  assert.match(unknown, /PDF, 10,0 МБ · тип документа не подтверждён/);
  assert.doesNotMatch(unknown, /confidential|СБКТС/);
  assert.match(vehicleFileContext(file, 'sbkts'), /СБКТС$/);
});

test('private PDF pilot edits a single task and keeps identity out of the task feed', async () => {
  const { withTask } = await import('../src/task-feed.js');
  const steps = [], edits = [];
  const stub = {recordTaskStep: async (id, step) => steps.push({id, step}), getAdminCardPilot: async () => true};
  const env = {ADMIN_ID:'7', APPLICATIONS:{getByName:()=>stub}};
  const message = {from:{id:7}, chat:{type:'private', id:7}};
  const context = vm.createContext({
    withTask, applicationsStub:()=>stub, declarationPilotAllowed:()=>true,
    telegram:async (_, method, data)=>edits.push({method,data}),
    escapeHtml:x=>x, declarationSignatureText:()=> 'Подпись проверена',
    offerFtsCheck:async (_, msg, vehicle, send)=>send(env, 'editMessageReplyMarkup', {
      reply_markup:{inline_keyboard:[[{text:'ФТС',callback_data:'fts:check:1'}], ...msg.reply_markup.inline_keyboard]}
    })
  });
  vm.runInContext(section(worker,'async function documentPilot(', 'async function finishDocumentCalculation('),context);
  assert.equal(await context.documentPilot(env,message,null),true);
  assert.equal(await context.documentPilot(env,message,{mode:'declaration'}),false);
  await context.documentProgress(env,7,21,'Читаю данные из PDF…');
  await context.documentResultCard(env,message,{message_id:21},{surname:'Тест',vin:'VIN123',signatureCheck:{}},
    '✅ <b>СБКТС распознан</b>\n\nПени', {inline_keyboard:[]},{text:'Договор',callback_data:'contract:open'});
  assert.deepEqual(steps.map(x=>[x.id,x.step.mode]),[[21,'active'],[21,'done']]);
  assert.doesNotMatch(steps[1].step.body,/VIN123/);
  assert.deepEqual(edits.map(x=>[x.method,x.data.message_id]),[['editMessageText',21],['editMessageText',21]]);
  assert.match(edits[1].data.text,/Тест \/ VIN123.*\n\nПодпись проверена/);
  const items = edits[1].data.reply_markup.inline_keyboard.flat();
  assert.ok(items.some(x=>x.copy_text?.text==='Тест / VIN123'));
  assert.ok(items.some(x=>x.web_app?.url.endsWith('/task/21')));
  assert.ok(items.some(x=>x.callback_data==='contract:open'));
  assert.ok(items.some(x=>x.callback_data==='fts:check:1'));
});
