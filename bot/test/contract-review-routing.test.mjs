import assert from 'node:assert/strict';
import test from 'node:test';
import { handleContractMessage } from '../src/contract-flow.js';

test('PDFs sent during contract review continue to vehicle document processing', async () => {
  const draft = { id: 'test-draft', stage: 'review', template: 'log', fields: {} };
  const writes = [];
  const env = {
    ADMIN_ID: '123', CONTRACT_SERVICE_TOKEN: 'synthetic', CONTRACT_SERVICE_URL: 'https://contracts.example',
    ANALYTICS_DB: { prepare: () => ({ run: async () => {}, bind: () => ({ first: async () => null }) }) },
    APPLICATIONS: { getByName: () => ({
      getContractDraft: async () => draft,
      trackContractMessage: async () => { writes.push('tracked'); return true; }
    }) }
  };
  const message = { chat: { type: 'private', id: 123 }, from: { id: 123 }, message_id: 1 };
  const send = async () => { writes.push('sent'); return { message_id: 2 }; };
  for (const document of [
    { file_id: 'signed-sbkts', mime_type: 'application/pdf', file_size: 10_499_787 },
    { file_id: 'signed-sbkts', file_name: 'vehicle.PDF' }
  ]) {
    assert.equal(await handleContractMessage(env, { ...message, document }, send), false);
  }
  assert.deepEqual(writes, []);
  assert.equal(draft.stage, 'review');
});
