import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { sbktsScanMedia, recognizeSbktsScan, vehicleFromSbktsScan } from '../src/sbkts-scan.js';
import { offerContractFromSbkts } from '../src/contract-flow.js';
import { calculateUtil } from '../src/document-processing.js';

const sample = { isSbkts: true, category: 'M1', year: 2025, brand: 'TEST', model: 'CAR',
  vin: 'X7TEST00000000001', surname: 'Тестов', maxMass: 2100, ccm: 1998, combustionKw: 120,
  electric30MinKw: [], hybridType: 'combustion', issueDate: '11.12.2026' };

test('an OCR result is validated and calculated by the normal calculator', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'application/pdf');
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(sample) }] } }] });
  });
  const result = await recognizeSbktsScan('mock', new Uint8Array([37,80,68,70]), 'application/pdf');
  assert.equal(result.totalKw, 120);
  assert.equal(result.ccm, 1998);
  assert.ok(calculateUtil(result, new Date('2026-12-11'))[0].commercial > 0);
  assert.throws(() => vehicleFromSbktsScan({ ...sample, isSbkts: false }), /СБКТС/);
  const conflict = vehicleFromSbktsScan({ ...sample, hybridType: 'ev', electric30MinKw: [50] });
  assert.throws(() => calculateUtil(conflict), { code: 'HYBRID_TYPE_NOT_DETECTED' });
  assert.equal(sbktsScanMedia({ photo: [{ file_id: 'photo' }] }).mimeType, 'image/jpeg');
  assert.equal(sbktsScanMedia({ document: { file_id: 'archive', mime_type: 'application/zip' } }), null);
});

test('a scan offers the contract only with access and consumes each scan offer once', async () => {
  let allowed = false;
  let offer = { sourceId: 31, media: { mimeType: 'image/png' } };
  let requests = 0;
  const shownButtons = [];
  const savedDrafts = [];
  let contractAllowed = true;
  const env = {
    GEMINI_API_KEY: 'mock',
    CONTRACT_SERVICE_URL: 'https://example.test',
    CONTRACT_SERVICE_TOKEN: 'synthetic',
    APPLICATIONS: { getByName: () => ({ saveContractDraft: async draft => savedDrafts.push(draft) }) },
    ANALYTICS_DB: { prepare: () => ({
      run: async () => {},
      bind: () => ({ first: async () => ({ enabled: Number(contractAllowed) }) })
    }) }
  };
  const context = vm.createContext({
    canUseSbktsScan: async () => allowed,
    applicationsStub: () => ({ async claimSbktsScanOffer() { const previous = offer; offer = null; return previous; } }),
    telegram: async () => {},
    getCustomsState: async () => null,
    createDocumentTask: () => ({ run: (_stage, action) => action() }),
    downloadTelegramDocument: async () => new Uint8Array([1]),
    recognizeSbktsScan: async () => { requests++; return { issueDate: null }; },
    calculateUtil: () => ['result'],
    offerContractFromSbkts,
    finishDocumentCalculation: async (_env, message, _status, state) => {
      assert.equal(message.message_id, 31);
      shownButtons.push(state?.contractButton);
    }
  });
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleSbktsScan(');
  vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), context);
  const query = { from: { id: 11 }, message: { message_id: 40, chat: { id: 11, type: 'private' } } };
  await context.handleSbktsScan(env, query);
  assert.equal(requests, 0);
  allowed = true;
  await Promise.all([1, 2].map(() => context.handleSbktsScan(env, query)));
  assert.equal(requests, 1);
  assert.match(shownButtons[0]?.callback_data || '', /^contract:sbkts:[0-9a-f-]{36}$/);
  assert.deepEqual(savedDrafts.map(draft => draft.fields), [{}]);
  contractAllowed = false;
  offer = { sourceId: 31, media: { mimeType: 'image/png' } };
  await context.handleSbktsScan(env, query);
  assert.equal(requests, 2);
  assert.deepEqual(shownButtons.slice(1), [null]);
  assert.equal(savedDrafts.length, 1);
});

test('the scanned parallel hybrid uses both motors on the continuation page', () => {
  const vehicle = vehicleFromSbktsScan({ ...sample, year: 2026, ccm: 1498, maxMass: 2705,
    issueDate: '10.12.2026', combustionKw: 115, hybridType: 'parallel', electric30MinKw: [88, 32] });
  assert.equal(vehicle.totalKw, 235);
  assert.equal(vehicle.electric30MinKw, 120);
  assert.equal(vehicle.issueDate.toISOString().slice(0, 10), '2026-12-10');
  assert.equal(vehicle.signatureCheck, undefined);
});

test('Gemini text numbers, decimal commas and printed category are validated', () => {
  const vehicle = vehicleFromSbktsScan({ ...sample, category: 'М1', year: '2026', ccm: '1 498',
    combustionKw: '115', maxMass: '2 705', hybridType: 'parallel', electric30MinKw: ['88', '32,5'] });
  assert.equal(vehicle.totalKw, 235.5);
  assert.equal(vehicle.ccm, 1498);
  assert.equal(vehicle.maxMass, 2705);
});

test('Gemini HTTP errors have safe diagnostic codes without response contents', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'private value' }, { status: 400 }));
  await assert.rejects(recognizeSbktsScan('mock', new Uint8Array([37,80,68,70]), 'application/pdf'),
    error => error.code === 'SCAN_HTTP_400' && !error.message.includes('private value'));
});

test('Gemini requests use the Workers redirect mode and reject redirect responses', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 307, headers: { location: 'https://example.test/redirect' } });
  });
  await assert.rejects(recognizeSbktsScan('mock', new Uint8Array([37,80,68,70]), 'application/pdf'),
    { code: 'SCAN_HTTP_ERROR' });
  assert.equal(request.mock.callCount(), 1);
});
