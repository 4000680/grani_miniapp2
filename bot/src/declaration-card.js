import { withTask } from './task-feed.js';
const escape = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function renderButton(button, primary, success = false) {
  const label = escape(button.text);
  if (button.callback_data) {
    const action = button.callback_data;
    let style = '';
    if (success) style = ' style="success"';
    else if (button === primary) style = ' style="primary"';
    else if (action.startsWith('declaration:back:') || action === 'declaration:result:year:back' || button.text.startsWith('← Назад')) style = ' style="link"';
    return `<tg-button type="callback_data" data="${escape(action)}"${style}>${label}</tg-button>`;
  }
  if (button.copy_text) return `<tg-button type="copy_text" text="${escape(button.copy_text.text)}">${label}</tg-button>`;
  if (button.url) return `<tg-button type="url" url="${escape(button.url)}">${label}</tg-button>`;
  if (button.web_app) return `<tg-button type="web_app" url="${escape(button.web_app.url)}">${label}</tg-button>`;
  throw new Error('Unsupported declaration card button');
}

// A multi-paragraph expandable quote can leave its expanded height on iOS.
function resultBlock(details, title, paragraphs) {
  const lines = details.trim().split('\n');
  const car = lines.findIndex(line => line.startsWith('<b>Автомобиль:</b>'));
  const preview = car >= 0 ? paragraphs(lines.splice(0, car + 1).join('\n')) : '';
  const body = lines.join('\n').trim().replace(/\n\s*\n/g, '\n').replaceAll('\n', '<br>');
  return preview + (body ? '<blockquote expandable><p><b>' + escape(title) + '</b><br>' +
    body + '</p></blockquote>' : '');
}

export function declarationCardPayload({ text, progress, foldBreakdown, details, detailsTitle = 'Подробности', reply_markup }, flat = false) {
  const paragraphs = value => String(value).trim().split(/\n\s*\n/)
    .map(paragraph => '<p>' + paragraph.replaceAll('\n', '<br>') + '</p>').join('');
  const rows = reply_markup?.inline_keyboard || [];
  const all = rows.flat();
  const confirm = all.find(b => b.callback_data === 'declaration:fts:confirm');
  const primary = all.find(b => /^fts:(check|retry):/.test(b.callback_data)) || confirm;
  const render = items => items.filter(row => row.length).map(row =>
    '<tg-button-row>' + row.map(b => renderButton(b, primary)).join('') + '</tg-button-row>').join('');
  const app = all.find(b => b.web_app?.url.includes('/task/'));
  const compact = !flat && (app || confirm);
  const extra = b => compact && (b.copy_text || /договор/i.test(b.text) ||
    /^(calc:menu$|declaration:back:|declaration:result:menu$)/.test(b.callback_data) || b.text.startsWith('← Назад'));
  const controls = rows.map(row => row.filter(b => b !== primary && b !== app && !extra(b)));
  const more = render(rows.map(row => row.filter(extra)));
  const steps = progress?.length ? paragraphs(progress.map(escape).join('\n')) : '';
  const buttons = render(primary ? [[primary], ...controls] : controls) +
    (app && steps && !flat ? '<details><summary>Ход расчёта</summary>' + steps +
      render([[{...app, text:'Открыть все этапы'}]]) + '</details>' : app ? render([[app]]) : '') +
    (more ? '<details><summary>Ещё</summary>' + more + '</details>' : '');
  return {
    rich_message: {
      html: paragraphs(text) + (app && !flat ? '' : steps) + (foldBreakdown && details
        ? resultBlock(details, detailsTitle, paragraphs)
        : details ? '<blockquote expandable><p><b>' + escape(detailsTitle) + '</b></p>' + paragraphs(details) + '</blockquote>' : '') + buttons
    },
    reply_markup: { inline_keyboard: [] }
  };
}

export async function editDeclarationCard(env, send, chatId, messageId, payload, { requireChange = false } = {}) {
  const enhanced = await withTask(env, chatId, messageId, payload);
  try {
    return await send(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, ...declarationCardPayload(enhanced)
    });
  } catch (error) {
    if (enhanced !== payload && /BUTTON_TYPE_INVALID|BUTTON_URL_INVALID|can't parse|invalid rich/i.test(error.message)) {
      return send(env, 'editMessageText', {chat_id: chatId, message_id: messageId, ...declarationCardPayload(payload, true)});
    }
    if (requireChange || !/message is not modified/i.test(error.message)) throw error;
  }
}
