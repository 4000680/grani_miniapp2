import test from 'node:test';
import assert from 'node:assert/strict';
import { sendAdminPilotCard, restoreAdminPilotCallback } from '../src/admin-card-pilot.js';

function harness() {
  const cards = new Map(), calls = [];
  const store = {
    getAdminPilotCard: async id => cards.get(id),
    saveAdminPilotCard: async (id, value) => cards.set(id, value)
  };
  const send = async (_env, method, data) => {
    calls.push({ method, data });
    return { message_id: data.message_id || 10 };
  };
  return { calls, store, send: (method, data) => sendAdminPilotCard({}, send, method, data, {}, store) };
}

test('admin results keep details in an expandable quote and preserve callback text and actions', async () => {
  const h = harness();
  const reply_markup = { inline_keyboard: [[{ text: 'Назад', callback_data: 'calc:menu' }]] };
  await h.send('sendMessage', { chat_id: 1, text: '<b>✅ Расчёт утильсбора</b>\n\nСумма: 200 ₽', parse_mode: 'HTML', reply_markup });
  assert.equal(h.calls[0].method, 'sendRichMessage');
  assert.match(h.calls[0].data.rich_message.html, /<blockquote expandable>.*Сумма: 200 ₽/);
  assert.match(h.calls[0].data.rich_message.html, /data="calc:menu"/);
  const query = { message: { message_id: 10 } };
  await restoreAdminPilotCallback(query, h.store);
  assert.equal(query.message.text, '✅ Расчёт утильсбора\n\nСумма: 200 ₽');
  assert.deepEqual(query.message.reply_markup, reply_markup);
  await h.send('editMessageReplyMarkup', { chat_id: 1, message_id: 10, reply_markup: { inline_keyboard: [] } });
  assert.equal(h.calls[1].method, 'editMessageText');
  assert.doesNotMatch(h.calls[1].data.rich_message.html, /data="calc:menu"/);
});

test('the native reply keyboard stays as a standard Telegram message', async () => {
  const h = harness();
  const data = { chat_id: 1, text: 'Быстрые кнопки', reply_markup: { keyboard: [[{ text: 'Работа' }]] } };
  await h.send('sendMessage', data);
  assert.deepEqual(h.calls, [{ method: 'sendMessage', data }]);
});
