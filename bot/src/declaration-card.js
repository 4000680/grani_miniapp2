const escape = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function renderButton(button) {
  const label = escape(button.text);
  if (button.callback_data) return `<tg-button type="callback_data" data="${escape(button.callback_data)}">${label}</tg-button>`;
  if (button.copy_text) return `<tg-button type="copy_text" text="${escape(button.copy_text.text)}">${label}</tg-button>`;
  if (button.url) return `<tg-button type="url" url="${escape(button.url)}">${label}</tg-button>`;
  if (button.web_app) return `<tg-button type="web_app" url="${escape(button.web_app.url)}">${label}</tg-button>`;
  throw new Error('Unsupported declaration card button');
}

export function declarationCardPayload({ text, progress, details, detailsTitle = 'Подробности', reply_markup }) {
  const paragraphs = value => String(value).trim().split(/\n\s*\n/)
    .map(paragraph => '<p>' + paragraph.replaceAll('\n', '<br>') + '</p>').join('');
  const buttons = (reply_markup?.inline_keyboard || []).filter(row => row.length)
    .map(row => '<tg-button-row>' + row.map(renderButton).join('') + '</tg-button-row>').join('');
  return {
    rich_message: {
      html: paragraphs(text) + (progress?.length ? paragraphs(progress.map(escape).join('\n')) : '') + (details
        ? '<details><summary>' + escape(detailsTitle) + '</summary>' + paragraphs(details) + '</details>' : '') + buttons
    },
    reply_markup: { inline_keyboard: [] }
  };
}

export async function editDeclarationCard(env, send, chatId, messageId, payload, { requireChange = false } = {}) {
  try {
    return await send(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, ...declarationCardPayload(payload)
    });
  } catch (error) {
    if (requireChange || !/message is not modified/i.test(error.message)) throw error;
  }
}
