import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { sbktsScanMedia, recognizeSbktsScan, vehicleFromSbktsScan } from '../src/sbkts-scan.js';
import { canFillContract, handleContractCallback, handleContractMessage, offerContractFromApplicant } from '../src/contract-flow.js';
import { calculateUtil } from '../src/document-processing.js';

const sample = { isSbkts: true, category: 'M1', year: 2025, brand: 'TEST', model: 'CAR',
  vin: 'X7TEST00000000001', surname: 'Тестов', maxMass: 2100, ccm: 1998, combustionKw: 120,
  electric30MinKw: [], hybridType: 'combustion', issueDate: '11.12.2026' };

function openAIResult(data) {
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(data) }]
  }] });
}

test('an OCR result is validated and calculated by the normal calculator', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.input[0].content[1].type, 'input_file');
    assert.match(body.input[0].content[1].file_data, /^data:application\/pdf;base64,/);
    assert.equal(body.model, 'gpt-6.1-terra');
    assert.equal(body.store, false);
    return openAIResult(sample);
  });
  const { vehicle: result, applicant } = await recognizeSbktsScan({ OPENAI_API_KEY: 'mock' }, new Uint8Array([37,80,68,70]), 'application/pdf');
  assert.equal(applicant, null);
  assert.equal(result.totalKw, 120);
  assert.equal(result.ccm, 1998);
  assert.ok(calculateUtil(result, new Date('2026-12-11'))[0].commercial > 0);
  assert.throws(() => vehicleFromSbktsScan({ ...sample, isSbkts: false }), /СБКТС/);
  const conflict = vehicleFromSbktsScan({ ...sample, hybridType: 'ev', electric30MinKw: [50] });
  assert.throws(() => calculateUtil(conflict), { code: 'HYBRID_TYPE_NOT_DETECTED' });
  assert.equal(sbktsScanMedia({ document: { file_id: 'signed', mime_type: 'application/pdf', file_size: 10499787 } }).mimeType, 'application/pdf');
  assert.equal(sbktsScanMedia({ photo: [{ file_id: 'photo' }] }).mimeType, 'image/jpeg');
  assert.equal(sbktsScanMedia({ document: { file_id: 'archive', mime_type: 'application/zip' } }), null);
});

test('a scan offers the contract only with access and consumes each scan offer once', async t => {
  let allowed = false;
  let offer = { sourceId: 31, media: { mimeType: 'image/png' } };
  let requests = 0;
  const shownButtons = [];
  const applicant = { full_name: 'Тестов Иван Иванович', address: 'г. Тестовый, ул. Примерная, д. 1' };
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    requests++;
    const body = JSON.parse(request.body);
    const properties = body.text.format.schema.properties;
    assert.equal(Object.hasOwn(properties, 'applicantFullName'), contractAllowed);
    assert.equal(Object.hasOwn(properties, 'applicantRegistrationAddress'), contractAllowed);
    return openAIResult({ ...sample, applicantFullName: applicant.full_name, applicantRegistrationAddress: applicant.address });
  });
  const savedDrafts = [];
  const contractStores = new Map();
  let sentMessageId = 90;
  const send = async () => ({ message_id: sentMessageId++ });
  let contractAllowed = true;
  const env = {
    OPENAI_API_KEY: 'mock',
    CONTRACT_SERVICE_URL: 'https://example.test',
    CONTRACT_SERVICE_TOKEN: 'synthetic',
    APPLICATIONS: { getByName: name => ({
      saveContractDraft: async draft => {
        contractStores.set(name, draft);
        if (name.startsWith('contract-sbkts:')) savedDrafts.push(draft);
      },
      getContractDraft: async () => contractStores.get(name),
      trackContractMessage: async () => true,
      updateContractDraft: async draft => { contractStores.set(name, draft); }
    }) },
    ANALYTICS_DB: { prepare: () => ({
      run: async () => {},
      bind: () => ({ first: async () => ({ enabled: Number(contractAllowed) }) })
    }) }
  };
  const context = vm.createContext({
    canUseSbktsScan: async () => allowed,
    canCheckSignature: async () => false,
    applicationsStub: () => ({ async claimSbktsScanOffer() { const previous = offer; offer = null; return previous; } }),
    telegram: async () => {},
    getCustomsState: async () => null,
    createDocumentTask: () => ({ run: (_stage, action) => action(new AbortController().signal) }),
    downloadTelegramDocument: async () => new Uint8Array([1]),
    recognizeSbktsScan,
    canFillContract,
    addWorkingDays: date => date,
    controlledDocumentError: error => { throw error; },
    calculateUtil: () => ['result'],
    offerContractFromApplicant,
    finishDocumentCalculation: async (_env, message, _status, state, vehicle) => {
      assert.equal(vehicle.applicant, undefined);
      assert.equal(message.message_id, 31);
      shownButtons.push(state?.contractButton);
    }
  });
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleSbktsScan(');
  vm.runInContext(source.slice(start, source.indexOf('async function handleDocument(', start)), context);
  const query = { from: { id: 11 }, message: { message_id: 40, chat: { id: 11, type: 'private' } } };
  await context.handleSbktsScan(env, query);
  assert.equal(requests, 0);
  allowed = true;
  await Promise.all([1, 2].map(() => context.handleSbktsScan(env, query)));
  assert.equal(requests, 1);
  assert.match(shownButtons[0]?.callback_data || '', /^contract:sbkts:[0-9a-f-]{36}$/);
  assert.deepEqual(savedDrafts.map(draft => draft.fields), [applicant]);
  await handleContractCallback(env, { ...query, data: shownButtons[0].callback_data }, send);
  const draft = contractStores.get('contract:11');
  await handleContractCallback(env, { ...query, data: `contract:${draft.id}:tr24` }, send);
  await handleContractCallback(env, { ...query, data: `contract:${draft.id}:applicant` }, send);
  await handleContractMessage(env, { ...query.message, from: query.from, text: 'Тестов Иван Иванович\nг. Тестовый, ул. Примерная, д. 2' }, send);
  assert.deepEqual(contractStores.get('contract:11').fields, { ...applicant, address: 'г. Тестовый, ул. Примерная, д. 2' });
  contractAllowed = false;
  offer = { sourceId: 31, media: { mimeType: 'image/png' } };
  await context.handleSbktsScan(env, query);
  assert.equal(requests, 2);
  assert.deepEqual(shownButtons.slice(1), [null]);
  assert.equal(savedDrafts.length, 1);
});

test('unreadable applicant fields remain blank in the contract draft', async t => {
  t.mock.method(globalThis, 'fetch', async () => openAIResult({
    ...sample, applicantFullName: null, applicantRegistrationAddress: null
  }));
  const { vehicle, applicant } = await recognizeSbktsScan({ OPENAI_API_KEY: 'mock' }, new Uint8Array([1]), 'image/png', undefined,
    { includeApplicant: true });
  assert.equal(vehicle.totalKw, 120);
  assert.deepEqual(applicant, { full_name: null, address: null });
});

test('the scanned parallel hybrid uses both motors on the continuation page', () => {
  const vehicle = vehicleFromSbktsScan({ ...sample, year: 2026, ccm: 1498, maxMass: 2705,
    issueDate: '10.12.2026', combustionKw: 115, hybridType: 'parallel', electric30MinKw: [88, 32] });
  assert.equal(vehicle.totalKw, 235);
  assert.equal(vehicle.electric30MinKw, 120);
  assert.equal(vehicle.issueDate.toISOString().slice(0, 10), '2026-12-10');
  assert.equal(vehicle.signatureCheck, undefined);
});

test('GPT text numbers, decimal commas and printed category are validated', () => {
  const vehicle = vehicleFromSbktsScan({ ...sample, category: 'М1', year: '2026', ccm: '1 498',
    combustionKw: '115', maxMass: '2 705', hybridType: 'parallel', electric30MinKw: ['88', '32,5'] });
  assert.equal(vehicle.totalKw, 235.5);
  assert.equal(vehicle.ccm, 1498);
  assert.equal(vehicle.maxMass, 2705);
});

test('OpenAI HTTP errors have safe diagnostic codes without response contents', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'private value' }, { status: 400 }));
  await assert.rejects(recognizeSbktsScan({ OPENAI_API_KEY: 'mock' }, new Uint8Array([37,80,68,70]), 'application/pdf'),
    error => error.code === 'SCAN_OPENAI_REQUEST' && !error.message.includes('private value'));
});

test('OpenAI requests use the Workers redirect mode and reject redirect responses', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 307, headers: { location: 'https://example.test/redirect' } });
  });
  await assert.rejects(recognizeSbktsScan({ OPENAI_API_KEY: 'mock' }, new Uint8Array([37,80,68,70]), 'application/pdf'),
    { code: 'SCAN_OPENAI_UNAVAILABLE' });
  assert.equal(request.mock.callCount(), 1);
});

test('the fallback alarm stops after a successful ordinary read and starts only once after a timeout', async () => {
  const values = new Map();
  let nextAlarm;
  const calls = [];
  const storage = {
    transaction: fn => fn(storage),
    get: key => values.get(key),
    put: (key, value) => values.set(key, value),
    delete: key => values.delete(key),
    setAlarm: time => { nextAlarm = time; }
  };
  const env = { OPENAI_API_KEY: 'synthetic' };
  const context = vm.createContext({
    BaseApplicationsStore: class { ctx = { storage }; env = env; },
    canUseSbktsScan: async () => true,
    runSbktsScan: async (...args) => { calls.push(args); }
  });
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const start = source.indexOf('class ApplicationsStore extends');
  const Store = vm.runInContext('(' + source.slice(start, source.indexOf('\n}', start) + 2) + ')', context);
  const store = new Store();
  const job = { userId: 123, sourceId: 456, promptId: 789, media: { mimeType: 'application/pdf' }, declarationState: { mode: 'declaration' } };
  const started = Date.now();
  assert.equal(await store.armSbktsFallback(job), true);
  assert.ok(nextAlarm >= started + 15000);
  assert.equal(await store.settleSbktsFallback(), true);
  await store.alarm();
  assert.equal(calls.length, 0);
  assert.equal(await store.armSbktsFallback(job), true);
  await store.alarm();
  assert.equal(await store.settleSbktsFallback(), false);
  assert.equal(await store.armSbktsFallback(job), false);
  await store.alarm();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].message_id, job.sourceId);
  assert.equal(calls[0][4], job.declarationState);
});
