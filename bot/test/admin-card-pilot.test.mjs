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
  return { calls, store, send: (method, data, menu) => sendAdminPilotCard({}, send, method, data, {}, store, menu) };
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

test('private menu preserves permissions, callbacks, app URL and neutral secondary actions', async () => {
  for (const work of [true, false]) {
    const h = harness();
    const ids = ['menu:util', 'menu:declaration', 'customs:start', 'menu:services', 'info:contact', 'info:donate'];
    if (work) ids.push('menu:work');
    const rows = ids.map(callback_data => [{ text: 'Original', callback_data }]);
    rows.push([{ text: 'App', web_app: { url: 'https://example.org/?a=1&b=2' } }]);
    const data = { chat_id: 1, text: 'Menu', reply_markup: { inline_keyboard: rows } };
    await h.send('sendMessage', data, true);
    const html = h.calls[0].data.rich_message.html;
    assert.equal(html.match(/ style=/g).length, 1);
    assert.match(html, /data="menu:util" style="success"/);
    assert.equal(html.includes('Работа'), work);
    assert.match(html, /<details><summary>Дополнительно.*info:contact.*info:donate/);
    assert.match(html, /a=1&amp;b=2/);
    assert.deepEqual([...html.matchAll(/ data="([^"]+)"/g)].map(m => m[1]).sort(), ids.sort());
    assert.deepEqual((await h.store.getAdminPilotCard(10)).reply_markup, data.reply_markup);
    await h.send('sendMessage', data, false);
    assert.doesNotMatch(h.calls[1].data.rich_message.html, /ГРАНИ/);
    rows.push([{ text: 'Extra', callback_data: 'extra' }]);
    await h.send('sendMessage', data, true);
    assert.match(h.calls[2].data.rich_message.html, /data="extra"/);
  }
});
