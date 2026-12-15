import { declarationCardPayload } from './declaration-card.js';
import { isPermanentResultText } from './message-policy.js';

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = text => text.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp|quot);/g, value =>
  ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"' })[value]);

export async function sendAdminPilotCard(env, send, method, data, options, store) {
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
      { ...rest, ...declarationCardPayload(payload) }, options);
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
