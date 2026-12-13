import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTestPassportOcr, handlePassportOcrCallback, handlePassportOcrMessage } from '../src/passport-ocr-pilot.js';

test('pilot defaults to the admin and sends documents solely to the VPS', async t => {
  const admin = { id: 21 };
  const chat = { id: 21, type: 'private' };
  const requests = [];
  let draft;
  const store = {
    saveContractDraft: async value => { draft = value; },
    claimContractDraft: async (id, from, to) => {
      if (draft?.id !== id || draft.stage !== from) return false;
      draft.stage = to;
      return true;
    }
  };
  const env = {
    ADMIN_ID: '21', BOT_TOKEN: '42:synthetic', CONTRACT_SERVICE_URL: 'https://contracts.example',
    CONTRACT_SERVICE_TOKEN: 'synthetic', APPLICATIONS: { getByName: name => {
      assert.equal(name, 'passport-ocr-pilot:21');
      return store;
    } }
  };
  const sent = [];
  const send = async (_env, method, body) => {
    if (method === 'getFile') return { file_path: 'sample' };
    sent.push(body);
    return { message_id: 7 };
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    requests.push(String(input));
    if (requests.length === 1) return new Response('synthetic image');
    assert.equal(options.headers.authorization, 'Bearer synthetic');
    assert.equal(new TextDecoder().decode(options.body), 'synthetic image');
    return Response.json({ series: '0012', number: '003456', issued: '', issuer: 'Тестовый отдел' });
  });

  assert.equal(await canTestPassportOcr(env, 99), false);
  assert.equal(await canTestPassportOcr(env, 21), true);
  await handlePassportOcrCallback(env, { data: 'passport-ocr:open', from: { id: 99 }, message: { chat: { id: 99, type: 'private' } } }, send);
  assert.equal(sent.length, 0);
  await handlePassportOcrCallback(env, { data: 'passport-ocr:open', from: admin, message: { chat } }, send);
  assert.ok(sent[0].reply_markup.force_reply);
  const message = { from: admin, chat, photo: [{ file_id: 'photo' }], reply_to_message: {
    from: { id: 42, is_bot: true }, message_id: 7, text: sent[0].text
  } };
  assert.equal(await handlePassportOcrMessage(env, { ...message, reply_to_message: undefined }, send), false);
  assert.equal(await handlePassportOcrMessage(env, message, send), true);
  assert.equal(await handlePassportOcrMessage(env, message, send), true);
  assert.deepEqual(requests, ['https://api.telegram.org/file/bot42:synthetic/sample', 'https://contracts.example/ocr-paddle']);
  assert.match(sent[1].text, /Серия: 0012/);
  assert.match(sent[1].text, /Дата выдачи: не распознано/);
});
