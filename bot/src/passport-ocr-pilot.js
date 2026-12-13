import { getWorkAccess } from './work-access.js';

const maxBytes = 8 * 1024 * 1024;
const prompt = 'Ответьте на это сообщение одним фото паспорта или PDF до 8 МБ. Для следующего снимка нажмите «Следующий тест».';
const actions = { inline_keyboard: [
  [{ text: '🔎 Следующий тест', callback_data: 'passport-ocr:open' }],
  [{ text: '‹ Назад', callback_data: 'menu:work' }, { text: '🏠 Главное меню', callback_data: 'menu' }]
] };

export async function canTestPassportOcr(env, userId) {
  if (!env.APPLICATIONS || !env.CONTRACT_SERVICE_URL || !env.CONTRACT_SERVICE_TOKEN) return false;
  const admin = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  return (await getWorkAccess(env, userId)) ?? Boolean(admin && String(userId) === admin);
}

function isPrivateOwner(from, chat) {
  return chat?.type === 'private' && String(chat.id) === String(from?.id);
}

function storeFor(env, userId) {
  return env.APPLICATIONS.getByName(`passport-ocr-pilot:${userId}`);
}

export async function handlePassportOcrCallback(env, query, send) {
  if (query.data !== 'passport-ocr:open') return false;
  if (!isPrivateOwner(query.from, query.message?.chat) || !await canTestPassportOcr(env, query.from.id)) return true;
  const chatId = query.from.id;
  const sent = await send(env, 'sendMessage', {
    chat_id: chatId, text: prompt, reply_markup: { force_reply: true, input_field_placeholder: 'Прикрепите снимок паспорта' }
  });
  await storeFor(env, chatId).saveContractDraft({ id: String(sent.message_id), stage: 'waiting' });
  return true;
}

export async function closePassportOcrTest(env, userId) {
  if (await canTestPassportOcr(env, userId)) await storeFor(env, userId).clearContractDraft();
}

export async function handlePassportOcrMessage(env, message, send) {
  if (!isPrivateOwner(message.from, message.chat)) return false;
  const parent = message.reply_to_message;
  if (parent?.text !== prompt || !parent.from?.is_bot ||
      String(parent.from.id) !== String(env.BOT_TOKEN || '').split(':')[0]) return false;

  if (!await canTestPassportOcr(env, message.from.id)) return true;
  const chatId = message.chat.id;
  const store = storeFor(env, chatId);
  const id = String(parent.message_id);
  const tell = text => send(env, 'sendMessage', { chat_id: chatId, text, reply_markup: actions });
  const source = message.document || message.photo?.at(-1);
  if (!source || source.file_size > maxBytes) {
    await tell('Пришлите фото или PDF до 8 МБ.');
    return true;
  }
  if (!await store.claimContractDraft(id, 'waiting', 'reading')) return true;
  let result;
  try {
    const file = await send(env, 'getFile', { file_id: source.file_id }, { signal: AbortSignal.timeout(6000) });
    if (!file.file_path || file.file_size > maxBytes) throw new Error('Telegram file unavailable');
    const remote = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, {
      redirect: 'manual', signal: AbortSignal.timeout(9000)
    });
    if (!remote.ok || Number(remote.headers.get('content-length')) > maxBytes) throw new Error('Telegram download failed');
    const bytes = await remote.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new Error('Invalid size');
    const url = new URL('/ocr-paddle', env.CONTRACT_SERVICE_URL);
    if (url.protocol !== 'https:') throw new Error('HTTPS required');
    const response = await fetch(url, {
      method: 'POST', body: bytes, redirect: 'manual', signal: AbortSignal.timeout(35000),
      headers: { authorization: `Bearer ${env.CONTRACT_SERVICE_TOKEN}`, 'content-type': 'application/octet-stream' }
    });
    if (!response.ok) {
      result = ({404: 'Тестовый OCR ещё не установлен на VPS.', 422: 'VPS не смог открыть файл. Попробуйте JPG, PNG или PDF.', 429: 'VPS занят другим тестом. Попробуйте ещё раз.'})[response.status]
        || `Тестовый OCR вернул ошибку HTTP ${response.status}.`;
    } else {
      const fields = await response.json();
      const names = { series: 'Серия', number: 'Номер', issued: 'Дата выдачи', issuer: 'Кем выдан' };
      result = ['Тест PaddleOCR', ...Object.entries(names).map(([key, name]) =>
        `${name}: ${typeof fields[key] === 'string' && fields[key] ? fields[key].slice(0, 350) : 'не распознано'}`
      )].join('\n');
    }
  } catch {
    result = 'Не удалось обработать файл в тестовом OCR. Запустите следующий тест.';
  }
  if (await store.claimContractDraft(id, 'reading', 'done')) await tell(result);
  return true;
}
