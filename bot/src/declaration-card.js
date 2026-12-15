// Bot API rich messages let the client expand details without a callback.
export function declarationCardPayload({ text, details, detailsTitle = 'Подробности', reply_markup }) {
  const paragraphs = value => String(value).trim().split(/\n\s*\n/)
    .map(paragraph => '<p>' + paragraph.replaceAll('\n', '<br>') + '</p>').join('');
  return {
    rich_message: {
      html: paragraphs(text) + (details
        ? '<details><summary>' + detailsTitle + '</summary>' + paragraphs(details) + '</details>' : '')
    },
    reply_markup: reply_markup || { inline_keyboard: [] }
  };
}

export async function editDeclarationCard(env, send, chatId, messageId, payload) {
  try {
    return await send(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, ...declarationCardPayload(payload)
    });
  } catch (error) {
    if (!/message is not modified/i.test(error.message)) throw error;
  }
}
