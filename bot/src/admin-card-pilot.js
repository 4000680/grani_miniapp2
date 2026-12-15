import { declarationCardPayload, renderButton } from './declaration-card.js';
import { isPermanentResultText } from './message-policy.js';

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = text => text.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp|quot);/g, value =>
  ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"' })[value]);

function brandedMenu(markup) {
  const buttons = markup.inline_keyboard.flat();
  const byId = new Map(buttons.map(b => [b.web_app ? 'app' : b.callback_data, b]));
  const required = ['app', 'menu:util', 'menu:declaration', 'customs:start', 'menu:services', 'info:contact', 'info:donate'];
  const work = byId.has('menu:work');
  if (buttons.length !== required.length + Number(work) || !required.every(id => byId.has(id))) return null;

  const button = (id, text) => renderButton({ ...byId.get(id), text }, null, id === 'menu:util');
  const row = (...items) => '<tg-button-row>' + items.join('') + '</tg-button-row>';
  const html = [
    '<p><b>🟢 ГРАНИ</b><br>Таможенное оформление автомобилей</p>',
    '<p><b>Для расчёта</b> отправьте СБКТС или выписку ЭПТС в PDF.<br><b>Для поиска по СЭП</b> напишите марку, модель и год выпуска.</p>',
    row(button('menu:util', '🛞 Рассчитать утильсбор')),
    row(button('menu:declaration', '🧾 По декларации'), button('customs:start', '🚗 Таможня')),
    row(button('menu:services', '📂 Документы'), work ? button('menu:work', '💼 Работа') : ''),
    row(button('app', '📲 Открыть приложение')),
    row(button('info:contact', '☎️ Поддержка'), button('info:donate', '❤️ Донат'))
  ].join('');
  return { rich_message: { html }, reply_markup: { inline_keyboard: [] } };
}

function documentPreview(lines) {
  const carIndex = lines.findIndex(line => plain(line).startsWith('Автомобиль:'));
  const preview = carIndex >= 0 ? [lines.splice(carIndex, 1)[0]] : [];
  let age = '';
  for (let i = 0; i < lines.length; i++) {
    const line = plain(lines[i]).trim();
    if (/^(до 3 лет|старше 3 лет)$/.test(line)) age = line;
    const match = /^(Утилизационный сбор|Коммерческий утилизационный сбор):\s*([\d\s,.]+₽)$/.exec(line);
    if (!match || !age) continue;
    const commercial = /^Коммерческая ставка:\s*([\d\s,.]+₽)$/.exec(plain(lines[i + 1] || '').trim());
    if (match[1] === 'Утилизационный сбор' && commercial) {
      preview.push(`<b>Льготный (${age}):</b> ${escape(match[2])}`);
      preview.push(`<b>Коммерческий (${age}):</b> ${escape(commercial[1])}`);
    } else {
      preview.push(`<b>Коммерческий (${age}):</b> ${escape(match[2])}`);
    }
  }
  return preview.length ? '<p>' + preview.join('<br>') + '</p>' : '';
}

function documentCard(html, markup) {
  const [title, ...lines] = html.split('\n');
  if (!/^✅ (СБКТС распознан|Выписка ЭПТС распознана)/.test(plain(title))) return null;
  const buttons = markup.inline_keyboard;
  const copy = buttons.flat().find(b => b.copy_text && b.text === '⧉');
  const identityIndex = copy ? lines.findIndex(line => plain(line) === copy.copy_text.text) : -1;
  const identity = identityIndex >= 0 ? '<p>' + lines.splice(identityIndex, 1)[0] + ' ' + renderButton(copy) + '</p>' : '';
  const preview = documentPreview(lines);
  // Telegram iOS can render later paragraphs outside a collapsed rich quote.
  // Keep the entire calculation in one paragraph, with line breaks only.
  const body = lines.join('\n').trim().replace(/\n\s*\n/g, '\n').replaceAll('\n', '<br>');
  const actions = buttons.map(row => row.filter(b => identityIndex < 0 || b !== copy)).filter(row => row.length).map(row =>
    '<tg-button-row>' + row.map(b => renderButton(b)).join('') + '</tg-button-row>').join('');
  return { rich_message: { html: '<p>' + title + '</p>' + identity + preview +
      (body ? '<blockquote expandable><p>' + body + '</p></blockquote>' : '') + actions },
    reply_markup: { inline_keyboard: [] } };
}

export async function sendAdminPilotCard(env, send, method, data, options, store, mainMenu = false) {
  const previous = await store.getAdminPilotCard(data.message_id);
  const markupOnly = method === 'editMessageReplyMarkup';
  const text = markupOnly ? previous?.text : data.text;
  const markup = data.reply_markup ?? (previous && { inline_keyboard: [] });
  const parseMode = markupOnly ? previous?.parse_mode : data.parse_mode;
  if (!text || !Array.isArray(markup?.inline_keyboard) || data.entities ||
      (parseMode && parseMode !== 'HTML') || data.inline_message_id) return send(env, method, data, options);
  const html = parseMode === 'HTML' ? text : escape(text);
  const firstLineEnd = html.indexOf('\n');
  const fold = firstLineEnd > 0 && isPermanentResultText(plain(html));
  const payload = {
    text: fold ? html.slice(0, firstLineEnd) : html,
    details: fold ? html.slice(firstLineEnd + 1).trim() : undefined,
    detailsTitle: 'Подробности расчёта',
    reply_markup: markup
  };
  let result;
  try {
    const { text: _text, parse_mode: _mode, disable_web_page_preview: _preview, link_preview_options: _links, ...rest } = data;
    result = await send(env, method === 'sendMessage' ? 'sendRichMessage' : 'editMessageText',
      { ...rest, ...((mainMenu && brandedMenu(markup)) || (fold && documentCard(html, markup)) || declarationCardPayload(payload)) }, options);
  } catch (error) {
    if (error.telegramCode && error.telegramCode !== 400) throw error;
    if (/message is not modified/i.test(error.message)) throw error;
    result = await send(env, method, data, options);
    if (previous) await store.saveAdminPilotCard(data.message_id, null);
    return result;
  }
  const id = result?.message_id || data.message_id;
  const original = { text, parse_mode: parseMode, reply_markup: markup };
  if (id) await store.saveAdminPilotCard(id, original);
  return result && typeof result === 'object'
    ? { ...result, text: parseMode ? plain(text) : text, reply_markup: markup }
    : result;
}

export async function restoreAdminPilotCallback(query, store) {
  const message = query?.message;
  if (!message?.message_id) return;
  const original = await store.getAdminPilotCard(message.message_id);
  if (!original) return;
  message.text = original.parse_mode ? plain(original.text) : original.text;
  message.reply_markup = original.reply_markup;
}
