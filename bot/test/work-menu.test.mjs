import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { canUseBlueInk, setBlueInkAccess } from '../src/blue-ink-access.js';
import { hasContractAccess } from '../src/contract-access.js';
import { canFillContract } from '../src/contract-flow.js';
import { canTestPassportOcr, handlePassportOcrCallback } from '../src/passport-ocr-pilot.js';
import { getWorkAccess, setWorkAccess } from '../src/work-access.js';

const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
function extract(name) {
  const match = new RegExp(`(?:async )?function ${name}\\(`).exec(source);
  return source.slice(match.index, source.indexOf('\n}', match.index) + 2);
}

test('Работа preserves legacy permissions and grants and revokes all tools through the admin card', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const env = {
    ADMIN_ID: '100', GEMINI_API_KEY: 'test', CONTRACT_SERVICE_URL: 'https://contracts.example',
    CONTRACT_SERVICE_TOKEN: 'test', APPLICATIONS: {},
    ANALYTICS_DB: { prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bind = values => ({
        bind: (...args) => bind(args),
        async first() { return statement.get(...values); },
        async run() { return statement.run(...values); }
      });
      return bind([]);
    } }
  };
  const messages = [];
  const send = async (_env, method, data) => messages.push({ method, data });
  const context = vm.createContext({
    canUseBlueInk, hasContractAccess, canFillContract, canTestPassportOcr, getWorkAccess, setWorkAccess,
    telegram: send, closePassportOcrTest: async () => {},
    reportBotIncident: async () => {}, canUseSbktsScan: async () => false, canCheckSignature: async () => false, canCheckFts: async () => false,
    getAnalyticsUser: async (_db, id) => ({ user_id: id }), escapeHtml: String
  });
  vm.runInContext(['menuKeyboard', 'personalMenuKeyboard', 'workToolRows', 'showWorkMenu',
    'showAnalyticsUser', 'handleAnalyticsCallback'].map(extract).join('\n'), context);
  const query = (id, data, type = 'private') => ({
    data, from: { id }, message: { chat: { id, type }, message_id: 7 }
  });
  const buttons = markup => Array.from(markup.inline_keyboard.flat(), button => button.callback_data);
  const top = async id => buttons(await context.personalMenuKeyboard(env, id));
  const last = () => buttons(messages.at(-1).data.reply_markup);
  const open = 'analytics:work:200:on';
  const close = 'analytics:work:200:off';

  assert.ok(!(await top(200)).includes('menu:work'));
  await context.showWorkMenu(env, query(200, 'menu:work'));
  assert.equal(messages.length, 0);
  await setBlueInkAccess(env, 100, 200, true);
  assert.ok((await top(200)).includes('menu:work'));
  assert.ok(!(await top(200)).includes('blueink:start'));
  await context.showWorkMenu(env, query(200, 'menu:work'));
  assert.deepEqual(last(), ['blueink:start', 'menu', 'menu']);
  await context.showAnalyticsUser(env, query(100, '').message, '200');
  assert.ok(last().includes(open) && last().includes(close));
  await context.handleAnalyticsCallback(env, query(200, open));
  await context.handleAnalyticsCallback(env, query(100, open, 'group'));
  assert.equal(await getWorkAccess(env, 200), undefined);

  await context.handleAnalyticsCallback(env, query(100, open));
  assert.ok(last().includes(close));
  assert.ok(!last().includes(open));
  await context.showWorkMenu(env, query(200, 'menu:work'));
  assert.deepEqual(last(), ['blueink:start', 'contract:open', 'passport-ocr:open', 'menu', 'menu']);
  assert.ok(await canFillContract(env, 200));
  assert.ok(await canTestPassportOcr(env, 200));
  const displayed = messages.length;
  await context.showWorkMenu(env, query(200, 'menu:work', 'group'));
  assert.equal(messages.length, displayed);

  await context.handleAnalyticsCallback(env, query(100, close));
  assert.ok(last().includes(open));
  assert.ok(!(await top(200)).includes('menu:work'));
  assert.equal(await canUseBlueInk(env, 200), false);
  assert.equal(await canFillContract(env, 200), false);
  assert.equal(await canTestPassportOcr(env, 200), false);
  const revoked = messages.length;
  await context.showWorkMenu(env, query(200, 'menu:work'));
  await handlePassportOcrCallback(env, query(200, 'passport-ocr:open'), send);
  assert.equal(messages.length, revoked);
});
