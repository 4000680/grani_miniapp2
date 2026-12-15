const root = 'https://grani-miniapp2.4000680.workers.dev/task';
const plain = value => String(value || '').replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|amp|quot);/g,
  code => ({'&lt;':'<','&gt;':'>','&amp;':'&','&quot;':'"'}[code])).trim();

export function taskStep(payload, at = Date.now()) {
  const text = plain(payload.text).replace(/^🧾 Расчёт по декларации\s*/, '');
  const done = payload.completed || payload.detailsTitle?.startsWith('Подробности · ставки');
  const title = done ? 'Расчёт готов' : text.split('\n')[0].slice(0, 90);
  const mode = done ? 'done' : /ошибк|не удалось|🔴|❌/i.test(title) ? 'error'
    : /⏳|🔎 Распознаю|^(Читаю|Распознаю|Обрабатываю|Проверяю|Загружаю|Ищу|Сверяю|Рассчитываю)/i.test(title) ? 'active' : 'wait';
  return {at, title, mode, ...(payload.documentTask ? {documentTask:true} : {}), body: [text, ...(payload.progress || []), plain(payload.details)].filter(Boolean).join('\n\n').slice(0, 3600)};
}

export function appendStep(list, step) {
  const last = list.at(-1);
  if (last?.title === step.title && last.body === step.body) return list;
  return [...list.slice(-29), step];
}

export async function withTask(env, chat, id, payload) {
  if (!env.APPLICATIONS || !id || String(chat) !== String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID)) return payload;
  try {
    const step = taskStep(payload);
    await env.APPLICATIONS.getByName(String(chat)).recordTaskStep(id, step);
    const label = payload.documentTask ? '📊 Ход расчёта' : step.mode === 'active' ? step.title : step.mode === 'done' ? 'Открыть итог и этапы' : 'Ход расчёта';
    const button = { text: label, web_app: { url: root + '/' + id } };
    return {...payload, reply_markup:{inline_keyboard:[[button], ...(payload.reply_markup?.inline_keyboard || [])]}};
  } catch {
    return payload;
  }
}
