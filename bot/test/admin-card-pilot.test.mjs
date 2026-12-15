import test from 'node:test';
import { declarationCardPayload } from '../src/declaration-card.js';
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
    assert.doesNotMatch(html, /<details>/);
    assert.match(html, /🛞.*☎️.*❤️/);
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

test('document details collapse while identity, copy and actions stay visible after markup edits', async () => {
  const h = harness();
  const text = '✅ <b>СБКТС распознан</b>\n\nА &amp; Б / VIN\n\nПодпись проверена\n\nМощность\n\nПени';
  const rows = [[{ text: '⧉', copy_text: { text: 'А & Б / VIN' } }],
    [{ text: 'Меню', callback_data: 'calc:result:menu' }]];
  await h.send('editMessageText', { chat_id: 1, message_id: 8, text, parse_mode: 'HTML', reply_markup: {inline_keyboard:rows} });
  await h.send('editMessageReplyMarkup', { chat_id: 1, message_id: 8, reply_markup: {inline_keyboard:rows} });
  for (const call of h.calls) {
    const html = call.data.rich_message.html;
    assert.ok(html.startsWith('<p>✅ <b>СБКТС распознан</b></p><p>А &amp; Б / VIN <tg-button type="copy_text" text="А &amp; Б / VIN">⧉</tg-button></p>'));
    const quoteStart = html.indexOf('<blockquote expandable>');
    const quoteEnd = html.indexOf('</blockquote>');
    assert.ok(quoteStart > 0 && quoteEnd > quoteStart);
    assert.match(html.slice(quoteStart, quoteEnd), /Подпись.*Мощность.*Пени/);
    assert.equal(html.slice(quoteStart, quoteEnd), '<blockquote expandable><p>Подпись проверена<br>Мощность<br>Пени</p>');
    assert.doesNotMatch(html.slice(quoteStart, quoteEnd), /tg-button|VIN/);
    assert.match(html.slice(quoteEnd), /data="calc:result:menu"/);
    assert.doesNotMatch(html, /<details>/);
  }
});

test('document preview shows car and every actual tariff with age, retaining original breakdown', async () => {
  for (const [title, rates, expected] of [
    ['СБКТС распознан', '<b>до 3 лет</b>\n<b>Утилизационный сбор: 3 400 ₽</b>\nКоммерческая ставка: 800 800 ₽\n<b>старше 3 лет</b>\n<b>Утилизационный сбор: 5 200 ₽</b>\nКоммерческая ставка: 1 200 000 ₽',
      ['Льготный (до 3 лет): 3 400 ₽', 'Коммерческий (до 3 лет): 800 800 ₽', 'Льготный (старше 3 лет): 5 200 ₽', 'Коммерческий (старше 3 лет): 1 200 000 ₽']],
    ['Выписка ЭПТС распознана', '<b>до 3 лет</b>\n<b>Утилизационный сбор: 800 800 ₽</b>\n<i>Льготная ставка для личного пользования не применяется.</i>',
      ['Коммерческий (до 3 лет): 800 800 ₽']],
    ['СБКТС распознан', '<b>старше 3 лет</b>\n<b>Коммерческий утилизационный сбор: 950 000 ₽</b>\nСтавка: грузовой автомобиль;',
      ['Коммерческий (старше 3 лет): 950 000 ₽']]
  ]) {
    const h = harness();
    const text = '✅ <b>' + title + '</b>\n\nТестов / VIN\n\nПодпись проверена\n<b>Автомобиль:</b> TEST &amp; CO X1\n<b>Год выпуска:</b> 2026\n\n' + rates + '\n\nПени сегодня: 100 ₽';
    const reply_markup = {inline_keyboard: [[{text:'⧉', copy_text:{text:'Тестов / VIN'}}], [{text:'Ход расчёта', web_app:{url:'https://example.org/task/1'}}]]};
    await h.send('sendMessage', {chat_id:1, text, parse_mode:'HTML', reply_markup});
    await h.send('editMessageReplyMarkup', {chat_id:1, message_id:10, reply_markup});
    for (const call of h.calls) {
      const html = call.data.rich_message.html;
      const [preview, rest] = html.split('<blockquote expandable>');
      assert.match(preview, /TEST &amp; CO X1/);
      const visible = preview.replace(/<[^>]+>/g, '');
      for (const value of expected) assert.ok(visible.includes(value), value);
      assert.equal((visible.match(/(?:Льготный|Коммерческий) \(/g) || []).length, expected.length);
      assert.ok(rest.startsWith('<p>Подпись проверена'));
      assert.match(rest, /Пени сегодня: 100 ₽<\/p><\/blockquote>.*Ход расчёта/);
    }
  }
});

test('declaration final and next-year breakdown use a single expandable quote', () => {
  for (const details of ['<b>VIN:</b> TESTVIN\n\n<b>Автомобиль:</b> TEST X1\nГод выпуска: 2026\n\nДоплата: 100 ₽', 'до 3 лет\n\nКоммерческий: 800 800 ₽']) {
    const {rich_message:{html}} = declarationCardPayload({
      text:'✅ Итог', foldBreakdown:true, detailsTitle:'Подробности · ставки', details,
      reply_markup:{inline_keyboard:[[{text:'Новый расчёт', callback_data:'declaration:new'}]]}
    });
    const [preview, rest] = html.split('<blockquote expandable>');
    assert.ok(rest, 'breakdown must be an expandable quote');
    if (details.includes('TESTVIN')) {
      assert.match(preview, /TESTVIN.*TEST X1/);
      assert.match(rest, /Год выпуска: 2026<br>Доплата: 100 ₽/);
    }
    const [quote, after] = rest.split('</blockquote>');
    assert.equal((quote.match(/<p>/g) || []).length, 1);
    assert.ok(quote.startsWith('<p><b>Подробности · ставки</b><br>'));
    assert.match(after, /data="declaration:new"/);
    assert.doesNotMatch(html, /<details>/);
  }
});
