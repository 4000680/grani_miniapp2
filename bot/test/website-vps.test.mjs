import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWebsiteApi } from '../src/website-vps.js';
import { calculateUtil } from '../src/document-processing.js';

test('VPS handles site PDF requests and keeps VIN quota across a restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'website-vps-'));
  let calls = 0;
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });

  async function start() {
    server = createWebsiteApi({
      databasePath: join(folder, 'fts.sqlite'),
      avcToken: 'test-token',
      lookup: async () => {
        calls++;
        return { found: false, records: [] };
      },
      readDocument: async bytes => {
        assert.equal(new TextDecoder().decode(bytes), '%PDF-test');
        const vehicle = {
          type: 'sbkts', brand: 'Toyota', model: 'RAV 4', category: 'M1',
          year: 2024, hybridType: 'combustion', totalKw: 110, ccm: 1998,
        };
        return { vehicle, util: calculateUtil(vehicle) };
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }

  let base = await start();
  const origin = { Origin: 'https://grani-br.ru' };
  const options = await fetch(base + '/api/website/util/options', { headers: origin });
  assert.equal(options.status, 200);
  assert.ok((await options.json()).rows.length > 0);

  const manual = await fetch(base + '/api/website/util/manual', {
    method: 'POST',
    headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      category: 'M1', hybridType: 'combustion', year: '2025', ccm: '2000', engineKw: '205.94',
    }),
  });
  assert.equal(manual.status, 200);
  const calculation = await manual.json();
  assert.equal(calculation.vehicle.totalKw, 205.94);
  assert.ok(calculation.results[0].fees[0].amount > 0);

  const upload = new FormData();
  upload.set('file', new File(['%PDF-test'], 'synthetic.pdf', { type: 'application/pdf' }));
  const pdf = await fetch(base + '/api/website/util/document', {
    method: 'POST', headers: origin, body: upload,
  });
  assert.equal(pdf.status, 200);
  assert.equal((await pdf.json()).vehicle.model, 'RAV 4');

  const vinCheck = (digit) => fetch(base + '/api/website/fts', {
    method: 'POST',
    headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ vin: 'WVWZZZ1JZXW00000' + digit, browserId: 'a'.repeat(32) }),
  });
  for (const digit of [1, 2, 3]) assert.equal((await vinCheck(digit)).status, 200);
  await new Promise(resolve => server.close(resolve));
  base = await start();

  assert.equal((await vinCheck(1)).status, 200);
  assert.equal((await vinCheck(4)).status, 429);
  assert.equal(calls, 3);
  assert.equal((await fetch(base + '/webhook')).status, 404);
});
