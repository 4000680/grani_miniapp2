import { withTask } from './task-feed.js';
import { taskPage } from './task-page.js';
import { getWorkAccess, setWorkAccess } from './work-access.js';
import { canUseSbktsScan, setSbktsScanAccess } from './sbkts-scan-access.js';
import { recognizeSbktsScan, sbktsScanMedia, SbktsScanError } from './sbkts-scan.js';
import { catalogAiQuery, findCatalogWithAi } from './catalog-ai.js';
import { hasContractAccess } from './contract-access.js';
import { canTestPassportOcr, closePassportOcrTest, handlePassportOcrCallback, handlePassportOcrMessage } from './passport-ocr-pilot.js';
import { canFillContract, closeContractDraft, handleContractCallback, handleContractMessage, offerContractFromApplicant, offerContractFromEpts, offerContractFromSbkts } from './contract-flow.js';
import { canUseBlueInk } from './blue-ink-access.js';
import { handleBlueInkCallback, handleBlueInkUpload } from './blue-ink.js';
import { reportBotIncident, monitorBotOperation, pollBotMonitoring, listBotIncidents, incidentText, vehicleFileContext } from './bot-monitoring.js';
import { createDocumentTask } from './document-task.js';
import { enqueuePdf, runPdfQueue, pdfQueueName, retryPdfRead } from './pdf-queue.js';
import { canCheckSignature, setSignatureAccess, filterSignatureState } from './signature-access.js';
import { canCheckFts, setFtsAccess } from './fts-access.js';
import { offerFtsCheck, handleFtsCallback } from './fts.js';
import { declarationCardPayload, editDeclarationCard } from './declaration-card.js';
import { sendAdminPilotCard, restoreAdminPilotCallback } from './admin-card-pilot.js';
import { handleWebsiteFts } from './fts-website.js';
import { handleWebsiteCalculator } from './website-calculator.js';
import { SERVICES, openService, handleServiceMessage, handleServiceCallback, clearServiceSession } from './service-requests.js';
import { PAYMENT_QR_PNG } from './payment-qr.js';
import { signatureStatusText } from './pdf-signature.js';
import {
  calculationPower,
  getCatalogCandidate,
  getCatalogVariants,
  listCatalogModifications,
  listCatalogBaseModels,
  listCatalogBrandModels,
  listCatalogNeighborYears,
  applyCatalogTemplateChoice,
  listCatalogSuggestions,
  loadCatalog,
  paginateCatalogModifications,
  paginateCatalogVariants,
  parseCatalogQuery,
  parseCatalogWeight,
  resolveCatalogBrand,
  selectCatalogBrandQuery,
  searchCatalog
} from './catalog-search.js';
import {
  addWorkingDays,
  calculatePeni,
  calculatePeniDailySummary,
  calculateUtil,
  DocumentProcessingError,
  parseFlexibleDate,
  processVehicleDocument,
  readPdf,
  todayUtc,
  vehicleDocumentType
} from './document-processing.js';
import {
  calculateCustomsProcessingFee,
  calculateElectricCustoms,
  calculatePassengerOver3,
  calculatePassengerUnder3,
  calculatePickup,
  convertCurrencyToRub,
  parseCbrCurrencyRate,
  parseCbrEuroRate,
  parseCurrencyAmount,
  parsePositiveNumber,
  selectPassengerPersonalUtil
} from './customs-calculation.js';
import { electricCustomsPowerDetails } from './electric-customs-flow.js';
import {
  DECLARATION_COUNTRIES,
  calculateDeclarationPayment, resolveDeclarationDuty, parseDeclarationDutyInput,
  internationalTractorBasis, internationalDeclarationPayment,
  findDeclarationPrice
} from './declaration-flow.js';
import { isPermanentResultText } from './message-policy.js';
import {
  trackUpdate,
  analyticsOverview,
  listAnalyticsUsers,
  getAnalyticsUser,
  getAnalyticsHistory,
  saveAdminSession,
  getAdminSession,
  clearAdminSession,
  createCampaign,
  listCampaigns,
  processCampaignBatch,
  recordCompletedCalculation,
  recordDocumentType,
  miniAppProfile
} from './analytics.js';
import { formatUtilYearReference } from './util-rate-reference.js';
import { categoryConfirmationReason, vehicleCategoryOptions, cargoCategoryForMass } from '../../shared/vehicle-category.js';
import { takeAdminSession, sendDirectMessage, receiveCrmReply, listCrmMessages, getCrmMessage } from './crm-messaging.js';
import { openSupport, handleSupportMessage, clearSupportSession, retrySupportNotifications, supportErrorKeyboard } from './support-flow.js';
import organizationsCatalog from './organizations-catalog.json' with { type: 'json' };
import organizationsGeo from './organizations-geo.json' with { type: 'json' };
import {
  ORGANIZATION_CATEGORIES,
  categoryOrganizations,
  organizationCard,
  paginateOrganizations,
  searchOrganizations,
  searchOrganizationsByName,
  rankOrganizationsByDistance
} from './organization-catalog.js';
import { ApplicationsStore as BaseApplicationsStore } from './applications-store.js';

export class ApplicationsStore extends BaseApplicationsStore {
  async enqueuePdfCalculation(job) {
    return enqueuePdf(this.ctx.storage, job, Date.now(), job.kind === 'private' ? async () => {
      const sent = await telegramRequest(this.env, 'sendMessage', {
        chat_id: job.message.chat.id,
        text: '⏳ PDF принят. Ожидает обработки в очереди.',
        reply_parameters: { message_id: job.message.message_id, allow_sending_without_reply: true }
      }, { signal: AbortSignal.timeout(3500) });
      return sent.message_id;
    } : undefined);
  }

  async armSbktsFallback(job) {
    return this.ctx.storage.transaction(async tx => {
      if (await tx.get('sbkts-fallback')) return false;
      await tx.put('sbkts-fallback', { job });
      await tx.setAlarm(Date.now() + (job.delayMs || 15000));
      return true;
    });
  }

  async settleSbktsFallback(runNow = false) {
    return this.ctx.storage.transaction(async tx => {
      const current = await tx.get('sbkts-fallback');
      if (!current?.job) return false;
      if (runNow) await tx.setAlarm(Date.now());
      else {
        await tx.put('sbkts-fallback', { done: true });
        await tx.setAlarm(Date.now() + 3600000);
      }
      return true;
    });
  }

  async alarm() {
    if (await this.ctx.storage.get('pdf-queue-shard')) {
      return runPdfQueue(this.ctx.storage, {
        process: (job, progress) => monitorBotOperation(this.env, {
          section: job.kind === 'private' ? 'document' : 'group_document',
          userId: job.message?.from?.id || job.query?.from?.id,
          stage: 'чтение PDF и расчёт', maxMs: 120000
        }, () => processQueuedPdf(this.env, job, progress)),
        interrupted: job => interruptedPdf(this.env, job)
      });
    }
    const state = await this.ctx.storage.transaction(async tx => {
      const current = await tx.get('sbkts-fallback');
      if (current?.job) {
        await tx.put('sbkts-fallback', { done: true });
        await tx.setAlarm(Date.now() + 3600000);
      } else if (current?.done) await tx.delete('sbkts-fallback');
      return current;
    });
    if (!state) return super.alarm();
    if (!state.job) return;
    const { userId, sourceId, promptId, media, declarationState } = state.job;
    const message = { chat: { id: userId, type: 'private' }, from: { id: userId }, message_id: sourceId };
    const card = { chat: message.chat, message_id: promptId };
    if (!this.env.OPENAI_API_KEY || !await canUseSbktsScan(this.env, userId)) {
      await telegram(this.env, 'editMessageText', {
        chat_id: userId, message_id: promptId, text: 'Не удалось прочитать PDF. Проверьте файл и попробуйте ещё раз.',
        reply_markup: documentErrorKeyboard()
      });
      return;
    }
    await runSbktsScan(this.env, message, card, { media }, declarationState, 90000);
  }
}

const { hybridTypeLabel } = globalThis.GraniVehiclePower;

const START_MENU_TEXT = [
  'Здравствуйте! Я — помощник компании «Брокер Грани» 🚗',
  '',
  'Мы создали этот бот, чтобы автоматизировать ежедневные задачи брокера и упростить оформление автомобилей по параллельному импорту.',
  '',
  '📟 Для расчёта утильсбора отправьте PDF-файл СБКТС или выписку ЭПТС.',
  '',
  '🎛️ Для поиска по шаблону СЭП напишите марку, модель и год выпуска.',
  '',
  'Также вы можете выбрать нужный раздел в меню ниже.',
  '',
  'Функционал бота постоянно пополняется 🎮'
].join('\n');

const MENU_TEXT = [
  '📟 Для расчёта утильсбора отправьте PDF-файл СБКТС или выписку ЭПТС.',
  '',
  '🎛️ Для поиска по шаблону СЭП напишите марку, модель и год выпуска.',
  '',
  'Также вы можете выбрать нужный раздел в меню ниже.',
  '',
  'Функционал бота постоянно пополняется 🎮'
].join('\n');

const DECLARATION_START_TEXT = [
  '🧾 <b>Расчёт утильсбора по декларации</b>',
  '',
  'Загрузите СБКТС или выписку ЭПТС.',
  'Либо напишите марку, модель и год выпуска автомобиля — я найду его в шаблоне СЭП.'
].join('\n');

const UTIL_START_TEXT = [
  '📟 Для расчёта утильсбора отправьте PDF-файл СБКТС или выписку ЭПТС.',
  '',
  '🎛️ Для поиска по шаблону СЭП напишите марку, модель и год выпуска.'
].join('\n');

const OVER3_CUSTOMS_FEE_BRACKETS = [
  { id: '450-1200', label: '450 тыс. – 1,2 млн ₽', fee: 4924 },
  { id: '1200-2700', label: '1,2 – 2,7 млн ₽', fee: 13541 },
  { id: '2700-4200', label: '2,7 – 4,2 млн ₽', fee: 18465 },
  { id: '4200-5500', label: '4,2 – 5,5 млн ₽', fee: 21344 },
  { id: '5500-10000', label: '5,5 – 10 млн ₽', fee: 49240 },
  { id: '10000-plus', label: 'Свыше 10 млн ₽', fee: 73860 }
];

const INFO = {
  pdf: {
    title: '📎 <b>Расчёт по документу</b>',
    text: 'Отправьте в этот чат PDF-файл СБКТС или выписку ЭПТС — можно просто переслать документ из другого чата. 🛞'
  },
  laboratories: {
    title: '🧪 <b>Список лабораторий</b>',
    text: 'Раздел готовится к добавлению.'
  },
  payment: {
    title: '💳 <b>Реквизиты для оплаты утильсбора</b>',
    text: [
      'Оплатить можно в мобильном приложении, отделении банка или через <a href="https://edata.customs.ru/FtsPersonalCabinetWeb/Mobile">личный кабинет ФТС</a> — с комиссией платёжного сервиса.',
      '',
      '<b>Важно указать ИНН заявителя — плательщика утилизационного сбора.</b> В случае ошибки деньги будет сложно вернуть.',
      '',
      'Выберите нужный вариант 👇'
    ].join('\n')
  },
  payment_details: {
    title: '💳 <b>Реквизиты</b>',
    text: env => env.FTS_PAYMENT_DETAILS || 'Реквизиты временно недоступны. Оплатить можно через личный кабинет ФТС.'
  },
  payment_qr: {
    title: '📷 <b>QR-код</b>',
    text: 'Укажите сумму и <b>ИНН заявителя — плательщика утилизационного сбора</b>. В случае ошибки деньги будет сложно вернуть.'
  },
  sbkts: {title: '🔎 <b>Скрин СБКТС</b>', text: SERVICES.sbkts.text},
  epts: {title: '📄 <b>Выгрузить ЭПТС</b>', text: SERVICES.epts.text},
  owner: {title: '👤 <b>Внести собственника в ЭПТС</b>', text: SERVICES.owner.text},
  contact: {
    title: '☎️ <b>Техподдержка</b>',
    text: 'Если у вас остались вопросы, напишите нам: @grani_broker'
  },
  donate: {
    title: '❤️ <b>Задонатить</b>',
    text: env => env.DONATE_CARD
      ? [
          'Спасибо, что хотите поддержать развитие сервиса!',
          '',
          'Номер карты:',
          `<code>${escapeHtml(env.DONATE_CARD)}</code>`,
          '',
          'Спасибо за поддержку ❤️'
        ].join('\n')
      : 'Номер карты временно недоступен. Пожалуйста, попробуйте позже.'
  }
};

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function menuKeyboard(env) {
  return {
    inline_keyboard: [
      [{ text: '📲 Открыть приложение', web_app: { url: env.MINI_APP_URL } }],
      [{ text: '🚗 Таможенное оформление', callback_data: 'customs:start' }],
      [{ text: '🛞 Рассчитать утильсбор', callback_data: 'menu:util' }],
      [{ text: '🧾 Утильсбор по декларации', callback_data: 'menu:declaration' }],
      [{ text: '🧰 Документы и услуги', callback_data: 'menu:services' }],
      [
        { text: '☎️ Техподдержка', callback_data: 'info:contact' },
        { text: '❤️ Задонатить', callback_data: 'info:donate' }
      ]
    ]
  };
}

async function workToolRows(env, userId) {
  const [signature, contracts, ocr] = await Promise.all([
    env.GEMINI_API_KEY && env.APPLICATIONS && canUseBlueInk(env, userId),
    canFillContract(env, userId),
    canTestPassportOcr(env, userId)
  ]);
  const rows = [];
  if (signature) rows.push([{ text: '✍️ Подпись', callback_data: 'blueink:start' }]);
  if (contracts) rows.push([{ text: '📝 Договор', callback_data: 'contract:open' }]);
  if (ocr) rows.push([{ text: '🔎 Тест OCR паспорта', callback_data: 'passport-ocr:open' }]);
  return rows;
}

async function personalMenuKeyboard(env, userId) {
  const keyboard = menuKeyboard(env);
  if ((await workToolRows(env, userId)).length) {
    keyboard.inline_keyboard.splice(-1, 0, [{ text: '💼 Работа', callback_data: 'menu:work' }]);
  }
  return keyboard;
}

async function showWorkMenu(env, query) {
  const { message, from } = query;
  if (message.chat.type !== 'private' || String(message.chat.id) !== String(from?.id)) return;
  const rows = await workToolRows(env, from.id);
  if (!rows.length) return;
  await closePassportOcrTest(env, from.id);
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id, message_id: message.message_id, text: '💼 Работа',
    reply_markup: { inline_keyboard: [...rows, [
      { text: '⬅️ Назад', callback_data: 'menu' }, { text: '🏠 Главное меню', callback_data: 'menu' }
    ]] }
  });
}

function servicesKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '💳 Реквизиты', callback_data: 'info:payment' }],
      [
        { text: '📄 Выгрузить ЭПТС', callback_data: 'info:epts' },
        { text: '🔎 Скрин СБКТС', callback_data: 'info:sbkts' }
      ],
      [{ text: '👤 Собственник ЭПТС', callback_data: 'info:owner' }],
      [{ text: '⬅️ Назад', callback_data: 'menu' }, { text: '🏠 Главное меню', callback_data: 'menu' }]
    ]
  };
}

function infoKeyboard(section, env) {
  const rows = [];
  if (section === 'payment') {
    rows.push([
      { text: '💳 Реквизиты', callback_data: 'info:payment_details' },
      { text: '📷 QR-код', callback_data: 'info:payment_qr' }
    ]);
  }
  if (section === 'payment_details') rows.push([{text:'📋 Скопировать реквизиты',callback_data:'info:payment_copy'}]);
  if (section === 'contact') {
    rows.push([{
      text: '☎️ Написать @grani_broker',
      url: env.CONTACT_URL || 'https://t.me/grani_broker'
    }]);
  }
  if (section === 'payment_details' || section === 'payment_qr') {
    rows.push([{ text: '⬅️ Назад', callback_data: 'info:payment' },
      { text: '🏠 Главное меню', callback_data: 'menu' }]);
  } else {
    rows.push([
      { text: '⬅️ Назад', callback_data: ['payment','epts','sbkts','owner'].includes(section) ? 'menu:services' : 'menu' },
      { text: '🏠 Главное меню', callback_data: 'menu' }
    ]);
  }
  return { inline_keyboard: rows };
}

async function telegram(env, method, data, { signal } = {}) {
  const chatId = data?.chat_id;
  if (['sendMessage', 'editMessageText', 'editMessageReplyMarkup'].includes(method) &&
      !data?.rich_message && declarationPilotAllowed(env, chatId, chatId)) {
    const store = applicationsStub(env, chatId);
    if (store && (await store.getAdminCardPilot() || (data.message_id && await store.getAdminPilotCard(data.message_id)))) {
      return sendAdminPilotCard(env, telegramRequest, method, data, { signal }, store, data.text === MENU_TEXT || data.text === START_MENU_TEXT);
    }
  }
  return telegramRequest(env, method, data, { signal });
}

async function telegramRequest(env, method, data, { signal } = {}) {
  if (!env.BOT_TOKEN) throw new Error('BOT_TOKEN is not configured');
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', signal: signal || (env.PDF_QUEUE_ACTIVE ? AbortSignal.timeout(10000) : undefined),
    headers: data instanceof FormData ? undefined : { 'content-type': 'application/json' },
    body: data instanceof FormData ? data : JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) {
    const error = new Error(`${method}: ${result.description || 'Telegram API error'}`);
    error.telegramCode = result.error_code;
    error.telegramParameters = result.parameters || null;
    throw error;
  }
  return result.result;
}

function formatMoney(value, precise = false) {
  return Number(value).toLocaleString('ru-RU', {
    minimumFractionDigits: precise ? 2 : 0,
    maximumFractionDigits: precise ? 2 : 0
  }) + ' ₽';
}

let cachedEuroRate = null;
let cachedEuroRateAt = 0;
let cachedCurrencyXml = null;
let cachedCurrencyXmlAt = 0;

const ELECTRIC_CUSTOMS_CURRENCIES = {
  RUB: { button: '🇷🇺 Рубли', name: 'российских рублях', code: 'RUB', symbol: '₽' },
  USD: { button: '🇺🇸 Доллары', name: 'долларах США', code: 'USD', symbol: '$' },
  EUR: { button: '🇪🇺 Евро', name: 'евро', code: 'EUR', symbol: '€' },
  CNY: { button: '🇨🇳 Юани', name: 'китайских юанях', code: 'CNY', symbol: '¥' },
  KRW: { button: '🇰🇷 Воны', name: 'корейских вонах', code: 'KRW', symbol: '₩' },
  AMD: { button: '🇦🇲 Драмы', name: 'армянских драмах', code: 'AMD', symbol: '֏' },
  BYN: { button: '🇧🇾 Белорусские рубли', name: 'белорусских рублях', code: 'BYN', symbol: 'Br' },
  KGS: { button: '🇰🇬 Сомы', name: 'киргизских сомах', code: 'KGS', symbol: 'с' },
  KZT: { button: '🇰🇿 Тенге', name: 'казахстанских тенге', code: 'KZT', symbol: '₸' }
};

async function euroRate(env) {
  const configured = parsePositiveNumber(env.EUR_RATE);
  if (configured) return configured;
  if (cachedEuroRate && Date.now() - cachedEuroRateAt < 6 * 60 * 60 * 1000) return cachedEuroRate;
  const response = await fetch('https://www.cbr.ru/scripts/XML_daily.asp');
  if (!response.ok) throw new Error('не удалось получить курс евро ЦБ РФ');
  const parsed = parseCbrEuroRate(await response.text());
  if (!parsed) throw new Error('не удалось прочитать курс евро ЦБ РФ');
  cachedEuroRate = parsed;
  cachedEuroRateAt = Date.now();
  return parsed;
}

function electricCustomsCurrency(code) {
  return ELECTRIC_CUSTOMS_CURRENCIES[String(code || '').toUpperCase()] || null;
}

async function cbrCurrencyRate(code, requestedDate = null) {
  const currency = electricCustomsCurrency(code);
  if (!currency) throw new Error('неизвестная валюта');
  if (currency.code === 'RUB') return parseCbrCurrencyRate('', 'RUB');
  if (requestedDate) {
    const response = await fetch('https://www.cbr.ru/scripts/XML_daily.asp?date_req=' + encodeURIComponent(requestedDate.replaceAll('.', '/')));
    if (!response.ok) throw new Error('не удалось получить курс валют ЦБ РФ');
    const rate = parseCbrCurrencyRate(await response.text(), currency.code);
    const effectiveDate = parseFlexibleDate(rate?.date);
    if (!rate || !effectiveDate || effectiveDate > parseFlexibleDate(requestedDate)) throw new Error('курс на выбранную дату не найден');
    return rate;
  }
  if (!cachedCurrencyXml || Date.now() - cachedCurrencyXmlAt >= 6 * 60 * 60 * 1000) {
    const response = await fetch('https://www.cbr.ru/scripts/XML_daily.asp');
    if (!response.ok) throw new Error('не удалось получить курс валют ЦБ РФ');
    cachedCurrencyXml = await response.text();
    cachedCurrencyXmlAt = Date.now();
  }
  const rate = parseCbrCurrencyRate(cachedCurrencyXml, currency.code);
  if (!rate) throw new Error(`не удалось прочитать курс ${currency.code} ЦБ РФ`);
  return rate;
}

function formatCurrencyAmount(value, code) {
  const currency = electricCustomsCurrency(code);
  const amount = Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  return currency?.code === 'RUB' ? `${amount} ₽` : `${amount} ${currency?.code || code}`;
}

function formatCbrRate(rate) {
  const nominal = Number(rate.nominal).toLocaleString('ru-RU');
  const value = Number(rate.value).toLocaleString('ru-RU', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
  return `Курс ЦБ РФ${rate.date ? ` на ${rate.date}` : ''}: ${nominal} ${rate.code} = ${value} ₽`;
}

function customsValueLines(enteredValue, currency, currencyRate, valueRub) {
  return [
    `<b>Указанная стоимость:</b> ${formatCurrencyAmount(enteredValue, currency.code)}`,
    ...(currency.code === 'RUB' ? [] : [
      formatCbrRate(currencyRate),
      `<b>Таможенная стоимость в рублях:</b> ${formatMoney(valueRub)}`
    ])
  ];
}

async function resolveCustomsValue(enteredValue, currencyCode) {
  const currency = electricCustomsCurrency(currencyCode || 'RUB');
  if (!currency) throw new Error('неизвестная валюта стоимости');
  const currencyRate = await cbrCurrencyRate(currency.code);
  return {
    enteredValue,
    currency,
    currencyRate,
    valueRub: convertCurrencyToRub(enteredValue, currencyRate)
  };
}

function customsKeyboard(rows = [], back = 'customs:start') {
  return {
    inline_keyboard: [
      ...rows,
      [
        { text: '← Назад', callback_data: back },
        { text: '🏠 Главное меню', callback_data: 'menu' }
      ]
    ]
  };
}

function customsIntroText() {
  return [
    '🛃 <b>Таможенное оформление</b>',
    '',
    'Расчёт состоит из таможенного платежа и утилизационного сбора.',
    'Дополнительно учитывается государственный таможенный сбор за операции — его размер зависит от таможенной стоимости автомобиля.',
    '',
    '<i>Расчёт предварительный. Окончательная сумма зависит от таможенной стоимости, которую определяет таможенный орган. Инспектор также может скорректировать стоимость.</i>',
    '',
    'Выберите категорию автомобиля:'
  ].join('\n');
}

function customsIntroKeyboard() {
  return customsKeyboard([
    [{ text: '🚗 Автомобили до 3 лет', callback_data: 'customs:under3' }],
    [{ text: '🛞 Автомобили старше 3 лет', callback_data: 'customs:over3' }],
    [{ text: '🪫 Электро и последовательные гибриды', callback_data: 'customs:electric' }],
    [{ text: '🛻 Пикапы', callback_data: 'customs:pickup' }],
    [{ text: '🎛️ Какой автомобиль выгоднее?', callback_data: 'customs:advice' }],
    [{ text: '☎️ Получить консультацию', callback_data: 'info:contact' }]
  ], 'menu');
}

function customsResultKeyboard(firstRow = null, backRow = null) {
  return {
    inline_keyboard: [
      ...(firstRow ? [firstRow] : []),
      ...(backRow ? [backRow] : []),
      [
        { text: '🔄 Новый расчёт', callback_data: 'customs:result:new' },
        { text: '🏠 Главное меню', callback_data: 'customs:result:menu' }
      ]
    ]
  };
}

const CUSTOMS_EXPENSES_NOTE = '<i>Расчёт предварительный. Дополнительные расходы не включены: услуги таможенного представителя, доставка, СВХ, оформление СБКТС и ЭПТС.</i>';
const KW_TO_HP = 1.35962;

function formatPower(kw) {
  const kilowatts = Number(kw) || 0;
  return `${kilowatts} кВт (${Math.round(kilowatts * KW_TO_HP)} л. с.)`;
}

function formatKw(kw) {
  return `${Number(kw) || 0} кВт`;
}

function combustionPowerLines(candidate, vehicle) {
  const combustionKw = Number(candidate?.combustionKw || vehicle?.combustionKw) || 0;
  const electricKw = Number(candidate?.electricKw) || 0;
  if (!combustionKw || !electricKw) return [`<b>Мощность для расчёта:</b> ${formatPower(vehicle.totalKw)}`];
  return [
    `<b>Мощность ДВС:</b> ${formatKw(combustionKw)}`,
    `<b>30-минутная мощность электромотора:</b> ${formatKw(electricKw)}`,
    `<b>Расчётная мощность:</b> ${combustionKw} + ${electricKw} = ${formatPower(vehicle.totalKw)}`
  ];
}

function appendCustomsUtilSummary(lines, item, baseTotal) {
  lines.push(`<b>Утильсбор — ${ageLabel(item.age)}:</b>`);
  if (item.personal !== item.commercial) {
    lines.push(
      `<b>Льготный утильсбор: ${formatMoney(item.personal)}</b>`,
      `<b>Итого с льготным утильсбором: ${formatMoney(baseTotal + item.personal)}</b>`,
      `<i>Коммерческий утильсбор: ${formatMoney(item.commercial)}</i>`,
      `<i>Итого с коммерческим утильсбором: ${formatMoney(baseTotal + item.commercial)}</i>`
    );
  } else {
    lines.push(
      `<b>Коммерческий утильсбор: ${formatMoney(item.commercial)}</b>`,
      `<b>Итого с коммерческим утильсбором: ${formatMoney(baseTotal + item.commercial)}</b>`
    );
  }
  lines.push('');
}

const PERSONAL_CUSTOMS_CONDITION = '<i>Для ввоза легкового автомобиля для личного пользования при подтверждённом праве на льготу. Объём до 3000 см³ включительно, расчётная мощность до 160 л. с. включительно.</i>';

function personalCustomsTotalLines(util, duty, fee) {
  return [
    '',
    `<b>Льготный утильсбор: ${formatMoney(util.amount)}</b>`,
    `<b>Итого с льготным утильсбором: ${formatMoney(duty + fee + util.amount)}</b>`,
    '',
    PERSONAL_CUSTOMS_CONDITION,
    CUSTOMS_EXPENSES_NOTE
  ];
}

async function archivePersonalCustomsResult(env, userId, state, util, text) {
  const { customsValue, customsDuty, customsFee, customsCcm } = state;
  await saveApplication(env, userId, {
    source: 'Таможенный расчёт',
    calculationType: 'customs',
    category: 'M1',
    ccm: customsCcm,
    customsValue: customsValue || null,
    customsDuty,
    customsFee,
    utilAmount: util.amount,
    amount: customsDuty + customsFee + util.amount
  }, text, 'HTML');
}

function under3CustomsResultText(candidate, vehicle, customs, customsFee, util, euroRate, valueDetails) {
  const lines = [
    '✅ <b>Полный расчёт автомобиля до 3 лет</b>',
    '',
    `<b>Автомобиль:</b> ${escapeHtml(candidate.brand + ' ' + candidate.model)}`,
    `<b>Год выпуска:</b> ${candidate.year}`,
    ...combustionPowerLines(candidate, vehicle),
    `<b>Технически допустимая масса:</b> ${vehicle.maxMass || '—'}${vehicle.maxMass ? ' кг' : ''}`,
    `<b>Объём двигателя:</b> ${vehicle.ccm} см³`,
    ...customsValueLines(
      valueDetails.enteredValue,
      valueDetails.currency,
      valueDetails.currencyRate,
      customs.customsValueRub
    ),
    ''
  ];

  if (customs.selectedBy === 'minimum') {
    lines.push(
      `<b>По единой ставке ${customs.percent}%:</b> ${formatMoney(customs.percentageAmount)}`,
      `<b>Минимальный платёж ${customs.minEuroPerCc} €/см³:</b> ${formatMoney(customs.minimumAmount)}`,
      `<b>Таможенный платёж:</b> ${formatMoney(customs.duty)}`,
      `<i>Применён минимальный платёж за объём двигателя, поскольку он больше суммы по единой процентной ставке.</i>`,
      `<i>Курс евро ЦБ РФ: ${euroRate.toFixed(4)} ₽</i>`
    );
  } else {
    lines.push(`<b>Таможенный платёж по единой ставке ${customs.percent}%:</b> ${formatMoney(customs.duty)}`);
    if (customs.percent !== 48) {
      lines.push(`<i>Для указанной таможенной стоимости применяется ставка ${customs.percent}%, поэтому ставка 48% не используется.</i>`);
    }
  }

  lines.push(
    `<b>Таможенный сбор за операции:</b> ${formatMoney(customsFee)}`,
    ''
  );

  for (const item of util) {
    appendCustomsUtilSummary(lines, item, customs.duty + customsFee);
  }

  lines.push(CUSTOMS_EXPENSES_NOTE);
  return lines.join('\n');
}

function electricCustomsResultKeyboard(rowIndex, requestedWeight) {
  return customsResultKeyboard([{
    text: '← Исправить стоимость',
    callback_data: `customs:electric:edit:${rowIndex}:${requestedWeight || 0}`
  }]);
}

function under3CustomsResultKeyboard(rowIndex, requestedWeight, engineCc, currency) {
  return customsResultKeyboard([{
    text: '← Исправить стоимость',
    callback_data: `customs:under3:edit:${rowIndex}:${requestedWeight || 0}:${engineCc}:${currency}`
  }]);
}

function pickupCustomsResultKeyboard(rowIndex, mass, ageGroup, fuel, engineCc, currency) {
  return customsResultKeyboard([{
    text: '← Исправить стоимость',
    callback_data: `customs:pickup:edit:${rowIndex}:${mass}:${ageGroup}:${fuel}:${engineCc}:${currency}`
  }]);
}

async function sendCustomsIntro(env, chatId) {
  await cleanupTemporaryMessages(env, chatId, chatId);
  await clearCustomsState(env, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: customsIntroText(),
    parse_mode: 'HTML',
    reply_markup: customsIntroKeyboard()
  });
  await trackTemporaryMessage(env, chatId, sent.message_id);
  return sent;
}

async function showCustomsIntro(env, message) {
  await cleanupCustomsMessages(env, message.chat.id, message.chat.id, message.message_id);
  await cleanupTemporaryMessages(env, message.chat.id, message.chat.id, message.message_id);
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: customsIntroText(),
    parse_mode: 'HTML',
    reply_markup: customsIntroKeyboard()
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

async function editCustomsScreen(env, message, text, rows, back = 'customs:start') {
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text,
    parse_mode: 'HTML',
    reply_markup: customsKeyboard(rows, back)
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

async function sendCustomsPrompt(env, chatId, lines, placeholder, state = null) {
  const previous = await getCustomsState(env, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([], state?.backCallback || 'customs:start')
  });
  if (state) {
    await setCustomsState(env, chatId, {
      ...previous,
      ...state,
      cleanupMessageIds: mergeCustomsMessageIds(
        previous?.cleanupMessageIds,
        state.cleanupMessageIds,
        sent.message_id
      )
    });
  }
  return sent;
}

async function sendCustomsNotice(env, chatId, text) {
  const state = await getCustomsState(env, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([], state?.backCallback || 'customs:start')
  });
  if (state) await trackCustomsMessages(env, chatId, state, sent.message_id);
  return sent;
}

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
}

function ageLabel(age) {
  return age === 'new' ? 'до 3 лет' : 'старше 3 лет';
}

function formatPeniCompact(cases, deadline, target) {
  const lines = [];
  for (const item of cases) {
    if (cases.length > 1) lines.push(`<b>${item.label}</b>`);
    const summary = calculatePeniDailySummary(item.sum, deadline, target);
    const label = summary.date.getTime() === target.getTime() ? 'Пени сегодня' : `Пени на ${formatDate(summary.date)}`;
    lines.push(summary.total ? `${label}: <b>${formatMoney(summary.total, true)}</b>.` : `${label}: отсутствуют.`);
    lines.push(`За день просрочки: <b>${formatMoney(summary.daily, true)}</b>.`);
  }
  return lines.join('\n');
}

function documentAgePrompt(vehicle) {
  return [
    '📅 <b>Уточните возраст автомобиля</b>',
    '',
    `<b>Год выпуска:</b> ${vehicle.year}`,
    'Возраст автомобиля для расчёта определяется по месяцу выпуска. В документе месяц не указан, поэтому я не могу точно определить возраст.',
    'Выберите подходящий вариант:'
  ].join('\n');
}

function documentAgeKeyboard(backCallback = 'declaration:back:start') {
  return {
    inline_keyboard: [
      [{ text: 'До 3 лет', callback_data: 'calc:age:new' }],
      [{ text: 'Старше 3 лет', callback_data: 'calc:age:old' }],
      [{ text: '← Назад', callback_data: backCallback }, { text: '🏠 Главное меню', callback_data: 'declaration:result:menu' }]
    ]
  };
}

function cargoTypePrompt(vehicle, candidates, declarationMode = false) {
  return {
    text: [
      '🚚 <b>Нужно уточнить тип грузового автомобиля</b>',
      '',
      `Категория: ${escapeHtml(vehicle.category)}`,
      `Технически допустимая максимальная масса: ${vehicle.maxMass} кг`,
      '',
      'Выберите подходящий тип — это нужно для выбора ставки утильсбора.',
      ...(candidates.some(item => item.id === 'tractor-international') ? ['',
        internationalTractorBasis({ ...vehicle, cargoType: 'tractor' })] : [])
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        ...candidates.map(item => ([{ text: item.id === 'tractor-international' ? '🌐 Международный (есть подтверждение Минтранса)' : item.label, callback_data: `calc:cargo:${item.id}` }])),
        [
          { text: '← Назад', callback_data: declarationMode ? 'declaration:back:start' : 'calc:back:document' },
          { text: '🏠 Главное меню', callback_data: declarationMode ? 'declaration:result:menu' : 'calc:menu' }
        ]
      ]
    }
  };
}

function sbktsScanNotice() {
  return ['⚠️ Данные распознаны по скану. Сверьте их с оригиналом перед оплатой.'];
}

async function separateDocumentSignature(env, message, status, vehicle, keepCard = false) {
  const chatId = message.chat.id;
  const userId = message.from?.id || chatId;
  const text = declarationSignatureText(vehicle);
  await telegram(env, 'sendMessage', { chat_id: chatId, text });
  if (keepCard) return status;
  const next = await telegram(env, 'sendMessage', { chat_id: chatId, text: '📄 Готовлю результат…' });
  await releaseTemporaryMessage(env, userId, status.message_id).catch(() => null);
  await deleteBotMessage(env, chatId, status.message_id);
  await trackTemporaryMessage(env, userId, next.message_id).catch(() => null);
  return next;
}

function declarationSignatureText(vehicle) {
  return vehicle.signatureCheck ? signatureStatusText(vehicle.signatureCheck)
    : vehicle.aiPdf ? 'ЭП: проверку подписи при резервном распознавании не удалось завершить.'
      : 'ЭП: для проверки нужен исходный подписанный электронный PDF.';
}

function formatDocumentResult(vehicle, util, deadline = null, target = todayUtc(), calculationYear = todayUtc().getUTCFullYear()) {
  const title = vehicle.type === 'sbkts' ? 'СБКТС распознан' : 'Выписка ЭПТС распознана';
  const isCargo = ['N1', 'N1G', 'N2', 'N3'].includes(vehicle.category);
  const lines = [
    `✅ <b>${title}</b>`,
    '',
    `<b>Автомобиль:</b> ${escapeHtml([vehicle.brand, vehicle.model].filter(Boolean).join(' ') || '—')}`,
    `<b>Год выпуска:</b> ${vehicle.year}`,
    `<b>Категория:</b> ${escapeHtml(vehicle.category)}`,
    `<b>Год ставок:</b> ${calculationYear}`,
  ];
  if (vehicle.scanRecognized) lines.push(...sbktsScanNotice());
  if (vehicle.textLayerRepaired) lines.push('⚠️ Обнаружены особенности текстового слоя. Данные восстановлены — требуется сверка с оригиналом.');
  if (!isCargo && vehicle.hybridType && vehicle.hybridType !== 'combustion') {
    lines.push(`<b>Тип гибрида:</b> ${escapeHtml(hybridTypeLabel(vehicle.hybridType))}`);
  }
  lines.push('', `<b>Объём двигателя:</b> ${vehicle.ccm ? `${vehicle.ccm} см³${vehicle.ccmSource === 'user' ? ' (указан вручную)' : ''}` : 'не используется'}`);
  if (isCargo) {
    lines.push(`<b>Технически допустимая максимальная масса:</b> ${vehicle.maxMass ? `${vehicle.maxMass} кг` : 'не определена'}`);
  }
  if (!isCargo && (vehicle.engineKw || vehicle.combustionKw)) {
    lines.push(`<b>Мощность ДВС:</b> ${formatKw(vehicle.engineKw || vehicle.combustionKw)}`);
  }
  if (!isCargo && ['series', 'ev'].includes(vehicle.hybridType) && (vehicle.engineKw || vehicle.combustionKw)) {
    lines.push('Мощность ДВС в расчёте не учитывается');
  }
  if (!isCargo && (vehicle.electric30MinKw || vehicle.electric30MinKwList?.length)) {
    const electricParts = vehicle.electric30MinKwList || vehicle.electricKw || [];
    const electricDetails = electricParts.length > 1
      ? `${electricParts.join(' + ')} = ${vehicle.electric30MinKw}`
      : String(vehicle.electric30MinKw);
    lines.push(`<b>30-минутная мощность электромотора:</b> ${electricDetails} кВт`);
  }
  if (!isCargo && ['parallel', 'parallel-series', 'series-parallel'].includes(vehicle.hybridType)) {
    lines.push(`<b>Расчётная мощность:</b> ${vehicle.engineKw || vehicle.combustionKw} + ${vehicle.electric30MinKw} = ${formatPower(vehicle.totalKw)}`);
  } else if (!isCargo) {
    lines.push(`<b>Расчётная мощность:</b> ${formatPower(vehicle.totalKw)}`);
  }
  lines.push('');
  for (const item of util) {
    if (item.cargo || item.pickup) {
      lines.push(`<b>${ageLabel(item.age)}</b>`);
      lines.push(`<b>Коммерческий утилизационный сбор: ${formatMoney(item.commercial)}</b>`);
      lines.push(`Ставка: ${escapeHtml(item.utilRate?.vehicleTypeLabel || 'грузовой автомобиль')}; коэффициент ${item.utilCoefficient}; год ставок ${item.utilRate?.calculationYear || new Date().getUTCFullYear()}.`);
      continue;
    }
    if (item.personal !== item.commercial) {
      lines.push(`<b>${ageLabel(item.age)}</b>`);
      lines.push(`<b>Утилизационный сбор: ${formatMoney(item.personal)}</b>`);
      lines.push(`Коммерческая ставка: ${formatMoney(item.commercial)}`);
    } else {
      lines.push(`<b>${ageLabel(item.age)}</b>`);
      lines.push(`<b>Утилизационный сбор: ${formatMoney(item.commercial)}</b>`);
      lines.push('<i>Льготная ставка для личного пользования не применяется.</i>');
    }
  }
  if (deadline) {
    lines.push(
      '',
      `СБКТС: <b>${formatDate(vehicle.issueDate)}</b>. Срок: 5 рабочих дней.`,
      `<b>Крайний срок: ${formatDate(deadline)}</b>`,
      formatPeniCompact(peniCases(util), deadline, target)
    );
  }
  return lines.join('\n');
}

async function sendDocumentIdentity(env, chatId, vehicle, replyToMessageId = null, contractButton = null) {
  if (!vehicle.vin && !vehicle.surname && !contractButton) return null;
  const vin = vehicle.vin || 'VIN не найден';
  const surname = vehicle.surname || 'фамилия не найдена';
  const isPrivateChat = Number(chatId) > 0;
  let text = vehicle.type === 'epts' ? 'ЭПТС распознано.' : 'СБКТС распознано.';
  if (vehicle.vin || vehicle.surname) {
    text = isPrivateChat && vehicle.type === 'sbkts'
      ? escapeHtml(`${surname} / ${vin}`)
      : `<tg-spoiler>${escapeHtml(`${vin} / ${surname}`)}</tg-spoiler>`;
  }
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: contractButton ? { inline_keyboard: [[contractButton]] } : undefined,
    parse_mode: 'HTML',
    reply_parameters: replyToMessageId ? {
      message_id: replyToMessageId,
      allow_sending_without_reply: true
    } : undefined
  });
  if (env.APPLICATIONS) await offerFtsCheck(env, {
    from: { id: chatId }, chat: { id: chatId, type: isPrivateChat ? 'private' : 'group' },
    message_id: sent.message_id, reply_markup: sent.reply_markup
  }, vehicle, telegram, { contractButton }).catch(() => console.error('FTS button could not be attached'));
  return sent;
}

async function sendDeclarationVin(env, chatId, vehicle, reply_markup = undefined) {
  const text = vehicle.vin || 'VIN не найден';
  const sent = await telegram(env, 'sendMessage', { chat_id: chatId, text, reply_markup });
  return sent;
}

function peniCases(util) {
  return util.flatMap(item => item.personal !== item.commercial
    ? [
        { label: `${ageLabel(item.age)} — льготный утильсбор`, sum: item.personal },
        { label: `${ageLabel(item.age)} — коммерческий утильсбор`, sum: item.commercial }
      ]
    : [{ label: `${ageLabel(item.age)} — коммерческий утильсбор`, sum: item.commercial }]);
}

function encodeCases(cases) {
  if (cases.length === 1 && !cases[0].label) return `Сумма утильсбора: ${formatMoney(cases[0].sum)}`;
  return cases.map(item => `${item.label}: ${formatMoney(item.sum)}`).join('\n');
}

function extractCases(text) {
  const result = [];
  const pattern = /((?:до 3 лет|старше 3 лет)(?: — (?:льготный|коммерческий) утильсбор)?):\s*([\d\s ]+)\s*₽/gi;
  for (const match of text.matchAll(pattern)) result.push({ label: match[1].toLowerCase(), sum: Number(match[2].replace(/\s| /g, '')) });
  if (result.length) return result;
  const single = text.match(/Сумма утильсбора:\s*([\d\s ]+)\s*₽/i);
  return single ? [{ label: '', sum: Number(single[1].replace(/\s| /g, '')) }] : [];
}

function applicationFromVehicle(vehicle, util) {
  const amounts = util.map(item => item.personal !== item.commercial ? item.personal : item.commercial);
  return {
    source: vehicle.type === 'sbkts' ? 'СБКТС' : vehicle.type === 'catalog' ? 'Шаблон СЭП' : 'ЭПТС',
    calculationType: 'util',
    vin: vehicle.vin,
    surname: vehicle.surname,
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
    category: vehicle.category,
    kw: vehicle.totalKw,
    ccm: vehicle.ccm,
    amount: amounts.length === 1 ? amounts[0] : null,
    amountLabel: amounts.length > 1 ? amounts.map(formatMoney).join(' / ') : ''
  };
}

function customsApplicationFromVehicle(vehicle, util, customs) {
  const totals = util.map(item => {
    const utilAmount = item.personal !== item.commercial ? item.personal : item.commercial;
    return customs.customsPayments + customs.customsFee + utilAmount;
  });
  return {
    ...applicationFromVehicle(vehicle, util),
    source: 'Таможенный расчёт',
    calculationType: 'customs',
    customsValue: customs.customsValue || null,
    customsDuty: customs.customsPayments,
    customsFee: customs.customsFee,
    utilAmount: util.length === 1
      ? (util[0].personal !== util[0].commercial ? util[0].personal : util[0].commercial)
      : null,
    amount: totals.length === 1 ? totals[0] : null,
    amountLabel: totals.length > 1 ? totals.map(formatMoney).join(' / ') : ''
  };
}

function applicationsStub(env, userId) {
  if (!env.APPLICATIONS || !userId) return null;
  return env.APPLICATIONS.getByName(String(userId));
}

async function getCustomsState(env, userId) {
  const stub = applicationsStub(env, userId);
  return stub ? filterSignatureState(env, userId, await stub.getCustomsState()) : null;
}

async function setCustomsState(env, userId, state) {
  const stub = applicationsStub(env, userId);
  if (stub && state && !Object.hasOwn(state, 'catalogTemplateChoice') && (state.rowIndex !== undefined || state.pickupRowIndex !== undefined)) {
    const previous = await stub.getCustomsState();
    if (previous?.catalogTemplateChoice) state = {...state, catalogTemplateChoice:previous.catalogTemplateChoice};
  }
  if (stub) await stub.setCustomsState(state);
}

async function getCatalogCandidateForUser(env, catalog, rowIndex, userId) {
  const state = await getCustomsState(env, userId);
  return applyCatalogTemplateChoice(getCatalogCandidate(catalog, rowIndex), state?.catalogTemplateChoice);
}

async function saveUtilYearContext(env, userId, vehicle, deadline) {
  const current = await getCustomsState(env, userId);
  await setCustomsState(env, userId, {
    ...(current || { mode: 'util', stage: 'result' }),
    utilYearContext: { vehicle, deadline: deadline?.toISOString?.() || deadline || null }
  });
}

async function clearCustomsState(env, userId) {
  const stub = applicationsStub(env, userId);
  if (stub) await stub.clearCustomsState();
}

async function resetCustomsFlowForMainMenu(env, userId) {
  const state = await getCustomsState(env, userId);
  if (state?.utilYearContext) {
    await setCustomsState(env, userId, {
      mode: 'util', stage: 'result', utilYearContext: state.utilYearContext
    });
  } else {
    await clearCustomsState(env, userId);
  }
}

async function getMessageFlowState(env, userId) {
  const stub = applicationsStub(env, userId);
  return stub ? stub.getMessageFlowState() : null;
}

async function setMessageFlowState(env, userId, state) {
  const stub = applicationsStub(env, userId);
  if (stub) await stub.setMessageFlowState(state);
}

async function clearMessageFlowState(env, userId) {
  const stub = applicationsStub(env, userId);
  if (stub) await stub.clearMessageFlowState();
}

async function getOrganizationCatalogState(env, userId) {
  const stub = applicationsStub(env, userId);
  return stub ? stub.getOrganizationCatalogState() : null;
}

async function setOrganizationCatalogState(env, userId, state) {
  const stub = applicationsStub(env, userId);
  if (stub) await stub.setOrganizationCatalogState(state);
}

async function clearOrganizationCatalogState(env, userId) {
  const stub = applicationsStub(env, userId);
  if (stub) await stub.clearOrganizationCatalogState();
}

function mergeTemporaryMessageIds(current, ...messageIds) {
  return [...new Set([
    ...(Array.isArray(current) ? current : []),
    ...messageIds.flat().filter(id => Number.isInteger(id) && id > 0)
  ])].slice(-20);
}

async function trackTemporaryMessage(env, userId, ...messageIds) {
  const current = await getMessageFlowState(env, userId);
  await setMessageFlowState(env, userId, {
    temporaryMessageIds: mergeTemporaryMessageIds(current?.temporaryMessageIds, messageIds)
  });
}

async function releaseTemporaryMessage(env, userId, messageId) {
  const current = await getMessageFlowState(env, userId);
  const temporaryMessageIds = mergeTemporaryMessageIds(current?.temporaryMessageIds)
    .filter(id => id !== messageId);
  if (temporaryMessageIds.length) await setMessageFlowState(env, userId, { temporaryMessageIds });
  else await clearMessageFlowState(env, userId);
}

async function deleteBotMessage(env, chatId, messageId, label = 'Temporary message cleanup') {
  if (!Number.isInteger(messageId) || messageId <= 0) return;
  try {
    return await telegram(env, 'deleteMessage', { chat_id: chatId, message_id: messageId });
  } catch (error) {
    console.warn(label + ':', error.message || error);
  }
}

async function discardWorkingCard(env, message, userId = message?.chat?.id) {
  if (!message?.from?.is_bot) return;
  await deleteBotMessage(env, message.chat.id, message.message_id, 'Customs working card cleanup');
  await releaseTemporaryMessage(env, userId, message.message_id);
}

async function retirePilotMenus(env, userId, chatId, keep) {
  if (!env.APPLICATIONS || !declarationPilotAllowed(env, chatId, userId)) return;
  const store = applicationsStub(env, userId);
  if (!await store.getAdminCardPilot()) return;
  const flow = await getMessageFlowState(env, userId);
  const menus = await store.pilotMenuIds?.().catch(() => []) || [];
  for (const id of new Set([...mergeTemporaryMessageIds(flow?.temporaryMessageIds), ...menus])) {
    if (id === keep) continue;
    const card = await store.getAdminPilotCard(id);
    if (!card || isPermanentResultText(card.text?.replace(/<[^>]+>/g, ''))) continue;
    const rows = card.reply_markup?.inline_keyboard || [];
    if (card.text === MENU_TEXT || card.text === START_MENU_TEXT || card.text === UTIL_START_TEXT ||
        card.text === '💼 Работа' || rows.flat().some(b => b.callback_data === 'menu:declaration')) {
      if (await deleteBotMessage(env, chatId, id, 'Pilot navigation cleanup')) await store.saveAdminPilotCard(id, null);
    }
  }
}

async function acceptedPilotCommand(env, message, action) {
  const result = await action();
  const id = message.chat.id;
  if (message.chat.type === 'private' && declarationPilotAllowed(env, id, message.from?.id) &&
      (['/test_declaration', '/pilot_off'].includes(message.text.trim()) || await applicationsStub(env, id)?.getAdminCardPilot())) {
    await deleteBotMessage(env, id, message.message_id, 'Pilot command cleanup');
  }
  return result;
}

async function cleanupTemporaryMessages(env, userId, chatId, exceptMessageId = null) {
  await retirePilotMenus(env, userId, chatId, exceptMessageId).catch(() => console.warn('Pilot menu cleanup failed'));
  if (exceptMessageId) await setMessageFlowState(env, userId, { temporaryMessageIds: [exceptMessageId] });
  else await clearMessageFlowState(env, userId);
}

function mergeCustomsMessageIds(current, ...messageIds) {
  return [...new Set([
    ...(Array.isArray(current) ? current : []),
    ...messageIds.flat().filter(id => Number.isInteger(id) && id > 0)
  ])].slice(-50);
}

async function trackCustomsMessages(env, userId, state, ...messageIds) {
  await setCustomsState(env, userId, {
    ...state,
    cleanupMessageIds: mergeCustomsMessageIds(state?.cleanupMessageIds, messageIds)
  });
}

async function cleanupCustomsMessages(env, userId, chatId, exceptMessageId = null) {
  const state = await getCustomsState(env, userId);
  const messageIds = mergeCustomsMessageIds(state?.cleanupMessageIds)
    .filter(messageId => messageId !== exceptMessageId);
  for (const messageId of messageIds) {
    await deleteBotMessage(env, chatId, messageId, 'Customs chain cleanup');
  }
  await clearCustomsState(env, userId);
}

async function saveApplication(env, userId, application, resultText = '', parseMode = null) {
  const completed = {
    ...application,
    ...(resultText ? { resultText, parseMode } : {})
  };
  if (env.ANALYTICS_DB && userId) {
    try { await recordCompletedCalculation(env.ANALYTICS_DB, userId, completed); }
    catch (error) { console.error('Analytics calculation tracking failed', error); }
  }
  const stub = applicationsStub(env, userId);
  if (!stub) return;
  try { await stub.add(completed); } catch (error) { console.error('Applications storage:', error); }
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
}

function safeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function authenticateMiniApp(request, env) {
  const initData = request.headers.get('x-telegram-init-data') || '';
  const params = new URLSearchParams(initData);
  const receivedHash = params.get('hash') || '';
  params.delete('hash');
  if (!receivedHash || !env.BOT_TOKEN) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 7 * 24 * 60 * 60) return null;
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const encoder = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey('raw', encoder.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', webAppKey, encoder.encode(env.BOT_TOKEN));
  const secretKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expectedHash = bytesToHex(await crypto.subtle.sign('HMAC', secretKey, encoder.encode(dataCheckString)));
  if (!safeEqual(expectedHash, receivedHash.toLowerCase())) return null;
  try {
    const user = JSON.parse(params.get('user') || '{}');
    return user.id ? user : null;
  } catch (_) { return null; }
}

function apiHeaders(env) {
  let origin = 'https://4000680.github.io';
  try { origin = new URL(env.MINI_APP_URL).origin; } catch (_) {}
  return {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, x-telegram-init-data',
    'cache-control': 'no-store'
  };
}

async function handleApplicationsApi(request, env) {
  const headers = apiHeaders(env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const user = await authenticateMiniApp(request, env);
  if (!user) return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401, headers });
  const stub = applicationsStub(env, user.id);
  if (!stub) return new Response(JSON.stringify({ ok: false, error: 'Storage unavailable' }), { status: 503, headers });
  if (request.method === 'GET') return new Response(JSON.stringify({ ok: true, items: await stub.list() }), { headers });
  if (request.method === 'DELETE') return new Response(JSON.stringify({ ok: true, items: await stub.clear() }), { headers });
  return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers });
}

async function handleMiniAppProfile(request, env) {
  const headers = apiHeaders(env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'GET') return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers });
  const user = await authenticateMiniApp(request, env);
  if (!user) return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401, headers });
  const stub = applicationsStub(env, user.id);
  if (!stub) return new Response(JSON.stringify({ ok: false, error: 'Storage unavailable' }), { status: 503, headers });
  const stored = await stub.touchProfile(user);
  const analytics = await miniAppProfile(env.ANALYTICS_DB, user);
  const profile = analytics ? {
    ...stored,
    ...analytics,
    calculationsTotal: Math.max(Number(analytics.calculationsTotal) || 0, Number(stored.calculationCount) || 0),
    calculations30d: Math.max(Number(analytics.calculations30d) || 0, (stored.calculationDates || []).filter(value => Date.parse(value) >= Date.now() - 30 * 86400000).length),
    lastCalculationAt: analytics.lastCalculationAt || stored.lastCalculationAt || null
  } : {
    ...stored,
    daysUsing: Math.max(1, Math.floor((Date.now() - Date.parse(stored.firstSeenAt)) / 86400000) + 1),
    calculationsTotal: Number(stored.calculationCount) || 0,
    calculations30d: (stored.calculationDates || []).filter(value => Date.parse(value) >= Date.now() - 30 * 86400000).length
  };
  return new Response(JSON.stringify({ ok: true, profile }), { headers });
}

async function sendInfoMessage(env, chatId, section) {
  if (SERVICES[section]) return openService(env, {chat:{id:chatId,type:'private'}}, section, telegram);
  if (section === 'contact') return openSupport(env, {chat:{id:chatId,type:'private'}}, telegram);
  const info = INFO[section];
  if (!info) throw new Error('Раздел пока недоступен.');
  const text = typeof info.text === 'function' ? info.text(env) : info.text;
  return telegram(env, 'sendMessage', {
    chat_id: chatId, text: `${info.title}\n\n${text}`, parse_mode: 'HTML',
    disable_web_page_preview: true, reply_markup: infoKeyboard(section, env)
  });
}

async function sendUtilStartMessage(env, chatId) {
  await resetCustomsFlowForMainMenu(env, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: UTIL_START_TEXT,
    reply_markup: { inline_keyboard: [[
      { text: '← Назад', callback_data: 'menu' },
      { text: '🏠 Главное меню', callback_data: 'menu' }
    ]] }
  });
  await trackTemporaryMessage(env, chatId, sent.message_id);
  return sent;
}

async function runMiniAppAction(env, user, bodyAction) {
  const chatId = Number(user.id);
  const actions = {
    util: async () => sendUtilStartMessage(env, chatId),
    declaration: async () => sendDeclarationStart(env, chatId, chatId),
    customs: async () => sendCustomsIntro(env, chatId),
    customs_under3: async () => sendCustomsCatalogPrompt(env, chatId, null, 'under3'),
    payment: async () => sendInfoMessage(env, chatId, 'payment'),
    epts: async () => sendInfoMessage(env, chatId, 'epts'),
    sbkts: async () => sendInfoMessage(env, chatId, 'sbkts'),
    owner: async () => sendInfoMessage(env, chatId, 'owner'),
    support: async () => sendInfoMessage(env, chatId, 'contact'),
    donate: async () => sendInfoMessage(env, chatId, 'donate')
  };
  if (bodyAction === 'penalties') {
    const state = await getCustomsState(env, chatId);
    const vehicle = state?.utilYearContext?.vehicle;
    if (!vehicle) return sendUtilStartMessage(env, chatId);
    const util = calculateUtil(vehicle);
    return sendIssueDatePrompt(env, chatId, peniCases(util));
  }
  if (bodyAction === 'customs_over3' || bodyAction === 'customs_electric') {
    const callbackData = bodyAction === 'customs_over3' ? 'customs:over3' : 'customs:electric';
    const sent = await telegram(env, 'sendMessage', { chat_id: chatId, text: 'Открываю раздел…' });
    const query = {
      id: `miniapp-${crypto.randomUUID()}`,
      data: callbackData,
      from: user,
      message: { ...sent, chat: { id: chatId, type: 'private' } }
    };
    return handleCustomsCallback(env, query);
  }
  const action = actions[bodyAction];
  if (!action) throw new Error('Неизвестное действие Mini App.');
  return action();
}

async function handleMiniAppAction(request, env) {
  const headers = apiHeaders(env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers });
  const user = await authenticateMiniApp(request, env);
  if (!user) return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401, headers });
  try {
    const { action } = await request.json();
    const stub = applicationsStub(env, user.id);
    if (stub) await stub.touchProfile(user);
    if (env.ANALYTICS_DB) await miniAppProfile(env.ANALYTICS_DB, user);
    await runMiniAppAction(env, user, action);
    return new Response(JSON.stringify({ ok: true }), { headers });
  } catch (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message || 'Не удалось открыть раздел.' }), { status: 400, headers });
  }
}

async function handleMiniAppCalculationSend(request, env, calculationId) {
  const headers = apiHeaders(env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers });
  const user = await authenticateMiniApp(request, env);
  if (!user) return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401, headers });
  const stub = applicationsStub(env, user.id);
  const item = stub ? await stub.getCalculation(calculationId) : null;
  if (!item) return new Response(JSON.stringify({ ok: false, error: 'Расчёт не найден.' }), { status: 404, headers });
  if (!item.resultText) return new Response(JSON.stringify({ ok: false, error: 'Для этого расчёта ещё не сохранён полный текст.' }), { status: 409, headers });
  await telegram(env, 'sendMessage', {
    chat_id: user.id, text: item.resultText,
    ...(item.parseMode === 'HTML' ? { parse_mode: 'HTML' } : {})
  });
  return new Response(JSON.stringify({ ok: true }), { headers });
}

function calculationResultKeyboard(allow2027 = false) {
  const rows = [];
  if (allow2027) rows.push([{ text: '📅 Рассчитать на 2027 год', callback_data: 'calc:year:2027' }]);
  rows.push([
    { text: '🔄 Новый расчёт', callback_data: 'calc:result:new' },
    { text: '🏠 Главное меню', callback_data: 'calc:result:menu' }
  ]);
  return { inline_keyboard: rows };
}

function calculationWorkKeyboard() {
  return {
    inline_keyboard: [[{text:'☎️ Техническая поддержка',callback_data:'support:start'}], [
      { text: '🔄 Новый расчёт', callback_data: 'calc:new' },
      { text: '🏠 Главное меню', callback_data: 'calc:menu' }
    ]]
  };
}

function calculationNavigationKeyboard(back = 'calc:menu') {
  return {
    inline_keyboard: [[
      { text: '← Назад', callback_data: back },
      { text: '🏠 Главное меню', callback_data: 'calc:menu' }
    ]]
  };
}

function documentErrorKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '☎️ Техническая поддержка', callback_data: 'support:start' }],
      [{ text: '📎 Загрузить документ заново', callback_data: 'calc:retry:document' }],
      [
        { text: '⬅️ Назад', callback_data: 'calc:back:document' },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function documentUploadKeyboard() {
  return {
    inline_keyboard: [[
      { text: '⬅️ Назад', callback_data: 'calc:back:document' },
      { text: '🏠 Главное меню', callback_data: 'calc:menu' }
    ]]
  };
}

function controlledDocumentError(error) {
  if (error instanceof DocumentProcessingError) return error;
  return new DocumentProcessingError('CALCULATION_ERROR', error?.message || String(error), error, error?.details);
}

function isVehicleDocumentInputIssue(code) {
  return ['SCAN_TYPE', 'SCAN_FIELDS', 'SCAN_FILE', 'PDF_NO_TEXT', 'DOCUMENT_TYPE_NOT_DETECTED',
    'SBKTS_FIELDS_NOT_READABLE', 'ENGINE_VOLUME_NOT_DETECTED', 'ENGINE_POWER_NOT_DETECTED',
    'HYBRID_TYPE_NOT_DETECTED', 'ELECTRIC_30MIN_POWER_NOT_DETECTED', 'POWER_DATA_AMBIGUOUS'].includes(code);
}

function documentErrorText(error, attachment) {
  const controlled = controlledDocumentError(error);
  const context = vehicleFileContext(attachment, controlled.details?.vehicle?.type);
  const message = {
    PDF_NO_TEXT: 'В PDF не найден текстовый слой. Пришлите оригинал СБКТС или выписку ЭПТС с читаемым текстом.',
    DOCUMENT_TYPE_NOT_DETECTED: 'По содержимому не удалось подтвердить, что это СБКТС или выписка ЭПТС. Проверьте тип документа и пришлите исходный PDF.',
    SBKTS_FIELDS_NOT_READABLE: 'Распознано СБКТС, но не удалось прочитать категорию, год выпуска или массу. Проверьте, что загружены все страницы.'
  }[controlled.code] || controlled.message;
  return ['Не удалось обработать документ.', context, message].filter(Boolean).map(escapeHtml).join('\n');
}

async function sendIssueDatePrompt(env, chatId, cases, notice = '') {
  const priorCustomsState = await getCustomsState(env, chatId);
  await cleanupTemporaryMessages(env, chatId, chatId);
  const lines = [];
  if (notice) lines.push(`<b>${escapeHtml(notice)}</b>`, '');
  lines.push(
    'Чтобы рассчитать пени, нужна дата оформления СБКТС.',
    'Введите её ответом на это сообщение в любом привычном формате.',
    '',
    encodeCases(cases),
    '',
    '<i>Например: 02.09.2026 или 2 сентября 2026</i>'
  );
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: calculationNavigationKeyboard()
  });
  await setCustomsState(env, chatId, {
    ...(priorCustomsState?.utilYearContext ? { mode: 'util', utilYearContext: priorCustomsState.utilYearContext } : {}),
    stage: 'peni-issue-date', peniCases: cases
  });
  await trackTemporaryMessage(env, chatId, sent.message_id);
  return sent;
}

async function handleDateReply(env, message) {
  const prompt = message.reply_to_message?.text || '';
  const date = parseFlexibleDate(message.text);
  const state = await getCustomsState(env, message.from?.id || message.chat.id);
  const issueDatePrompt = prompt.includes('Чтобы рассчитать пени') || state?.stage === 'peni-issue-date';
  if ((!prompt && !state) || !issueDatePrompt) return false;
  const cases = extractCases(prompt).length ? extractCases(prompt) : (state?.peniCases || []);
  if (!date || !cases.length) {
    await sendIssueDatePrompt(env, message.chat.id, cases, 'Не удалось распознать дату. Попробуйте ещё раз.');
    return true;
  }
  await cleanupTemporaryMessages(env, message.from?.id || message.chat.id, message.chat.id);
  const deadline = addWorkingDays(date, 5);
  const resultText = [`<b>Крайний срок: ${formatDate(deadline)}</b>`, formatPeniCompact(cases, deadline, todayUtc())].join('\n');
  await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: resultText, parse_mode: 'HTML', reply_markup: calculationResultKeyboard() });
  const vehicle = state?.utilYearContext?.vehicle || {};
  await saveApplication(env, message.from?.id || message.chat.id, {
    source: 'Расчёт пеней', calculationType: 'penalties', brand: vehicle.brand || '', model: vehicle.model || '',
    year: vehicle.year || null, vin: vehicle.vin || '', category: vehicle.category || '',
    amount: cases.length === 1 ? Number(cases[0].sum) : null, amountLabel: 'Пени'
  }, resultText, 'HTML');
  if (state?.utilYearContext) {
    await setCustomsState(env, message.from?.id || message.chat.id, {
      mode: 'util', stage: 'result', utilYearContext: state.utilYearContext
    });
  } else {
    await clearCustomsState(env, message.from?.id || message.chat.id);
  }
  return true;
}

async function sendCustomsCatalogPrompt(
  env, chatId, customsDuty, mode = 'passenger', customsCcm = null,
  customsValue = null, customsFee = null, customsEnteredValue = null,
  customsCurrency = null, customsCurrencyRate = null, customsEuroRate = null,
  customsFeeRange = null
) {
  const previous = await getCustomsState(env, chatId);
  const back = mode === 'electric'
    ? 'customs:electric'
    : mode === 'pickup'
      ? 'customs:pickup'
    : mode === 'under3'
      ? 'customs:under3'
      : 'customs:over3';
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: (mode === 'electric'
      ? ['Введите марку, полную модель и год выпуска автомобиля, чтобы я смог подобрать его в шаблоне СЭП.']
      : mode === 'pickup'
        ? ['Введите марку, полную модель и год выпуска пикапа, чтобы я смог подобрать его в шаблоне СЭП.']
      : [
        mode === 'under3'
        ? '<b>Найдём автомобиль для полного расчёта</b>'
        : '<b>Теперь рассчитаем утилизационный сбор</b>',
        '',
        'Введите марку, полную модель и год выпуска автомобиля.'
      ]).join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([], back)
  });
  await setCustomsState(env, chatId, {
    ...previous,
    stage: 'catalog-input', mode, customsDuty, customsCcm, customsValue, customsFee,
    customsEnteredValue, customsCurrency, customsCurrencyRate, customsEuroRate, customsFeeRange,
    cleanupMessageIds: mergeCustomsMessageIds(previous?.cleanupMessageIds, sent.message_id)
  });
  return sent;
}

function pickupAgeResolution(year) {
  const ageInYears = todayUtc().getUTCFullYear() - Number(year);
  if (ageInYears < 3) return { ageGroup: '0-3' };
  if (ageInYears === 3) return { choices: [['0-3', '0–3 года'], ['3-5', '3–5 лет']] };
  if (ageInYears < 5) return { ageGroup: '3-5' };
  if (ageInYears === 5) return { choices: [['3-5', '3–5 лет'], ['5-7', '5–7 лет']] };
  if (ageInYears < 7) return { ageGroup: '5-7' };
  if (ageInYears === 7) return { choices: [['5-7', '5–7 лет'], ['7+', '7 лет и старше']] };
  return { ageGroup: '7+' };
}

function pickupFuelRows(ageGroup) {
  return [[
    { text: 'Бензин', callback_data: `customs:pickup:fuel:${ageGroup}:petrol` },
    { text: 'Дизель', callback_data: `customs:pickup:fuel:${ageGroup}:diesel` }
  ]];
}

async function sendPickupFuelPrompt(env, chatId, userId, state, ageGroup) {
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: [
      '🛻 <b>Пикап найден в шаблоне СЭП</b>',
      '',
      `<b>Автомобиль:</b> ${escapeHtml([state.pickupBrand, state.pickupModel].filter(Boolean).join(' '))}`,
      `<b>Год выпуска:</b> ${state.pickupYear}`,
      `<b>Полная масса по шаблону СЭП:</b> ${state.pickupMass} кг`,
      `Возрастная группа на дату оформления: ${escapeHtml(ageGroup)}`,
      '',
      'Выберите тип топлива:'
    ].join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard(pickupFuelRows(ageGroup), 'customs:pickup')
  });
  await setCustomsState(env, userId, {
    ...state,
    stage: 'pickup-fuel',
    mode: 'pickup',
    ageGroup,
    cleanupMessageIds: [sent.message_id]
  });
  return sent;
}

async function sendPickupAgePrompt(env, chatId, userId, state, choices) {
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: [
      '🛻 <b>Пикап найден в шаблоне СЭП</b>',
      '',
      `<b>Автомобиль:</b> ${escapeHtml([state.pickupBrand, state.pickupModel].filter(Boolean).join(' '))}`,
      `<b>Год выпуска:</b> ${state.pickupYear}`,
      `<b>Полная масса по шаблону СЭП:</b> ${state.pickupMass} кг`,
      '',
      '<b>Укажите, сколько полных лет автомобилю по дате выпуска на дату таможенного оформления.</b>',
      'Это нужно для расчёта.'
    ].join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([choices.map(([value, text]) => ({ text, callback_data: `customs:pickup:age:${value}` }))], 'customs:pickup')
  });
  await setCustomsState(env, userId, {
    ...state,
    stage: 'pickup-age',
    mode: 'pickup',
    cleanupMessageIds: [sent.message_id]
  });
  return sent;
}

async function sendUnder3CatalogPrompt(env, chatId, userId = chatId, notice = '') {
  const lines = [
    '🚗 <b>Автомобили до 3 лет</b>',
    ''
  ];
  if (notice) lines.push(`<b>${escapeHtml(notice)}</b>`, '');
  lines.push(
    'Сначала найдём автомобиль в шаблоне СЭП.',
    '',
    '<b>Введите марку, модель и год выпуска автомобиля.</b>',
    'Если право на льготу уже известно, выберите «Льготный утильсбор».'
  );
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([
      [{ text: 'Льготный утильсбор', callback_data: 'customs:under3:personal' }],
      [{ text: '🔄 Начать сначала', callback_data: 'customs:under3' }]
    ], 'customs:start')
  });
  await setCustomsState(env, userId, {
    stage: 'catalog-input',
    mode: 'under3',
    cleanupMessageIds: [sent.message_id]
  });
  await trackTemporaryMessage(env, userId, sent.message_id);
  return sent;
}

function electricCustomsVehicleLines(candidate, requestedWeight = null) {
  const power = electricCustomsPowerDetails(candidate);
  const lines = [
    `<b>Автомобиль:</b> ${escapeHtml(candidate.brand + ' ' + candidate.model)}, ${candidate.year}`,
    `<b>Тип автомобиля:</b> ${power.vehicleType}`
  ];
  if (power.combustionKw) {
    lines.push(`<b>Максимальная мощность ДВС:</b> ${formatKw(power.combustionKw)}`);
  }
  const exciseFormula = power.combustionKw
    ? `${power.combustionKw} + ${power.electricKw} = `
    : '';
  lines.push(
    `<b>30-минутная мощность электромоторов:</b> ${formatKw(power.electricKw)}`,
    `<b>Суммарная мощность для акциза:</b> ${exciseFormula}${formatPower(power.excisePowerKw)}`,
    `<b>Мощность для утильсбора:</b> ${formatPower(power.utilPowerKw)} (30-минутная)`
  );
  const weight = requestedWeight || candidate.mass;
  if (weight) lines.push(`<b>Технически допустимая масса:</b> ${weight} кг`);
  return lines;
}

function electricCustomsCurrencyText(candidate, requestedWeight = null, sourceParsed = null) {
  const lines = [
    '✅ <b>Автомобиль и мощности определены</b>',
    '',
    ...electricCustomsVehicleLines(candidate, requestedWeight),
    '',
    '<b>Выберите валюту, в которой будете указывать стоимость автомобиля.</b>',
    'Бот автоматически пересчитает сумму в рубли по курсу ЦБ РФ.'
  ];
  if (sourceParsed) lines.push('', catalogNavigationLine(sourceParsed));
  return lines.join('\n');
}

function electricCustomsCurrencyKeyboard(rowIndex, requestedWeight, backCallback = 'catalog:back:search') {
  const callback = code => `customs:electric:currency:${rowIndex}:${requestedWeight || 0}:${code}`;
  return customsKeyboard([
    [
      { text: ELECTRIC_CUSTOMS_CURRENCIES.RUB.button, callback_data: callback('RUB') },
      { text: ELECTRIC_CUSTOMS_CURRENCIES.USD.button, callback_data: callback('USD') }
    ],
    [
      { text: ELECTRIC_CUSTOMS_CURRENCIES.EUR.button, callback_data: callback('EUR') },
      { text: ELECTRIC_CUSTOMS_CURRENCIES.CNY.button, callback_data: callback('CNY') }
    ],
    [{ text: ELECTRIC_CUSTOMS_CURRENCIES.KRW.button, callback_data: callback('KRW') }]
  ], backCallback);
}

function customsCurrencyKeyboard(flow, backCallback = 'customs:start') {
  const callback = code => `customs:currency:${flow}:${code}`;
  return customsKeyboard([
    [
      { text: ELECTRIC_CUSTOMS_CURRENCIES.RUB.button, callback_data: callback('RUB') },
      { text: ELECTRIC_CUSTOMS_CURRENCIES.USD.button, callback_data: callback('USD') }
    ],
    [
      { text: ELECTRIC_CUSTOMS_CURRENCIES.EUR.button, callback_data: callback('EUR') },
      { text: ELECTRIC_CUSTOMS_CURRENCIES.CNY.button, callback_data: callback('CNY') }
    ],
    [{ text: ELECTRIC_CUSTOMS_CURRENCIES.KRW.button, callback_data: callback('KRW') }]
  ], backCallback);
}

async function sendCustomsCurrencyPrompt(env, chatId, userId, flow, lines, state, backCallback) {
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: [
      ...lines,
      '',
      '<b>Выберите валюту, в которой будете указывать стоимость автомобиля.</b>',
      'Бот автоматически пересчитает сумму в рубли по курсу ЦБ РФ.'
    ].join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsCurrencyKeyboard(flow, backCallback)
  });
  await setCustomsState(env, userId, {
    ...state,
    stage: `${flow}-currency`,
    cleanupMessageIds: mergeCustomsMessageIds(state?.cleanupMessageIds, sent.message_id)
  });
  return sent;
}

function over3CustomsFeeKeyboard() {
  return customsKeyboard(
    OVER3_CUSTOMS_FEE_BRACKETS.map(item => [{
      text: `${item.label} · ${formatMoney(item.fee)}`,
      callback_data: `customs:over3:fee:${item.id}`
    }]),
    'customs:over3'
  );
}

async function sendOver3CustomsFeePrompt(env, chatId, userId, result, state) {
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: [
      '<b>Пошлина по объёму двигателя рассчитана.</b>',
      `Сумма пошлины: <b>${formatMoney(result.duty)}</b>`,
      '',
      'Стоимость на пошлину не влияет. Выберите диапазон для расчёта таможенного сбора за операции:'
    ].join('\n'),
    parse_mode: 'HTML',
    reply_markup: over3CustomsFeeKeyboard()
  });
  await setCustomsState(env, userId, {
    ...state,
    stage: 'over3-fee',
    cleanupMessageIds: mergeCustomsMessageIds(state?.cleanupMessageIds, sent.message_id)
  });
  return sent;
}

function over3DutyResultLines(state) {
  const { ageGroup, customsCcm, customsDuty, customsFee, customsFeeRange, customsEuroRate } = state;
  const details = customsFeeRange
    ? [`Диапазон таможенной стоимости: ${customsFeeRange}`]
    : customsValueLines(state.customsEnteredValue, electricCustomsCurrency(state.customsCurrency),
      state.customsCurrencyRate, state.customsValue);
  const { euroPerCc } = calculatePassengerOver3({ ageGroup, engineCc: customsCcm, euroRate: customsEuroRate });
  return [
    `Возраст: ${ageGroup === '3-5' ? 'от 3 до 5 лет' : 'старше 5 лет'}`,
    `Объём двигателя: ${customsCcm} см³`,
    ...details,
    `Ставка: ${euroPerCc} €/см³`,
    `<b>Таможенная пошлина: ${formatMoney(customsDuty)}</b>`,
    `Таможенный сбор за операции: ${formatMoney(customsFee)}`,
    `<b>Таможенные платежи всего: ${formatMoney(customsDuty + customsFee)}</b>`,
    `Курс евро ЦБ РФ: ${customsEuroRate.toFixed(4)} ₽`,
    '',
    customsFeeRange
      ? '<i>Диапазон используется только для предварительного расчёта сбора. Итоговую таможенную стоимость определяет таможенный орган.</i>'
      : '<i>Расчёт предварительный.</i>'
  ];
}

async function sendOver3DutyResult(env, chatId, userId, state) {
  const { customsDuty, customsCcm } = state;
  const util = selectPassengerPersonalUtil(customsCcm, 'old');
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: ['✅ <b>Таможенный платёж рассчитан</b>', '', ...over3DutyResultLines(state)].join('\n'),
    parse_mode: 'HTML',
    reply_markup: customsKeyboard([
      ...(util ? [[{ text: 'Льготный утильсбор', callback_data: 'customs:over3:personal' }]] : []),
      [{ text: 'Перейти к расчёту утильсбора', callback_data: `customs:catalog:${customsDuty}:${customsCcm}` }]
    ], 'customs:over3')
  });
  await setCustomsState(env, userId, {
    ...state,
    stage: 'customs-duty-ready',
    mode: 'passenger',
    customsDutyMessageId: sent.message_id,
    cleanupMessageIds: [sent.message_id]
  });
}

async function showElectricCustomsCurrencyPrompt(env, message, candidate, requestedWeight = null, backCallback = 'catalog:back:search', sourceParsed = null) {
  return telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: electricCustomsCurrencyText(candidate, requestedWeight, sourceParsed),
    parse_mode: 'HTML',
    reply_markup: electricCustomsCurrencyKeyboard(candidate.rowIndex, requestedWeight || candidate.mass, backCallback)
  });
}

async function sendElectricCustomsCurrencyPrompt(env, chatId, userId, candidate, requestedWeight = null) {
  const source = parseCatalogQuery(candidate.brand + ' ' + candidate.model + ' ' + candidate.year);
  await setCustomsState(env, userId, { stage: 'catalog-input', mode: 'electric' });
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: electricCustomsCurrencyText(candidate, requestedWeight, source),
    parse_mode: 'HTML',
    reply_markup: electricCustomsCurrencyKeyboard(candidate.rowIndex, requestedWeight || candidate.mass)
  });
  await trackTemporaryMessage(env, userId, sent.message_id);
  return sent;
}

function under3ElectricRedirectText(candidate, requestedWeight = null, sourceParsed = null) {
  const lines = [
    '⚠️ <b>Неправильно выбран раздел для расчёта</b>',
    '',
    catalogCandidateDescription(candidate, requestedWeight),
    '',
    'Выбранный автомобиль — <b>электромобиль</b>. Объём двигателя для него не используется.',
    '',
    'Для правильного расчёта перейдите в раздел «Электро и последовательные гибриды».'
  ];
  if (sourceParsed) lines.push('', catalogNavigationLine(sourceParsed));
  return lines.join('\n');
}

function under3ElectricRedirectKeyboard(candidate, requestedWeight = null, backCallback = 'customs:under3') {
  return customsKeyboard([[
    {
      text: '🪫 Перейти в «Электро/гибриды»',
      callback_data: `customs:electric:route:${candidate.rowIndex}:${requestedWeight || candidate.mass || 0}`
    }
  ]], backCallback);
}

async function showUnder3ElectricRedirect(env, message, candidate, requestedWeight, backCallback, sourceParsed) {
  return telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: under3ElectricRedirectText(candidate, requestedWeight, sourceParsed),
    parse_mode: 'HTML',
    reply_markup: under3ElectricRedirectKeyboard(candidate, requestedWeight, backCallback)
  });
}

async function sendUnder3ElectricRedirect(env, chatId, userId, candidate, requestedWeight, sourceParsed) {
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: under3ElectricRedirectText(candidate, requestedWeight, sourceParsed),
    parse_mode: 'HTML',
    reply_markup: under3ElectricRedirectKeyboard(candidate, requestedWeight)
  });
  await setCustomsState(env, userId, {
    stage: 'catalog-input',
    mode: 'under3',
    cleanupMessageIds: [sent.message_id]
  });
  await trackTemporaryMessage(env, userId, sent.message_id);
  return sent;
}

async function sendElectricCustomsValuePrompt(env, chatId, candidate, requestedWeight, currencyCode, cleanupMessageIds = []) {
  const currency = electricCustomsCurrency(currencyCode);
  if (!currency) throw new Error('Неизвестная валюта стоимости');
  return sendCustomsPrompt(env, chatId, [
    `<b>Введите предполагаемую стоимость автомобиля в ${currency.name}.</b>`,
    `<i>Выбрано: ${currency.button} (${currency.code}). Можно написать: 8 млн, 8m, 500 тыс. или 800 000.</i>`
  ], `Стоимость в ${currency.code}`, {
    stage: 'electric-value', rowIndex: candidate.rowIndex,
    requestedWeight: requestedWeight || candidate.mass || null,
    currency: currency.code,
    cleanupMessageIds
  });
}

async function handleCustomsCallback(env, query) {
  const message = query.message;
  const data = query.data;
  if (data === 'customs:result:menu') {
    await clearCustomsState(env, query.from?.id || message.chat.id);
    return sendMenu(env, message.chat.id);
  }
  if (data === 'customs:result:new') {
    await clearCustomsState(env, query.from?.id || message.chat.id);
    return sendCustomsIntro(env, message.chat.id);
  }
  if (data === 'customs:over3:personal:edit') {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    if (state?.stage !== 'customs-personal-ready' || state.customsDutyMessageId !== message.message_id) {
      return sendCustomsNotice(env, message.chat.id, 'Откройте свежий результат таможенного расчёта.');
    }
    const { ageGroup, customsCcm: engineCc, customsDuty, customsEuroRate: euroRate, customsCurrency } = state;
    await cleanupCustomsMessages(env, userId, message.chat.id);
    const draft = { ageGroup, engineCc, customsDuty, euroRate };
    if (state.customsFeeRange) {
      return sendOver3CustomsFeePrompt(env, message.chat.id, userId, { duty: customsDuty }, draft);
    }
    const currency = electricCustomsCurrency(customsCurrency);
    return sendCustomsPrompt(env, message.chat.id, [
      `<b>Исправьте предполагаемую таможенную стоимость автомобиля в ${currency.name}.</b>`
    ], `Стоимость в ${currency.code}`, { ...draft, currency: currency.code, stage: 'over3-value', backCallback: 'customs:over3' });
  }
  if (data === 'customs:over3:personal') {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    const util = selectPassengerPersonalUtil(state?.customsCcm, 'old');
    if (!util || state?.stage !== 'customs-duty-ready' || state.customsDutyMessageId !== message.message_id) {
      return sendCustomsNotice(env, message.chat.id, 'Откройте свежий результат таможенного расчёта.');
    }
    const { customsDuty, customsFee, customsCcm } = state;
    const text = [
      '✅ <b>Предварительный таможенный расчёт</b>',
      '',
      ...over3DutyResultLines(state),
      ...personalCustomsTotalLines(util, customsDuty, customsFee)
    ].join('\n');
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text,
      parse_mode: 'HTML',
      reply_markup: customsResultKeyboard([
        { text: 'Перейти к расчёту утильсбора', callback_data: `customs:catalog:${customsDuty}:${customsCcm}` }
      ], [{
        text: state.customsFeeRange ? '← Исправить диапазон' : '← Исправить стоимость',
        callback_data: 'customs:over3:personal:edit'
      }])
    });
    await setCustomsState(env, userId, { ...state, stage: 'customs-personal-ready', cleanupMessageIds: [] });
    return archivePersonalCustomsResult(env, userId, state, util, text);
  }
  const under3PersonalStep = data.match(/^customs:under3:personal:(currency|edit):(\d+(?:\.\d+)?)(?::(RUB|USD|EUR|CNY|KRW))?$/);
  if (under3PersonalStep) {
    const userId = query.from?.id || message.chat.id;
    const ccm = Number(under3PersonalStep[2]);
    if (!selectPassengerPersonalUtil(ccm, 'new')) return sendCustomsNotice(env, message.chat.id, 'Укажите объём двигателя до 3000 см³.');
    await cleanupCustomsMessages(env, userId, message.chat.id);
    if (under3PersonalStep[1] === 'currency') {
      return sendCustomsCurrencyPrompt(env, message.chat.id, userId, 'under3-personal', [
        `Объём двигателя: ${ccm} см³`
      ], { engineCc: ccm }, 'customs:under3:personal');
    }
    const currency = electricCustomsCurrency(under3PersonalStep[3]);
    if (!currency) return sendCustomsNotice(env, message.chat.id, 'Выберите валюту стоимости автомобиля.');
    return sendCustomsPrompt(env, message.chat.id, [
      `<b>Исправьте предполагаемую таможенную стоимость автомобиля в ${currency.name}.</b>`
    ], `Стоимость в ${currency.code}`, {
      engineCc: ccm, currency: currency.code, stage: 'under3-personal-value',
      backCallback: `customs:under3:personal:currency:${ccm}`
    });
  }
  if (data === 'customs:under3:personal') {
    const userId = query.from?.id || message.chat.id;
    await cleanupCustomsMessages(env, userId, message.chat.id);
    return sendCustomsPrompt(env, message.chat.id, [
      '<b>Льготный утильсбор для автомобиля до 3 лет</b>',
      PERSONAL_CUSTOMS_CONDITION,
      '',
      '<b>Укажите точный объём двигателя в см³.</b>',
      '<i>Например: 1998</i>'
    ], 'Объём двигателя, см³', { stage: 'under3-personal-volume', backCallback: 'customs:under3' });
  }
  const editUnder3Value = data.match(/^customs:under3:edit:(\d+):(\d+(?:\.\d+)?):(\d+(?:\.\d+)?):(RUB|USD|EUR|CNY|KRW)$/);
  if (editUnder3Value) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(editUnder3Value[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    const currency = electricCustomsCurrency(editUnder3Value[4]);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    return sendCustomsPrompt(env, message.chat.id, [
      `<b>Исправьте предполагаемую таможенную стоимость автомобиля в ${currency.name}.</b>`,
      `<i>Выбрано: ${currency.button} (${currency.code}). Можно написать: 8 млн, 8m, 500 тыс. или 800 000.</i>`
    ], `Стоимость в ${currency.code}`, {
      stage: 'under3-selected-value',
      rowIndex: candidate.rowIndex,
      requestedWeight: Number(editUnder3Value[2]) || candidate.mass || null,
      engineCc: Number(editUnder3Value[3]),
      currency: currency.code
    });
  }
  const editElectricValue = data.match(/^customs:electric:edit:(\d+):(\d+(?:\.\d+)?)$/);
  if (editElectricValue) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(editElectricValue[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    electricCustomsPowerDetails(candidate);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await cleanupTemporaryMessages(env, userId, message.chat.id);
    return sendElectricCustomsCurrencyPrompt(
      env, message.chat.id, userId, candidate,
      Number(editElectricValue[2]) || candidate.mass || null
    );
  }
  const editPickupValue = data.match(/^customs:pickup:edit:(\d+):(\d+(?:\.\d+)?):(0-3|3-5|5-7|7\+):(petrol|diesel):(\d+(?:\.\d+)?):(RUB|USD|EUR|CNY|KRW)$/);
  if (editPickupValue) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(editPickupValue[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    const currency = electricCustomsCurrency(editPickupValue[6]);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    return sendCustomsPrompt(env, message.chat.id, [
      `<b>Исправьте предполагаемую таможенную стоимость пикапа в ${currency.name}.</b>`,
      `<i>Выбрано: ${currency.button} (${currency.code}). Можно написать: 8 млн, 8m, 500 тыс. или 800 000.</i>`
    ], `Стоимость в ${currency.code}`, {
      stage: 'pickup-value',
      currency: currency.code,
      ageGroup: editPickupValue[3],
      fuel: editPickupValue[4],
      engineCc: Number(editPickupValue[5]),
      pickupRowIndex: candidate.rowIndex,
      pickupMass: Number(editPickupValue[2]),
      pickupBrand: candidate.brand,
      pickupModel: candidate.model,
      pickupYear: candidate.year
    });
  }
  const electricCurrency = data.match(/^customs:electric:currency:(\d+):(\d+(?:\.\d+)?):(RUB|USD|EUR|CNY|KRW)$/);
  if (electricCurrency) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(electricCurrency[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    electricCustomsPowerDetails(candidate);
    await discardWorkingCard(env, message, userId);
    return sendElectricCustomsValuePrompt(
      env,
      message.chat.id,
      candidate,
      Number(electricCurrency[2]) || candidate.mass || null,
      electricCurrency[3]
    );
  }
  const customsCurrency = data.match(/^customs:currency:(under3-personal|under3|over3|pickup):(RUB|USD|EUR|CNY|KRW)$/);
  if (customsCurrency) {
    const userId = query.from?.id || message.chat.id;
    const flow = customsCurrency[1];
    const currency = electricCustomsCurrency(customsCurrency[2]);
    const state = await getCustomsState(env, userId);
    if (!currency || state?.stage !== `${flow}-currency`) {
      throw new Error('Шаг выбора валюты устарел. Начните расчёт заново.');
    }
    const valueStage = {
      under3: 'under3-selected-value',
      'under3-personal': 'under3-personal-value',
      over3: 'over3-value',
      pickup: 'pickup-value'
    }[flow];
    const objectName = flow === 'pickup' ? 'пикапа' : 'автомобиля';
    await discardWorkingCard(env, message, userId);
    return sendCustomsPrompt(env, message.chat.id, [
      `<b>Введите предполагаемую таможенную стоимость ${objectName} в ${currency.name}.</b>`,
      `<i>Выбрано: ${currency.button} (${currency.code}). Можно написать: 8 млн, 8m, 500 тыс. или 800 000.</i>`
    ], `Стоимость в ${currency.code}`, {
      ...state,
      stage: valueStage,
      ...(flow === 'under3-personal' ? { backCallback: `customs:under3:personal:currency:${state.engineCc}` } : {}),
      currency: currency.code
    });
  }
  const electricRoute = data.match(/^customs:electric:route:(\d+):(\d+(?:\.\d+)?)$/);
  if (electricRoute) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(electricRoute[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    electricCustomsPowerDetails(candidate);
    const requestedWeight = Number(electricRoute[2]) || candidate.mass || null;
    const source = parseCatalogQuery(candidate.brand + ' ' + candidate.model + ' ' + candidate.year);
    source.customsMode = 'electric';
    await setCustomsState(env, userId, { stage: 'catalog-input', mode: 'electric' });
    return showElectricCustomsCurrencyPrompt(
      env,
      message,
      candidate,
      requestedWeight,
      `catalog:back:variants:${candidate.rowIndex}`,
      source
    );
  }
  const under3Volume = data.match(/^customs:under3:volume:(\d+):(\d+(?:\.\d+)?)$/);
  if (under3Volume) {
    const userId = query.from?.id || message.chat.id;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(under3Volume[1]), message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    const requestedWeight = Number(under3Volume[2]) || candidate.mass || null;
    await discardWorkingCard(env, message, userId);
    return sendCustomsPrompt(env, message.chat.id, [
      '✅ <b>Автомобиль выбран</b>',
      '',
      catalogCandidateDescription(candidate, requestedWeight),
      '',
      '<b>Укажите точный объём двигателя в см³.</b>',
      '<i>Например: 1998</i>'
    ], 'Объём двигателя, см³', {
      stage: 'under3-selected-volume',
      rowIndex: candidate.rowIndex,
      requestedWeight
    });
  }
  if (data === 'customs:start') return showCustomsIntro(env, message);
  if (data === 'customs:under3') {
    const userId = query.from?.id || message.chat.id;
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await discardWorkingCard(env, message, userId);
    return sendUnder3CatalogPrompt(env, message.chat.id, userId);
  }
  if (data === 'customs:over3') {
    await cleanupCustomsMessages(env, query.from?.id || message.chat.id, message.chat.id, message.message_id);
    return editCustomsScreen(env, message, [
      '🚙 <b>Автомобили старше 3 лет</b>',
      '',
      'Для автомобилей категории M1, кроме электромобилей и последовательных гибридов, пошлина рассчитывается по объёму двигателя.',
      '',
      'Выберите возрастную группу:'
    ].join('\n'), [
      [{ text: 'От 3 до 5 лет', callback_data: 'customs:over3:3-5' }],
      [{ text: 'Старше 5 лет', callback_data: 'customs:over3:5+' }]
    ]);
  }
  const over3 = data.match(/^customs:over3:(3-5|5\+)$/);
  if (over3) {
    await discardWorkingCard(env, message, query.from?.id || message.chat.id);
    return sendCustomsPrompt(env, message.chat.id, [
      '<b>Укажите точный объём двигателя в см³.</b>',
      '<i>Например: 1998</i>'
    ], 'Объём двигателя, см³', {
      stage: 'over3-volume', ageGroup: over3[1], cleanupMessageIds: [message.message_id]
    });
  }
  const over3Fee = data.match(/^customs:over3:fee:(450-1200|1200-2700|2700-4200|4200-5500|5500-10000|10000-plus)$/);
  if (over3Fee) {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    const bracket = OVER3_CUSTOMS_FEE_BRACKETS.find(item => item.id === over3Fee[1]);
    const ccm = parsePositiveNumber(state?.engineCc);
    const duty = parsePositiveNumber(state?.customsDuty);
    const rate = parsePositiveNumber(state?.euroRate);
    const ageGroup = state?.ageGroup;
    if (!bracket || !ccm || !duty || !rate || !['3-5', '5+'].includes(ageGroup) || state?.stage !== 'over3-fee') {
      throw new Error('Шаг выбора диапазона устарел. Начните расчёт заново.');
    }
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await sendOver3DutyResult(env, message.chat.id, userId, {
      ageGroup, customsDuty: duty, customsCcm: ccm, customsFee: bracket.fee,
      customsFeeRange: bracket.label, customsEuroRate: rate
    });
    return;
  }
  if (data === 'customs:electric') {
    await cleanupCustomsMessages(env, query.from?.id || message.chat.id, message.chat.id, message.message_id);
    return editCustomsScreen(env, message, [
      '⚡ <b>Электромобили и последовательные гибриды</b>',
      '',
      '🪫 Расчёт таможенных платежей зависит от стоимости автомобиля, при этом для расчёта также нужна его мощность в кВт.'
    ].join('\n'), [[{ text: 'Выбрать автомобиль', callback_data: 'customs:electric:car' }]]);
  }
  if (data === 'customs:electric:car') {
    await setCustomsState(env, query.from?.id || message.chat.id, { cleanupMessageIds: [message.message_id] });
    await discardWorkingCard(env, message, query.from?.id || message.chat.id);
    return sendCustomsCatalogPrompt(env, message.chat.id, null, 'electric');
  }
  if (data === 'customs:pickup') {
    await cleanupCustomsMessages(env, query.from?.id || message.chat.id, message.chat.id, message.message_id);
    return editCustomsScreen(env, message, [
      '🛻 <b>Пикапы</b>',
      '',
      '💰 Расчёт таможенных платежей зависит от стоимости автомобиля.',
      '',
      '🧰 Сначала найдём пикап в шаблоне СЭП: так бот определит год выпуска и полную массу.',
      '',
      'Затем уточним возраст на дату таможенного оформления и тип топлива.'
    ].join('\n'), [[{ text: 'Выбрать пикап', callback_data: 'customs:pickup:car' }]]);
  }
  if (data === 'customs:pickup:car') {
    const userId = query.from?.id || message.chat.id;
    await setCustomsState(env, userId, { stage: 'catalog-input', mode: 'pickup' });
    await discardWorkingCard(env, message, userId);
    return sendCustomsCatalogPrompt(env, message.chat.id, null, 'pickup');
  }
  const pickupAge = data.match(/^customs:pickup:age:(0-3|3-5|5-7|7\+)$/);
  if (pickupAge) {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    if (state?.stage !== 'pickup-age') throw new Error('Шаг выбора возраста устарел. Начните расчёт заново.');
    await setCustomsState(env, userId, { ...state, stage: 'pickup-fuel', ageGroup: pickupAge[1] });
    return editCustomsScreen(env, message, [
      '🛻 <b>Пикап ' + escapeHtml(pickupAge[1]) + '</b>',
      '',
      'Выберите тип топлива:'
    ].join('\n'), pickupFuelRows(pickupAge[1]), 'customs:pickup');
  }
  const pickupFuel = data.match(/^customs:pickup:fuel:(0-3|3-5|5-7|7\+):(petrol|diesel)$/);
  if (pickupFuel) {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    if (state?.stage !== 'pickup-fuel' || state.ageGroup !== pickupFuel[1] || !state.pickupMass) {
      throw new Error('Шаг выбора топлива устарел. Начните расчёт заново.');
    }
    await discardWorkingCard(env, message, userId);
    return sendCustomsCurrencyPrompt(env, message.chat.id, userId, 'pickup', [
      '🛻 <b>Стоимость пикапа</b>',
      '',
      `<b>Автомобиль:</b> ${escapeHtml([state.pickupBrand, state.pickupModel].filter(Boolean).join(' '))}`,
      `<b>Год выпуска:</b> ${state.pickupYear}`,
      `<b>Полная масса по шаблону СЭП:</b> ${state.pickupMass} кг`,
      `Возрастная группа на дату оформления: ${escapeHtml(state.ageGroup)}`,
      `Топливо: ${pickupFuel[2] === 'petrol' ? 'бензин' : 'дизель'}`
    ], {
      ...state,
      fuel: pickupFuel[2]
    }, 'customs:pickup');
  }
  const pickupVehicle = data.match(/^customs:pickup:vehicle:(\d+):(\d+(?:\.\d+)?)$/);
  if (pickupVehicle) {
    const userId = query.from?.id || message.chat.id;
    const state = await getCustomsState(env, userId);
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(pickupVehicle[1]), message.chat.id);
    const mass = Number(pickupVehicle[2]) || candidate?.mass;
    if (!candidate || !mass || state?.stage !== 'catalog-input' || state.mode !== 'pickup') {
      throw new Error('Шаг выбора пикапа устарел. Начните расчёт заново.');
    }
    await discardWorkingCard(env, message, userId);
    const pickupState = {
      pickupMass: mass,
      pickupRowIndex: candidate.rowIndex,
      pickupBrand: candidate.brand,
      pickupModel: candidate.model,
      pickupYear: candidate.year
    };
    const age = pickupAgeResolution(candidate.year);
    if (age.ageGroup) return sendPickupFuelPrompt(env, message.chat.id, userId, pickupState, age.ageGroup);
    return sendPickupAgePrompt(env, message.chat.id, userId, pickupState, age.choices);
  }
  const catalog = data.match(/^customs:catalog:(\d+):(\d+(?:\.\d+)?)$/);
  if (catalog) {
    const state = await getCustomsState(env, query.from?.id || message.chat.id);
    await cleanupCustomsMessages(env, query.from?.id || message.chat.id, message.chat.id);
    return sendCustomsCatalogPrompt(
      env, message.chat.id, Number(catalog[1]), 'passenger', Number(catalog[2]),
      state?.customsValue || null, state?.customsFee || null,
      state?.customsEnteredValue || null, state?.customsCurrency || null,
      state?.customsCurrencyRate || null, state?.customsEuroRate || null,
      state?.customsFeeRange || null
    );
  }
  if (data === 'customs:advice') {
    return editCustomsScreen(env, message, [
      '💡 <b>Какой автомобиль выгоднее?</b>',
      '',
      'Нельзя сравнивать автомобили только по таможенной пошлине: возрастная группа с меньшей пошлиной может дать значительно больший утильсбор.',
      '',
      'Корректное сравнение — это таможенный платёж + утильсбор по конкретной модели, году, объёму и мощности.',
      '',
      'ИИ-консультанта добавим отдельным следующим этапом.'
    ].join('\n'), [[{ text: '☎️ Получить консультацию', callback_data: 'info:contact' }]]);
  }
}

async function handleCustomsReply(env, message) {
  const userId = message.from?.id || message.chat?.id;
  const state = await getCustomsState(env, userId);
  const stage = state?.stage;
  const mode = state?.mode;
  if (!stage) return false;
  await trackCustomsMessages(
    env,
    userId,
    state,
    state.declarationRichCard ? null : message.reply_to_message?.message_id
  );

  if (stage === 'catalog-input' && ['passenger', 'electric', 'under3', 'pickup'].includes(mode)) {
    const parsed = parseCatalogQuery(message.text);
    if (!parsed) {
      if (mode === 'under3') {
        await cleanupCustomsMessages(env, userId, message.chat.id);
        await cleanupTemporaryMessages(env, userId, message.chat.id);
        await sendUnder3CatalogPrompt(
          env,
          message.chat.id,
          userId,
          'Укажите марку, модель и четырёхзначный год выпуска.'
        );
        return true;
      }
      await sendCustomsNotice(env, message.chat.id, 'Укажите марку, полную модель и четырёхзначный год выпуска.');
      await sendCustomsCatalogPrompt(
        env,
        message.chat.id,
        state.customsDuty,
        mode,
        state.customsCcm,
        state.customsValue,
        state.customsFee,
        state.customsEnteredValue,
        state.customsCurrency,
        state.customsCurrencyRate,
        state.customsEuroRate,
        state.customsFeeRange
      );
      return true;
    }
    parsed.customsMode = mode;
    parsed.customsDuty = state.customsDuty;
    parsed.customsCcm = state.customsCcm;
    parsed.customsValue = state.customsValue;
    parsed.customsFee = state.customsFee;
    parsed.customsFeeRange = state.customsFeeRange;
    parsed.customsEnteredValue = state.customsEnteredValue;
    parsed.customsCurrency = state.customsCurrency;
    parsed.customsCurrencyRate = state.customsCurrencyRate;
    parsed.customsEuroRate = state.customsEuroRate;
    parsed.pickupAgeGroup = state.ageGroup;
    parsed.pickupFuel = state.fuel;
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await setCustomsState(env, userId, {
      stage: 'catalog-input', mode,
      customsDuty: state.customsDuty, customsCcm: state.customsCcm,
      customsValue: state.customsValue, customsFee: state.customsFee,
      customsFeeRange: state.customsFeeRange,
      customsEnteredValue: state.customsEnteredValue,
      customsCurrency: state.customsCurrency,
      customsCurrencyRate: state.customsCurrencyRate,
      customsEuroRate: state.customsEuroRate,
      ageGroup: state.ageGroup,
      fuel: state.fuel
    });
    await runCatalogTextSearch(env, message, parsed);
    return true;
  }

  if (stage === 'under3-personal-volume') {
    const ccm = parsePositiveNumber(message.text);
    if (!selectPassengerPersonalUtil(ccm, 'new')) {
      await sendCustomsNotice(env, message.chat.id, 'Укажите объём двигателя от 1 до 3000 см³. Например, 1998.');
      return true;
    }
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await sendCustomsCurrencyPrompt(env, message.chat.id, userId, 'under3-personal', [
      `Объём двигателя: ${ccm} см³`
    ], { engineCc: ccm }, 'customs:under3:personal');
    return true;
  }

  if (stage === 'under3-personal-value') {
    const enteredValue = parseCurrencyAmount(message.text);
    if (!enteredValue) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать стоимость. Напишите, например: 8 млн, 8m, 500 тыс. или 800 000.');
      return true;
    }
    const ccm = parsePositiveNumber(state.engineCc);
    const util = selectPassengerPersonalUtil(ccm, 'new');
    if (!util) throw new Error('Для этого объёма нет льготной ставки.');
    let valueDetails;
    try {
      valueDetails = await resolveCustomsValue(enteredValue, state.currency);
    } catch (error) {
      await sendCustomsNotice(env, message.chat.id, `Не удалось получить курс ЦБ РФ: ${escapeHtml(error.message || error)}. Попробуйте ещё раз позже.`);
      return true;
    }
    const { valueRub: value, currency } = valueDetails;
    const rate = await euroRate(env);
    const customs = calculatePassengerUnder3({ customsValueRub: value, engineCc: ccm, euroRate: rate });
    const fee = calculateCustomsProcessingFee(value);
    const dutyRate = customs.selectedBy === 'minimum'
      ? `${customs.minEuroPerCc} €/см³, курс ${rate.toFixed(4)} ₽`
      : `${customs.percent}%`;
    const text = [
      '✅ <b>Полный расчёт автомобиля до 3 лет</b>',
      '',
      `Объём двигателя: ${ccm} см³`,
      ...customsValueLines(enteredValue, currency, valueDetails.currencyRate, value),
      `<b>Таможенная пошлина (${dutyRate}): ${formatMoney(customs.duty)}</b>`,
      `Таможенный сбор за операции: ${formatMoney(fee)}`,
      ...personalCustomsTotalLines(util, customs.duty, fee)
    ].join('\n');
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text,
      parse_mode: 'HTML',
      reply_markup: customsResultKeyboard([
        { text: '← Исправить стоимость', callback_data: `customs:under3:personal:edit:${ccm}:${currency.code}` }
      ])
    });
    await archivePersonalCustomsResult(env, userId, {
      customsValue: value, customsDuty: customs.duty, customsFee: fee, customsCcm: ccm
    }, util, text);
    return true;
  }

  if (stage === 'under3-selected-volume') {
    const ccm = parsePositiveNumber(message.text);
    const rowIndex = Number(state.rowIndex);
    if (!ccm || !Number.isInteger(rowIndex) || rowIndex < 0) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать объём. Введите точное значение в см³, например 1998.');
      return true;
    }
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, rowIndex, message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    if (!candidate.combustionKw && candidate.electricKw) {
      const requestedWeight = parsePositiveNumber(state.requestedWeight) || candidate.mass || null;
      const source = parseCatalogQuery(candidate.brand + ' ' + candidate.model + ' ' + candidate.year);
      source.customsMode = 'under3';
      await cleanupCustomsMessages(env, userId, message.chat.id);
      await cleanupTemporaryMessages(env, userId, message.chat.id);
      await sendUnder3ElectricRedirect(env, message.chat.id, userId, candidate, requestedWeight, source);
      return true;
    }
    const requestedWeight = parsePositiveNumber(state.requestedWeight) || candidate.mass || null;
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await sendCustomsCurrencyPrompt(env, message.chat.id, userId, 'under3', [
      '✅ <b>Данные автомобиля получены</b>',
      '',
      catalogCandidateDescription(candidate, requestedWeight),
      `Объём двигателя: ${ccm} см³`,
      '',
      'Для автомобиля до 3 лет таможенный платёж рассчитывается от стоимости.'
    ], {
      rowIndex,
      requestedWeight,
      engineCc: ccm
    }, `customs:under3:volume:${rowIndex}:${requestedWeight || 0}`);
    return true;
  }

  if (stage === 'under3-selected-value') {
    const enteredValue = parseCurrencyAmount(message.text);
    const currency = electricCustomsCurrency(state.currency || 'RUB');
    const ccm = parsePositiveNumber(state.engineCc);
    const rowIndex = Number(state.rowIndex);
    if (!enteredValue || !currency || !ccm || !Number.isInteger(rowIndex) || rowIndex < 0) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать стоимость. Напишите, например: 8 млн, 8m, 500 тыс. или 800 000.');
      return true;
    }
    let valueDetails;
    try {
      valueDetails = await resolveCustomsValue(enteredValue, currency.code);
    } catch (error) {
      await sendCustomsNotice(env, message.chat.id, `Не удалось получить курс ЦБ РФ: ${escapeHtml(error.message || error)}. Попробуйте ещё раз позже.`);
      return true;
    }
    const value = valueDetails.valueRub;
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, rowIndex, message.chat.id);
    if (!candidate) throw new Error('Выбранный автомобиль больше не найден в шаблоне СЭП');
    const requestedWeight = parsePositiveNumber(state.requestedWeight) || candidate.mass || null;
    const totalKw = calculationPower(candidate, false);
    const vehicle = {
      type: 'catalog',
      brand: candidate.brand,
      model: candidate.model,
      vin: null,
      surname: null,
      year: candidate.year,
      category: 'M1',
      ccm,
      combustionKw: candidate.combustionKw,
      electricKw: candidate.electricKw ? [candidate.electricKw] : [],
      totalKw,
      maxMass: requestedWeight,
      issueDate: null,
      hybridType: 'ДВС / параллельный гибрид'
    };
    const rate = await euroRate(env);
    const customs = calculatePassengerUnder3({ customsValueRub: value, engineCc: ccm, euroRate: rate });
    const customsFee = calculateCustomsProcessingFee(value);
    const util = calculateUtil(vehicle);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    const resultText = under3CustomsResultText(candidate, vehicle, customs, customsFee, util, rate, valueDetails);
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: resultText, parse_mode: 'HTML',
      reply_markup: under3CustomsResultKeyboard(candidate.rowIndex, requestedWeight, ccm, currency.code) });
    await saveApplication(env, userId, customsApplicationFromVehicle(vehicle, util, {
      customsValue: value, customsPayments: customs.duty, customsFee
    }), resultText, 'HTML');
    await clearCustomsState(env, userId);
    return true;
  }

  if (stage === 'over3-volume') {
    const ccm = parsePositiveNumber(message.text);
    const ageGroup = state.ageGroup;
    if (!ccm || !['3-5', '5+'].includes(ageGroup)) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать объём двигателя. Введите число в см³.');
      return true;
    }
    const rate = await euroRate(env);
    const result = calculatePassengerOver3({ ageGroup, engineCc: ccm, euroRate: rate });
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await sendOver3CustomsFeePrompt(env, message.chat.id, userId, result, {
      ageGroup, engineCc: ccm, customsDuty: result.duty, euroRate: rate
    });
    return true;
  }

  if (stage === 'over3-value') {
    const enteredValue = parseCurrencyAmount(message.text);
    const currency = electricCustomsCurrency(state.currency || 'RUB');
    const ccm = parsePositiveNumber(state.engineCc);
    const duty = parsePositiveNumber(state.customsDuty);
    const ageGroup = state.ageGroup;
    if (!enteredValue || !currency || !ccm || !duty || !['3-5', '5+'].includes(ageGroup)) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать стоимость. Напишите, например: 8 млн, 8m, 500 тыс. или 800 000.');
      return true;
    }
    let valueDetails;
    try {
      valueDetails = await resolveCustomsValue(enteredValue, currency.code);
    } catch (error) {
      await sendCustomsNotice(env, message.chat.id, `Не удалось получить курс ЦБ РФ: ${escapeHtml(error.message || error)}. Попробуйте ещё раз позже.`);
      return true;
    }
    const value = valueDetails.valueRub;
    const customsFee = calculateCustomsProcessingFee(value);
    const rate = parsePositiveNumber(state.euroRate) || await euroRate(env);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    await sendOver3DutyResult(env, message.chat.id, userId, {
      ageGroup, customsDuty: duty, customsCcm: ccm, customsValue: value, customsFee,
      customsEnteredValue: enteredValue, customsCurrency: currency.code,
      customsCurrencyRate: valueDetails.currencyRate, customsEuroRate: rate
    });
    return true;
  }

  if (stage === 'electric-value') {
    const enteredValue = parseCurrencyAmount(message.text);
    const currency = electricCustomsCurrency(state.currency || 'RUB');
    const rowIndex = Number(state.rowIndex);
    const requestedWeight = parsePositiveNumber(state.requestedWeight);
    if (!enteredValue || !currency || !Number.isInteger(rowIndex) || rowIndex < 0) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать стоимость. Напишите, например: 8 млн, 8m, 500 тыс. или 800 000.');
      return true;
    }
    let currencyRate;
    try {
      currencyRate = await cbrCurrencyRate(currency.code);
    } catch (error) {
      await sendCustomsNotice(env, message.chat.id, `Не удалось получить курс ЦБ РФ: ${escapeHtml(error.message || error)}. Попробуйте ещё раз позже.`);
      return true;
    }
    const value = convertCurrencyToRub(enteredValue, currencyRate);
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, rowIndex, message.chat.id);
    const power = electricCustomsPowerDetails(candidate);
    const utilPowerKw = power.utilPowerKw;
    const excisePowerKw = power.excisePowerKw;
    const vehicle = {
      type: 'catalog', brand: candidate.brand, model: candidate.model, vin: null, surname: null,
      year: candidate.year, category: 'M1', ccm: null,
      combustionKw: candidate.combustionKw || 0,
      electricKw: [candidate.electricKw], totalKw: utilPowerKw,
      maxMass: requestedWeight || candidate.mass || null, issueDate: null,
      hybridType: power.vehicleType
    };
    const util = calculateUtil(vehicle);
    const customs = calculateElectricCustoms({ customsValueRub: value, excisePowerKw });
    const customsFee = calculateCustomsProcessingFee(value);
    const lines = [
      '✅ <b>Предварительный таможенный расчёт</b>',
      '',
      ...electricCustomsVehicleLines(candidate, requestedWeight),
      `<b>Указанная стоимость:</b> ${formatCurrencyAmount(enteredValue, currency.code)}`,
      ...(currency.code === 'RUB' ? [] : [
        formatCbrRate(currencyRate),
        `<b>Таможенная стоимость в рублях:</b> ${formatMoney(value)}`
      ]),
      '',
      `Ввозная пошлина 15%: ${formatMoney(customs.duty)}`,
      `Акциз (${customs.excisePerHp} ₽ за 0,75 кВт): ${formatMoney(customs.excise)}`,
      `НДС 22%: ${formatMoney(customs.vat)}`,
      `Таможенный сбор за операции: ${formatMoney(customsFee)}`,
      `<b>Таможенные платежи: ${formatMoney(customs.customsTotal + customsFee)}</b>`,
      ''
    ];
    for (const item of util) {
      appendCustomsUtilSummary(lines, item, customs.customsTotal + customsFee);
    }
    lines.push(CUSTOMS_EXPENSES_NOTE);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    const resultText = lines.join('\n');
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: resultText, parse_mode: 'HTML',
      reply_markup: electricCustomsResultKeyboard(candidate.rowIndex, requestedWeight || candidate.mass) });
    await saveApplication(env, userId, customsApplicationFromVehicle(vehicle, util, {
      customsValue: value, customsPayments: customs.customsTotal, customsFee
    }), resultText, 'HTML');
    await clearCustomsState(env, userId);
    return true;
  }

  if (stage === 'pickup-value') {
    const enteredValue = parseCurrencyAmount(message.text);
    const currency = electricCustomsCurrency(state.currency || 'RUB');
    const age = state.ageGroup;
    const fuel = state.fuel;
    if (!enteredValue || !currency || !age || !fuel) {
      await sendCustomsNotice(env, message.chat.id, 'Не удалось распознать стоимость. Напишите, например: 8 млн, 8m, 500 тыс. или 800 000.');
      return true;
    }
    let valueDetails;
    try {
      valueDetails = await resolveCustomsValue(enteredValue, currency.code);
    } catch (error) {
      await sendCustomsNotice(env, message.chat.id, `Не удалось получить курс ЦБ РФ: ${escapeHtml(error.message || error)}. Попробуйте ещё раз позже.`);
      return true;
    }
    const valueState = {
      customsValueRub: valueDetails.valueRub,
      enteredValue,
      currency: currency.code,
      currencyRate: valueDetails.currencyRate,
      ageGroup: age,
      fuel,
      pickupRowIndex: state.pickupRowIndex,
      pickupMass: state.pickupMass,
      pickupBrand: state.pickupBrand,
      pickupModel: state.pickupModel,
      pickupYear: state.pickupYear
    };
    const needsCcm = age === '7+' || (fuel === 'petrol' && age === '0-3') || (fuel === 'diesel' && age === '5-7');
    const savedCcm = parsePositiveNumber(state.engineCc);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    if (needsCcm && !savedCcm) {
      await sendCustomsPrompt(env, message.chat.id, [
        '<b>Укажите точный объём двигателя в см³.</b>',
        pickupVolumeExplanation(age, fuel),
        '<i>В шаблоне СЭП объём двигателя не указан, поэтому нужен ваш ответ.</i>'
      ], 'Объём двигателя, см³', { stage: 'pickup-volume', ...valueState, backCallback: 'customs:pickup' });
    } else {
      return sendPickupCalculationResult(env, message, userId, {
        ...valueState,
        pickupRowIndex: state.pickupRowIndex,
        engineCc: savedCcm
      }, savedCcm || 1, valueState.pickupMass);
    }
    return true;
  }

  if (stage === 'pickup-volume') {
    const ccm = parsePositiveNumber(message.text);
    if (!ccm) return true;
    return sendPickupCalculationResult(env, message, userId, state, ccm, state.pickupMass);
  }

  if (stage === 'pickup-mass') {
    const mass = parsePositiveNumber(message.text);
    return sendPickupCalculationResult(env, message, userId, state, state.engineCc, mass);
  }

  return false;
}

function pickupVolumeExplanation(ageGroup, fuel) {
  if (ageGroup === '7+') return 'Объём влияет на ставку таможенной пошлины для пикапов старше 7 лет.';
  if (fuel === 'petrol' && ageGroup === '0-3') return 'Объём определяет ставку таможенной пошлины: до 2800 см³ или свыше 2800 см³.';
  return 'Объём нужен для проверки минимальной ставки таможенной пошлины.';
}

function pickupDutyLabel(result) {
  if (result.percent && result.euroPerCc) {
    return `Таможенная пошлина (ставка ${result.percent}%, но не менее ${result.euroPerCc} €/см³)`;
  }
  if (result.percent) return `Таможенная пошлина (ставка ${result.percent}%)`;
  return `Таможенная пошлина (${result.euroPerCc} €/см³)`;
}

async function sendPickupCalculationResult(env, message, userId, state, engineCc, maxMassKg) {
  const mass = parsePositiveNumber(maxMassKg);
  const value = parsePositiveNumber(state.customsValueRub);
  const ccm = parsePositiveNumber(engineCc);
  const ageGroup = state.ageGroup;
  const fuel = state.fuel;
  const enteredValue = parsePositiveNumber(state.enteredValue) || value;
  const currency = electricCustomsCurrency(state.currency || 'RUB');
  const currencyRate = state.currencyRate || parseCbrCurrencyRate('', 'RUB');
  if (!mass || !value || !ccm || !enteredValue || !currency || !currencyRate || !ageGroup || !fuel) return true;
  try {
    const rate = await euroRate(env);
    const result = calculatePickup({ customsValueRub: value, fuel, ageGroup, engineCc: ccm, maxMassKg: mass, euroRate: rate });
    const customsFee = calculateCustomsProcessingFee(value);
    await cleanupCustomsMessages(env, userId, message.chat.id);
    const resultText = [
        '✅ <b>Предварительный расчёт пикапа</b>',
        '',
        ...(state.pickupBrand ? [
          `<b>Автомобиль:</b> ${escapeHtml([state.pickupBrand, state.pickupModel].filter(Boolean).join(' '))}`,
          ...(state.pickupYear ? [`<b>Год выпуска:</b> ${state.pickupYear}`] : []),
          `<b>Полная масса из шаблона СЭП:</b> ${mass} кг`,
          ...(ccm > 1 ? [`<b>Объём двигателя:</b> ${ccm} см³`] : []),
          ''
        ] : []),
        ...customsValueLines(enteredValue, currency, currencyRate, value),
        '',
        `Категория: ${result.category}`,
        `${pickupDutyLabel(result)}: ${formatMoney(result.duty)}`,
        `НДС 22%: ${formatMoney(result.vat)}`,
        `Таможенный сбор за операции: ${formatMoney(customsFee)}`,
        `<b>Таможенные платежи: ${formatMoney(result.customsTotal + customsFee)}</b>`,
        `Утилизационный сбор: ${formatMoney(result.util)}`,
        `<b>Итого: ${formatMoney(result.total + customsFee)}</b>`,
        '',
        '<i>Услуги таможенного представителя не включены. Окончательная сумма зависит от классификации автомобиля и таможенной стоимости.</i>'
    ].join('\n');
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: resultText, parse_mode: 'HTML',
      reply_markup: pickupCustomsResultKeyboard(state.pickupRowIndex, mass, ageGroup, fuel, ccm, currency.code) });
    await saveApplication(env, userId, {
      source: 'Таможенный расчёт', calculationType: 'customs',
      brand: state.pickupBrand || 'Пикап', model: state.pickupModel || (fuel === 'petrol' ? 'бензин' : 'дизель'),
      category: result.category, ccm, customsValue: value,
      customsDuty: result.customsTotal, customsFee, utilAmount: result.util,
      amount: result.total + customsFee,
      amountLabel: ageGroup
    }, resultText, 'HTML');
    await clearCustomsState(env, userId);
  } catch (error) {
    await sendCustomsNotice(env, message.chat.id, escapeHtml(error.message || error));
  }
  return true;
}


const CATALOG_CCM_BUCKETS = [
  { value: 800, label: 'до 1000 см³' },
  { value: 1500, label: '1001–2000 см³' },
  { value: 2500, label: '2001–3000 см³' },
  { value: 3200, label: '3001–3500 см³' },
  { value: 4000, label: 'свыше 3500 см³' }
];

function compactButtonText(value, max = 58) {
  const text = String(value);
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

function catalogNavigationLine(parsed) {
  if (!parsed) return '';
  return '<i>Исходный запрос: ' + escapeHtml([parsed.vehicleText, parsed.year].filter(Boolean).join(' ')) + '</i>';
}

function catalogQueryFromNavigationMessage(message) {
  const source = message?.text?.match(/Исходный запрос:\s*(.+)/i)?.[1]?.trim();
  const parsed = source ? parseCatalogQuery(source) : null;
  return parsed;
}

function withCustomsState(parsed, state) {
  if (!parsed || state?.stage !== 'catalog-input') return parsed;
  parsed.customsMode = state.mode || null;
  parsed.customsDuty = state.customsDuty || null;
  parsed.customsCcm = state.customsCcm || null;
  parsed.customsValue = state.customsValue || null;
  parsed.customsFee = state.customsFee || null;
  parsed.customsFeeRange = state.customsFeeRange || null;
  parsed.customsEnteredValue = state.customsEnteredValue || null;
  parsed.customsCurrency = state.customsCurrency || null;
  parsed.customsCurrencyRate = state.customsCurrencyRate || null;
  parsed.customsEuroRate = state.customsEuroRate || null;
  parsed.pickupAgeGroup = state.ageGroup || null;
  parsed.pickupFuel = state.fuel || null;
  return parsed;
}

function catalogSearchKeyboard() {
  return {
    inline_keyboard: [[{ text: '🏠 Главное меню', callback_data: 'calc:menu' }]]
  };
}

function catalogSearchPrompt() {
  return [
    '<b>Поиск автомобиля по шаблону СЭП</b>',
    '',
    'Напишите марку, модель и год выпуска.'
  ].join('\n');
}

function catalogModificationsText(modifications, parsed, page = 0) {
  const pagination = paginateCatalogModifications(modifications, page);
  return [
    modifications.length === 1
      ? 'Для запроса найдена одна модификация.'
      : 'Найдено несколько модификаций — <b>' + modifications.length + '</b>.',
    '',
    'Выберите точную модификацию автомобиля:',
    pagination.pageCount > 1
      ? `Показаны варианты ${pagination.startIndex + 1}–${pagination.startIndex + pagination.items.length} из ${pagination.total}.`
      : '',
    '',
    catalogNavigationLine(parsed)
  ].filter(Boolean).join('\n');
}

function catalogCandidateDescription(candidate, requestedWeight = null) {
  const power = [];
  if (candidate.combustionKw) power.push(candidate.combustionKw + ' кВт макс.');
  if (candidate.electricKw) power.push(candidate.electricKw + ' кВт (30 мин)');
  return [
    '<b>' + escapeHtml([candidate.brand, candidate.model].filter(Boolean).join(' ')) + '</b>, ' + candidate.year,
    candidate.templateYear ? '⚠️ Использован шаблон СЭП за ' + candidate.templateYear + ' год; год автомобиля — ' + candidate.year + '. Сверьте мощность и массу. Расчёт предварительный.' : '',
    power.length ? 'Мощность в шаблоне СЭП: ' + power.join(' + ') : 'Мощность в шаблоне СЭП не указана',
    requestedWeight || candidate.mass
      ? 'Технически допустимая масса: ' + (requestedWeight || candidate.mass) + ' кг'
      : candidate.massFrom && candidate.massTo
        ? 'Диапазон массы: ' + candidate.massFrom + '–' + candidate.massTo + ' кг'
        : ''
  ].filter(Boolean).join('\n');
}

function catalogVariantsKeyboard(matches, weight) {
  return {
    inline_keyboard: [
      ...matches.map(candidate => [{
        text: compactButtonText(
          candidate.brand + ' ' + candidate.model + ' · ' +
          (candidate.combustionKw || 0) +
          (candidate.electricKw ? ' + ' + candidate.electricKw : '') + ' кВт · ' + weight + ' кг'
        ),
        callback_data: 'catalog:pick:' + candidate.rowIndex + ':' + weight
      }]),
      [
        { text: '← Назад', callback_data: 'catalog:back:weight' },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function catalogModificationKeyboard(modifications, page = 0) {
  const pagination = paginateCatalogModifications(modifications, page);
  const pageButtons = [];
  if (pagination.pageCount > 1) {
    if (pagination.currentPage > 0) {
      pageButtons.push({ text: '‹ Предыдущие', callback_data: `catalog:mods:${pagination.currentPage - 1}` });
    }
    pageButtons.push({ text: `${pagination.currentPage + 1}/${pagination.pageCount}`, callback_data: 'catalog:noop' });
    if (pagination.currentPage < pagination.pageCount - 1) {
      pageButtons.push({ text: 'Следующие ›', callback_data: `catalog:mods:${pagination.currentPage + 1}` });
    }
  }
  return {
    inline_keyboard: [
      ...pagination.items.map(item => [{
        text: compactButtonText(item.model),
        callback_data: 'catalog:model:' + item.brandIndex + ':' + item.modelIndex + ':' + item.year + ':' + pagination.currentPage
      }]),
      ...(pageButtons.length ? [pageButtons] : []),
      [
        { text: '← Назад', callback_data: 'catalog:back:search' },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function catalogSuggestionsText(suggestions, parsed) {
  if (suggestions.some(item=>item.baseModel)) return [
    'Точного совпадения полного наименования в шаблоне СЭП нет. Найдена базовая модель:',
    ...suggestions.map(item=>escapeHtml(`${item.brand} ${item.model}, ${item.year}`)),
    'Базовая модель не подтверждает вашу комплектацию. Откройте варианты и сверьте мощность и технически допустимую массу. Расчёт будет предварительным.',
    catalogNavigationLine(parsed)
  ].join('\n\n');
  if (suggestions.some(item => item.neighborYear)) return [
    '📅 <b>Автомобиль найден в шаблоне СЭП другого года</b>',
    `За ${parsed.year} год точного шаблона нет. Ниже — та же модификация за соседние годы.`,
    'Год выпуска вашего автомобиля остаётся ' + parsed.year + '.',
    'Выберите шаблон только если мощность и технически допустимая масса совпадают с вашим автомобилем. Расчёт будет предварительным.',
    catalogNavigationLine(parsed)
  ].join('\n\n');
  const hasRelatedGac = suggestions.some(item => item.relatedBrand && item.brand.toUpperCase() === 'TRUMPCHI');
  return [
    'Точного совпадения по марке или модели в шаблоне СЭП нет.',
    hasRelatedGac
      ? 'В шаблоне СЭП автомобили <b>GAC</b> могут быть указаны под маркой <b>TRUMPCHI</b>. На российском рынке используется название <b>GAC</b>, а <b>TRUMPCHI</b> — название марки на китайском рынке.'
      : '',
    '',
    'Возможно, вы имели в виду один из этих вариантов:',
    '',
    catalogNavigationLine(parsed)
  ].filter(Boolean).join('\n');
}

function catalogSuggestionsKeyboard(suggestions) {
  return {
    inline_keyboard: [
      ...suggestions.map(item => [{
        text: compactButtonText(`${item.brand} ${item.model}, ${item.year}`),
        callback_data: item.neighborYear
          ? `catalog:neighbor:${item.brandIndex}:${item.modelIndex}:${item.year}:${item.vehicleYear}`
          : `catalog:model:${item.brandIndex}:${item.modelIndex}:${item.year}:0`
      }]),
      ...(suggestions.some(item=>item.baseModel) ? [
        [{text:'Выбрать другую модель этой марки',callback_data:'catalog:brandmodels:0'}],
        [{text:'Загрузить СБКТС / ЭПТС',callback_data:'catalog:upload'}]
      ] : []),
      [
        { text: '✏️ Изменить запрос', callback_data: 'catalog:back:search' },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function catalogVariantPower(candidate) {
  return Math.round((candidate.combustionKw + candidate.electricKw) * 100) / 100;
}

function catalogPowerMassKeyboard(variants, brandIndex, modelIndex, year, page = 0, modificationsPage = 0) {
  const pagination = paginateCatalogVariants(variants, page);
  const pageButtons = [];
  if (pagination.pageCount > 1) {
    if (pagination.currentPage > 0) {
      pageButtons.push({
        text: '‹ Предыдущие',
        callback_data: `catalog:variants:${brandIndex}:${modelIndex}:${year}:${pagination.currentPage - 1}:${modificationsPage}`
      });
    }
    pageButtons.push({ text: `${pagination.currentPage + 1}/${pagination.pageCount}`, callback_data: 'catalog:noop' });
    if (pagination.currentPage < pagination.pageCount - 1) {
      pageButtons.push({
        text: 'Следующие ›',
        callback_data: `catalog:variants:${brandIndex}:${modelIndex}:${year}:${pagination.currentPage + 1}:${modificationsPage}`
      });
    }
  }
  return {
    inline_keyboard: [
      ...pagination.items.map(candidate => {
        const kw = catalogVariantPower(candidate);
        const hp = Math.round(kw / 0.7355);
        return [{
          text: compactButtonText(kw + ' кВт / ' + hp + ' л.с. — ' + candidate.mass + ' кг'),
          callback_data: 'catalog:pick:' + candidate.rowIndex + ':' + candidate.mass + ':' + pagination.currentPage + ':' + modificationsPage
        }];
      }),
      ...(pageButtons.length ? [pageButtons] : []),
      [
        { text: '← Назад', callback_data: `catalog:mods:${modificationsPage}` },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function catalogEngineKeyboard(rowIndex, weight, backCallback, sourceParsed = null) {
  if (sourceParsed?.customsMode === 'passenger' && sourceParsed.customsCcm) {
    return {
      inline_keyboard: [
        [{
          text: 'Продолжить · ' + sourceParsed.customsCcm + ' см³',
          callback_data: 'catalog:calc:' + rowIndex + ':' + sourceParsed.customsCcm + ':' + weight
        }],
        [
          { text: '← Назад', callback_data: backCallback },
          { text: '🏠 Главное меню', callback_data: 'calc:menu' }
        ]
      ]
    };
  }
  const buttons = CATALOG_CCM_BUCKETS.map(bucket => ({
    text: bucket.label,
    callback_data: 'catalog:calc:' + rowIndex + ':' + bucket.value + ':' + weight
  }));
  return {
    inline_keyboard: [
      buttons.slice(0, 2),
      buttons.slice(2, 4),
      [buttons[4], { text: '⚡ Электро/гибрид', callback_data: 'catalog:calc:' + rowIndex + ':e:' + weight }],
      [
        { text: '← Назад', callback_data: backCallback },
        { text: '🏠 Главное меню', callback_data: 'calc:menu' }
      ]
    ]
  };
}

function catalogCalculationResultKeyboard(candidate, weight) {
  return {
    inline_keyboard: [
      ...(todayUtc().getUTCFullYear() < 2027
        ? [[{ text: '📅 Рассчитать на 2027 год', callback_data: 'calc:year:2027' }]]
        : []),
      [{ text: '✏️ Изменить категорию', callback_data: `catalog:category:${candidate.rowIndex}:${candidate.categoryPowerInput || 'e'}:${weight || candidate.mass || 0}:choose` }],
      [{ text: '← Назад к выбору объёма', callback_data: `catalog:result:back:${candidate.rowIndex}:${weight || candidate.mass || 0}:${candidate.year}` }],
      [
        { text: '🔄 Новый расчёт', callback_data: 'calc:result:new' },
        { text: '🏠 Главное меню', callback_data: 'calc:result:menu' }
      ]
    ]
  };
}

function catalogEnginePrompt(candidate, weight, sourceParsed) {
  const instruction = sourceParsed?.customsMode === 'passenger' && sourceParsed.customsCcm
    ? 'Объём двигателя уже указан. Продолжите расчёт утильсбора.'
    : 'Выберите тип автомобиля и группу объёма двигателя.';
  const lines = [
    '✅ <b>Автомобиль найден в шаблоне СЭП</b>',
    '',
    catalogCandidateDescription(candidate, weight),
    '',
    instruction,
    ''
  ];
  if (!(sourceParsed?.customsMode === 'passenger' && sourceParsed.customsCcm)) {
    lines.push('<i>Для электромобиля или последовательного гибрида выберите «Электро/гибрид»: в расчёт пойдёт только 30-минутная мощность.</i>', '');
  }
  lines.push(catalogNavigationLine(sourceParsed));
  return lines.join('\n');
}

function catalogNoPreferenceReason(ccm, kw) {
  if (!ccm) return 'мощность выше 58,84 кВт (80 л.с.)';
  if (ccm > 3000) return 'объём двигателя превышает 3000 см³';
  return 'мощность выше 117,68 кВт (160 л.с.)';
}

function formatCatalogResult(candidate, vehicle, util, customs = null) {
  const electric = !vehicle.ccm;
  const lines = [
    '✅ <b>Расчёт утильсбора</b>',
    '',
    '<b>Автомобиль:</b> ' + escapeHtml([candidate.brand, candidate.model].filter(Boolean).join(' ')),
    '<b>Год выпуска:</b> ' + candidate.year,
    '<b>Категория:</b> ' + escapeHtml(vehicle.category),
    ...(candidate.templateYear ? ['⚠️ Шаблон СЭП: ' + candidate.templateYear + ' год. Характеристики необходимо сверить; расчёт предварительный.'] : []),
    '<b>Технически допустимая масса:</b> ' + (vehicle.maxMass || candidate.mass || '—') + (vehicle.maxMass || candidate.mass ? ' кг' : ''),
    '<b>Тип:</b> ' + (electric ? 'электромобиль / последовательный гибрид' : 'ДВС / параллельный гибрид'),
    '<b>Мощность для расчёта:</b> ' + formatPower(vehicle.totalKw) + (electric ? ' (30-минутная)' : ''),
  ];
  if (!electric) {
    lines.push('<b>Объём двигателя:</b> группа ' + vehicle.ccm + ' см³');
    if (candidate.electricKw) {
      lines.push('<i>Мощность ДВС: ' + formatKw(candidate.combustionKw) + '; 30-минутная: ' + formatKw(candidate.electricKw) + '; итого: ' + candidate.combustionKw + ' + ' + candidate.electricKw + ' = ' + formatPower(vehicle.totalKw) + '.</i>');
    }
  }
  lines.push('');
  if (!customs?.customsPayments) {
    for (const item of util) {
      lines.push('<b>' + ageLabel(item.age) + ':</b>');
      if (item.cargo || item.pickup) {
        lines.push('Тип грузового автомобиля: ' + escapeHtml(item.utilRate.vehicleTypeLabel || 'грузовой'));
        lines.push('Коэффициент: ' + item.utilCoefficient + '; год ставок: ' + item.utilRate.calculationYear);
        lines.push('<b>Коммерческий утильсбор: ' + formatMoney(item.commercial) + '</b>', '');
        continue;
      }
      if (item.personal !== item.commercial) {
        lines.push('<b>Льготный утильсбор для физлица: ' + formatMoney(item.personal) + '</b>');
        lines.push('Коммерческий утильсбор: ' + formatMoney(item.commercial));
      } else {
        lines.push('<b>Коммерческий утильсбор: ' + formatMoney(item.commercial) + '</b>');
        lines.push('<i>Льготный коэффициент не применяется: ' + catalogNoPreferenceReason(vehicle.ccm, vehicle.totalKw) + '.</i>');
      }
      lines.push('');
    }
  }
  if (customs?.customsPayments) {
    lines.push('<b>Таможенный расчёт:</b>');
    if (customs.enteredValue && customs.currency && customs.currencyRate) {
      lines.push(...customsValueLines(customs.enteredValue, customs.currency, customs.currencyRate, customs.customsValue));
    } else if (customs.customsValue) {
      lines.push('Таможенная стоимость: ' + formatMoney(customs.customsValue));
    }
    if (customs.customsFeeRange) lines.push('Выбранный диапазон: ' + customs.customsFeeRange);
    lines.push('Таможенная пошлина: ' + formatMoney(customs.customsPayments));
    if (customs.euroRate) lines.push('Курс евро ЦБ РФ: ' + Number(customs.euroRate).toFixed(4) + ' ₽');
    lines.push('Таможенный сбор за операции: ' + formatMoney(customs.customsFee));
    lines.push('');
    for (const item of util) {
      appendCustomsUtilSummary(lines, item, customs.customsPayments + customs.customsFee);
    }
    lines.push(CUSTOMS_EXPENSES_NOTE);
  }
  return lines.join('\n').trim();
}

async function showCatalogCandidate(env, message, rowIndex, weight, sourceParsed = null, backCallback = null) {
  const catalog = await loadCatalog(env.CATALOG_URL);
  const candidate = await getCatalogCandidateForUser(env, catalog, rowIndex, message.chat.id);
  if (!candidate) throw new Error('Выбранная версия автомобиля больше не найдена в шаблоне СЭП');
  const source = sourceParsed || parseCatalogQuery(candidate.brand + ' ' + candidate.model + ' ' + candidate.year);
  const back = backCallback || 'catalog:back:variants:' + candidate.rowIndex;
  if (source?.customsMode === 'under3') {
    if (!candidate.combustionKw && candidate.electricKw) {
      return showUnder3ElectricRedirect(env, message, candidate, weight, back, source);
    }
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: [
        '✅ <b>Автомобиль найден в шаблоне СЭП</b>',
        '',
        catalogCandidateDescription(candidate, weight),
        '',
        'Продолжите расчёт, если выбран правильный автомобиль.',
        '',
        catalogNavigationLine(source)
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{
            text: 'Продолжить расчёт',
            callback_data: `customs:under3:volume:${candidate.rowIndex}:${weight || candidate.mass || 0}`
          }],
          [
            { text: '← Назад', callback_data: back },
            { text: '🏠 Главное меню', callback_data: 'calc:menu' }
          ]
        ]
      }
    });
    return;
  }
  if (source?.customsMode === 'electric') {
    electricCustomsPowerDetails(candidate);
    return showElectricCustomsCurrencyPrompt(env, message, candidate, weight, back, source);
  }
  if (source?.customsMode === 'pickup') {
    const selectedMass = weight || candidate.mass;
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: [
        '✅ <b>Пикап найден в шаблоне СЭП</b>',
        '',
        catalogCandidateDescription(candidate, selectedMass),
        '',
        '<i>Полную массу возьмём из выбранного варианта — вручную вводить её не нужно.</i>',
        '',
        catalogNavigationLine(source)
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Продолжить расчёт', callback_data: `customs:pickup:vehicle:${candidate.rowIndex}:${selectedMass || 0}` }],
          [
            { text: '← Назад', callback_data: back },
            { text: '🏠 Главное меню', callback_data: 'menu' }
          ]
        ]
      }
    });
    return;
  }
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: catalogEnginePrompt(candidate, weight, source),
    parse_mode: 'HTML',
    reply_markup: catalogEngineKeyboard(candidate.rowIndex, weight, back, source)
  });
}

async function showCatalogModification(env, message, brandIndex, modelIndex, year, sourceParsed = null, page = 0, modificationsPage = 0) {
  const catalog = await loadCatalog(env.CATALOG_URL);
  const variants = getCatalogVariants(catalog, brandIndex, modelIndex, year);
  if (!variants.length) throw new Error('Варианты выбранной модификации не найдены');

  const first = variants[0];
  const parsed = parseCatalogQuery(first.brand + ' ' + first.model + ' ' + first.year);
  const source = sourceParsed || parsed;
  const templateNotice = source.year && source.year !== year
    ? `⚠️ Шаблон СЭП за ${year} год; автомобиль — ${source.year} года. Сверьте мощность и массу. Расчёт предварительный.`
    : sourceParsed && !listCatalogModifications(catalog,sourceParsed).some(item=>item.brandIndex===Number(brandIndex)&&item.modelIndex===Number(modelIndex))
      ? '⚠️ Полное наименование отличается от запроса. Сверьте мощность и технически допустимую массу. Расчёт предварительный.' : '';
  const pagination = paginateCatalogVariants(variants, page);
  if (!pagination.total) {
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: [
        '<b>' + escapeHtml(first.brand + ' ' + first.model) + ' ' + first.year + '</b>',
        '',
        'В шаблоне СЭП пока нет готового варианта одновременно с мощностью и точной технически допустимой массой.',
        'Уточните модификацию автомобиля или вернитесь к новому поиску.',
        '',
        catalogNavigationLine(source)
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: withCatalogAi(env, message, source, supportErrorKeyboard({
        inline_keyboard: [[
          { text: '← Назад', callback_data: `catalog:mods:${modificationsPage}` },
          { text: '🏠 Главное меню', callback_data: 'calc:menu' }
        ]]
      }))
    });
    return;
  }

  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: [
      '<b>' + escapeHtml(first.brand + ' ' + first.model) + ' ' + first.year + '</b>',
      templateNotice,
      '',
      'Выберите мощность и технически допустимую максимальную массу по шильдику автомобиля:',
      pagination.pageCount > 1
        ? `Показаны варианты ${pagination.currentPage * 8 + 1}–${pagination.currentPage * 8 + pagination.items.length} из ${pagination.total}.`
        : '',
      '',
      catalogNavigationLine(source)
    ].filter(Boolean).join('\n'),
    parse_mode: 'HTML',
    reply_markup: catalogPowerMassKeyboard(variants, brandIndex, modelIndex, year, pagination.currentPage, modificationsPage)
  });
}

async function sendCatalogWeightPrompt(env, chatId, parsed) {
  await cleanupTemporaryMessages(env, chatId, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: [
      'Чтобы найти точную модификацию и мощность, укажите <b>технически допустимую максимальную массу</b> автомобиля в килограммах.',
      '',
      '<b>Марка и модель:</b> ' + escapeHtml(parsed.vehicleText),
      '<b>Год выпуска:</b> ' + parsed.year,
      '',
      catalogNavigationLine(parsed),
      '',
      'Ответьте на это сообщение только числом.'
    ].join('\n'),
    parse_mode: 'HTML',
    reply_markup: calculationNavigationKeyboard()
  });
  const previous = await getCustomsState(env, chatId);
  await setCustomsState(env, chatId, { ...previous, catalogWeightQuery: parsed });
  await trackTemporaryMessage(env, chatId, sent.message_id);
  return sent;
}

function catalogQueryFromWeightPrompt(prompt) {
  const vehicle = prompt.match(/Марка и модель:\s*(.+)/i)?.[1]?.trim();
  const year = prompt.match(/Год выпуска:\s*((?:19|20)\d{2})/i)?.[1];
  const parsed = vehicle && year ? parseCatalogQuery(vehicle + ' ' + year) : null;
  return parsed;
}

async function runCatalogSearch(env, message, parsed, weight) {
  const userId = message.from?.id || message.chat.id;
  await cleanupTemporaryMessages(env, userId, message.chat.id);
  await telegram(env, 'sendChatAction', { chat_id: message.chat.id, action: 'typing' });
  const status = await telegram(env, 'sendMessage', {
    chat_id: message.chat.id,
    text: '🔎 Ищу автомобиль в шаблоне СЭП с учётом массы…'
  });
  await trackTemporaryMessage(env, userId, status.message_id);

  try {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const matches = searchCatalog(catalog, parsed, weight);
    if (!matches.length) {
      await telegram(env, 'editMessageText', {
        chat_id: message.chat.id,
        message_id: status.message_id,
        text: [
          'Не нашёл подходящую модификацию для указанной массы <b>' + weight + ' кг</b>.',
          '',
          'Проверьте марку, модель, год выпуска и массу, затем начните поиск заново.'
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: calculationWorkKeyboard()
      });
      return;
    }

    if (matches.length === 1) {
      await showCatalogCandidate(env, status, matches[0].rowIndex, weight, parsed, 'catalog:back:weight');
      return;
    }

    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: status.message_id,
      text: [
        'Нашёл несколько вариантов для массы <b>' + weight + ' кг</b>. Выберите подходящую мощность:',
        '',
        catalogNavigationLine(parsed)
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: catalogVariantsKeyboard(matches, weight)
    });
  } catch (error) {
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: status.message_id,
      text: 'Не удалось выполнить поиск: ' + escapeHtml(error.message || error) + '. Попробуйте ещё раз немного позже.',
      parse_mode: 'HTML',
      reply_markup: calculationWorkKeyboard()
    });
  }
}

async function handleCatalogWeightReply(env, message) {
  const prompt = message.reply_to_message?.text || '';
  const state = await getCustomsState(env, message.from?.id || message.chat.id);
  if (!prompt.startsWith('Чтобы найти точную модификацию и мощность') && !state?.catalogWeightQuery) return false;
  const parsed = withCustomsState(catalogQueryFromWeightPrompt(prompt) || state?.catalogWeightQuery, state);
  const weight = parseCatalogWeight(message.text);
  if (!parsed || !weight) {
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: 'Не удалось распознать массу. Укажите технически допустимую максимальную массу одним числом в килограммах.',
      reply_markup: calculationNavigationKeyboard()
    });
    if (parsed) await sendCatalogWeightPrompt(env, message.chat.id, parsed);
    return true;
  }
  await runCatalogSearch(env, message, parsed, weight);
  return true;
}

function withCatalogAi(env, message, parsed, keyboard) {
  if (!env.GEMINI_API_KEY || !env.APPLICATIONS || message.chat?.type !== 'private' || !catalogAiQuery(parsed)) return keyboard;
  return { inline_keyboard: [[{ text: '✨ Помощь ИИ', callback_data: 'catalog:ai' }], ...keyboard.inline_keyboard] };
}

async function handleCatalogAi(env, query, parsed) {
  const message = query.message;
  const userId = query.from?.id;
  const input = catalogAiQuery(parsed);
  if (!input || !env.GEMINI_API_KEY || !userId || message.chat.type !== 'private' || message.chat.id !== userId) return;
  const store = applicationsStub(env, userId);
  if (!store || !await store.claimCatalogAiCard(message.message_id)) return;
  await telegram(env, 'sendChatAction', { chat_id: message.chat.id, action: 'typing' })
    .catch(() => {});
  let results = [];
  let failed = false;
  try {
    results = await findCatalogWithAi(env.GEMINI_API_KEY, await loadCatalog(env.CATALOG_URL), parsed);
  } catch {
    failed = true;
  }
  const navigation = results.length ? catalogSuggestionsKeyboard(results) : calculationWorkKeyboard();
  const summary = results.length
    ? 'ИИ нашёл возможные варианты в шаблоне СЭП. Выберите свой и сверьте мощность и массу по документам.'
    : failed ? 'Помощь ИИ сейчас недоступна. Можно обратиться в техподдержку.'
      : 'ИИ не нашёл подходящих вариантов в шаблоне СЭП. Обратитесь в техподдержку.';
  const adminId = env.ADMIN_ID || env.ADMIN_TELEGRAM_ID;
  const report = [
    'Помощь ИИ в поиске СЭП',
    'Запрос: ' + input,
    ...(results.length ? results.map(item => `Найдено: ${item.brand} ${item.model}, ${item.year}`) : [summary])
  ].join('\n');
  await Promise.all([
    telegram(env, 'editMessageText', {
      chat_id: message.chat.id, message_id: message.message_id,
      text: [summary, catalogNavigationLine(parsed)].join('\n\n'),
      parse_mode: 'HTML',
      reply_markup: results.length ? supportErrorKeyboard(navigation) : navigation
    }),
    ...(adminId ? [telegram(env, 'sendMessage', { chat_id: adminId, text: report })
      .catch(() => console.error('catalog_ai_admin_report_failed'))] : [])
  ]);
}

async function runCatalogTextSearch(env, message, parsed) {
  const userId = message.from?.id || message.chat.id;
  const previous = await getCustomsState(env, userId);
  if (previous?.catalogTemplateChoice) await setCustomsState(env, userId, {...previous, catalogTemplateChoice:null});
  await cleanupTemporaryMessages(env, userId, message.chat.id);
  await telegram(env, 'sendChatAction', { chat_id: message.chat.id, action: 'typing' });
  const status = await telegram(env, 'sendMessage', {
    chat_id: message.chat.id,
    text: '🔎 Ищу автомобиль в шаблоне СЭП…'
  });
  await trackTemporaryMessage(env, userId, status.message_id);
  const acceptedQuery = async () => {
    if (env.APPLICATIONS && message.message_id && message.from?.id === message.chat.id && !message.from.is_bot &&
        declarationPilotAllowed(env, message.chat.id, userId) && await applicationsStub(env, userId)?.getAdminCardPilot()) {
      await deleteBotMessage(env, message.chat.id, message.message_id, 'Accepted vehicle search');
    }
  };
  const original = parsed.catalogOriginal || parsed;
  const aiKeyboard = keyboard => withCatalogAi(env, message, original, keyboard);
  try {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const brandResolution = resolveCatalogBrand(catalog, parsed);
    if (brandResolution.status === 'ambiguous') {
      await telegram(env, 'editMessageText', {
        chat_id: message.chat.id, message_id: status.message_id,
        text: 'Уточните марку автомобиля. Модель и год повторно вводить не нужно.\n\n' + catalogNavigationLine(parsed),
        parse_mode: 'HTML',
        reply_markup: aiKeyboard({inline_keyboard: [
          ...brandResolution.candidates.map(item => [{text:item.brand, callback_data:`catalog:brand:${item.brandIndex}`}]),
          ...catalogSearchKeyboard().inline_keyboard
        ]})
      });
      return true;
    }
    if (brandResolution.status === 'none') {
      await telegram(env, 'editMessageText', {
        chat_id:message.chat.id, message_id:status.message_id,
        text:'Не удалось определить марку автомобиля. Уточните марку, модель и год выпуска. Если поиск не работает, напишите в поддержку.\n\n' + catalogNavigationLine(original),
        parse_mode:'HTML',
        reply_markup:aiKeyboard(supportErrorKeyboard(catalogSearchKeyboard()))
      });
      return true;
    }
    const modifications = listCatalogModifications(catalog, parsed);
    if (!modifications.length) {
      const neighbors = listCatalogNeighborYears(catalog, parsed);
      const bases = listCatalogBaseModels(catalog, parsed).map(item=>({...item,baseModel:true}));
      const suggestions = neighbors.length
        ? neighbors.map(item => ({...item, neighborYear:true, vehicleYear:parsed.year}))
        : bases.length ? bases : listCatalogSuggestions(catalog, parsed);
      if (suggestions.length) {
        if (suggestions.length > 25) {
          await telegram(env, 'editMessageText', {
            chat_id: message.chat.id,
            message_id: status.message_id,
            text: [
              'Найдено слишком много похожих вариантов.',
              '',
              'Уточните модель, модификацию или год выпуска и повторите запрос.',
              '', catalogNavigationLine(original)
            ].join('\n'),
            parse_mode: 'HTML',
            reply_markup: aiKeyboard(calculationWorkKeyboard())
          });
          return true;
        }
        await telegram(env, 'editMessageText', {
          chat_id: message.chat.id,
          message_id: status.message_id,
          text: catalogSuggestionsText(suggestions, parsed),
          parse_mode: 'HTML',
          reply_markup: aiKeyboard(catalogSuggestionsKeyboard(suggestions))
        });
        return true;
      }
      await telegram(env, 'editMessageText', {
        chat_id: message.chat.id,
        message_id: status.message_id,
        text: [
          'Не нашёл автомобиль в шаблоне СЭП. Проверьте марку, модель и год выпуска.',
          catalogNavigationLine(original),
          'Если поиск не получается, напишите в поддержку.'
        ].join('\n\n'),
        parse_mode: 'HTML',
        reply_markup: aiKeyboard(calculationWorkKeyboard())
      });
      return true;
    }
    if (modifications.length > 25) {
      await telegram(env, 'editMessageText', {
        chat_id: message.chat.id,
        message_id: status.message_id,
        text: [
          'Найдено слишком много модификаций — <b>' + modifications.length + '</b>.',
          '',
          'Уточните полное название модификации автомобиля и повторите запрос.'
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: calculationWorkKeyboard()
      });
      return true;
    }
    if (modifications.length > 1) {
      await telegram(env, 'editMessageText', {
        chat_id: message.chat.id,
        message_id: status.message_id,
        text: catalogModificationsText(modifications, parsed, 0),
        parse_mode: 'HTML',
        reply_markup: catalogModificationKeyboard(modifications, 0)
      });
      await acceptedQuery();
      return true;
    }
    const selected = modifications[0];
    await showCatalogModification(env, status, selected.brandIndex, selected.modelIndex, selected.year, parsed);
    await acceptedQuery();
  } catch (error) {
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: status.message_id,
      text: 'Не удалось выполнить поиск: ' + escapeHtml(error.message || error) + '. Попробуйте ещё раз немного позже.',
      parse_mode: 'HTML',
      reply_markup: calculationWorkKeyboard()
    });
  }
  return true;
}

async function handleCatalogText(env, message) {
  if (message.chat?.type !== 'private' || message.text.startsWith('/')) return false;
  const parsed = parseCatalogQuery(message.text);
  if (!parsed) return false;
  return runCatalogTextSearch(env, message, parsed);
}

async function showCatalogModificationsPage(env, message, sourceParsed, page = 0) {
  if (!sourceParsed) throw new Error('Не удалось восстановить исходный запрос');
  const catalog = await loadCatalog(env.CATALOG_URL);
  const modifications = listCatalogModifications(catalog, sourceParsed);
  if (!modifications.length) {
    const neighbors = listCatalogNeighborYears(catalog, sourceParsed).map(item => ({...item, neighborYear:true, vehicleYear:sourceParsed.year}));
    if (neighbors.length && neighbors.length <= 25) {
      await telegram(env, 'editMessageText', {chat_id:message.chat.id, message_id:message.message_id,
        text:catalogSuggestionsText(neighbors, sourceParsed), parse_mode:'HTML', reply_markup:catalogSuggestionsKeyboard(neighbors)});
      return;
    }
    const bases = listCatalogBaseModels(catalog, sourceParsed).map(item=>({...item,baseModel:true}));
    if (bases.length && bases.length <= 25) {
      await telegram(env,'editMessageText',{chat_id:message.chat.id,message_id:message.message_id,
        text:catalogSuggestionsText(bases,sourceParsed),parse_mode:'HTML',reply_markup:catalogSuggestionsKeyboard(bases)});
      return;
    }
  }
  if (!modifications.length || modifications.length > 25) {
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: catalogSearchPrompt(),
      parse_mode: 'HTML',
      reply_markup: catalogSearchKeyboard()
    });
    return;
  }
  const pagination = paginateCatalogModifications(modifications, page);
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: catalogModificationsText(modifications, sourceParsed, pagination.currentPage),
    parse_mode: 'HTML',
    reply_markup: catalogModificationKeyboard(modifications, pagination.currentPage)
  });
}

async function handleCatalogCallback(env, query) {
  const message = query.message;
  const state = await getCustomsState(env, query.from?.id || message.chat.id);
  const sourceParsed = withCustomsState(catalogQueryFromNavigationMessage(message), state);
  if (query.data === 'catalog:noop') return;
  if (query.data === 'catalog:ai') return handleCatalogAi(env, query, sourceParsed);
  if (query.data === 'catalog:upload') {
    await telegram(env,'editMessageText',{chat_id:message.chat.id,message_id:message.message_id,
      text:'Загрузите PDF-файл СБКТС или выписку ЭПТС.\n\n'+catalogNavigationLine(sourceParsed),parse_mode:'HTML',reply_markup:catalogSearchKeyboard()});
    return;
  }
  const brandModels=query.data.match(/^catalog:brandmodels:(\d+)$/);
  if (brandModels && sourceParsed) {
    const catalog=await loadCatalog(env.CATALOG_URL);
    const models=listCatalogBrandModels(catalog,sourceParsed);
    const page=paginateCatalogModifications(models,Number(brandModels[1]));
    await telegram(env,'editMessageText',{chat_id:message.chat.id,message_id:message.message_id,
      text:['Выберите модель той же марки. Год из запроса сохранён.',`Страница ${page.currentPage+1}/${page.pageCount}`,catalogNavigationLine(sourceParsed)].join('\n\n'),parse_mode:'HTML',
      reply_markup:{inline_keyboard:[
        ...page.items.map(item=>[{text:compactButtonText(`${item.brand} ${item.model}, ${item.year}`),callback_data:`catalog:model:${item.brandIndex}:${item.modelIndex}:${item.year}:0`}]),
        ...(page.pageCount>1?[[{text:'‹',callback_data:`catalog:brandmodels:${Math.max(0,page.currentPage-1)}`},{text:'›',callback_data:`catalog:brandmodels:${Math.min(page.pageCount-1,page.currentPage+1)}`}]]:[]),
        [{text:'← Назад',callback_data:'catalog:back:search'},{text:'🏠 Главное меню',callback_data:'calc:menu'}]
      ]}});
    return;
  }
  const brandChoice = query.data.match(/^catalog:brand:(\d+)$/);
  if (brandChoice) {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const parsed = sourceParsed && selectCatalogBrandQuery(catalog, sourceParsed, Number(brandChoice[1]));
    if (!parsed) throw new Error('Не удалось восстановить выбранную марку. Повторите поиск.');
    await runCatalogTextSearch(env, {chat:message.chat, from:query.from, text:parsed.vehicleText}, {...parsed, catalogOriginal: sourceParsed});
    return;
  }
  const neighbor = query.data.match(/^catalog:neighbor:(\d+):(\d+):(\d{4}):(\d{4})$/);
  if (neighbor) {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const valid = listCatalogNeighborYears(catalog, sourceParsed).some(item =>
      item.brandIndex === Number(neighbor[1]) && item.modelIndex === Number(neighbor[2]) && item.year === Number(neighbor[3]));
    if (!valid || sourceParsed?.year !== Number(neighbor[4])) throw new Error('Шаблон соседнего года больше не найден. Повторите поиск.');
    await setCustomsState(env, query.from?.id || message.chat.id, {...state, catalogTemplateChoice:{
      brandIndex:Number(neighbor[1]), modelIndex:Number(neighbor[2]), templateYear:Number(neighbor[3]), vehicleYear:Number(neighbor[4])
    }});
    await showCatalogModification(env, message, Number(neighbor[1]), Number(neighbor[2]), Number(neighbor[3]), sourceParsed);
    return;
  }
  const resultBack = query.data.match(/^catalog:result:back:(\d+):(\d+(?:\.\d+)?)(?::(\d{4}))?$/);
  if (resultBack) {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(resultBack[1]), message.chat.id);
    if (!candidate) throw new Error('Автомобиль больше не найден в шаблоне СЭП');
    const raw = getCatalogCandidate(catalog, candidate.rowIndex);
    candidate.year = Number(resultBack[3] || raw.year);
    const restoredChoice = candidate.year !== raw.year ? {
      brandIndex:raw.brandIndex, modelIndex:raw.modelIndex, templateYear:raw.year, vehicleYear:candidate.year
    } : null;
    if (restoredChoice) candidate.templateYear = raw.year;
    else delete candidate.templateYear;
    await setCustomsState(env, query.from?.id || message.chat.id, {...state, catalogTemplateChoice:restoredChoice});
    const weight = Number(resultBack[2]) || candidate.mass || null;
    const source = parseCatalogQuery(candidate.brand + ' ' + candidate.model + ' ' + candidate.year);
    const permanent = isPermanentResultText(message.text || '');
    const sent = await telegram(env, permanent ? 'sendMessage' : 'editMessageText', {
      chat_id: message.chat.id,
      ...(permanent ? {} : { message_id: message.message_id }),
      text: catalogEnginePrompt(candidate, weight, source),
      parse_mode: 'HTML',
      reply_markup: catalogEngineKeyboard(candidate.rowIndex, weight, `catalog:back:variants:${candidate.rowIndex}`, source)
    });
    await trackTemporaryMessage(env, query.from?.id || message.chat.id, sent.message_id || message.message_id);
    return;
  }
  if (query.data === 'catalog:back:search') {
    if (sourceParsed?.customsMode) {
      const userId = query.from?.id || message.chat.id;
      if (sourceParsed.customsMode === 'under3') {
        await cleanupCustomsMessages(env, userId, message.chat.id);
        await discardWorkingCard(env, message, userId);
        await sendUnder3CatalogPrompt(env, message.chat.id, userId);
        return;
      }
      await discardWorkingCard(env, message, userId);
      await sendCustomsCatalogPrompt(
        env,
        message.chat.id,
        sourceParsed.customsDuty,
        sourceParsed.customsMode,
        sourceParsed.customsCcm,
        sourceParsed.customsValue,
        sourceParsed.customsFee,
        sourceParsed.customsEnteredValue,
        sourceParsed.customsCurrency,
        sourceParsed.customsCurrencyRate,
        sourceParsed.customsEuroRate,
        sourceParsed.customsFeeRange
      );
      return;
    }
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: catalogSearchPrompt(),
      parse_mode: 'HTML',
      reply_markup: catalogSearchKeyboard()
    });
    return;
  }
  if (query.data === 'catalog:back:mods') {
    await showCatalogModificationsPage(env, message, sourceParsed, 0);
    return;
  }
  const modificationsPage = query.data.match(/^catalog:mods:(\d+)$/);
  if (modificationsPage) {
    await showCatalogModificationsPage(env, message, sourceParsed, Number(modificationsPage[1]));
    return;
  }
  if (query.data === 'catalog:back:weight') {
    if (!sourceParsed) throw new Error('Не удалось восстановить запрос для выбора массы');
    await sendCatalogWeightPrompt(env, message.chat.id, sourceParsed);
    return;
  }
  const variantsBack = query.data.match(/^catalog:back:variants:(\d+)$/);
  if (variantsBack) {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(variantsBack[1]), message.chat.id);
    if (!candidate) throw new Error('Автомобиль больше не найден в шаблоне СЭП');
    await showCatalogModification(
      env,
      message,
      candidate.brandIndex,
      candidate.modelIndex,
      candidate.templateYear || candidate.year,
      sourceParsed
    );
    return;
  }
  const model = query.data.match(/^catalog:model:(\d+):(\d+):(\d{4})(?::(\d+))?$/);
  if (model) {
    await showCatalogModification(
      env,
      message,
      Number(model[1]),
      Number(model[2]),
      Number(model[3]),
      sourceParsed,
      0,
      Number(model[4]) || 0
    );
    return;
  }
  const variantsPage = query.data.match(/^catalog:variants:(\d+):(\d+):(\d{4}):(\d+)(?::(\d+))?$/);
  if (variantsPage) {
    await showCatalogModification(
      env,
      message,
      Number(variantsPage[1]),
      Number(variantsPage[2]),
      Number(variantsPage[3]),
      sourceParsed,
      Number(variantsPage[4]),
      Number(variantsPage[5]) || 0
    );
    return;
  }
  const pick = query.data.match(/^catalog:pick:(\d+)(?::(\d+))?(?::(\d+))?(?::(\d+))?$/);
  if (pick) {
    const catalog = await loadCatalog(env.CATALOG_URL);
    const candidate = await getCatalogCandidateForUser(env, catalog, Number(pick[1]), message.chat.id);
    if (!candidate) throw new Error('Автомобиль больше не найден в шаблоне СЭП');
    const backCallback = message.text?.startsWith('Нашёл несколько вариантов для массы')
      ? 'catalog:back:weight'
      : `catalog:variants:${candidate.brandIndex}:${candidate.modelIndex}:${candidate.templateYear || candidate.year}:${Number(pick[3]) || 0}:${Number(pick[4]) || 0}`;
    await showCatalogCandidate(
      env,
      message,
      Number(pick[1]),
      Number(pick[2]) || null,
      sourceParsed,
      backCallback
    );
    return;
  }

  const categoryChoice = query.data.match(/^catalog:category:(\d+):(e|\d+(?:\.\d+)?):(\d+(?:\.\d+)?):(choose|M1|N1|N2|N3)$/);
  const calculation = categoryChoice || query.data.match(/^catalog:calc:(\d+):(e|\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?$/);
  if (!calculation) return;
  const catalog = await loadCatalog(env.CATALOG_URL);
  const candidate = await getCatalogCandidateForUser(env, catalog, Number(calculation[1]), message.chat.id);
  if (!candidate) throw new Error('Автомобиль больше не найден в шаблоне СЭП');

  const electric = calculation[2] === 'e';
  const declarationFlow = state?.mode === 'declaration';
  const ccm = electric ? null : Number(calculation[2]);
  const requestedWeight = Number(calculation[3]) || candidate.mass || null;
  const totalKw = calculationPower(candidate, electric);
  candidate.categoryPowerInput = calculation[2];
  const vehicle = {
    type: 'catalog',
    brand: candidate.brand,
    model: candidate.model,
    vin: null,
    surname: null,
    year: candidate.year,
    category: declarationFlow ? null : 'M1',
    ccm,
    combustionKw: candidate.combustionKw,
    electricKw: candidate.electricKw ? [candidate.electricKw] : [],
    totalKw,
    maxMass: requestedWeight,
    issueDate: null,
    hybridType: electric ? 'электромобиль / последовательный гибрид' : 'ДВС / параллельный гибрид'
  };
  if (declarationFlow) {
    if (state.declarationCardId && state.declarationCardId !== message.message_id) {
      await deleteBotMessage(env, message.chat.id, state.declarationCardId);
    }
    await promptDeclarationCategory(env, message.chat.id, query.from?.id || message.chat.id, {
      ...state,
      ...(state.declarationCardId ? { declarationCardId: message.message_id, declarationSourceId: null } : {}),
      vehicle,
      categoryBack: `catalog:back:variants:${candidate.rowIndex}`
    }, message);
    return;
  }
  if (sourceParsed?.customsMode === 'electric') {
    await showElectricCustomsCurrencyPrompt(
      env,
      message,
      candidate,
      requestedWeight,
      `catalog:back:variants:${candidate.rowIndex}`,
      sourceParsed
    );
    return;
  }
  const ordinaryUtil = !sourceParsed?.customsMode && !sourceParsed?.customsDuty;
  if (ordinaryUtil && ((categoryChoice && categoryChoice[4] === 'choose') ||
      (!categoryChoice && categoryConfirmationReason(vehicle)))) {
    return promptCatalogCategory(env, query, candidate, vehicle);
  }
  if (categoryChoice) {
    const selectedCategory = categoryChoice[4];
    if (!ordinaryUtil || !vehicleCategoryOptions(vehicle).some(option => option.id === selectedCategory)) return;
    vehicle.category = selectedCategory;
  }
  return completeCatalogUtil(env, query, candidate, vehicle, sourceParsed);
}

async function promptCatalogCategory(env, query, candidate, vehicle) {
  const userId = query.from?.id || query.message.chat.id;
  const previous = await getCustomsState(env, userId);
  await setCustomsState(env, userId, { ...previous, mode: 'catalog-category', stage: 'category' });
  const callback = `catalog:category:${candidate.rowIndex}:${candidate.categoryPowerInput}:${vehicle.maxMass || 0}`;
  const permanent = isPermanentResultText(query.message.text || '');
  const sent = await telegram(env, permanent ? 'sendMessage' : 'editMessageText', {
    chat_id: query.message.chat.id, ...(permanent ? {} : { message_id: query.message.message_id }),
    text: [
      'Похоже, выбранное транспортное средство относится к другой категории. Для него применяется другой расчёт утильсбора.',
      '', catalogCandidateDescription(candidate, vehicle.maxMass), '', 'Выберите категорию:'
    ].join('\n'), parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      ...vehicleCategoryOptions(vehicle).map(option => [{ text: option.label, callback_data: `${callback}:${option.id}` }]),
      [{ text: '← Назад', callback_data: `catalog:result:back:${candidate.rowIndex}:${vehicle.maxMass || 0}:${candidate.year}` },
       { text: '🏠 Главное меню', callback_data: 'calc:menu' }]
    ] }
  });
  if (permanent) await trackTemporaryMessage(env, userId, sent.message_id);
}

async function completeCatalogUtil(env, query, candidate, vehicle, sourceParsed = null) {
  const message = query.message;
  const userId = query.from?.id || message.chat.id;
  const requestedWeight = vehicle.maxMass;
  let util;
  try {
    util = calculateUtil(vehicle);
  } catch (error) {
    if (error.code !== 'CARGO_TYPE_REQUIRED') throw error;
    const previous = await getCustomsState(env, userId);
    await setCustomsState(env, userId, { ...previous, mode: 'catalog-category', stage: 'cargo-type',
      vehicle, catalogCandidate: candidate, cargoCandidates: error.details.candidates });
    const prompt = cargoTypePrompt(vehicle, error.details.candidates);
    prompt.reply_markup.inline_keyboard[prompt.reply_markup.inline_keyboard.length - 1][0].callback_data =
      `catalog:category:${candidate.rowIndex}:${candidate.categoryPowerInput}:${vehicle.maxMass}:choose`;
    return telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, ...prompt, parse_mode: 'HTML' });
  }
  const customs = sourceParsed?.customsDuty ? {
    customsValue: Number(sourceParsed.customsValue) || null,
    customsPayments: Number(sourceParsed.customsDuty),
    customsFee: Number(sourceParsed.customsFee) || (sourceParsed.customsValue
      ? calculateCustomsProcessingFee(sourceParsed.customsValue)
      : 0),
    customsFeeRange: sourceParsed.customsFeeRange || null,
    enteredValue: Number(sourceParsed.customsEnteredValue) || null,
    currency: electricCustomsCurrency(sourceParsed.customsCurrency),
    currencyRate: sourceParsed.customsCurrencyRate || null,
    euroRate: Number(sourceParsed.customsEuroRate) || null
  } : null;
  const resultText = formatCatalogResult(candidate, vehicle, util, customs);
  await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
    text: resultText, parse_mode: 'HTML', reply_markup: customs ? customsResultKeyboard() : catalogCalculationResultKeyboard(candidate, requestedWeight) });
  if (!customs) {
    const previous = await getCustomsState(env, userId);
    await setCustomsState(env, userId, { mode: 'util', stage: 'result', catalogTemplateChoice: previous?.catalogTemplateChoice });
    await saveUtilYearContext(env, query.from?.id || message.chat.id, vehicle, null);
  }
  await saveApplication(env, query.from?.id,
    customs ? customsApplicationFromVehicle(vehicle, util, customs) : applicationFromVehicle(vehicle, util), resultText, 'HTML');
  await releaseTemporaryMessage(env, query.from?.id || message.chat.id, message.message_id);
  if (customs) await clearCustomsState(env, query.from?.id || message.chat.id);
}

function parseDocumentEngineVolume(input) {
  const value = String(input || '').trim().replace(/\s*см(?:³|3|\^3)\s*$/i, '').trim();
  if (!/^(?:\d{2,5}|\d{1,2}[ \u00a0\u202f]\d{3})$/.test(value)) return null;
  const ccm = Number(value.replace(/\s/g, ''));
  return Number.isInteger(ccm) && ccm >= 50 && ccm <= 20000 ? ccm : null;
}

function documentVolumePrompt(vehicle, invalid = false) {
  const lines = [
    '<b>📄 СБКТС распознан частично</b>', '',
    `Автомобиль: ${escapeHtml([vehicle.brand, vehicle.model].filter(Boolean).join(' '))}`,
    `Год выпуска: ${vehicle.year}`,
    `Категория: ${escapeHtml(vehicle.category)}`,
    `Мощность ДВС: ${formatKw(vehicle.combustionKw)}`
  ];
  if (vehicle.electricKw?.length) lines.push(`30-минутная мощность электромоторов: ${vehicle.electricKw.map(formatKw).join(' + ')}`);
  lines.push(`Расчётная мощность: ${formatPower(vehicle.totalKw)}`, '',
    invalid ? 'Введите точный объём целым числом в см³, например: 1997.' : 'Не удалось прочитать объём двигателя. Введите точный объём из СБКТС в см³, например: 1997.',
    'Остальные данные сохранены.');
  return lines.join('\n');
}

async function handleDocumentVolumeReply(env, message) {
  const userId = message.from?.id || message.chat.id;
  const state = await getCustomsState(env, userId);
  if (state?.stage !== 'document-volume' || state.vehicle?.type !== 'sbkts') return false;
  const ccm = parseDocumentEngineVolume(message.text);
  if (ccm === null) {
    await cleanupTemporaryMessages(env, userId, message.chat.id);
    const prompt = { text: documentVolumePrompt(state.vehicle, true), parse_mode: 'HTML', reply_markup: documentUploadKeyboard() };
    const sent = state.declarationCardId ? await showDeclarationStep(env, message.chat.id, userId, state, prompt)
      : await telegram(env, 'sendMessage', { chat_id: message.chat.id, ...prompt });
    await trackTemporaryMessage(env, userId, sent.message_id);
    return true;
  }
  const vehicle = { ...state.vehicle, ccm, ccmSource: 'user',
    issueDate: state.vehicle.issueDate ? new Date(state.vehicle.issueDate) : null };
  const util = calculateUtil(vehicle);
  const deadline = vehicle.issueDate ? addWorkingDays(vehicle.issueDate, 5) : null;
  await cleanupTemporaryMessages(env, userId, message.chat.id);
  const prompt = { text: '📄 Рассчитываю с указанным объёмом…' };
  const status = state.declarationCardId ? await showDeclarationStep(env, message.chat.id, userId, state, prompt)
    : await telegram(env, 'sendMessage', { chat_id: message.chat.id, ...prompt });
  await trackTemporaryMessage(env, userId, status.message_id);
  if (state.declarationRichCard) await deleteBotMessage(env, message.chat.id, message.message_id, 'Declaration amount cleanup');
  if (!state.declarationCardId) await clearCustomsState(env, userId);
  await finishDocumentCalculation(env, { ...message, message_id: state.sourceMessageId || message.message_id }, status, state, vehicle, util, deadline);
  return true;
}

async function collapseDocumentResult(env, query) {
  const { message, from } = query;
  const userId = from.id;
  if (await documentPilot(env, {chat: message.chat, from}, null) && /^✅ (СБКТС распознан|Выписка ЭПТС распознана)/.test(message.text)) {
    const card = await applicationsStub(env, userId).getAdminPilotCard(message.message_id);
    if (card?.text && !card.text.includes(' · Итог')) {
      await telegram(env, 'editMessageText', { chat_id: userId, message_id: message.message_id,
        ...card, text: card.text.replace('\n', ' · Итог\n') }).catch(() => console.warn('Result collapse unavailable'));
    }
  }
}

async function documentPilot(env, message, state) {
  return state?.mode !== 'declaration' && message.chat.type === 'private' &&
    declarationPilotAllowed(env, message.chat.id, message.from?.id) &&
    await applicationsStub(env, message.chat.id)?.getAdminCardPilot().catch(() => false);
}

async function documentProgress(env, chatId, id, text) {
  const card = await withTask(env, chatId, id, { text, documentTask: true });
  await telegram(env, 'editMessageText', { chat_id: chatId, message_id: id, text,
    reply_markup: card.reply_markup || { inline_keyboard: [] } }).catch(() => console.warn('Document progress unavailable'));
}

async function documentResultCard(env, message, status, vehicle, result, keyboard, contractButton) {
  const chatId = message.chat.id;
  const id = status.message_id;
  const identity = [vehicle.surname, vehicle.vin].filter(Boolean).join(' / ');
  const signature = vehicle.signatureCheck || vehicle.signatureUnavailable ? declarationSignatureText(vehicle) : '';
  const [title, ...rest] = result.split('\n');
  const text = [title, identity && escapeHtml(identity), signature && escapeHtml(signature), rest.join('\n').trim()].filter(Boolean).join('\n\n');
  const rows = keyboard.inline_keyboard;
  if (identity && identity.length <= 256) rows.unshift([{ text: '⧉', copy_text: { text: identity } }]);
  if (contractButton) rows.unshift([contractButton]);
  const card = await withTask(env, chatId, id, { text: result, documentTask: true, completed: true, reply_markup: keyboard });
  const reply_markup = card.reply_markup;
  await offerFtsCheck(env, { from: message.from, chat: message.chat, message_id: id, reply_markup },
    vehicle, async (_, method, data) => {
      if (method === 'editMessageReplyMarkup') reply_markup.inline_keyboard = data.reply_markup.inline_keyboard;
    }, { contractButton }).catch(() => console.warn('Document FTS action unavailable'));
  await telegram(env, 'editMessageText', { chat_id: chatId, message_id: id, text, parse_mode: 'HTML', reply_markup });
}

async function finishDocumentCalculation(env, message, status, declarationState, vehicle, util, deadline) {
  const userId = message.from?.id || message.chat.id;
  if (declarationState?.declarationCardId &&
      !await isCurrentDeclarationDocument(env, userId, declarationState)) return;
  if (env.ANALYTICS_DB) {
    try { await createDocumentTask(1000).run('запись статистики документа', () => recordDocumentType(env.ANALYTICS_DB, message.from?.id, vehicle.type === 'sbkts' ? 'sbkts' : 'epts')); }
    catch (error) { console.error('Analytics document tracking failed', error); }
  }
  const pilot = env.APPLICATIONS && await documentPilot(env, message, declarationState);
  if (!pilot && (vehicle.signatureCheck || vehicle.signatureUnavailable)) {
    if (declarationState?.declarationRichCard) declarationState = {
      ...declarationState, declarationSignature: declarationSignatureText(vehicle)
    };
    else status = await separateDocumentSignature(env, message, status, vehicle, Boolean(declarationState?.declarationCardId));
  }
  if (declarationState?.mode === 'declaration') {
    if (util.length > 1) {
      await setCustomsState(env, userId, {
        ...declarationState, mode: 'declaration', stage: 'document-age', vehicle,
        previousStage: 'document', backCallback: 'declaration:back:start',
        deadline: deadline?.toISOString?.() || null
      });
      const prompt = { text: documentAgePrompt(vehicle), parse_mode: 'HTML', reply_markup: documentAgeKeyboard() };
      if (declarationState.declarationRichCard) await showDeclarationStep(env, message.chat.id, userId, declarationState, prompt);
      else await telegram(env, 'editMessageText', {
        chat_id: message.chat.id, message_id: status.message_id,
        text: documentAgePrompt(vehicle), parse_mode: 'HTML',
        reply_markup: documentAgeKeyboard()
      });
      return;
    }
    await continueDeclarationAfterDocument(env, message.chat.id, userId, declarationState, vehicle, util, deadline, status);
    return;
  }
  if (declarationState?.stage === 'document-volume') await clearCustomsState(env, userId);
  const cases = peniCases(util);
  const result = formatDocumentResult(vehicle, util, deadline);
  if (pilot) await documentResultCard(env, message, status, vehicle, result,
    calculationResultKeyboard(todayUtc().getUTCFullYear() < 2027), declarationState?.contractButton);
  else await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: status.message_id,
    text: result, parse_mode: 'HTML', reply_markup: calculationResultKeyboard(todayUtc().getUTCFullYear() < 2027) });
  await saveApplication(env, message.from?.id, applicationFromVehicle(vehicle, util), result, 'HTML');
  await releaseTemporaryMessage(env, userId, status.message_id);
  if (!vehicle.issueDate) await sendIssueDatePrompt(env, message.chat.id, cases);
  if (!pilot) await sendDocumentIdentity(env, message.chat.id, vehicle, message.message_id, declarationState?.contractButton).catch(() => null);
  await saveUtilYearContext(env, userId, vehicle, deadline);
  if (env.APPLICATIONS && message.document && message.chat.type === 'private' && message.from?.id === message.chat.id &&
      declarationPilotAllowed(env, message.chat.id, userId) && await applicationsStub(env, userId)?.getAdminCardPilot().catch(() => false)) {
    await deleteBotMessage(env, userId, message.message_id, 'Accepted document cleanup');
  }
}

async function resolveDocumentClarification(env, message, status, declarationState, controlled) {
  const userId = message.from?.id || message.chat.id;
  if (controlled.code === 'ENGINE_VOLUME_NOT_DETECTED' && controlled.details?.vehicle?.type === 'sbkts') {
    const vehicle = { ...controlled.details.vehicle };
    if (vehicle.signatureCheck || vehicle.signatureUnavailable) {
      if (declarationState?.declarationRichCard) declarationState = { ...declarationState, declarationSignature: declarationSignatureText(vehicle) };
      else status = await separateDocumentSignature(env, message, status, vehicle, Boolean(declarationState?.declarationCardId));
      delete vehicle.signatureCheck;
      delete vehicle.signatureUnavailable;
    }
    await setCustomsState(env, userId, {
      ...(declarationState?.mode === 'declaration' ? declarationState : { mode: 'util' }),
      stage: 'document-volume', vehicle,
      sourceMessageId: message.message_id
    });
    const prompt = { text: documentVolumePrompt(vehicle), parse_mode: 'HTML', reply_markup: documentUploadKeyboard() };
    if (declarationState?.declarationRichCard) await showDeclarationStep(env, message.chat.id, userId, declarationState, prompt);
    else await telegram(env, 'editMessageText', {
      chat_id: message.chat.id, message_id: status.message_id,
      text: documentVolumePrompt(vehicle), parse_mode: 'HTML',
      reply_markup: documentUploadKeyboard()
    });
    return true;
  }
  if (controlled.code === 'CARGO_TYPE_REQUIRED' && controlled.details?.vehicle && controlled.details?.candidates?.length) {
    const vehicle = { ...controlled.details.vehicle };
    if (vehicle.signatureCheck || vehicle.signatureUnavailable) {
      if (declarationState?.declarationRichCard) declarationState = { ...declarationState, declarationSignature: declarationSignatureText(vehicle) };
      else status = await separateDocumentSignature(env, message, status, vehicle, Boolean(declarationState?.declarationCardId));
      delete vehicle.signatureCheck;
      delete vehicle.signatureUnavailable;
    }
    const mode = declarationState?.mode === 'declaration' ? 'declaration' : 'util';
    await setCustomsState(env, userId, {
      ...(mode === 'declaration' ? declarationState : {}), mode, stage: 'cargo-type', vehicle,
      cargoCandidates: controlled.details.candidates
    });
    const prompt = cargoTypePrompt(vehicle, controlled.details.candidates, mode === 'declaration');
    if (declarationState?.declarationRichCard) await showDeclarationStep(env, message.chat.id, userId, declarationState, prompt);
    else await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: status.message_id,
      text: prompt.text,
      parse_mode: 'HTML',
      reply_markup: prompt.reply_markup
    });
    if (mode !== 'declaration') await sendDocumentIdentity(env, message.chat.id, vehicle, message.message_id).catch(() => null);
    return true;
  }
  return false;
}

async function offerSbktsScan(env, message, status = null) {
  const userId = message.from?.id;
  if (!env.OPENAI_API_KEY || message.chat?.type !== 'private' || userId !== message.chat.id) return false;
  const store = applicationsStub(env, userId);
  const media = sbktsScanMedia(message);
  if (!store || !media || !await canUseSbktsScan(env, userId)) return false;
  let card = status;
  if (!card) {
    const state = await getCustomsState(env, userId);
    if (state?.declarationCardId) {
      const pending = { mode: 'declaration', stage: 'reading-document',
        declarationCardId: state.declarationCardId, declarationSourceId: message.message_id, declarationRichCard: state.declarationRichCard };
      await setCustomsState(env, userId, pending);
      card = await showDeclarationStep(env, userId, userId, pending, { text: '📄 Получен скан.' });
    } else card = await telegram(env, 'sendMessage', { chat_id: userId, text: '📄 Получен скан.' });
  }
  await store.saveSbktsScanOffer({ media, promptId: card.message_id, sourceId: message.message_id });
  const keyboard = documentErrorKeyboard();
  keyboard.inline_keyboard.unshift([{ text: '🔎 Проверить скан', callback_data: 'scan:sbkts' }]);
  const prompt = {
    text: 'Не удалось прочитать СБКТС обычным способом. Нажмите «Проверить скан», чтобы отправить файл в GPT для распознавания. При доступе к договорам из СБКТС также будут считаны ФИО и адрес заявителя.',
    reply_markup: keyboard
  };
  const active = await getCustomsState(env, userId);
  if (active?.declarationRichCard && active.declarationCardId === card.message_id) await showDeclarationStep(env, userId, userId, active, prompt);
  else await telegram(env, 'editMessageText', {
    chat_id: userId, message_id: card.message_id,
    text: 'Не удалось прочитать СБКТС обычным способом. Нажмите «Проверить скан», чтобы отправить файл в GPT для распознавания. При доступе к договорам из СБКТС также будут считаны ФИО и адрес заявителя.',
    reply_markup: keyboard
  });
  return true;
}

async function handleSbktsScan(env, query) {
  const card = query.message;
  const userId = query.from?.id;
  if (!env.OPENAI_API_KEY || card?.chat?.type !== 'private' || card.chat.id !== userId ||
      !await canUseSbktsScan(env, userId)) return;
  const offer = await applicationsStub(env, userId)?.claimSbktsScanOffer(card.message_id);
  if (!offer) return;
  const message = { chat: card.chat, from: query.from, message_id: offer.sourceId };
  await runSbktsScan(env, message, card, offer, await getCustomsState(env, userId));
}

async function runSbktsScan(env, message, card, offer, declarationState, budget = 26500) {
  const userId = message.from.id;
  if (declarationState?.declarationCardId && card.message_id === declarationState.declarationCardId) {
    declarationState = { ...declarationState, declarationSourceId: message.message_id };
    if (!await isCurrentDeclarationDocument(env, userId, declarationState)) return;
  }
  if (declarationState?.declarationRichCard) await showDeclarationStep(env, userId, userId, declarationState, { text: '🔎 Распознаю СБКТС по скану…' });
  else await telegram(env, 'editMessageText', {
    chat_id: userId, message_id: card.message_id, text: '🔎 Распознаю СБКТС по скану…',
    reply_markup: { inline_keyboard: [] }
  });
  let stage = 'скачивание PDF из Telegram';
  let documentType;
  try {
    const task = createDocumentTask(budget);
    const bytes = await downloadTelegramDocument(env, offer.media, task);
    if (declarationState?.declarationRichCard && await isCurrentDeclarationDocument(env, userId, declarationState)) {
      await deleteBotMessage(env, userId, message.message_id, 'Declaration file cleanup');
      await showDeclarationStep(env, message.chat.id, userId, declarationState, {
        text: 'Распознаю данные скана…', progress: ['✓ Файл получен']
      });
    }
    const includeApplicant = await task.run('проверка доступа к договору', () => canFillContract(env, userId), 1000).catch(() => false);
    stage = 'распознавание скана СБКТС в GPT';
    const { vehicle, applicant } = await task.run(stage, signal =>
      recognizeSbktsScan(env, bytes, offer.media.mimeType, signal, { includeApplicant }));
    documentType = vehicle.type;
    stage = 'расчёт по данным скана';
    if (offer.media.mimeType === 'application/pdf') vehicle.aiPdf = true;
    if (await canCheckSignature(env, userId).catch(() => false)) vehicle.signatureUnavailable = true;
    if (['N1', 'N1G', 'N2', 'N3'].includes(vehicle.category) && !vehicle.maxMass) {
      throw new SbktsScanError('SCAN_FIELDS', 'Не удалось прочитать технически допустимую максимальную массу. Проверьте, что загружены все страницы СБКТС.');
    }
    const util = calculateUtil(vehicle);
    const deadline = vehicle.issueDate ? addWorkingDays(vehicle.issueDate, 5) : null;
    const contractButton = await offerContractFromApplicant(env, userId, applicant).catch(() => null);
    await finishDocumentCalculation(env, message, card, { ...declarationState, contractButton }, vehicle, util, deadline);
  } catch (error) {
    const controlled = controlledDocumentError(error);
    if (await resolveDocumentClarification(env, message, card, declarationState, controlled)) return;
    const scanError = error instanceof SbktsScanError;
    const timeout = error.code === 'DOCUMENT_TIMEOUT';
    const code = scanError || timeout ? error.code
      : stage === 'распознавание скана СБКТС в GPT' ? 'SCAN_NETWORK' : 'DOCUMENT_ERROR';
    let detail = 'Не удалось рассчитать утильсбор по распознанным данным.';
    if (scanError) detail = error.message;
    else if (timeout) detail = 'Проверка скана заняла слишком много времени. Повторите попытку.';
    else if (stage === 'скачивание PDF из Telegram') detail = 'Не удалось скачать скан из Telegram. Отправьте файл ещё раз.';
    else if (code === 'SCAN_NETWORK') detail = 'Не удалось получить ответ GPT. Попробуйте позже.';
    else if (['ENGINE_POWER_NOT_DETECTED', 'HYBRID_TYPE_NOT_DETECTED', 'ELECTRIC_30MIN_POWER_NOT_DETECTED'].includes(controlled.code)) {
      detail = controlled.message + '. Проверьте, что загружены все страницы СБКТС.';
    }
    if (!isVehicleDocumentInputIssue(scanError ? code : controlled.code)) {
      await reportBotIncident(env, { section: 'sbkts_scan', userId, code, stage: error.documentStage || stage, attachment: offer.media, documentType });
    }
    const text = [vehicleFileContext(offer.media, documentType), detail, `Код: ${code}`].filter(Boolean).join('\n');
    if (declarationState?.declarationRichCard) {
      if (!await isCurrentDeclarationDocument(env, userId, declarationState)) return;
      const input = { ...declarationState, stage: 'input', declarationSourceId: null };
      await setCustomsState(env, userId, input);
      await showDeclarationStep(env, userId, userId, input, { text: escapeHtml(text), reply_markup: documentErrorKeyboard() });
    } else await telegram(env, 'editMessageText', {
      chat_id: userId, message_id: card.message_id, text, reply_markup: documentErrorKeyboard()
    });
  }
}

async function handleDocument(env, message, queue = null) {
  const document = message.document;
  const isPdf = document.mime_type === 'application/pdf' || /\.pdf$/i.test(document.file_name || '');
  if (!isPdf) {
    if (env.OPENAI_API_KEY && await offerSbktsScan(env, message)) return;
    const userId = message.from?.id || message.chat.id;
    await cleanupTemporaryMessages(env, userId, message.chat.id);
    const sent = await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: 'Пожалуйста, отправьте документ в формате PDF.',
      reply_markup: documentErrorKeyboard()
    });
    await trackTemporaryMessage(env, userId, sent.message_id);
    return;
  }
  if (document.file_size > 20 * 1024 * 1024) {
    const userId = message.from?.id || message.chat.id;
    await cleanupTemporaryMessages(env, userId, message.chat.id);
    const sent = await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: `${vehicleFileContext(document)}\nФайл превышает лимит бота в 20 МБ. Пришлите исходный PDF меньшего размера.`,
      reply_markup: documentErrorKeyboard()
    });
    await trackTemporaryMessage(env, userId, sent.message_id);
    return;
  }
  const userId = message.from?.id || message.chat.id;
  let declarationState = await getCustomsState(env, userId);
  if (declarationState?.declarationCardId) {
    declarationState = { mode: 'declaration', stage: 'reading-document',
      declarationCardId: declarationState.declarationCardId, declarationSourceId: message.message_id,
      declarationRichCard: declarationState.declarationRichCard };
    await setCustomsState(env, userId, declarationState);
  }
  await cleanupTemporaryMessages(env, userId, message.chat.id);
  await telegram(env, 'sendChatAction', { chat_id: message.chat.id, action: 'typing' });
  const prompt = {
    text: declarationState?.mode === 'declaration' ? '📄 Читаю документ для расчёта по декларации…' : '📄 Читаю документ и рассчитываю утильсбор…'
  };
  let status;
  if (declarationState?.declarationCardId) {
    if (queue?.statusId) await deleteBotMessage(env, userId, queue.statusId, 'PDF queue receipt cleanup');
    status = await showDeclarationStep(env, message.chat.id, userId, declarationState, prompt);
  } else if (queue?.statusId) {
    // Reuse the queue receipt; if the user deleted it, start a fresh card.
    status = await telegram(env, 'editMessageText', { chat_id: message.chat.id,
      message_id: queue.statusId, ...prompt }).catch(() => null);
    if (!status?.message_id) status = await telegram(env, 'sendMessage', { chat_id: message.chat.id, ...prompt });
  } else status = await telegram(env, 'sendMessage', { chat_id: message.chat.id, ...prompt });
  await queue?.progress({ statusId: status.message_id, phase: 'reading',
    declarationCardId: declarationState?.declarationCardId || null });
  let fallback = null;
  const media = env.OPENAI_API_KEY ? sbktsScanMedia(message) : null;
  if (media && message.chat.type === 'private' && message.from?.id === message.chat.id &&
      await canUseSbktsScan(env, userId).catch(() => false)) {
    const job = env.APPLICATIONS?.getByName(`sbkts-fallback:${userId}:${message.message_id}`);
    const armed = await job?.armSbktsFallback({
      userId, sourceId: message.message_id, promptId: status.message_id, media, declarationState,
      ...(queue ? {delayMs: 50000} : {})
    }).catch(() => null);
    if (armed === false) {
      if (!declarationState?.declarationCardId) {
        await telegram(env, 'deleteMessage', { chat_id: userId, message_id: status.message_id }).catch(() => {});
      }
      return;
    }
    if (armed) { fallback = job; await queue?.progress({ phase: 'fallback' }); }
  }
  const task = queue ? createDocumentTask(45000) : createDocumentTask();
  try {
    await task.run('сохранение статуса загрузки', () => trackTemporaryMessage(env, userId, status.message_id), 2000);
    const pilot = env.APPLICATIONS && await documentPilot(env, message, declarationState);
    if (pilot) await documentProgress(env, userId, status.message_id, 'Загружаю PDF…');
    const retry = queue ? retryPdfRead : fn => fn();
    const file = await retry(() => task.run('получение файла из Telegram', signal => telegram(env, 'getFile', { file_id: document.file_id }, { signal }), 6000));
    const bytes = await retry(() => task.run('скачивание PDF из Telegram', async signal => {
      const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, { signal });
      if (!response.ok) throw Object.assign(new Error('Telegram не отдал файл для скачивания'), { telegramCode: response.status });
      return new Uint8Array(await response.arrayBuffer());
    }, 10000));
    if (declarationState?.declarationRichCard && await isCurrentDeclarationDocument(env, userId, declarationState)) {
      await deleteBotMessage(env, userId, message.message_id, 'Declaration file cleanup');
    }
    const checkSignature = message.chat.type === 'private' && await task.run('проверка доступа к подписи', () => canCheckSignature(env, message.from?.id), 1500).catch(() => false);
    if (declarationState?.declarationRichCard) {
      if (!await isCurrentDeclarationDocument(env, userId, declarationState)) return;
      await showDeclarationStep(env, message.chat.id, userId, declarationState, {
        text: 'Читаю данные из PDF…', progress: ['✓ Файл получен']
      });
    }
    if (pilot) await documentProgress(env, userId, status.message_id, 'Читаю данные из PDF…');
    const { document: parsedDocument, vehicle, util, deadline } = await task.run('чтение PDF и расчёт', () => processVehicleDocument(bytes, new Date(), { checkSignature }));
    if (fallback && !await fallback.settleSbktsFallback()) return;
    fallback = null;
    await queue?.progress({ phase: 'delivery' });
    if (pilot) await documentProgress(env, userId, status.message_id, 'Проверяю результат и готовлю карточку…');
    let contractButton = null;
    if (message.chat.type === 'private' && String(message.chat.id) === String(userId)) {
      if (vehicle.type === 'sbkts') contractButton = await offerContractFromSbkts(env, userId, parsedDocument).catch(() => null);
      if (vehicle.type === 'epts') contractButton = await offerContractFromEpts(env, userId).catch(() => null);
    }
    await finishDocumentCalculation(env, message, status, { ...declarationState, contractButton }, vehicle, util, deadline);
  } catch (error) {
    const controlled = controlledDocumentError(error);
    const retryReading = ['PDF_NO_TEXT', 'DOCUMENT_TYPE_NOT_DETECTED', 'SBKTS_FIELDS_NOT_READABLE'].includes(controlled.code) ||
      (error.code === 'DOCUMENT_TIMEOUT' && error.documentStage === 'чтение PDF и расчёт');
    if (fallback) {
      const stillPending = await fallback.settleSbktsFallback(retryReading);
      if (retryReading || !stillPending) return;
    }
    if (declarationState?.declarationCardId &&
        !await isCurrentDeclarationDocument(env, userId, declarationState)) return;
    await queue?.progress({ phase: 'delivery' });
    if (await resolveDocumentClarification(env, message, status, declarationState, controlled)) return;
    if (!isVehicleDocumentInputIssue(controlled.code)) {
      await reportBotIncident(env, { section: 'document', userId, code: error.code === 'DOCUMENT_TIMEOUT' ? 'DOCUMENT_TIMEOUT' : 'DOCUMENT_ERROR', stage: error.documentStage, attachment: document, documentType: controlled.details?.vehicle?.type });
    }
    if (controlled.details?.signatureCheck && !declarationState?.declarationRichCard) {
      status = await separateDocumentSignature(env, message, status, controlled.details, Boolean(declarationState?.declarationCardId));
    }
    console.error('document_processing_error', JSON.stringify({
      documentType: 'sbkts-or-epts',
      code: error.code === 'DOCUMENT_TIMEOUT' ? error.code : controlled.code,
      stage: error.documentStage || null,
      message: controlled.message
    }));
    if (declarationState?.declarationCardId) {
      await setCustomsState(env, userId, {
        mode: 'declaration', stage: 'input', declarationCardId: declarationState.declarationCardId,
        declarationRichCard: declarationState.declarationRichCard
      });
    }
    if (declarationState?.declarationRichCard) await showDeclarationStep(env, message.chat.id, userId, declarationState, {
      text: documentErrorText(controlled, document),
      details: controlled.details?.signatureCheck ? escapeHtml(declarationSignatureText(controlled.details)) : undefined,
      reply_markup: documentErrorKeyboard()
    });
    else await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: status.message_id,
      text: documentErrorText(controlled, document),
      parse_mode: 'HTML',
      reply_markup: documentErrorKeyboard()
    });
  }
}

function isGroupChat(chat) {
  return chat?.type === 'group' || chat?.type === 'supergroup';
}

function isPdfDocument(document) {
  return document && (document.mime_type === 'application/pdf' || /\.pdf$/i.test(document.file_name || ''));
}

async function downloadTelegramDocument(env, document, task) {
  const file = await task.run('получение файла из Telegram', signal =>
    telegram(env, 'getFile', { file_id: document.file_id }, { signal }), 6000);
  return task.run('скачивание PDF из Telegram', async signal => {
    const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, { signal });
    if (!response.ok) throw new Error('Telegram не отдал файл для скачивания');
    return new Uint8Array(await response.arrayBuffer());
  }, 10000);
}

async function offerGroupCalculation(env, message, queued = false) {
  const document = message.document;
  if (!isPdfDocument(document) || document.file_size > 20 * 1024 * 1024) return;
  let type;
  try {
    const task = queued ? createDocumentTask(45000) : createDocumentTask();
    const bytes = await (queued ? retryPdfRead : fn => fn())(() => downloadTelegramDocument(env, document, task));
    const pdf = await task.run('определение типа PDF', () => readPdf(bytes));
    type = vehicleDocumentType(pdf);
  } catch {
    return;
  }
  if (!type) return;
  return telegram(env, 'sendMessage', {
    chat_id: message.chat.id,
    text: type === 'sbkts' ? '📄 СБКТС' : '📄 Выписка ЭПТС',
    ...(message.is_topic_message ? { message_thread_id: message.message_thread_id } : {}),
    reply_parameters: {
      message_id: message.message_id,
      allow_sending_without_reply: false
    },
    reply_markup: {
      inline_keyboard: [[{ text: 'Рассчитать утильсбор', callback_data: 'group:calculate' }]]
    }
  });
}

async function handleGroupCalculation(env, query, queue = null) {
  const botMessage = query.message;
  const sourceMessage = botMessage?.reply_to_message;
  if (!isGroupChat(botMessage?.chat) || !isPdfDocument(sourceMessage?.document)) {
    await telegram(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: 'Исходный PDF-файл больше недоступен.',
      show_alert: true
    });
    return;
  }

  if (!queue) await telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Рассчитываю…' });
  await telegram(env, 'editMessageText', {
    chat_id: botMessage.chat.id,
    message_id: botMessage.message_id,
    text: '📄 Читаю документ и рассчитываю утильсбор…',
    reply_markup: { inline_keyboard: [] }
  });

  await queue?.progress({statusId:botMessage.message_id,phase:'reading'});
  try {
    const document = sourceMessage.document;
    if (document.file_size > 20 * 1024 * 1024) throw new Error('Файл больше 20 МБ');
    const task = queue ? createDocumentTask(45000) : createDocumentTask();
    const bytes = await (queue ? retryPdfRead : fn => fn())(() => downloadTelegramDocument(env, document, task));
    const { vehicle, util, deadline } = await task.run('чтение PDF и расчёт', () => processVehicleDocument(bytes));
    if (env.ANALYTICS_DB) {
      try { await createDocumentTask(1000).run('запись статистики документа', () => recordDocumentType(env.ANALYTICS_DB, query.from?.id, vehicle.type === 'sbkts' ? 'sbkts' : 'epts')); }
      catch (error) { console.error('Analytics document tracking failed', error); }
    }
    await queue?.progress({phase:'delivery'});
    await telegram(env, 'editMessageText', {
      chat_id: botMessage.chat.id,
      message_id: botMessage.message_id,
      text: formatDocumentResult(vehicle, util, deadline),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] }
    });
    await sendDocumentIdentity(env, botMessage.chat.id, vehicle, sourceMessage.message_id).catch(() => null);
  } catch (error) {
    const controlled = controlledDocumentError(error);
    if (!isVehicleDocumentInputIssue(controlled.code)) {
      await reportBotIncident(env, { section: 'group_document', userId: query.from?.id, code: error.code === 'DOCUMENT_TIMEOUT' ? 'DOCUMENT_TIMEOUT' : 'DOCUMENT_ERROR', stage: error.documentStage });
    }
    console.error('group_document_processing_error', JSON.stringify({
      documentType: 'sbkts-or-epts',
      code: error.code === 'DOCUMENT_TIMEOUT' ? error.code : controlled.code,
      stage: error.documentStage || null,
      message: controlled.message
    }));
    await deleteBotMessage(env, botMessage.chat.id, botMessage.message_id, 'Group calculation cleanup');
  }
}

async function closeBlueInkPrompt(env, userId) {
  if (!env.GEMINI_API_KEY) return;
  const promptId = await applicationsStub(env, userId)?.cancelBlueInkUpload();
  if (promptId) await deleteBotMessage(env, userId, promptId);
}

async function sendMenu(env, chatId, text = MENU_TEXT, keyboard = null) {
  const previous = env.APPLICATIONS && declarationPilotAllowed(env, chatId, chatId) ? await getCustomsState(env, chatId) : null;
  await closePassportOcrTest(env, chatId);
  if (env.CONTRACT_SERVICE_TOKEN && Number(chatId) > 0) await closeContractDraft(env, chatId, telegram);
  await closeBlueInkPrompt(env, chatId);
  await clearSupportSession(env, chatId);
  await clearOrganizationCatalogState(env, chatId);
  await resetCustomsFlowForMainMenu(env, chatId);
  await cleanupCustomsMessages(env, chatId, chatId);
  await cleanupTemporaryMessages(env, chatId, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: keyboard || await personalMenuKeyboard(env, chatId)
  });
  await trackTemporaryMessage(env, chatId, sent.message_id);
  if (previous?.declarationRichCard && previous.declarationCardId && previous.stage !== 'result' &&
      previous.declarationCardId !== previous.declarationResultId) {
    await deleteBotMessage(env, chatId, previous.declarationCardId);
  }
  return sent;
}

async function editMenu(env, message) {
  await clearSupportSession(env, message.chat.id);
  await clearOrganizationCatalogState(env, message.chat.id);
  await resetCustomsFlowForMainMenu(env, message.chat.id);
  await cleanupCustomsMessages(env, message.chat.id, message.chat.id, message.message_id);
  await cleanupTemporaryMessages(env, message.chat.id, message.chat.id, message.message_id);
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: MENU_TEXT,
    parse_mode: 'HTML',
    reply_markup: await personalMenuKeyboard(env, message.chat.id)
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

function organizationKeyboard(rows = [], back = 'org:home') {
  return { inline_keyboard: [...rows, [
    { text: '← Назад', callback_data: back },
    { text: '🏠 Главное меню', callback_data: 'menu' }
  ]] };
}

function truncateOrganizationName(value, max = 58) {
  const text = String(value || 'Организация').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function editOrganizationScreen(env, message, text, keyboard) {
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id, message_id: message.message_id, text,
    parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: keyboard
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

async function showOrganizationHome(env, message) {
  await clearOrganizationCatalogState(env, message.chat.id);
  return editOrganizationScreen(env, message,
    '🧪 <b>Каталог организаций</b>\n\nВыберите электронный паспорт. В карточках указаны адрес и контакты. В списках можно искать организацию по названию или месту и просматривать все варианты.',
    organizationKeyboard([
      [{ text: '🚗 ЭПТС (транспортные средства)', callback_data: 'org:section:epts' }],
      [{ text: '🚜 ЭПСМ (самоходные машины)', callback_data: 'org:section:epsm' }]
    ], 'menu'));
}

async function showOrganizationSection(env, message, section) {
  if (!['epts', 'epsm'].includes(section)) return showOrganizationHome(env, message);
  await clearOrganizationCatalogState(env, message.chat.id);
  const rows = Object.entries(ORGANIZATION_CATEGORIES)
    .filter(([, category]) => category.section === section)
    .map(([key, category]) => [{
      text: `${category.title} (${categoryOrganizations(organizationsCatalog, key).length})`,
      callback_data: `org:category:${key}`
    }]);
  const title = section === 'epsm' ? 'ЭПСМ (самоходные машины)' : 'ЭПТС (транспортные средства)';
  return editOrganizationScreen(env, message, `🧪 <b>${title}</b>\n\nВыберите нужную услугу.`, organizationKeyboard(rows, 'org:home'));
}

async function showOrganizationCategory(env, message, key) {
  const category = ORGANIZATION_CATEGORIES[key];
  if (!category) return showOrganizationHome(env, message);
  await clearOrganizationCatalogState(env, message.chat.id);
  const count = categoryOrganizations(organizationsCatalog, key).length;
  return editOrganizationScreen(env, message,
    `🧪 <b>${category.title}</b>\n\nВ каталоге: <b>${count}</b> организаций.\nНайдите организацию по названию, городу, региону, району или улице либо откройте полный список.`,
    organizationKeyboard([
      [{ text: '🔤 Найти по названию', callback_data: `org:search:${key}:name` }],
      [{ text: '📍 Найти по городу или адресу', callback_data: `org:search:${key}:place` }],
      [{ text: '📋 Показать полный список', callback_data: `org:list:${key}:0` }]
    ], `org:section:${category.section}`));
}

async function showOrganizationList(env, message, key, page = 0, source = null, title = null, searchMode = false) {
  const category = ORGANIZATION_CATEGORIES[key];
  if (!category) return showOrganizationHome(env, message);
  if (!searchMode) await clearOrganizationCatalogState(env, message.chat.id);
  const searchState = searchMode ? await getOrganizationCatalogState(env, message.chat.id) : null;
  const items = source || categoryOrganizations(organizationsCatalog, key);
  const result = paginateOrganizations(items, page);
  const rows = result.items.map(item => [{
    text: truncateOrganizationName(`${searchState?.distances?.[item.id] ? `${searchState.distances[item.id].precision === 'address' ? '' : '~'}${searchState.distances[item.id].distanceKm} км · ` : ''}${item.name}`),
    callback_data: `org:card:${key}:${result.currentPage}:${item.id}${searchMode ? ':search' : ''}`
  }]);
  if (result.pageCount > 1) rows.push([
    { text: '◀️', callback_data: `${searchMode ? 'org:searchlist' : 'org:list'}:${key}:${Math.max(0, result.currentPage - 1)}` },
    { text: `${result.currentPage + 1}/${result.pageCount}`, callback_data: 'org:noop' },
    { text: '▶️', callback_data: `${searchMode ? 'org:searchlist' : 'org:list'}:${key}:${Math.min(result.pageCount - 1, result.currentPage + 1)}` }
  ]);
  rows.push([{ text: '🔤 Поиск по названию', callback_data: `org:search:${key}:name` }]);
  rows.push([{ text: '📍 Поиск по месту', callback_data: `org:search:${key}:place` }]);
  const start = result.total ? result.currentPage * 10 + 1 : 0;
  return editOrganizationScreen(env, message,
    `🧪 <b>${title || category.title}</b>\n\nОрганизации ${start}–${result.currentPage * 10 + result.items.length} из ${result.total}.`,
    organizationKeyboard(rows, `org:category:${key}`));
}

async function promptOrganizationSearch(env, message, key, mode = 'place') {
  const category = ORGANIZATION_CATEGORIES[key];
  if (!category) return showOrganizationHome(env, message);
  const searchMode = mode === 'name' ? 'org-name-search' : 'place-search';
  await setOrganizationCatalogState(env, message.chat.id, { mode: searchMode, category: key });
  return editOrganizationScreen(env, message,
    mode === 'name'
      ? `🔤 <b>Поиск организации по названию</b>\n\nВведите часть названия, например: <i>Авточек</i>. Поиск проверяет только названия организаций.`
      : `📍 <b>Поиск по местоположению</b>\n\nВведите город, регион, район, метро или улицу. Например: <i>Москва</i>, <i>Пенза</i>, <i>Чертаново</i>, <i>метро Котельники</i>. Если в указанном месте лабораторий нет, покажу ближайшие и расстояние до них.`,
    organizationKeyboard([], `org:category:${key}`));
}

function cleanLocationQuery(query) {
  return String(query || '').replace(/^(?:я\s+)?(?:нахожусь\s+)?(?:в\s+)?(?:районе\s+|городе\s+|области\s+)?/iu, '').trim();
}

async function geocodeOrganizationPlace(env, userId, query) {
  const stub = env.APPLICATIONS?.getByName('organization-geocoder');
  if (!stub) return null;
  try { return await stub.geocodePlace(query, env.GEOCODER_URL); } catch (error) {
    console.error('Organization place lookup failed:', error?.message || error);
    return null;
  }
}

async function sendOrganizationSearchResults(env, message, { category, query, title, ranked, items, searchType = 'place', coverageTotal = items.length, hasExactLocation = false }) {
  const page = paginateOrganizations(items, 0);
  const byId = new Map(ranked.map(entry => [entry.item.id, entry]));
  const rows = page.items.map(item => {
    const result = byId.get(item.id);
    const distance = result ? `${result.precision === 'address' ? '' : '~'}${Math.round(result.distanceKm)} км · ` : '';
    return [{ text: truncateOrganizationName(`${distance}${item.name}`), callback_data: `org:card:${category}:0:${item.id}:search` }];
  });
  if (page.pageCount > 1) rows.push([
    { text: '◀️', callback_data: `org:searchlist:${category}:0` },
    { text: `1/${page.pageCount}`, callback_data: 'org:noop' },
    { text: '▶️', callback_data: `org:searchlist:${category}:1` }
  ]);
  rows.push([{ text: searchType === 'name' ? '🔤 Новый поиск по названию' : '📍 Новый поиск по месту', callback_data: `org:search:${category}:${searchType}` }]);
  await setOrganizationCatalogState(env, message.chat.id, {
    mode: 'search-results', searchType, category, query, title,
    ids: items.map(item => item.id), distances: Object.fromEntries(ranked.map(entry => [entry.item.id, {
      distanceKm: Math.round(entry.distanceKm), precision: entry.precision
    }]))
  });
  const note = ranked.length ? `\nРасстояние по прямой${ranked.some(item => item.precision !== 'address') ? '; знак ~ означает примерную точку' : ''}.` : '';
  const geoSummary = searchType !== 'place' ? '' : hasExactLocation
    ? (ranked.length < coverageTotal ? `\nРасстояния рассчитаны для ${ranked.length} из ${coverageTotal} совпадений; остальные без координат в конце списка.` : '')
    : `\nБлижайшие рассчитаны среди ${organizationsGeo.organizations.length} из ${coverageTotal} записей с координатами.`;
  const resultSummary = searchType === 'name'
    ? `Найдено организаций: <b>${items.length}</b>.`
    : `Показаны ближайшие организации: <b>${items.length}</b>.`;
  const attribution = searchType === 'place'
    ? `\nИсточник координат: <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>.`
    : '';
  return telegram(env, 'sendMessage', {
    chat_id: message.chat.id,
    text: `🔎 <b>${escapeHtml(title)}</b>\n\n${items.length ? resultSummary : 'Не удалось определить ближайшие организации по адресам каталога.'}${note}${geoSummary}${attribution}`,
    parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: organizationKeyboard(rows, `org:category:${category}`)
  });
}

async function handleOrganizationCatalogText(env, message) {
  const state = await getOrganizationCatalogState(env, message.chat.id);
  if (!['city-search', 'org-name-search', 'place-search', 'search-results'].includes(state?.mode) || !ORGANIZATION_CATEGORIES[state.category]) return false;
  const activeMode = state.mode === 'search-results' ? (state.searchType === 'name' ? 'org-name-search' : 'place-search') : state.mode;
  const query = String(message.text || '').trim().slice(0, 80);
  const candidates = categoryOrganizations(organizationsCatalog, state.category);
  if (activeMode === 'org-name-search') {
    const found = searchOrganizationsByName(candidates, query);
    if (found.length) {
      return sendOrganizationSearchResults(env, message, {
        category: state.category, query, title: `По названию «${query}»`, searchType: 'name',
        ranked: [], items: found
      });
    }
    await setOrganizationCatalogState(env, message.chat.id, {
      mode: 'org-name-search', category: state.category, lastQuery: query
    });
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: `🔤 <b>В названии не найдено «${escapeHtml(query)}»</b>\n\nПроверьте написание или попробуйте другую часть названия. Поиск по названию остаётся активным.`,
      parse_mode: 'HTML',
      reply_markup: organizationKeyboard([
        [{ text: '🔤 Повторить поиск по названию', callback_data: `org:search:${state.category}:name` }],
        [{ text: '📋 Полный список', callback_data: `org:list:${state.category}:0` }]
      ], `org:category:${state.category}`)
    });
    return true;
  }
  const place = cleanLocationQuery(query);
  const origin = await geocodeOrganizationPlace(env, message.chat.id, place);
  if (!origin) {
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: `📍 Не удалось распознать место «${escapeHtml(place)}». Напишите город или регион, например «Пенза» или «Самарская область». Поиск по местоположению остаётся активным.`,
      parse_mode: 'HTML',
      reply_markup: organizationKeyboard([
        [{ text: '📍 Повторить поиск по месту', callback_data: `org:search:${state.category}:place` }],
        [{ text: '📋 Полный список', callback_data: `org:list:${state.category}:0` }]
      ], `org:category:${state.category}`)
    });
    return true;
  }
  const exact = searchOrganizations(candidates, place);
  const ranked = rankOrganizationsByDistance(exact.length ? exact : candidates, organizationsGeo, origin);
  const nearby = ranked.slice(0, exact.length ? ranked.length : 10);
  const rankedIds = new Set(nearby.map(entry => entry.item.id));
  const unlocatedExact = exact.filter(item => !rankedIds.has(item.id));
  const items = exact.length
    ? [...nearby.map(entry => entry.item), ...unlocatedExact]
    : nearby.map(entry => entry.item);
  const title = exact.length
    ? `${place}: лаборатории поблизости`
    : `Ближайшие лаборатории к «${place}»`;
  return sendOrganizationSearchResults(env, message, {
    category: state.category, query: place, title, ranked: nearby, items,
    coverageTotal: exact.length || candidates.length,
    hasExactLocation: exact.length > 0
  });
}

async function showOrganizationSearchPage(env, message, key, page) {
  const state = await getOrganizationCatalogState(env, message.chat.id);
  if (state?.mode !== 'search-results' || state.category !== key) return showOrganizationCategory(env, message, key);
  const itemsById = new Map(categoryOrganizations(organizationsCatalog, key).map(item => [item.id, item]));
  const found = (state.ids || []).map(id => itemsById.get(id)).filter(Boolean);
  return showOrganizationList(env, message, key, page, found, state.title || `Результаты: ${state.query}`, true);
}

async function showOrganizationCard(env, message, key, page, id, searchMode = false) {
  const category = ORGANIZATION_CATEGORIES[key];
  const state = searchMode ? await getOrganizationCatalogState(env, message.chat.id) : null;
  const item = categoryOrganizations(organizationsCatalog, key).find(candidate =>
    candidate.id === id && (!searchMode || state?.ids?.includes(id)));
  if (!category || !item) return showOrganizationCategory(env, message, key);
  const distance = state?.distances?.[id];
  const distanceText = distance ? `\n\n<b>Расстояние:</b> ${distance.precision === 'address' ? '' : '~'}${distance.distanceKm} км по прямой` : '';
  return editOrganizationScreen(env, message, `${organizationCard(item)}${distanceText}`, organizationKeyboard([
    [{ text: '📋 К списку', callback_data: searchMode ? `org:searchlist:${key}:${page}` : `org:list:${key}:${page}` }]
  ], `org:category:${key}`));
}

async function handleOrganizationCatalogCallback(env, query) {
  const data = query.data || '';
  const message = query.message;
  if (data === 'org:home') return showOrganizationHome(env, message);
  if (data === 'org:noop') return;
  const [, action, key, page, id, mode] = data.split(':');
  if (action === 'section') return showOrganizationSection(env, message, key);
  if (action === 'category') return showOrganizationCategory(env, message, key);
  if (action === 'search') return promptOrganizationSearch(env, message, key, page);
  if (action === 'list') return showOrganizationList(env, message, key, page);
  if (action === 'searchlist') return showOrganizationSearchPage(env, message, key, page);
  if (action === 'card') return showOrganizationCard(env, message, key, page, id, mode === 'search');
}

async function showInfo(env, message, section) {
  if (SERVICES[section]) return openService(env, message, section, telegram);
  if (section === 'contact') return openSupport(env, message, telegram);
  if (section === 'payment_copy') {
    const form = new FormData();
    form.set('chat_id', String(message.chat.id));
    form.set('document', new Blob([INFO.payment_details.text(env).replace(/<[^>]+>/g, '')], {type:'text/plain;charset=utf-8'}), 'rekvizity-fts.txt');
    form.set('caption', 'Реквизиты ФТС. Файл можно переслать или открыть и скопировать текст целиком.');
    form.set('reply_markup', JSON.stringify({inline_keyboard:[[{text:'⬅️ Назад',callback_data:'paymentnav:details'},{text:'🏠 Главное меню',callback_data:'paymentnav:menu'}]]}));
    const sent = await telegram(env, 'sendDocument', form);
    await trackTemporaryMessage(env, message.chat.id, sent.message_id);
    return sent;
  }
  if (section === 'payment_qr') {
    const form = new FormData();
    form.set('chat_id', String(message.chat.id));
    form.set('photo', new Blob([Uint8Array.from(atob(PAYMENT_QR_PNG), c => c.charCodeAt(0))], {type:'image/png'}), 'qr-fts.png');
    form.set('caption', INFO.payment_qr.text);
    form.set('parse_mode', 'HTML');
    form.set('reply_markup', JSON.stringify({inline_keyboard:[[{text:'⬅️ Назад',callback_data:'paymentnav:back'},{text:'🏠 Главное меню',callback_data:'paymentnav:menu'}]]}));
    const sent = await telegram(env, 'sendPhoto', form);
    await trackTemporaryMessage(env, message.chat.id, sent.message_id);
    return sent;
  }
  const info = INFO[section];
  if (!info) return;
  const text = typeof info.text === 'function' ? info.text(env) : info.text;
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: `${info.title}\n\n${text}`,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: infoKeyboard(section, env)
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

async function showServices(env, message) {
  await clearSupportSession(env, message.chat.id);
  await resetCustomsFlowForMainMenu(env, message.chat.id);
  const edited=await telegram(env,'editMessageText',{
    chat_id:message.chat.id,message_id:message.message_id,
    text:'🧰 <b>Документы и услуги</b>\n\nВыберите нужную услугу.',
    parse_mode:'HTML',reply_markup:servicesKeyboard()
  });
  await trackTemporaryMessage(env,message.chat.id,message.message_id);
  return edited;
}

async function showUtilStart(env, message) {
  await resetCustomsFlowForMainMenu(env, message.chat.id);
  const edited = await telegram(env, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: UTIL_START_TEXT,
    reply_markup: {
      inline_keyboard: [[
        { text: '← Назад', callback_data: 'menu' },
        { text: '🏠 Главное меню', callback_data: 'menu' }
      ]]
    }
  });
  await trackTemporaryMessage(env, message.chat.id, message.message_id);
  return edited;
}

function declarationKeyboard(rows = [], back = 'declaration:back:start') {
  return {
    inline_keyboard: [
      ...rows,
      [{ text: '← Назад', callback_data: back }, { text: '🏠 Главное меню', callback_data: 'calc:menu' }]
    ]
  };
}

function declarationPilotAllowed(env, chatId, userId) {
  const adminId = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  return Boolean(adminId && String(chatId) === adminId && String(userId) === adminId);
}

async function isCurrentDeclarationDocument(env, userId, state) {
  const active = await getCustomsState(env, userId);
  return active?.declarationCardId === state.declarationCardId &&
    active.declarationSourceId === state.declarationSourceId;
}

async function configurePilotMenu(env, chatId, enabled = true, note = '') {
  await telegram(env, 'setChatMenuButton', {
    chat_id: chatId, menu_button: { type: 'commands' }
  });
  if (!enabled) {
    await telegram(env, 'deleteMyCommands', { scope: { type: 'chat', chat_id: chatId } });
  } else {
    await telegram(env, 'setMyCommands', {
      scope: { type: 'chat', chat_id: chatId },
      commands: [
        { command: 'menu', description: 'Главное меню' },
        { command: 'pilot', description: 'Включить тестовое оформление' },
        { command: 'pilot_off', description: 'Выключить тестовое оформление' }
      ]
    });
  }
  return telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: enabled ? note || 'Быстрые кнопки: «Главное меню» и «Работа».' : 'Тестовое оформление выключено.',
    reply_markup: enabled ? {
      keyboard: [[{ text: '🏠 Главное меню' }, { text: '💼 Работа' }]],
      resize_keyboard: true, one_time_keyboard: true
    } : { remove_keyboard: true }
  });
}

async function setAdminPilotMode(env, chatId, enabled) {
  const store = applicationsStub(env, chatId);
  if (!store) return telegram(env, 'sendMessage', { chat_id: chatId, text: 'Тестовое оформление сейчас недоступно.' });
  if (!enabled) await retirePilotMenus(env, chatId, chatId).catch(() => null);
  await store.setAdminCardPilot(enabled);
  const notice = await configurePilotMenu(env, chatId, enabled);
  const menu = await sendMenu(env, chatId);
  if (enabled) await deleteBotMessage(env, chatId, notice?.message_id);
  return menu;
}

async function openDeclarationPilot(env, chatId) {
  await closePassportOcrTest(env, chatId);
  if (env.CONTRACT_SERVICE_TOKEN) await closeContractDraft(env, chatId, telegram);
  await closeBlueInkPrompt(env, chatId);
  await clearServiceSession(env, chatId);
  await clearSupportSession(env, chatId);
  const notice = await configurePilotMenu(env, chatId, true,
    'Пилот расчёта по декларации. Загруженные файлы и принятые суммы будут убираться из чата по ходу расчёта.');
  const card = await sendDeclarationStart(env, chatId, chatId, { pilot: true });
  await deleteBotMessage(env, chatId, notice?.message_id);
  return card;
}

async function showDeclarationStep(env, chatId, userId, state, payload) {
  if (!state?.declarationCardId) return telegram(env, 'sendMessage', { chat_id: chatId, ...payload });
  if (state.declarationRichCard) {
    const vehicleDetails = state.vehicle && [
      state.vehicle.vin && `<b>VIN:</b> ${escapeHtml(state.vehicle.vin)}`,
      ...declarationVehicleLines(state.vehicle),
      state.declarationSignature && escapeHtml(state.declarationSignature)
    ].filter(Boolean).join('\n');
    await editDeclarationCard(env, telegram, chatId, state.declarationCardId, {
      details: vehicleDetails, detailsTitle: 'Данные автомобиля',
      progress: [
        state.declarationSourceId && state.vehicle && '✓ Файл получен',
        state.declarationSourceId && state.vehicle && '✓ Данные автомобиля распознаны',
        state.priceRub && '✓ Стоимость по перечню найдена',
        state.paidDuty != null && '✓ Пошлина принята'
      ].filter(Boolean),
      ...payload, text: '🧾 <b>Расчёт по декларации</b>\n\n' + payload.text
    });
    return { message_id: state.declarationCardId, from: { is_bot: true }, chat: { id: chatId } };
  }
  const card = { chat_id: chatId, ...payload, parse_mode: 'HTML' };
  card.text = '🧾 <b>Расчёт по декларации</b>\n\n' + card.text;
  try {
    await telegram(env, 'editMessageText', {
      ...card, message_id: state.declarationCardId, reply_markup: card.reply_markup || { inline_keyboard: [] }
    });
  } catch (error) {
    if (!/message is not modified/i.test(error.message)) throw error;
  }
  return { message_id: state.declarationCardId, from: { is_bot: true }, chat: { id: chatId } };
}

function declarationResultMessage(state, payment, resultText) {
  const reply_markup = declarationResultKeyboard(payment.calculationYear < 2027);
  reply_markup.inline_keyboard.unshift([
    { text: '✏️ ТН ВЭД / пошлина', callback_data: 'declaration:result:duty' },
    { text: '📅 Дата курса', callback_data: 'declaration:result:date' }
  ]);
  if (state.vehicle.cargoType === 'tractor' && internationalTractorBasis(state.vehicle)) {
    reply_markup.inline_keyboard.unshift([{ text: '🌐 Расчёт по спецкоэффициенту', callback_data: 'declaration:result:international' }]);
  }
  if (!state.declarationCardId && !state.declarationPilotResult) return { text: resultText, parse_mode: 'HTML', reply_markup };
  const plainText = resultText.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp);/g, entity =>
    ({ '&lt;': '<', '&gt;': '>', '&amp;': '&' })[entity]);
  const shortText = [
    'Расчёт по декларации', state.vehicle.vin ? `VIN: ${state.vehicle.vin}` : null,
    ...payment.util.map(item => `${ageLabel(item.age)} · Итого к оплате: ${formatMoney(item.total)}`)
  ].filter(Boolean).join('\n');
  const fullCopy = plainText.length <= 256;
  reply_markup.inline_keyboard.unshift([
    { text: fullCopy ? '📋 Скопировать расчёт' : '📋 Скопировать итог', copy_text: { text: fullCopy ? plainText : shortText } }
  ]);
  const total = payment.util.length === 1 ? formatMoney(payment.util[0].total) : null;
  const summary = !payment.dutyRate?.confirmed
    ? `⚠️ <b>Предварительный расчёт по декларации${total ? ` · ${total}` : ''}</b>`
    : total ? `✅ <b>Расчёт по декларации · ${total}</b>` : '✅ <b>Расчёт по декларации готов</b>';
  const detailsTitle = `Подробности · ставки ${payment.calculationYear} года`;
  const breakdown = resultText.slice(resultText.indexOf('\n') + 1).trimStart();
  if (state.declarationRichCard) return {
    text: summary,
    foldBreakdown: true,
    detailsTitle,
    details: [
      state.vehicle.vin && `<b>VIN:</b> ${escapeHtml(state.vehicle.vin)}`,
      breakdown,
      state.declarationSignature && escapeHtml(state.declarationSignature)
    ].filter(Boolean).join('\n\n'),
    reply_markup
  };
  // Telegram keeps all quoted details in the forwarded message.
  return {
    text: `${summary}\n\n<blockquote expandable>${detailsTitle}\n${breakdown}</blockquote>`,
    parse_mode: 'HTML', reply_markup
  };
}

function declarationCountryKeyboard() {
  return declarationKeyboard([
    [{ text: '🇰🇬 Киргизия', callback_data: 'declaration:country:KG' }],
    [{ text: '🇦🇲 Армения', callback_data: 'declaration:country:AM' }],
    [{ text: '🇧🇾 Беларусь', callback_data: 'declaration:country:BY' }],
    [{ text: '🇰🇿 Казахстан', callback_data: 'declaration:country:KZ' }]
  ], 'declaration:back:fts');
}

function declarationAssemblyLabel(country) {
  return { KZ: 'Казахская сборка', BY: 'Белорусская сборка' }[country] || null;
}

const DECLARATION_NAME_WARNING = 'Наименование отличается от документа или шаблона СЭП. Для оформления необходимо письмо лаборатории с уточнением полного наименования и модификации. Выбор варианта используется для предварительного расчёта и не подтверждает совпадение наименований.';

function declarationPriceChoices(state, page = 0) {
  const items = state.closest || [], size = 8;
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const selected = items.slice(current * size, (current + 1) * size);
  return {
    text: ['Точного наименования в перечне не найдено. Выберите подходящую модификацию.',
      DECLARATION_NAME_WARNING,
      ...selected.map((item, index) => `${current * size + index + 1}. <b>${escapeHtml(item.name)}</b> — ${formatMoney(item.price)}`),
      `Страница ${current + 1}/${pages}`].join('\n\n'),
    parse_mode: 'HTML',
    reply_markup: declarationKeyboard([
      ...selected.map((item, index) => [{text: `${current * size + index + 1}. ${item.name}`.slice(0,60), callback_data: `declaration:price:${current * size + index}`}]),
      ...(pages > 1 ? [[{text:'‹',callback_data:`declaration:prices:${Math.max(0,current-1)}`},{text:'›',callback_data:`declaration:prices:${Math.min(pages-1,current+1)}`}]] : [])
    ], 'declaration:back:fts')
  };
}

function declarationPaidKeyboard(country) {
  const label = declarationAssemblyLabel(country);
  return declarationKeyboard(label ? [[{ text: label, callback_data: `declaration:assembly:${country}` }]] : [], 'declaration:back:country');
}

function declarationCategoryKeyboard(back = 'declaration:back:start', vehicle = {}) {
  const cargo = cargoCategoryForMass(vehicle.maxMass);
  return declarationKeyboard([
    [{ text: 'M1 / M1G', callback_data: 'declaration:category:passenger' }],
    ...(cargo ? [[{ text: `Пикап / грузовой — ${cargo}`, callback_data: `declaration:category:${cargo}` }]] : [])
  ], back);
}

function declarationResultKeyboard(allow2027 = true) {
  return {
    inline_keyboard: [
      ...(allow2027 ? [[{ text: '📅 Рассчитать на 2027 год', callback_data: 'declaration:result:year:2027' }]] : []),
      [{ text: '← Назад', callback_data: 'declaration:back:paid-vat' }],
      [
        { text: '🔄 Новый расчёт', callback_data: 'declaration:result:new' },
        { text: '🏠 Главное меню', callback_data: 'declaration:result:menu' }
      ]
    ]
  };
}

function declarationYearReferenceKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '← Назад к итогам расчёта', callback_data: 'declaration:result:year:back' }],
      [
        { text: '🔄 Новый расчёт', callback_data: 'declaration:result:new' },
        { text: '🏠 Главное меню', callback_data: 'declaration:result:menu' }
      ]
    ]
  };
}

function declarationVehicleLines(vehicle) {
  const maxMass = Number(vehicle.maxMass);
  return [
    ...(vehicle.textLayerRepaired ? ['⚠️ Данные восстановлены из текстового слоя — требуется сверка с оригиналом.'] : []),
    `<b>Автомобиль:</b> ${escapeHtml([vehicle.brand, vehicle.model].filter(Boolean).join(' ') || '—')}`,
    `<b>Год выпуска:</b> ${vehicle.year || '—'}`,
    `<b>Категория:</b> ${escapeHtml(vehicle.categoryLabel || vehicle.category || '—')}`,
    `<b>Мощность:</b> ${vehicle.totalKw ? formatPower(vehicle.totalKw) : '—'}`,
    `<b>Технически допустимая максимальная масса:</b> ${Number.isFinite(maxMass) && maxMass > 0 ? `${maxMass.toLocaleString('ru-RU')} кг` : '—'}`
  ];
}

function declarationResultText(state, payment) {
  const country = DECLARATION_COUNTRIES[state.country];
  const lines = [
    `✅ <b>Расчёт утильсбора по декларации · ставки ${payment.calculationYear} года</b>`,
    '',
    ...declarationVehicleLines(state.vehicle),
    ...(state.vehicle.cargoType === 'tractor' ? ['Тип: седельный тягач (обычная ставка).'] : []),
    ...(state.vehicle.cargoType === 'tractor-international' ? ['Тип: седельный тягач для международных перевозок.', escapeHtml(internationalTractorBasis(state.vehicle) || '')] : []),
    ...(state.vehicle.scanRecognized ? sbktsScanNotice() : []),
    `<b>${state.ftsNameSource === 'document' ? 'Наименование подтверждено пользователем' : 'Наименование ФТС'}:</b> ${escapeHtml(state.ftsName)}`,
    `<b>Стоимость по перечню:</b> ${formatMoney(payment.price, true)}`,
    ...(state.priceName ? [`<b>Выбранное наименование в перечне:</b> ${escapeHtml(state.priceName)}${payment.priceRow ? ` (№ ${payment.priceRow})` : ''}`] : []),
    ...(state.nameClarificationRequired ? [DECLARATION_NAME_WARNING] : []),
    '',
    '<b>Российские платежи</b>',
    `Таможенная пошлина${payment.dutyRate?.percent == null ? '' : ` ${payment.dutyRate.percent}%`}: ${formatMoney(payment.duty)}`,
    ...(payment.dutyRate?.code ? [`Код ТН ВЭД: ${payment.dutyRate.code}`] : []),
    ...(payment.dutyRate ? [`Основание: ${payment.dutyRate.source}`] : []),
    ...(!payment.dutyRate?.confirmed ? ['⚠️ Предварительный расчёт: проверьте ставку по коду ТН ВЭД кнопкой «ТН ВЭД / пошлина».'] : []),
    `Акциз: ${formatMoney(payment.excise)}`,
    `НДС 22%: ${formatMoney(payment.vat)}`,
    '',
    `<b>Страна декларации:</b> ${country.label}`,
    ...(state.localAssembly ? [`<b>${declarationAssemblyLabel(state.localAssembly)}</b>: уплаченные пошлина и НДС приняты равными нулю по выбору пользователя.`] : []),
    `Пошлина (20-10): ${formatCurrencyAmount(state.paidDuty, country.currency)} = ${formatMoney(state.paidDutyRub)}`,
    `НДС (50-10): ${formatCurrencyAmount(state.paidVat, country.currency)} = ${formatMoney(state.paidVatRub)}`,
    ...(state.declarationRateDate ? [`Дата подачи расчёта: ${state.declarationRateDate}`] : []),
    ...(!state.currencyRate || state.currencyRate.code === 'RUB' ? [] : [formatCbrRate(state.currencyRate)]),
    '',
    'Утилизационный сбор рассчитан по коммерческой ставке.',
    'При расчёте автомобиля по декларации льготная ставка не применяется.',
    ''
  ];
  for (const item of payment.util) {
    lines.push(`<b>${ageLabel(item.age)}</b>`);
    lines.push(`Доплата таможенной пошлины: ${formatMoney(item.dutyDifference)}`);
    lines.push(`Доплата НДС: ${formatMoney(item.vatDifference)}`);
    lines.push(`Акциз: ${formatMoney(payment.excise)}`);
    lines.push(`<b>Коммерческий утилизационный сбор${item.coefficient == null ? '' : ` (коэффициент ${item.coefficient})`}: ${formatMoney(item.amount)}</b>`);
    lines.push(`<b>Итого к оплате: ${formatMoney(item.total)}</b>`);
  }
  if (state.deadline) {
    const debts = payment.util.map(item => ({ label: ageLabel(item.age), sum: item.total }));
    lines.push('', `<b>Дата оформления СБКТС:</b> ${formatDate(new Date(state.vehicle.issueDate))}`, `<b>Крайний срок уплаты: ${formatDate(new Date(state.deadline))}</b>`, formatPeniCompact(debts, new Date(state.deadline), todayUtc()));
  }
  return lines.join('\n');
}

async function sendDeclarationStart(env, chatId, userId = chatId, { pilot } = {}) {
  pilot ??= declarationPilotAllowed(env, chatId, userId) && await applicationsStub(env, userId)?.getAdminCardPilot();
  const previous = pilot ? await getCustomsState(env, userId) : null;
  if (!pilot) {
    await cleanupTemporaryMessages(env, userId, chatId);
    await setCustomsState(env, userId, { mode: 'declaration', stage: 'input' });
  }
  const sent = pilot ? await telegram(env, 'sendRichMessage', {
    chat_id: chatId, ...declarationCardPayload({ text: DECLARATION_START_TEXT, reply_markup: declarationKeyboard() })
  }) : await telegram(env, 'sendMessage', { chat_id: chatId, text: DECLARATION_START_TEXT, parse_mode: 'HTML' });
  if (pilot) {
    await setCustomsState(env, userId, { mode: 'declaration', stage: 'input', declarationCardId: sent.message_id, declarationRichCard: true });
    await cleanupTemporaryMessages(env, userId, chatId);
    if (previous?.declarationCardId && previous.declarationCardId !== previous.declarationResultId) await deleteBotMessage(env, chatId, previous.declarationCardId);
  }
  await trackTemporaryMessage(env, userId, sent.message_id);
  return sent;
}

async function promptDeclarationCategory(env, chatId, userId, state, workingMessage = null) {
  const next = { ...state, mode: 'declaration', stage: 'category' };
  await setCustomsState(env, userId, next);
  const text = [
    '✅ <b>Автомобиль найден для расчёта</b>',
    '',
    ...declarationVehicleLines(next.vehicle),
    '',
    'Укажите категорию автомобиля для расчёта по декларации:'
  ].join('\n');
  const reply_markup = declarationCategoryKeyboard(next.categoryBack, next.vehicle);
  if (next.declarationCardId) {
    await showDeclarationStep(env, chatId, userId, next, { text, reply_markup });
  } else if (workingMessage?.from?.is_bot) {
    await telegram(env, 'editMessageText', { chat_id: chatId, message_id: workingMessage.message_id, text, parse_mode: 'HTML', reply_markup });
    await trackTemporaryMessage(env, userId, workingMessage.message_id);
  } else {
    const sent = await telegram(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup });
    await trackTemporaryMessage(env, userId, sent.message_id);
  }
}

async function promptDeclarationFtsName(env, chatId, userId, state, workingMessage = null) {
  const next = { ...state, mode: 'declaration', stage: 'fts-name' };
  await setCustomsState(env, userId, next);
  const documentName = [next.vehicle.brand, next.vehicle.model].filter(Boolean).join(' ');
  const suggestedPrice = findDeclarationPrice(documentName).exact;
  const confirmationKeyboard = declarationKeyboard([
    [{ text: '✅ Подтверждаю наименование', callback_data: 'declaration:fts:confirm' }]
  ], next.backFromFts || 'declaration:back:start');
  const reply_markup = next.vehicle.vin
    ? declarationKeyboard([], next.backFromFts || 'declaration:back:start')
    : confirmationKeyboard;
  if (next.contractButton && await canFillContract(env, userId)) {
    reply_markup.inline_keyboard.push([next.contractButton]);
  }
  const baseUtilLines = (next.util || []).map(item =>
    `<b>Коммерческий утилизационный сбор (${ageLabel(item.age)}):</b> ${formatMoney(item.commercial)}`
  );
  const text = [
    '✅ <b>Автомобиль найден для расчёта</b>',
    '',
    ...declarationVehicleLines(next.vehicle),
    ...baseUtilLines,
    ...(suggestedPrice ? ['', `<b>Наименование в перечне:</b> ${escapeHtml(suggestedPrice.name)}`, `<b>Стоимость по перечню:</b> ${formatMoney(suggestedPrice.price, true)}`] : []),
    '',
    'Проверьте сведения об автомобиле на сайте <a href="https://customs.gov.ru/">ФТС</a>. Если сведения совпадают, нажмите «✅ Подтверждаю наименование». Если наименование отличается, пришлите сюда <b>точное наименование</b> с сайта ФТС.',
    '<i>Для таможенного органа наименование должно совпадать один в один.</i>'
  ].join('\n');
  if (next.declarationRichCard) {
    const markup = confirmationKeyboard;
    if (next.vehicle.vin) markup.inline_keyboard.unshift([
      { text: 'Скопировать VIN', copy_text: { text: next.vehicle.vin } }
    ]);
    if (next.contractButton && !markup.inline_keyboard.flat().includes(next.contractButton) &&
        await canFillContract(env, userId)) markup.inline_keyboard.push([next.contractButton]);
    const card = {
      sourceId: next.declarationSourceId,
      progress: next.declarationSourceId ? ['✓ Файл получен', '✓ Данные автомобиля распознаны'] : [],
      text: next.vehicle.type === 'catalog' ? 'Подтвердите наименование.' : 'Сверьте наименование с ФТС.',
      detailsTitle: 'Данные автомобиля',
      details: [
        next.vehicle.vin && `<b>VIN:</b> ${escapeHtml(next.vehicle.vin)}`,
        text.slice(text.indexOf('\n')).trim()
      ].filter(Boolean).join('\n\n'),
      reply_markup: markup
    };
    const edited = await showDeclarationStep(env, chatId, userId, next, {
      ...card, details: [card.details, next.declarationSignature && escapeHtml(next.declarationSignature)].filter(Boolean).join('\n\n')
    });
    if (env.APPLICATIONS) await offerFtsCheck(env, {
      from: { id: userId }, chat: { id: chatId, type: 'private' },
      message_id: edited.message_id, reply_markup: markup
    }, next.vehicle, telegram, { declaration: true, pilotCard: card }).catch(() => console.error('Declaration FTS button could not be attached'));
    return;
  }
  let ftsPromptMessage;
  if (next.declarationCardId) {
    ftsPromptMessage = await showDeclarationStep(env, chatId, userId, next, { text, reply_markup });
  } else if (workingMessage?.from?.is_bot) {
    await telegram(env, 'editMessageText', { chat_id: chatId, message_id: workingMessage.message_id, text, parse_mode: 'HTML', reply_markup });
    await trackTemporaryMessage(env, userId, workingMessage.message_id);
    ftsPromptMessage = workingMessage;
  } else {
    const sent = await telegram(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup });
    await trackTemporaryMessage(env, userId, sent.message_id);
    ftsPromptMessage = sent;
  }
  const vinMessage = next.vehicle.vin ? await sendDeclarationVin(env, chatId, next.vehicle, confirmationKeyboard) : null;
  if (next.declarationCardId && vinMessage) {
    await setCustomsState(env, userId, { ...next, declarationVinMessageId: vinMessage.message_id });
  }
  const ftsOnVin = next.declarationCardId && vinMessage;
  if (env.APPLICATIONS) await offerFtsCheck(env, {
    from: { id: userId }, chat: { id: chatId, type: Number(chatId) > 0 ? 'private' : 'group' },
    message_id: ftsOnVin ? vinMessage.message_id : ftsPromptMessage.message_id,
    reply_markup: ftsOnVin ? confirmationKeyboard : reply_markup
  }, next.vehicle, telegram, { declaration: true, ...(next.contractButton ? { contractButton: next.contractButton } : {}) }).catch(() => console.error('Declaration FTS button could not be attached'));
}

async function continueDeclarationAfterDocument(env, chatId, userId, state, vehicle, util, deadline, workingMessage = null) {
  const declaration = {
    ...state,
    mode: 'declaration',
    stage: 'fts-name',
    vehicle,
    util,
    deadline: deadline?.toISOString?.() || deadline || null
  };
  // Убираем техническое сообщение обработки, чтобы VIN был отдельным
  // последним сообщением после карточки с данными автомобиля.
  if (!state.declarationCardId && workingMessage?.from?.is_bot) await discardWorkingCard(env, workingMessage, userId);
  await promptDeclarationFtsName(env, chatId, userId, declaration);
}

function declarationAdjustmentPrompt(kind, hasResult) {
  return {
    text: kind === 'duty'
      ? 'Укажите 10-значный код ТН ВЭД из графы 33 декларации. Для известных кодов бот подставит ставку ЕТТ. Если код не поддерживается, введите проверенную ставку в процентах (например, 5%) или точную российскую пошлину (например, «сумма 517040»).'
      : 'Укажите дату подачи расчёта в формате ДД.ММ.ГГГГ — бот пересчитает оба иностранных платежа по курсу ЦБ РФ.',
    parse_mode: 'HTML',
    reply_markup: declarationKeyboard([], hasResult ? 'declaration:adjust:cancel' : 'declaration:adjust:vat')
  };
}

async function promptDeclarationAdjustment(env, chatId, userId, state, kind) {
  const next = { ...state, stage: kind === 'duty' ? 'declaration-duty' : 'declaration-date' };
  delete next.pendingTnVedCode;
  if (state.stage === 'result') {
    // Keep every finished calculation intact. The correction opens a new message.
    next.declarationRichCard = false;
    next.declarationCardId = null;
    next.adjustmentOriginal = { declarationRichCard: state.declarationRichCard ?? false };
  }
  const payload = declarationAdjustmentPrompt(kind, Boolean(state.declarationResultId));
  await setCustomsState(env, userId, next);
  const sent = next.declarationCardId
    ? await showDeclarationStep(env, chatId, userId, next, payload)
    : await telegram(env, 'sendMessage', { chat_id: chatId, ...payload });
  await setCustomsState(env, userId, { ...next, declarationAdjustmentPromptId: sent.message_id });
  await trackTemporaryMessage(env, userId, sent.message_id);
}

async function finishDeclarationPayment(env, chatId, userId, complete) {
  // A tractor cannot be finalized using the old category-wide 15% estimate.
  if (['tractor', 'tractor-international'].includes(complete.vehicle?.cargoType) &&
      complete.tnVedCode == null && complete.dutyPercent == null && complete.dutyAmountRub == null) {
    return promptDeclarationAdjustment(env, chatId, userId, complete, 'duty');
  }

  const payment = calculateDeclarationPayment(complete);
  complete.calculationYear = payment.calculationYear;
  const resultText = declarationResultText(complete, payment);
  const payload = declarationResultMessage(complete, payment, resultText);
  const sent = complete.declarationRichCard && complete.declarationCardId
    ? await editDeclarationCard(env, telegram, chatId, complete.declarationCardId, payload)
    : await telegram(env, 'sendMessage', { chat_id: chatId, ...payload });
  const resultState = { ...complete, stage: 'result', declarationResultId: sent.message_id, declarationAdjustmentPromptId: null };
  delete resultState.adjustmentOriginal;
  if (complete.declarationAdjustmentPromptId && complete.declarationAdjustmentPromptId !== complete.declarationCardId) {
    await deleteBotMessage(env, chatId, complete.declarationAdjustmentPromptId, 'Declaration adjustment cleanup');
    await releaseTemporaryMessage(env, userId, complete.declarationAdjustmentPromptId);
  }
  if (complete.declarationCardId) Object.assign(resultState, {
    declarationCardId: null, declarationSourceId: null, declarationPilotResult: true,
    declarationResultId: complete.declarationRichCard ? complete.declarationCardId : sent.message_id
  });
  await setCustomsState(env, userId, resultState);
  await saveApplication(env, userId, {
    ...applicationFromVehicle(complete.vehicle, payment.util.map(item => ({ age: item.age, personal: item.amount, commercial: item.amount }))),
    source: 'Расчёт по декларации', calculationType: 'declaration'
  }, resultText, 'HTML');
  if (complete.declarationCardId) {
    if (complete.declarationRichCard) await releaseTemporaryMessage(env, userId, complete.declarationCardId);
    else await discardWorkingCard(env, { from: { is_bot: true }, chat: { id: chatId }, message_id: complete.declarationCardId }, userId);
    if (!complete.declarationRichCard && declarationPilotAllowed(env, chatId, userId) && complete.declarationSourceId) {
      await deleteBotMessage(env, chatId, complete.declarationSourceId, 'Declaration source cleanup');
    }
  }
}

async function handleDeclarationReply(env, message) {
  const userId = message.from?.id || message.chat.id;
  const state = await getCustomsState(env, userId);
  if (state?.mode !== 'declaration') return false;
  if (state.stage === 'input') return false;
  if (state.stage === 'reading-document') return true;
  const sendStep = payload => state.declarationCardId ? showDeclarationStep(env, message.chat.id, userId, state, payload)
    : telegram(env, 'sendMessage', { chat_id: message.chat.id, ...payload });
  if (['declaration-duty', 'declaration-date'].includes(state.stage)) {
    const kind = state.stage === 'declaration-duty' ? 'duty' : 'date';
    let next = { ...state };
    try {
      if (kind === 'duty') {
        const input = parseDeclarationDutyInput(message.text);
        if (!input) throw new Error('Введите код ТН ВЭД, процентную ставку или сумму в рублях');
        if (input.tnVedCode) {
          // Keep an unsupported code pending for subsequent manual input without
          // changing the last completed calculation or poisoning a Back action.
          next = { ...next, tnVedCode: input.tnVedCode, dutyPercent: null, dutyAmountRub: null };
          await setCustomsState(env, userId, { ...state, pendingTnVedCode: input.tnVedCode });
        } else {
          next = { ...next, tnVedCode: state.pendingTnVedCode || state.tnVedCode, dutyPercent: null, dutyAmountRub: null, ...input };
        }
        resolveDeclarationDuty(next);
        delete next.pendingTnVedCode;
      } else {
        const raw = String(message.text || '').trim();
        const date = parseFlexibleDate(raw);
        if (!/^\d{2}\.\d{2}\.\d{4}$/.test(raw) || !date || formatDate(date) !== raw || date > parseFlexibleDate(new Date().toLocaleDateString('ru-RU', {timeZone:'Europe/Moscow'}))) {
          throw new Error('Укажите действительную дату не позднее сегодняшней');
        }
        const country = DECLARATION_COUNTRIES[state.country];
        const currencyRate = state.paidDuty || state.paidVat ? await cbrCurrencyRate(country.currency, raw) : null;
        next = { ...next, declarationRateDate: raw, currencyRate,
          paidDutyRub: state.paidDuty ? convertCurrencyToRub(state.paidDuty, currencyRate) : 0,
          paidVatRub: state.paidVat ? convertCurrencyToRub(state.paidVat, currencyRate) : 0 };
      }
      await finishDeclarationPayment(env, message.chat.id, userId, next);
      if (state.declarationRichCard && message.message_id) await deleteBotMessage(env, message.chat.id, message.message_id, 'Declaration adjustment accepted');
    } catch (error) {
      const payload = declarationAdjustmentPrompt(kind, Boolean(state.declarationResultId));
      payload.text = escapeHtml(error.message || error) + '\n\n' + payload.text;
      if (state.declarationCardId) await sendStep(payload);
      else if (state.declarationAdjustmentPromptId) await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: state.declarationAdjustmentPromptId, ...payload });
      else await sendStep(payload);
    }
    return true;
  }
  if (state.stage === 'fts-name' || state.stage === 'price-choice') {
    const found = findDeclarationPrice(message.text);
    if (found.exact) {
      const documentName = [state.vehicle?.brand, state.vehicle?.model].filter(Boolean).join(' ');
      const nameClarificationRequired = Boolean(documentName && findDeclarationPrice(documentName).exact?.name !== found.exact.name);
      await setCustomsState(env, userId, { ...state, stage: 'country', ftsName: message.text.trim(), ftsNameSource: message.declarationNameSource || 'fts', priceName: found.exact.name, priceRub: found.exact.price, nameClarificationRequired });
      const sent = await sendStep({ text: `✅ <b>${nameClarificationRequired ? 'Наименование найдено в перечне; требуется уточнение документа' : 'Точное совпадение найдено'}</b>\n\n<b>Наименование:</b> ${escapeHtml(found.exact.name)}\n<b>Стоимость:</b> ${formatMoney(found.exact.price, true)}\n\n${nameClarificationRequired ? DECLARATION_NAME_WARNING + '\n\n' : ''}Выберите страну, в которой выдана декларация:`, parse_mode: 'HTML', reply_markup: declarationCountryKeyboard() });
      await trackTemporaryMessage(env, userId, sent.message_id);
      if (state.declarationRichCard && message.message_id && !message.declarationNameSource) {
        await deleteBotMessage(env, message.chat.id, message.message_id, 'Accepted declaration name');
      }
      return true;
    }
    const next = { ...state, stage: 'price-choice', ftsName: message.text.trim(), ftsNameSource: message.declarationNameSource || 'fts', closest: found.closest, nameClarificationRequired: true };
    await setCustomsState(env, userId, next);
    const sent = await sendStep(declarationPriceChoices(next));
    await trackTemporaryMessage(env, userId, sent.message_id);
    return true;
  }
  if (state.stage === 'paid-duty' || state.stage === 'paid-vat') {
    // Only foreign paid amounts may be zero; vehicle prices stay positive.
    const amount = /^0+(?:[.,]0+)?$/.test(String(message.text ?? '').replace(/\s/g, '')) ? 0 : parseCurrencyAmount(message.text);
    if (amount === null || !Number.isFinite(amount) || amount < 0) {
      await sendStep({ text: 'Укажите сумму числом, например: <b>125000,50</b>. Если платёж не уплачивался, укажите <b>0</b>.', parse_mode: 'HTML', reply_markup: declarationPaidKeyboard(state.country) });
      return true;
    }
    const country = DECLARATION_COUNTRIES[state.country];
    try {
      const currencyRate = state.currencyRate || (amount === 0 ? null : await cbrCurrencyRate(country.currency, state.declarationRateDate || null));
      const rub = amount === 0 ? 0 : convertCurrencyToRub(amount, currencyRate);
      if (state.stage === 'paid-duty') {
        await setCustomsState(env, userId, { ...state, stage: 'paid-vat', paidDuty: amount, paidDutyRub: rub, currencyRate, localAssembly: null });
        const sent = await sendStep({ text: `Пошлина принята: <b>${formatCurrencyAmount(amount, country.currency)}</b>.\n\nТеперь укажите уплаченный НДС по коду <b>50-10</b> как указано в декларации.`, parse_mode: 'HTML', reply_markup: declarationPaidKeyboard(state.country) });
        await trackTemporaryMessage(env, userId, sent.message_id);
        if (state.declarationRichCard && message.message_id) await deleteBotMessage(env, message.chat.id, message.message_id, 'Declaration amount cleanup');
        return true;
      }
      if (state.declarationRichCard) await sendStep({
        text: '⏳ Рассчитываю итог…',
        progress: [state.declarationSourceId && '✓ Данные автомобиля распознаны',
          '✓ Стоимость по перечню найдена', '✓ Пошлина принята', '✓ НДС принят'].filter(Boolean),
        detailsTitle: 'Принятые платежи',
        details: `Пошлина: ${formatCurrencyAmount(state.paidDuty, country.currency)}\nНДС: ${formatCurrencyAmount(amount, country.currency)}`
      });
      await finishDeclarationPayment(env, message.chat.id, userId, { ...state, paidVat: amount, paidVatRub: rub, currencyRate, localAssembly: null });
      if (state.declarationRichCard && message.message_id) await deleteBotMessage(env, message.chat.id, message.message_id, 'Declaration amount cleanup');
      return true;
    } catch (error) {
      await sendStep({ text: `Не удалось выполнить расчёт: ${escapeHtml(error.message || error)}.`, parse_mode: 'HTML', reply_markup: declarationPaidKeyboard(state.country) });
      return true;
    }
  }
  return false;
}

async function handleDeclarationCallback(env, query) {
  const message = query.message;
  const userId = query.from?.id || message.chat.id;
  const state = await getCustomsState(env, userId);
  if (query.data === 'declaration:result:menu') return sendMenu(env, message.chat.id);
  if (query.data === 'declaration:result:new') return sendDeclarationStart(env, message.chat.id, userId, { pilot: Boolean(state?.declarationPilotResult) });
  if (state?.declarationPilotResult && state.declarationResultId !== message.message_id &&
      state.stage === 'result' && query.data !== 'declaration:result:year:back') return;
  if (['declaration:result:duty', 'declaration:result:date'].includes(query.data)) {
    if (state?.mode !== 'declaration' || state.stage !== 'result' || state.declarationResultId !== message.message_id) return;
    return promptDeclarationAdjustment(env, message.chat.id, userId, state, query.data.endsWith(':duty') ? 'duty' : 'date');
  }
  if (['declaration:adjust:cancel', 'declaration:adjust:vat'].includes(query.data)) {
    if (state?.mode !== 'declaration' || !['declaration-duty', 'declaration-date'].includes(state.stage)) return;
    if (state.declarationAdjustmentPromptId !== message.message_id) return;
    if (query.data.endsWith(':cancel') && state.declarationResultId) {
      const next = { ...state, stage: 'result', declarationAdjustmentPromptId: null };
      if (next.adjustmentOriginal) Object.assign(next, next.adjustmentOriginal);
      delete next.adjustmentOriginal;
      delete next.pendingTnVedCode;
      await setCustomsState(env, userId, next);
      await deleteBotMessage(env, message.chat.id, message.message_id);
      return releaseTemporaryMessage(env, userId, message.message_id);
    }
    const next = { ...state, stage: 'paid-vat', declarationAdjustmentPromptId: null };
    delete next.pendingTnVedCode;
    await setCustomsState(env, userId, next);
    return telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: 'Укажите уплаченный НДС по коду 50-10 как указано в декларации.', reply_markup: declarationPaidKeyboard(state.country) });
  }
  if (query.data === 'declaration:result:international') {
    if (state?.mode !== 'declaration' || state.stage !== 'result' ||
        state.declarationResultId !== message.message_id || state.vehicle?.cargoType !== 'tractor') return;
    const payment = internationalDeclarationPayment(state);
    if (!payment) return;
    const vehicle = { ...state.vehicle, cargoType: 'tractor-international' };
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id, parse_mode: 'HTML',
      text: '⚠️ <b>Условный расчёт по специальному коэффициенту</b>\n' +
        'Не заменяет основной расчёт без подтверждения Минтранса.\n\n' +
        declarationResultText({ ...state, vehicle }, payment)
    });
    return;
  }
  if (query.data === 'declaration:result:year:2027' && state?.mode === 'declaration' && state.stage === 'result') {
    const payment = calculateDeclarationPayment({ ...state, calculationYear: 2027 });
    if (state.declarationRichCard) return editDeclarationCard(env, telegram, message.chat.id, message.message_id, {
      text: '📅 Расчёт по ставкам 2027 года', detailsTitle: 'Разбивка расчёта', foldBreakdown: true,
      details: formatUtilYearReference(payment.util, 2027, true), reply_markup: declarationYearReferenceKeyboard()
    });
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: formatUtilYearReference(payment.util, 2027, true),
      parse_mode: 'HTML',
      reply_markup: declarationYearReferenceKeyboard()
    });
    return;
  }
  if (query.data === 'declaration:result:year:back' && state?.mode === 'declaration' && state.stage === 'result') {
    const calculationYear = state.calculationYear || todayUtc().getUTCFullYear();
    const complete = { ...state, calculationYear };
    const payment = calculateDeclarationPayment(complete);
    if (state.declarationRichCard) return editDeclarationCard(env, telegram, message.chat.id, message.message_id,
      declarationResultMessage(complete, payment, declarationResultText(complete, payment)));
    const sent = await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      ...declarationResultMessage(complete, payment, declarationResultText(complete, payment))
    });
    // Bind the correction buttons to this result, never to an older calculation.
    await setCustomsState(env, userId, { ...complete, declarationResultId: sent.message_id });
    return;
  }
  if (state?.mode !== 'declaration') return;
  if (state.declarationCardId && message.message_id !== state.declarationCardId &&
      !(state.stage === 'fts-name' && message.message_id === state.declarationVinMessageId)) return;
  const editStep = payload => state.declarationCardId ? showDeclarationStep(env, message.chat.id, userId, state, payload)
    : telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, ...payload });
  const assembly = query.data.match(/^declaration:assembly:(KZ|BY)$/);
  if (assembly) {
    if (!['paid-duty', 'paid-vat'].includes(state.stage) || state.country !== assembly[1]) return;
    try {
      await finishDeclarationPayment(env, message.chat.id, userId, {
        ...state, localAssembly: assembly[1], paidDuty: 0, paidVat: 0,
        paidDutyRub: 0, paidVatRub: 0, currencyRate: null
      });
    } catch (error) {
      if (state.declarationRichCard) await editStep({ text: `Не удалось выполнить расчёт: ${escapeHtml(error.message || error)}.`, reply_markup: declarationPaidKeyboard(state.country) });
      else await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: `Не удалось выполнить расчёт: ${escapeHtml(error.message || error)}.`, parse_mode: 'HTML', reply_markup: declarationPaidKeyboard(state.country) });
    }
    return;
  }
  if (query.data === 'declaration:fts:confirm') {
    if (state.stage !== 'fts-name' || !state.vehicle) return;
    // Reuse the existing declaration lookup, including its ambiguity handling.
    // This is the user's confirmation, not an automated FTS verification.
    return handleDeclarationReply(env, {
      chat: message.chat,
      from: query.from,
      text: [state.vehicle.brand, state.vehicle.model].filter(Boolean).join(' '),
      declarationNameSource: 'document'
    });
  }
  if (query.data === 'declaration:back:paid-vat' && state.stage === 'result') {
    if (state.declarationRichCard) {
      const next = { ...state, stage: 'paid-vat', declarationCardId: message.message_id };
      await setCustomsState(env, userId, next);
      return showDeclarationStep(env, message.chat.id, userId, next, {
        text: 'Укажите уплаченный НДС по коду <b>50-10</b> как указано в декларации.',
        reply_markup: declarationPaidKeyboard(state.country)
      });
    }
    await setCustomsState(env, userId, { ...state, stage: 'paid-vat' });
    const sent = await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: 'Укажите уплаченный НДС по коду <b>50-10</b> как указано в декларации.',
      parse_mode: 'HTML',
      reply_markup: declarationPaidKeyboard(state.country)
    });
    await trackTemporaryMessage(env, userId, sent.message_id);
    if (state.declarationPilotResult) {
      await setCustomsState(env, userId, { ...state, stage: 'paid-vat', declarationCardId: sent.message_id });
    }
    return;
  }
  if (query.data === 'declaration:back:start') {
    if (state.declarationRichCard && state.stage === 'input' && state.declarationCardId === message.message_id &&
        declarationPilotAllowed(env, message.chat.id, userId)) return sendMenu(env, message.chat.id);
    if (!state.declarationCardId) return sendDeclarationStart(env, message.chat.id, userId);
    const input = { mode: 'declaration', stage: 'input', declarationCardId: state.declarationCardId,
      declarationRichCard: state.declarationRichCard };
    await setCustomsState(env, userId, input);
    if (input.declarationRichCard) return telegram(env, 'editMessageText', {
      chat_id: message.chat.id, message_id: input.declarationCardId,
      ...declarationCardPayload({ text: DECLARATION_START_TEXT, reply_markup: declarationKeyboard() })
    });
    return showDeclarationStep(env, message.chat.id, userId, input, { text: DECLARATION_START_TEXT.split('\n\n').slice(1).join('\n\n'), reply_markup: declarationKeyboard() });
  }
  if (query.data === 'declaration:back:category') return promptDeclarationCategory(env, message.chat.id, userId, { ...state, stage: 'category' }, message);
  if (query.data === 'declaration:back:fts') return promptDeclarationFtsName(env, message.chat.id, userId, { ...state, stage: 'fts-name' }, message);
  if (query.data === 'declaration:back:country') {
    await setCustomsState(env, userId, { ...state, stage: 'country' });
    await editStep({ text: 'Выберите страну, в которой выдана декларация:', reply_markup: declarationCountryKeyboard() });
    return;
  }
  const price = query.data.match(/^declaration:price:(\d+)$/);
  const pricePage = query.data.match(/^declaration:prices:(\d+)$/);
  if (pricePage && state.stage === 'price-choice') {
    await editStep(declarationPriceChoices(state, Number(pricePage[1])));
    return;
  }
  if (price) {
    if (state.stage !== 'price-choice') return;
    const item = state.closest?.[Number(price[1])];
    if (!item) return;
    await setCustomsState(env, userId, { ...state, stage: 'country', priceName: item.name, priceRub: item.price, nameClarificationRequired: true });
    await editStep({ text: `Выбрано для предварительного расчёта:\n<b>${escapeHtml(item.name)}</b>\nСтоимость: <b>${formatMoney(item.price, true)}</b>\n\n${DECLARATION_NAME_WARNING}\n\nВыберите страну декларации:`, parse_mode: 'HTML', reply_markup: declarationCountryKeyboard() });
    return;
  }
  const category = query.data.match(/^declaration:category:(passenger|cargo|N1|N2|N3)$/);
  if (category) {
    if (state.stage !== 'category' || !state.vehicle) return;
    const cargo = cargoCategoryForMass(state.vehicle.maxMass);
    if (category[1] !== 'passenger' && (!cargo || (category[1] !== 'cargo' && category[1] !== cargo))) return;
    const vehicle = category[1] === 'passenger'
      ? { ...state.vehicle, category: 'M1', categoryLabel: 'M1 / M1G' }
      : { ...state.vehicle, category: cargo, categoryLabel: cargo };
    let util;
    try { util = calculateUtil(vehicle); }
    catch (error) {
      if (error.code !== 'CARGO_TYPE_REQUIRED') throw error;
      await setCustomsState(env, userId, { ...state, stage: 'cargo-type', vehicle, cargoCandidates: error.details.candidates });
      const prompt = cargoTypePrompt(vehicle, error.details.candidates, true);
      prompt.reply_markup.inline_keyboard.at(-1)[0].callback_data = 'declaration:back:category';
      await editStep({ ...prompt, parse_mode: 'HTML' });
      return;
    }
    await promptDeclarationFtsName(env, message.chat.id, userId, {
      ...state,
      vehicle,
      util,
      backFromFts: 'declaration:back:category'
    }, message);
    return;
  }
  const countryMatch = query.data.match(/^declaration:country:(KG|AM|BY|KZ)$/);
  if (!countryMatch) return;
  const country = DECLARATION_COUNTRIES[countryMatch[1]];
  await setCustomsState(env, userId, { ...state, stage: 'paid-duty', country: countryMatch[1], paidDuty: null, paidVat: null, paidDutyRub: null, paidVatRub: null, currencyRate: null, declarationRateDate: null, localAssembly: null });
  await editStep({ text: `Страна: <b>${country.label}</b>.\n\nУкажите уплаченную таможенную пошлину по коду <b>20-10</b> как указано в декларации.`, parse_mode: 'HTML', reply_markup: declarationPaidKeyboard(countryMatch[1]) });
}

async function sendCalculationStart(env, chatId, userId = chatId) {
  await cleanupTemporaryMessages(env, userId, chatId);
  const sent = await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: '📎 Отправьте новый PDF-файл СБКТС или выписку ЭПТС либо напишите марку, модель и год выпуска автомобиля.',
    reply_markup: { inline_keyboard: [[{ text: '🏠 Главное меню', callback_data: 'calc:menu' }]] }
  });
  await trackTemporaryMessage(env, userId, sent.message_id);
  return sent;
}

async function handleCalculationCallback(env, query) {
  const message = query.message;
  const userId = query.from?.id || message.chat.id;
  if (['calc:back:document', 'calc:retry:document', 'calc:new', 'calc:result:new'].includes(query.data)) {
    const state = await getCustomsState(env, userId);
    if (state?.stage === 'document-volume') await clearCustomsState(env, userId);
  }
  if (query.data === 'calc:result:menu' || (query.data === 'calc:menu' && isPermanentResultText(message.text))) {
    if (env.APPLICATIONS) await collapseDocumentResult(env, query);
    await sendMenu(env, message.chat.id);
    return;
  }
  if (query.data === 'calc:result:new' || (query.data === 'calc:new' && isPermanentResultText(message.text))) {
    await sendCalculationStart(env, message.chat.id, userId);
    return;
  }
  if (query.data === 'calc:menu') {
    if (declarationPilotAllowed(env, message.chat.id, userId) && await applicationsStub(env, userId)?.getAdminCardPilot()) {
      return sendMenu(env, message.chat.id);
    }
    await releaseTemporaryMessage(env, userId, message.message_id);
    await sendMenu(env, message.chat.id);
    return;
  }
  if (query.data === 'calc:new') {
    await cleanupTemporaryMessages(env, userId, message.chat.id, message.message_id);
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: '📎 Отправьте новый PDF-файл СБКТС или выписку ЭПТС либо напишите марку, модель и год выпуска автомобиля.',
      reply_markup: { inline_keyboard: [[{ text: '🏠 Главное меню', callback_data: 'calc:menu' }]] }
    });
    await trackTemporaryMessage(env, userId, message.message_id);
    return;
  }
  if (query.data === 'calc:retry:document') {
    await cleanupTemporaryMessages(env, userId, message.chat.id, message.message_id);
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: 'Отправьте СБКТС или выписку ЭПТС в формате PDF.',
      reply_markup: documentUploadKeyboard()
    });
    await trackTemporaryMessage(env, userId, message.message_id);
    return;
  }
  if (query.data === 'calc:back:document') {
    await showInfo(env, message, 'pdf');
    return;
  }
  if (query.data === 'calc:year:2027') {
    const flow = await getMessageFlowState(env, userId);
    const customsState = await getCustomsState(env, userId);
    const yearContext = customsState?.utilYearContext || flow?.utilYearContext;
    const vehicle = yearContext?.vehicle;
    if (!vehicle) return;
    const util = calculateUtil(vehicle, todayUtc(), 2027);
    await telegram(env, 'sendMessage', {
      chat_id: message.chat.id,
      text: formatUtilYearReference(util, 2027),
      parse_mode: 'HTML',
      reply_markup: calculationResultKeyboard()
    });
    return;
  }
  const ageChoice = query.data.match(/^calc:age:(new|old)$/);
  if (ageChoice) {
    const state = await getCustomsState(env, userId);
    if (state?.mode !== 'declaration' || state.stage !== 'document-age' || !state.vehicle) return;
    const vehicle = { ...state.vehicle, ageGroup: ageChoice[1] };
    const util = calculateUtil(vehicle);
    const deadline = state.deadline ? new Date(state.deadline) : null;
    await continueDeclarationAfterDocument(env, message.chat.id, userId, state, vehicle, util, deadline, message);
    return;
  }
  if (query.data === 'calc:cargo:back') {
    const state = await getCustomsState(env, userId);
    if (state?.mode !== 'declaration' || state.stage !== 'document-age' || !state.vehicle || !state.cargoCandidates?.length) return;
    const vehicle = { ...state.vehicle };
    delete vehicle.cargoType;
    await setCustomsState(env, userId, { ...state, stage: 'cargo-type', vehicle });
    const prompt = cargoTypePrompt(vehicle, state.cargoCandidates, true);
    await telegram(env, 'editMessageText', {
      chat_id: message.chat.id, message_id: message.message_id,
      text: prompt.text, parse_mode: 'HTML', reply_markup: prompt.reply_markup
    });
    return;
  }
  const cargoType = query.data.match(/^calc:cargo:(cargo|tractor|tractor-international|dump-truck|van)$/);
  if (cargoType) {
    const state = await getCustomsState(env, userId);
    if (state?.stage !== 'cargo-type' || !state.vehicle) return;
    if (!state.cargoCandidates?.some(item => item.id === cargoType[1])) return;
    const vehicle = { ...state.vehicle, cargoType: cargoType[1] };
    if (state.mode === 'catalog-category') {
      return completeCatalogUtil(env, query, state.catalogCandidate, vehicle);
    }
    const util = calculateUtil(vehicle);
    const deadline = vehicle.issueDate ? addWorkingDays(vehicle.issueDate, 5) : null;
    if (state.mode === 'declaration') {
      if (util.length > 1) {
        await setCustomsState(env, userId, {
          ...state, stage: 'document-age', vehicle, previousStage: 'cargo-type',
          deadline: deadline?.toISOString?.() || null
        });
        await telegram(env, 'editMessageText', {
          chat_id: message.chat.id, message_id: message.message_id,
          text: documentAgePrompt(vehicle), parse_mode: 'HTML',
          reply_markup: documentAgeKeyboard('calc:cargo:back')
        });
        return;
      }
      await continueDeclarationAfterDocument(env, message.chat.id, userId, state, vehicle, util, deadline, message);
      return;
    }
    const cases = peniCases(util);
    const resultText = formatDocumentResult(vehicle, util, deadline);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text: resultText,
      parse_mode: 'HTML',
      reply_markup: calculationResultKeyboard(todayUtc().getUTCFullYear() < 2027)
    });
    await saveApplication(env, query.from?.id, applicationFromVehicle(vehicle, util), resultText, 'HTML');
    await clearCustomsState(env, userId);
    if (!vehicle.issueDate) await sendIssueDatePrompt(env, message.chat.id, cases);
    await saveUtilYearContext(env, userId, vehicle, deadline);
    return;
  }
}

function analyticsHomeKeyboard() {
  return { inline_keyboard: [
    [{ text: '📊 Статистика', callback_data: 'analytics:stats' }, { text: '👥 Пользователи', callback_data: 'analytics:users' }],
    [{ text: '🧩 Сегменты', callback_data: 'analytics:segments' }, { text: '🧮 Расчёты', callback_data: 'analytics:calculations' }],
    [{ text: '📣 Рассылка', callback_data: 'analytics:broadcast' }, { text: '🚨 Ошибки', callback_data: 'analytics:errors' }]
  ] };
}

function analyticsBackKeyboard(target = 'home') {
  return { inline_keyboard: [[{ text: '‹ В аналитику', callback_data: `analytics:${target}` }]] };
}

function analyticsSegmentsKeyboard() {
  const segments = [
    ['all', 'Все'], ['new', 'Новые · 7 дней'], ['today', 'Активные сегодня'], ['active7', 'Активные · 7 дней'],
    ['inactive3', 'Не заходили · 3 дня'], ['inactive7', 'Не заходили · 7 дней'],
    ['inactive14', 'Не заходили · 14 дней'], ['inactive30', 'Не заходили · 30 дней'],
    ['calcs1', 'От 1 расчёта'], ['calcs5', 'От 5 расчётов'], ['calcs10', 'От 10 расчётов'], ['calcs20', 'От 20 расчётов'],
    ['util', 'Утильсбор'], ['customs', 'Таможня'], ['sbkts', 'Загружали СБКТС'], ['epts', 'Загружали ЭПТС'],
    ['request_epts', 'Запрашивали ЭПТС'], ['request_sbkts', 'Запрашивали СБКТС']
  ];
  return { inline_keyboard: [...segments.map(([key, label]) => [{ text: label, callback_data: `analytics:segment:${key}:0` }]), [{ text: '‹ В аналитику', callback_data: 'analytics:home' }]] };
}

function analyticsLabel(key) {
  return ({
    util: 'Утильсбор', customs: 'Таможенные платежи', declaration: 'Расчёт по декларации',
    sep_catalog: 'Шаблон СЭП', sbkts: 'СБКТС', epts: 'ЭПТС', support: 'Техподдержка',
    info: 'Информация', menu: 'Главное меню', bot: 'Бот', penalties: 'Пени'
  })[key] || key;
}

function analyticsSegmentLabel(segment) {
  return ({
    all: 'Все', new: 'Новые · 7 дней', today: 'Активные сегодня', active7: 'Активные · 7 дней',
    inactive3: 'Не заходили · 3 дня', inactive7: 'Не заходили · 7 дней', inactive14: 'Не заходили · 14 дней', inactive30: 'Не заходили · 30 дней',
    calcs1: 'От 1 расчёта', calcs5: 'От 5 расчётов', calcs10: 'От 10 расчётов', calcs20: 'От 20 расчётов',
    util: 'Утильсбор', customs: 'Таможня', sbkts: 'Загружали СБКТС', epts: 'Загружали ЭПТС', request_epts: 'Запрашивали ЭПТС', request_sbkts: 'Запрашивали СБКТС'
  })[segment] || segment;
}

async function openAnalytics(env, chatId) {
  const adminId = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  if (!adminId || String(chatId) !== adminId) {
    await telegram(env, 'sendMessage', { chat_id: chatId, text: '⛔️ Нет доступа.' });
    return;
  }
  if (!env.ANALYTICS_DB) {
    await telegram(env, 'sendMessage', { chat_id: chatId, text: 'Аналитика пока не подключена: для неё нужна база Cloudflare D1.' });
    return;
  }
  await telegram(env, 'sendMessage', {
    chat_id: chatId,
    text: '📈 <b>Аналитика «Брокер Грани»</b>\n\nВыберите нужный раздел.',
    parse_mode: 'HTML',
    reply_markup: analyticsHomeKeyboard()
  });
}

function analyticsStatsText(stats) {
  const features = stats.byFeature.map(item => `• ${escapeHtml(analyticsLabel(item.section))}: ${item.count}`).join('\n') || '• Пока нет данных';
  return [
    '📊 <b>Статистика</b>',
    `Пользователей всего: <b>${stats.total || 0}</b>`,
    `Новые: сегодня ${stats.new_today || 0} · 7 дней ${stats.new_7d || 0} · 30 дней ${stats.new_30d || 0}`,
    `Активные: сегодня ${stats.active_today || 0} · 7 дней ${stats.active_7d || 0} · 30 дней ${stats.active_30d || 0}`,
    `Расчёты: сегодня ${stats.calculations_today || 0} · 7 дней ${stats.calculations_7d || 0} · 30 дней ${stats.calculations_30d || 0}`,
    `Всего расчётов: <b>${stats.calculations_total || 0}</b>`,
    `Среднее на активного за 30 дней: <b>${stats.avg_calculations_per_active ?? '—'}</b>`,
    '', '<b>По функциям:</b>', features
  ].join('\n');
}

async function showAnalyticsUsers(env, message, segment = 'all', offset = 0) {
  const result = await listAnalyticsUsers(env.ANALYTICS_DB, { segment, offset });
  const users = result.results || [];
  const title = `👥 <b>Пользователи · ${escapeHtml(analyticsSegmentLabel(segment))}</b>`;
  const rows = users.map(user => [{
    text: `${user.first_name || user.username || user.user_id} · ${user.calculations} расч.`,
    callback_data: `analytics:user:${user.user_id}`
  }]);
  const nav = [];
  if (offset > 0) nav.push({ text: '← Ранее', callback_data: `analytics:segment:${segment}:${Math.max(0, offset - 10)}` });
  if (users.length === 10) nav.push({ text: 'Далее →', callback_data: `analytics:segment:${segment}:${offset + 10}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🔎 Поиск', callback_data: 'analytics:search' }, { text: '‹ Сегменты', callback_data: 'analytics:segments' }]);
  const text = users.length
    ? `${title}\nПоказаны ${offset + 1}–${offset + users.length}. Нажмите на пользователя для карточки.`
    : `${title}\nПользователей в этом сегменте пока нет.`;
  await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}

async function showAnalyticsUser(env, message, userId) {
  const user = await getAnalyticsUser(env.ANALYTICS_DB, userId);
  if (!user) {
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text: 'Пользователь не найден.', reply_markup: analyticsBackKeyboard('users') });
    return;
  }
  const signatureEnabled = await canCheckSignature(env, user.user_id);
  const scanEnabled = env.GEMINI_API_KEY && await canUseSbktsScan(env, user.user_id);
  const ftsEnabled = await canCheckFts(env, user.user_id);
  const workAccess = await getWorkAccess(env, user.user_id);
  const previousWorkAccess = workAccess === undefined && (await Promise.all([
    canUseBlueInk(env, user.user_id), hasContractAccess(env, user.user_id), canTestPassportOcr(env, user.user_id)
  ])).some(Boolean);
  const username = user.username ? `@${escapeHtml(user.username)}` : 'не указан';
  const name = [user.first_name, user.last_name].filter(Boolean).map(escapeHtml).join(' ') || 'не указано';
  const profile = user.username ? `\n<a href="https://t.me/${encodeURIComponent(user.username)}">Открыть профиль Telegram</a>` : '';
  const text = `👤 <b>Карточка пользователя</b>\n\nИмя: ${name}\nUsername: ${username}\nID: <code>${escapeHtml(user.user_id)}</code>\nПервый запуск: ${escapeHtml(user.first_seen_at)}\nПоследняя активность: ${escapeHtml(user.last_seen_at)}\nАктивных дней: ${user.active_days}\nДействий: ${user.actions}\nРасчётов: ${user.calculations}\nДоставка сообщений: ${user.chat_available ? 'доступна' : 'недоступна'}${profile}\nПроверка подписи: <b>${signatureEnabled ? 'включена' : 'выключена'}</b>`;
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id, message_id: message.message_id, text: `${text}\nПроверка ФТС: <b>${ftsEnabled ? 'включена' : 'выключена'}</b>\nРабота: <b>${workAccess ? 'доступ открыт' : previousWorkAccess ? 'ранее выданные права' : 'доступ закрыт'}</b>`, parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      [{ text: signatureEnabled ? '🔐 Отключить проверку подписи' : '🔓 Включить проверку подписи', callback_data: `analytics:signature:${user.user_id}:${signatureEnabled ? 'off' : 'on'}` }],
      ...(env.GEMINI_API_KEY ? [[{ text: scanEnabled ? 'Отключить Gemini для сканов СБКТС' : 'Включить Gemini для сканов СБКТС',
        callback_data: `analytics:sbkts-scan:${user.user_id}:${scanEnabled ? 'off' : 'on'}` }]] : []),
      [{ text: ftsEnabled ? '🔐 Отключить проверку ФТС' : '🔓 Включить проверку ФТС', callback_data: `analytics:fts:${user.user_id}:${ftsEnabled ? 'off' : 'on'}` }],
      ...(!workAccess ? [[{ text: '🔓 Открыть доступ к «Работе»', callback_data: `analytics:work:${user.user_id}:on` }]] : []),
      ...(workAccess || previousWorkAccess
        ? [[{ text: '🔐 Закрыть доступ к «Работе»', callback_data: `analytics:work:${user.user_id}:off` }]] : []),
      [{ text: '✉️ Написать', callback_data: `analytics:write:${user.user_id}` }],
      [{ text: '💬 Переписка', callback_data: `analytics:conversation:${user.user_id}:0` }],
      [{ text: '📜 История', callback_data: `analytics:history:${user.user_id}:0` }],
      [{ text: '‹ К списку', callback_data: 'analytics:users' }]
    ] }, disable_web_page_preview: true
  });
}

async function showAnalyticsHistory(env, message, userId, offset = 0) {
  const result = await getAnalyticsHistory(env.ANALYTICS_DB, userId, offset);
  const events = result.results || [];
  const rows = events.map(item => `• ${escapeHtml(item.created_at)} — ${escapeHtml(analyticsLabel(item.section))}: ${escapeHtml(item.action)}`);
  const nav = [];
  if (offset > 0) nav.push({ text: '← Ранее', callback_data: `analytics:history:${userId}:${Math.max(0, offset - 10)}` });
  if (events.length === 10) nav.push({ text: 'Далее →', callback_data: `analytics:history:${userId}:${offset + 10}` });
  const keyboard = nav.length ? [nav] : [];
  keyboard.push([{ text: '‹ К карточке', callback_data: `analytics:user:${userId}` }]);
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id, message_id: message.message_id,
    text: `📜 <b>Последние действия пользователя</b>\n\n${rows.join('\n') || 'История пока пуста.'}`,
    parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard }
  });
}

async function showCrmConversation(env, message, userId, offset = 0) {
  const user = await getAnalyticsUser(env.ANALYTICS_DB, userId);
  if (!user) return;
  const page = Math.max(0, Number(offset) || 0);
  const result = await listCrmMessages(env.ANALYTICS_DB, userId, page);
  const messages = result.results || [];
  const rows = [...messages].reverse().map(item => {
    const author = item.direction === 'out' ? 'Вы' : (user.first_name || 'Пользователь');
    const parent = item.parent_text ? `\n↪ ${escapeHtml(item.parent_text.slice(0, 160))}` : '';
    const date = new Date(item.created_at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
    return `<b>${escapeHtml(author)}</b> · ${escapeHtml(date)}${parent}\n${escapeHtml(item.message_text.slice(0, 1200))}${item.message_text.length > 1200 ? '…' : ''}`;
  });
  const navigation = [];
  if (messages.length === 2) navigation.push({ text: '← Ранее', callback_data: `analytics:conversation:${userId}:${page + 2}` });
  if (page > 0) navigation.push({ text: 'Новее →', callback_data: `analytics:conversation:${userId}:${Math.max(0, page - 2)}` });
  const keyboard = messages.filter(item => item.direction === 'in').map(item => [
    { text: '↩️ Ответить на сообщение', callback_data: `analytics:reply:${userId}:${item.id}` }
  ]);
  for (const item of messages.filter(item => item.message_text.length > 1200)) {
    keyboard.push([{ text: `Открыть полностью · №${item.id}`, callback_data: `analytics:message:${userId}:${item.id}` }]);
  }
  keyboard.push([{ text: '✉️ Написать', callback_data: `analytics:write:${userId}` }]);
  if (navigation.length) keyboard.push(navigation);
  keyboard.push([{ text: '‹ К карточке', callback_data: `analytics:user:${userId}` }]);
  await telegram(env, 'editMessageText', {
    chat_id: message.chat.id, message_id: message.message_id,
    text: `💬 <b>Переписка · ${escapeHtml(user.first_name || user.username || userId)}</b>\n\n${rows.join('\n\n') || 'Сообщений пока нет.'}`,
    parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard }
  });
}

async function handleAnalyticsCallback(env, query) {
  const adminId = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  if (!adminId || String(query.from?.id) !== adminId || query.message?.chat?.type !== 'private' || String(query.message.chat.id) !== adminId) {
    return true;
  }
  if (!env.ANALYTICS_DB) return true;
  const data = query.data;
  const message = query.message;
  if (data === 'analytics:broadcast' || data === 'analytics:users' ||
      data.startsWith('analytics:user:') || data.startsWith('analytics:conversation:')) {
    await clearAdminSession(env.ANALYTICS_DB, adminId);
  }
  if (data === 'analytics:home') {
    await clearAdminSession(env.ANALYTICS_DB, adminId);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text: '📈 <b>Аналитика «Брокер Грани»</b>\n\nВыберите нужный раздел.', parse_mode: 'HTML', reply_markup: analyticsHomeKeyboard() });
  } else if (data === 'analytics:errors') {
    const items = await listBotIncidents(env);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: items.length ? items.map(incidentText).join('\n\n').slice(0, 4000) : '🚨 Ошибок пока нет.',
      reply_markup: { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'analytics:errors' }], [{ text: '‹ В админку', callback_data: 'analytics:home' }]] }
    });
  } else if (data === 'analytics:stats' || data === 'analytics:calculations') {
    const stats = await analyticsOverview(env.ANALYTICS_DB);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text: analyticsStatsText(stats), parse_mode: 'HTML', reply_markup: analyticsBackKeyboard() });
  } else if (data === 'analytics:users') {
    await showAnalyticsUsers(env, message);
  } else if (data === 'analytics:search') {
    await saveAdminSession(env.ANALYTICS_DB, adminId, { step: 'user_search' });
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Введите username, имя или Telegram ID для поиска. Для отмены — /cancel.' });
  } else if (data === 'analytics:segments') {
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id, text: '🧩 <b>Выберите сегмент</b>', parse_mode: 'HTML', reply_markup: analyticsSegmentsKeyboard() });
  } else if (data.startsWith('analytics:segment:')) {
    const [, , segment, offset] = data.split(':');
    await showAnalyticsUsers(env, message, segment, Math.max(0, Number(offset) || 0));
  } else if (data.startsWith('analytics:work:')) {
    const match = data.match(/^analytics:work:([1-9]\d{0,15}):(on|off)$/);
    if (!match) return true;
    const [, userId, action] = match;
    if (!await getAnalyticsUser(env.ANALYTICS_DB, userId)) return true;
    try {
      await setWorkAccess(env, query.from.id, userId, action === 'on');
    } catch {
      await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Не удалось сохранить доступ. Попробуйте ещё раз.' });
      return true;
    }
    await showAnalyticsUser(env, message, userId);
  } else if (data.startsWith('analytics:fts:')) {
    const match = data.match(/^analytics:fts:([1-9]\d{0,15}):(on|off)$/);
    if (!match) return true;
    const [, userId, action] = match;
    if (!await getAnalyticsUser(env.ANALYTICS_DB, userId)) return true;
    try {
      await setFtsAccess(env, query.from.id, userId, action === 'on');
    } catch {
      await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Не удалось сохранить доступ. Попробуйте ещё раз.' });
      return true;
    }
    await showAnalyticsUser(env, message, userId);
  } else if (data.startsWith('analytics:signature:')) {
    const match = data.match(/^analytics:signature:([1-9]\d{0,15}):(on|off)$/);
    if (!match) return true;
    const [, userId, action] = match;
    if (!await getAnalyticsUser(env.ANALYTICS_DB, userId)) return true;
    try {
      await setSignatureAccess(env, query.from.id, userId, action === 'on');
    } catch {
      await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Не удалось сохранить доступ. Попробуйте ещё раз.' });
      return true;
    }
    await showAnalyticsUser(env, message, userId);
  } else if (data.startsWith('analytics:sbkts-scan:')) {
    const match = data.match(/^analytics:sbkts-scan:([1-9]\d{0,15}):(on|off)$/);
    if (!match || !env.GEMINI_API_KEY) return true;
    const [, userId, action] = match;
    if (!await getAnalyticsUser(env.ANALYTICS_DB, userId)) return true;
    await setSbktsScanAccess(env, query.from.id, userId, action === 'on');
    await showAnalyticsUser(env, message, userId);
  } else if (data.startsWith('analytics:user:')) {
    await showAnalyticsUser(env, message, data.split(':')[2]);
  } else if (data.startsWith('analytics:history:')) {
    const [, , userId, offset] = data.split(':');
    await showAnalyticsHistory(env, message, userId, Math.max(0, Number(offset) || 0));
  } else if (data.startsWith('analytics:conversation:')) {
    const [, , userId, offset] = data.split(':');
    await showCrmConversation(env, message, userId, offset);
  } else if (data.startsWith('analytics:message:')) {
    const [, , userId, id] = data.split(':');
    const item = await getCrmMessage(env.ANALYTICS_DB, userId, Number(id));
    if (!item) return true;
    const keyboard = [];
    if (item.direction === 'in') keyboard.push([{ text: '↩️ Ответить', callback_data: `analytics:reply:${userId}:${item.id}` }]);
    keyboard.push([{ text: '‹ К переписке', callback_data: `analytics:conversation:${userId}:0` }]);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: item.message_text.slice(0, 4096), reply_markup: { inline_keyboard: keyboard }
    });
  } else if (data.startsWith('analytics:write:') || data.startsWith('analytics:reply:')) {
    const [, action, userId, replyToId] = data.split(':');
    const user = await getAnalyticsUser(env.ANALYTICS_DB, userId);
    if (!user) return true;
    await saveAdminSession(env.ANALYTICS_DB, adminId, { step: 'direct_text', userId, replyToId: action === 'reply' ? Number(replyToId) : null });
    await telegram(env, 'sendMessage', { chat_id: message.chat.id,
      text: `Напишите сообщение для ${user.first_name || user.username || userId}. Перед отправкой будет предпросмотр.`,
      reply_markup: { inline_keyboard: [[{ text: '‹ Назад', callback_data: `analytics:conversation:${userId}:0` }, { text: 'В аналитику', callback_data: 'analytics:home' }]] }
    });
  } else if (data.startsWith('analytics:direct:confirm:')) {
    const nonce = data.split(':')[3];
    const session = await takeAdminSession(env.ANALYTICS_DB, adminId, 'direct_confirm', nonce);
    if (!session) return true;
    try {
      await sendDirectMessage(env.ANALYTICS_DB, session.userId, session.text, (chatId, text, replyToId) =>
        telegram(env, 'sendMessage', { chat_id: chatId, text,
          ...(replyToId ? { reply_parameters: { message_id: replyToId, allow_sending_without_reply: true } } : {})
        }), session.replyToId);
      await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
        text: '✅ Сообщение отправлено.', reply_markup: { inline_keyboard: [[{ text: '💬 Переписка', callback_data: `analytics:conversation:${session.userId}:0` }]] }
      });
    } catch (error) {
      console.error('CRM direct delivery failed', error);
      await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Не удалось отправить сообщение. Попробуйте позже.',
        reply_markup: { inline_keyboard: [[{ text: '‹ К карточке', callback_data: `analytics:user:${session.userId}` }]] }
      });
    }
  } else if (data === 'analytics:broadcast') {
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: '📣 <b>Рассылка</b>\n\nВыберите аудиторию. Тест придёт только вам.',
      parse_mode: 'HTML', reply_markup: { inline_keyboard: [
        [{ text: 'Все пользователи', callback_data: 'analytics:broadcast:all_users' }],
        [{ text: 'Тест только мне', callback_data: 'analytics:broadcast:admin_test' }],
        [{ text: '📃 История рассылок', callback_data: 'analytics:broadcast_history' }],
        [{ text: '‹ В аналитику', callback_data: 'analytics:home' }]
      ] }
    });
  } else if (data === 'analytics:broadcast_history') {
    const campaigns = await listCampaigns(env.ANALYTICS_DB);
    const rows = (campaigns.results || []).map(item => {
      const audience = item.audience === 'admin_test' ? 'тест' : item.audience === 'all_users' ? 'все пользователи' : 'подписчики (старая рассылка)';
      return `• ${escapeHtml(item.created_at)} · ${audience}: ${item.sent_count}/${item.recipient_count}, ошибок ${item.error_count} (${escapeHtml(item.status)})`;
    });
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: `📃 <b>История рассылок</b>\n\n${rows.join('\n') || 'Рассылок пока не было.'}`,
      parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '‹ К рассылкам', callback_data: 'analytics:broadcast' }]] }
    });
  } else if (data.startsWith('analytics:broadcast:confirm:')) {
    const session = await takeAdminSession(env.ANALYTICS_DB, adminId, 'broadcast_confirm', data.split(':')[3]);
    if (!session) return true;
    const campaign = await createCampaign(env.ANALYTICS_DB, adminId, session.audience, session.text);
    await telegram(env, 'editMessageText', { chat_id: message.chat.id, message_id: message.message_id,
      text: `✅ Рассылка запущена.\nПолучателей: ${campaign.count}.\n\nНачинаю отправку. Результат — в истории рассылок.`,
      reply_markup: analyticsBackKeyboard('home')
    });
    await processCampaignBatch(env.ANALYTICS_DB, (chatId, text) => telegram(env, 'sendMessage', { chat_id: chatId, text }), console, campaign.id);
  } else if (data.startsWith('analytics:broadcast:')) {
    const audience = data.split(':')[2];
    if (!['all_users', 'admin_test'].includes(audience)) return true;
    await saveAdminSession(env.ANALYTICS_DB, adminId, { step: 'broadcast_text', audience });
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Напишите текст сообщения для рассылки. Для отмены отправьте /cancel.' });
  }
  return true;
}

async function handleAnalyticsAdminText(env, message) {
  const adminId = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  if (!env.ANALYTICS_DB || !adminId || String(message.from?.id) !== adminId || message.chat.type !== 'private') return false;
  const text = String(message.text || '').trim();
  if (text.toLowerCase() === '/cancel') {
    await clearAdminSession(env.ANALYTICS_DB, adminId);
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Отправка отменена.' });
    return true;
  }
  const session = await getAdminSession(env.ANALYTICS_DB, adminId);
  if (session?.step === 'user_search') {
    await clearAdminSession(env.ANALYTICS_DB, adminId);
    const found = await listAnalyticsUsers(env.ANALYTICS_DB, { query: text });
    const users = found.results || [];
    const rows = users.map(user => [{ text: `${user.first_name || user.username || user.user_id} · ${user.user_id}`, callback_data: `analytics:user:${user.user_id}` }]);
    rows.push([{ text: '‹ В аналитику', callback_data: 'analytics:home' }]);
    await telegram(env, 'sendMessage', { chat_id: message.chat.id,
      text: users.length ? `Найдено до 10 совпадений (${users.length} показано):` : 'Совпадений не найдено.',
      reply_markup: { inline_keyboard: rows }
    });
    return true;
  }
  if (session?.step !== 'broadcast_text' && session?.step !== 'direct_text') return false;
  if (!text || text.length > 3000 || text.startsWith('/')) {
    await telegram(env, 'sendMessage', { chat_id: message.chat.id, text: 'Отправьте обычный текст до 3000 символов. Для отмены — /cancel.' });
    return true;
  }
  const nonce = crypto.randomUUID().slice(0, 8);
  if (session.step === 'direct_text') {
    await saveAdminSession(env.ANALYTICS_DB, adminId, { ...session, step: 'direct_confirm', text, nonce });
    await telegram(env, 'sendMessage', { chat_id: message.chat.id,
      text: `Предпросмотр сообщения пользователю ${session.userId}:\n\n${text}`,
      reply_markup: { inline_keyboard: [[{ text: '✅ Отправить', callback_data: `analytics:direct:confirm:${nonce}` }],
        [{ text: 'Отмена', callback_data: 'analytics:home' }]] }
    });
    return true;
  }
  const recipients = session.audience === 'admin_test' ? 1 : await env.ANALYTICS_DB.prepare(session.audience === 'all_users' ? 'SELECT COUNT(*) count FROM analytics_users WHERE chat_available=1' : 'SELECT COUNT(*) count FROM analytics_users WHERE marketing_consent=1 AND chat_available=1').first().then(row => row?.count || 0);
  await saveAdminSession(env.ANALYTICS_DB, adminId, { ...session, step: 'broadcast_confirm', text, nonce });
  await telegram(env, 'sendMessage', { chat_id: message.chat.id,
    text: `Предпросмотр:\n\n${text}\n\nПолучателей: ${recipients}. Подтвердить отправку?`,
    reply_markup: { inline_keyboard: [
      [{ text: '✅ Подтвердить', callback_data: `analytics:broadcast:confirm:${nonce}` }],
      [{ text: 'Отмена', callback_data: 'analytics:home' }]
    ] }
  });
  return true;
}

// Queue only vehicle PDF routes, after support, services and contract routing.
async function queueVehiclePdf(env, kind, message, query = null) {
  const source = kind === 'group-calculate' ? query.message.reply_to_message : message;
  const chat = kind === 'group-calculate' ? query.message.chat : message.chat;
  const userId = message?.from?.id || chat.id;
  const current = kind === 'private' ? await getCustomsState(env, userId) : null;
  const guard = current?.mode === 'declaration' ? {
    card: current.declarationCardId || null, stage: current.stage, source: current.declarationSourceId || null
  } : null;
  const pdfMessage = item => ({
    chat: {id:item.chat.id,type:item.chat.type}, from:item.from && {id:item.from.id},
    message_id:item.message_id, document:item.document && {file_id:item.document.file_id,
      file_name:item.document.file_name, mime_type:item.document.mime_type, file_size:item.document.file_size},
    is_topic_message:item.is_topic_message, message_thread_id:item.message_thread_id
  });
  const job = { id: kind + ':' + chat.id + ':' + (kind === 'group-calculate' ? query.message.message_id : source.message_id),
    kind, guard, ...(kind === 'group-calculate' ? {query:{id:query.id,from:{id:query.from?.id},
      message:{...pdfMessage(query.message),reply_to_message:pdfMessage(source)}}} : {message:pdfMessage(message)}) };
  return env.APPLICATIONS.getByName(pdfQueueName(chat.id)).enqueuePdfCalculation(job);
}

async function processQueuedPdf(env, job, progress) {
  env = {...env, PDF_QUEUE_ACTIVE:true};
  if (job.kind === 'group-offer') return offerGroupCalculation(env, job.message, true);
  if (job.kind === 'group-calculate') return handleGroupCalculation(env, job.query, {progress});
  const {message} = job;
  const current = await getCustomsState(env, message.from?.id || message.chat.id);
  const active = current?.mode === 'declaration' ? {
    card: current.declarationCardId || null, stage: current.stage, source: current.declarationSourceId || null
  } : null;
  if (JSON.stringify(active) !== JSON.stringify(job.guard)) {
    const text = 'Режим расчёта изменился, пока PDF ожидал обработки. Отправьте документ повторно в нужном разделе.';
    if (job.statusId) await telegram(env,'editMessageText',{chat_id:message.chat.id,message_id:job.statusId,text,reply_markup:documentErrorKeyboard()});
    else await telegram(env,'sendMessage',{chat_id:message.chat.id,text,reply_markup:documentErrorKeyboard()});
    return;
  }
  return handleDocument(env, message, {...job,progress});
}

async function interruptedPdf(env, job) {
  if (job.kind === 'group-offer') return;
  if (job.phase === 'fallback') return; // Existing durable OCR alarm owns this card.
  const message = job.kind === 'group-calculate' ? job.query.message : job.message;
  if (job.kind === 'group-calculate') {
    if (job.phase !== 'delivery') await deleteBotMessage(env,message.chat.id,message.message_id,'PDF queue recovery');
    return;
  }
  const text = '⚠️ Обработка PDF прервалась. Если результат не появился, отправьте документ повторно.';
  // Once delivery has started, the original card could already contain a result.
  // Never replace a completed card or a newer declaration flow.
  if (job.declarationCardId && job.phase === 'reading') {
    const userId=message.from?.id || message.chat.id;
    const current=await getCustomsState(env,userId);
    if (current?.declarationCardId===job.declarationCardId && current.declarationSourceId===message.message_id &&
        current.stage==='reading-document') {
      const input={...current,stage:'input',declarationSourceId:null};
      await setCustomsState(env,userId,input);
      const edited=await showDeclarationStep(env,message.chat.id,userId,input,{
        text,reply_markup:documentErrorKeyboard()
      }).catch(()=>null);
      if(edited)return;
    }
  }
  if (job.statusId && job.phase !== 'delivery' && !job.declarationCardId) {
    const edited = await telegram(env,'editMessageText',{chat_id:message.chat.id,message_id:job.statusId,text,
      reply_markup:documentErrorKeyboard()}, { signal:AbortSignal.timeout(5000) }).catch(()=>null);
    if (edited) return;
  }
  await telegram(env,'sendMessage',{chat_id:message.chat.id,text,
    reply_markup:documentErrorKeyboard()}, {signal:AbortSignal.timeout(5000)}).catch(()=>{});
}

async function handleUpdate(env, update) {
  if (isGroupChat(update.message?.chat)) {
    if (env.APPLICATIONS && isPdfDocument(update.message.document) && !(update.message.document.file_size > 20 * 1024 * 1024)) {
      await queueVehiclePdf(env,'group-offer',update.message);
      return;
    }
    await offerGroupCalculation(env, update.message);
    return;
  }
  const editorialMessage = update.message;
  const editorialParent = editorialMessage?.reply_to_message;
  const editorId = String(env.EDITORIAL_REVIEW_ADMIN_ID || env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  if (env.BLOG_EDITOR && editorId && editorialMessage?.chat?.type === 'private'
      && String(editorialMessage.from?.id) === editorId && String(editorialMessage.chat.id) === editorId
      && editorialParent?.from?.is_bot && String(editorialParent.from.id) === env.BOT_TOKEN?.split(':')[0]
      && editorialParent?.document?.file_name === 'lgotnyy-utilsbor-2026.html'
      && ['Льготный утильсбор · HTML-превью сайта на согласование',
        'Льготный утильсбор · обновлённое HTML-превью для согласования',
      ].some((prefix) => editorialParent.caption?.startsWith(prefix))) {
    if (await env.BLOG_EDITOR.handleReply(editorialMessage)) return;
  }
  if (env.ANALYTICS_DB) {
    try { await trackUpdate(env.ANALYTICS_DB, update); }
    catch (error) { console.error('Analytics tracking failed', error); }
  }
  const profileMessage = update.message || update.callback_query?.message;
  const profileUser = update.message?.from || update.callback_query?.from;
  if (profileMessage?.chat?.type === 'private' && profileUser?.id) {
    const profileStore = applicationsStub(env, profileUser.id);
    if (profileStore) {
      try { await profileStore.touchProfile(profileUser); }
      catch (error) { console.error('Profile tracking failed', error); }
    }
  }
  const adminId = String(env.ADMIN_ID || env.ADMIN_TELEGRAM_ID || '');
  if (update.message?.chat?.type === 'private' &&
      declarationPilotAllowed(env, update.message.chat.id, update.message.from?.id)) {
    const text = update.message.text?.trim();
    if (text === '/pilot' || text === '/pilot_off') return acceptedPilotCommand(env, update.message, () => setAdminPilotMode(env, update.message.chat.id, text === '/pilot'));
    if (text === '/test_declaration') return acceptedPilotCommand(env, update.message, () => openDeclarationPilot(env, update.message.chat.id));
    if (text === '🧾 По декларации') return acceptedPilotCommand(env, update.message, () => sendDeclarationStart(env, update.message.chat.id, update.message.from.id, { pilot: true }));
    if (text === '🏠 Главное меню') return acceptedPilotCommand(env, update.message, () => sendMenu(env, update.message.chat.id));
    if (text === '💼 Работа') return acceptedPilotCommand(env, update.message, async () => {
      const chatId = update.message.chat.id;
      const rows = await workToolRows(env, chatId);
      if (!rows.length) return sendMenu(env, chatId);
      return sendMenu(env, chatId, '💼 Работа', {
        inline_keyboard: [...rows, [{ text: '🏠 Главное меню', callback_data: 'menu' }]]
      });
    });
  }
  if (update.message && await handlePassportOcrMessage(env, update.message, telegram)) return;
  if (update.message && await handleContractMessage(env, update.message, telegram)) return;
  if (update.message && await handleServiceMessage(env, update.message, telegram)) return;
  if (update.message && await handleSupportMessage(env, update.message, telegram)) return;
  if (env.ANALYTICS_DB && adminId && update.message?.chat?.type === 'private') {
    try {
      if (await receiveCrmReply(env.ANALYTICS_DB, update.message, async (incoming, parent, original) => {
        const name = original.from?.first_name || original.from?.username || incoming.user_id;
        const notification = await telegram(env, 'sendMessage', { chat_id: adminId,
          text: `💬 Ответ от ${name}\n\nНа сообщение: ${parent.message_text.slice(0, 300)}\n\n${incoming.message_text.slice(0, 1200)}`,
          reply_markup: { inline_keyboard: [
            [{ text: '↩️ Ответить', callback_data: `analytics:reply:${incoming.user_id}:${incoming.id}` }],
            [{ text: '💬 Переписка', callback_data: `analytics:conversation:${incoming.user_id}:0` }]
          ] }
        });
        if (!original.text) {
          try { await telegram(env, 'copyMessage', { chat_id: adminId, from_chat_id: original.chat.id, message_id: original.message_id }); }
          catch (error) { console.error('CRM attachment copy failed', error); }
        }
        return notification;
      })) return;
    } catch (error) { console.error('CRM reply handling failed', error); }
  }
  if (update.message?.chat?.type === 'private'
    && (update.message.photo || update.message.document)
    && await handleBlueInkUpload(env, update.message, applicationsStub(env, update.message.from?.id), telegram)) return;
  if (update.message?.photo && env.OPENAI_API_KEY && await offerSbktsScan(env, update.message)) return;
  if (update.message?.document) {
    if (env.APPLICATIONS && isPdfDocument(update.message.document) && !(update.message.document.file_size > 20 * 1024 * 1024)) {
      await queueVehiclePdf(env,'private',update.message);
      return;
    }
    await handleDocument(env, update.message);
    return;
  }
  if (update.message?.text) {
    const command = update.message.text.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (command === '/admin') {
      await openAnalytics(env, update.message.chat.id);
      return;
    }
    if (command === '/subscribe' || command === '/unsubscribe') {
      await sendMenu(env, update.message.chat.id);
      return;
    }
    if (await handleAnalyticsAdminText(env, update.message)) return;
    if (command === '/start') {
      await telegram(env, 'setMyCommands', {
        commands: [
          { command: 'menu', description: 'Главное меню' }
        ]
      });
      await telegram(env, 'setChatMenuButton', {
        menu_button: { type: 'commands' }
      });
      await acceptedPilotCommand(env, update.message, () => sendMenu(env, update.message.chat.id, START_MENU_TEXT));
      return;
    }
    if (command === '/menu' || command === '/help') {
      await acceptedPilotCommand(env, update.message, () => sendMenu(env, update.message.chat.id));
      return;
    }
    if (await handleDocumentVolumeReply(env, update.message)) return;
    if (await handleDateReply(env, update.message)) return;
    if (declarationPilotAllowed(env, update.message.chat.id, update.message.from?.id) &&
        await applicationsStub(env, update.message.chat.id)?.getAdminCardPilot()) {
      const before = await getCustomsState(env, update.message.chat.id);
      if (await handleCustomsReply(env, update.message)) {
        const after = await getCustomsState(env, update.message.chat.id);
        if (before?.stage && before.mode !== 'declaration' && after?.stage && before.stage !== after.stage &&
            /^[0-9.,\s]+$/.test(update.message.text)) {
          await deleteBotMessage(env, update.message.chat.id, update.message.message_id, 'Accepted customs input');
        }
        return;
      }
    } else if (await handleCustomsReply(env, update.message)) return;
    if (await handleDeclarationReply(env, update.message)) return;
    if (await handleCatalogWeightReply(env, update.message)) return;
    if (await handleOrganizationCatalogText(env, update.message)) return;
    if (await handleCatalogText(env, update.message)) return;
    return;
  }

  const query = update.callback_query;
  if (!query) return;
  if (query.message?.chat?.type === 'private' && declarationPilotAllowed(env, query.message.chat.id, query.from?.id)) {
    const store = applicationsStub(env, query.from.id);
    if (store) await restoreAdminPilotCallback(query, store);
  }
  if (query.data === 'group:calculate') {
    if (env.APPLICATIONS && isGroupChat(query.message?.chat) && isPdfDocument(query.message?.reply_to_message?.document)) {
      await telegram(env,'answerCallbackQuery',{callback_query_id:query.id,text:'Документ добавлен в очередь'});
      await queueVehiclePdf(env,'group-calculate',null,query);
      return;
    }
    await handleGroupCalculation(env, query);
    return;
  }
  await telegram(env, 'answerCallbackQuery', { callback_query_id: query.id });
  if (query.data === 'scan:sbkts') return handleSbktsScan(env, query);
  if (await handlePassportOcrCallback(env, query, telegram)) return;
  if (await handleContractCallback(env, query, telegram)) return;
  if (!query.message) return;
  if (query.message.chat.type === 'private') {
    await closeContractDraft(env, query.from?.id, telegram);
    if (await handleBlueInkCallback(env, query, applicationsStub(env, query.from?.id), telegram, sendMenu)) {
      if (query.data === 'blueink:start') {
        await clearServiceSession(env, query.from.id);
        await clearSupportSession(env, query.from.id);
      }
      return;
    }
    await closeBlueInkPrompt(env, query.from?.id);
  }
  if (await handleFtsCallback(env, query, telegram)) return;
  if (await handleServiceCallback(env, query, telegram)) return;
  await clearServiceSession(env, query.from?.id || query.message.chat.id);
  if (query.data === 'support:start') {
    await openSupport(env, query.message, telegram);
    return;
  }
  await clearSupportSession(env, query.from?.id || query.message.chat.id);
  if (query.data === 'support:back') {
    await telegram(env, 'deleteMessage', {chat_id:query.message.chat.id,message_id:query.message.message_id});
    return;
  }
  if (query.data === 'support:done') {
    await sendMenu(env, query.message.chat.id);
    return;
  }
  if (query.data?.startsWith('analytics:')) await handleAnalyticsCallback(env, query);
  else if (query.data?.startsWith('org:')) await handleOrganizationCatalogCallback(env, query);
  else if (query.data?.startsWith('catalog:')) await handleCatalogCallback(env, query);
  else if (query.data?.startsWith('customs:')) await handleCustomsCallback(env, query);
  else if (query.data?.startsWith('declaration:')) await handleDeclarationCallback(env, query);
  else if (query.data?.startsWith('calc:')) await handleCalculationCallback(env, query);
  else if (query.data?.startsWith('paymentnav:')) {
    if (query.data === 'paymentnav:menu') await sendMenu(env, query.message.chat.id);
    else await sendInfoMessage(env, query.message.chat.id, query.data === 'paymentnav:details' ? 'payment_details' : 'payment');
  }
  else if (query.data === 'menu') await editMenu(env, query.message);
  else if (query.data === 'menu:work') await showWorkMenu(env, query);
  else if (query.data === 'menu:services') await showServices(env, query.message);
  else if (query.data === 'menu:util') await showUtilStart(env, query.message);
  else if (query.data === 'menu:declaration') await sendDeclarationStart(env, query.message.chat.id, query.from?.id || query.message.chat.id);
  else if (query.data?.startsWith('info:')) await showInfo(env, query.message, query.data.slice(5));
}

async function setupBot(request, env) {
  if (!env.SETUP_KEY) return new Response('Setup is disabled', { status: 404 });
  const url = new URL(request.url);
  if (url.pathname !== `/setup/${env.SETUP_KEY}`) return new Response('Not found', { status: 404 });
  if (!env.WEBHOOK_SECRET) return new Response('WEBHOOK_SECRET is not configured', { status: 500 });

  const webhookUrl = `${url.origin}/webhook`;
  const webhook = await telegram(env, 'setWebhook', {
    url: webhookUrl,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false
  });
  await telegram(env, 'setMyCommands', {
    commands: [
      { command: 'menu', description: 'Главное меню' }
    ]
  });
  await telegram(env, 'setChatMenuButton', {
    menu_button: { type: 'commands' }
  });
  return Response.json({ ok: true, webhook, webhook_url: webhookUrl, menu_button: 'commands' });
}

export default {
  async scheduled(controller, env, ctx) {
    if (!env.ANALYTICS_DB) return;
    ctx.waitUntil(pollBotMonitoring(env, telegram).catch(() => console.error('bot_monitoring_poll_failed')));
    ctx.waitUntil(retrySupportNotifications(env, telegram).catch(error => console.error('Support delivery retry failed', error)));
    ctx.waitUntil(processCampaignBatch(env.ANALYTICS_DB, (chatId, text) =>
      telegram(env, 'sendMessage', { chat_id: chatId, text })
    ).catch(error => console.error('Analytics campaign batch failed', error)));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (/^\/task(?:\/\d+)?\/?$/.test(url.pathname) && request.method === 'GET') {
        return new Response(taskPage, {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
      }
      if (/^\/api\/task\/?$/.test(url.pathname)) {
        const headers = {'Cache-Control':'private, no-store'};
        const user = await authenticateMiniApp(request, env);
        if (!user || !declarationPilotAllowed(env, user.id, user.id)) return new Response(null, {status:403, headers});
        const id = Number(url.searchParams.get('id'));
        const store = applicationsStub(env, user.id);
        const task = Number.isSafeInteger(id) && id > 0 && await store.readTask(id);
        if (!task) return new Response(null, {status:404, headers});
        if (request.method === 'POST' && url.searchParams.get('new') === '1') {
          const state = await getCustomsState(env, user.id);
          if (state?.declarationResultId !== id || state.stage !== 'result') return new Response(null, {status:409, headers});
          await sendDeclarationStart(env, user.id, user.id, {pilot:true});
          return new Response(null, {status:204, headers});
        }
        if (request.method !== 'GET') return new Response(null, {status:405, headers});
        const signature = await canCheckSignature(env, user.id).catch(() => false);
        const fts = await canCheckFts(env, user.id).catch(() => false);
        for (const step of task.steps) {
          if (!signature) step.body = step.body.split('\n').filter(line => !/ЭП:|подпис|сертификат/i.test(line)).join('\n');
          if (!fts && /ФТС/.test(step.title)) step.body = step.title;
        }
        return Response.json({...task, now:Date.now()}, {headers});
      }
      if (url.pathname === '/api/website/fts') return handleWebsiteFts(request, env);
      const websiteCalculator = url.pathname.match(/^\/api\/website\/util\/(options|manual|document|declaration)$/);
      if (websiteCalculator) return handleWebsiteCalculator(request, websiteCalculator[1]);
      if (url.pathname === '/api/applications') return handleApplicationsApi(request, env);
      if (url.pathname === '/api/profile') return handleMiniAppProfile(request, env);
      if (url.pathname === '/api/actions') return handleMiniAppAction(request, env);
      const calculationSend = url.pathname.match(/^\/api\/calculations\/([^/]+)\/send$/);
      if (calculationSend) return handleMiniAppCalculationSend(request, env, decodeURIComponent(calculationSend[1]));
      if (request.method === 'GET' && url.pathname === '/api/rates/eur') {
        return new Response(JSON.stringify({ ok: true, rate: await euroRate(env) }), { headers: apiHeaders(env) });
      }
      if (request.method === 'GET' && url.pathname.startsWith('/setup/')) return setupBot(request, env);
      if (request.method === 'GET' && url.pathname === '/') {
        return Response.json({ ok: true, service: 'grani-telegram-bot', version: 'contract-scan-v64-pdf-queue-v1' });
      }
      if (request.method !== 'POST' || url.pathname !== '/webhook') return new Response('Not found', { status: 404 });
      if (!env.WEBHOOK_SECRET || request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('Forbidden', { status: 403 });
      }
      const update = await request.json();
      const actor = update.message?.from || update.callback_query?.from;
      const action = update.callback_query?.data;
      const adminStage = action === 'analytics:errors' ? 'журнал ошибок'
        : action?.startsWith('analytics:user:') ? 'открытие карточки пользователя'
        : action?.startsWith('analytics:') || /^\/admin(?:@\w+)?(?:\s|$)/i.test(update.message?.text || '') ? 'открытие админки' : null;
      const section = adminStage ? 'admin' : update.message?.document ? 'document' : action?.startsWith('fts:') ? 'fts' : 'update';
      const stage = adminStage || (section === 'fts' ? 'запуск проверки' : 'обработка обновления');
      ctx.waitUntil(monitorBotOperation(env, { section, userId: actor?.id, stage },
        () => handleUpdate(env, update)).catch(async error => {
        console.error('Update handling failed',error);
        const message=update.message || update.callback_query?.message;
        if(message?.chat?.type==='private') {
          await telegram(env,'sendMessage',{chat_id:message.chat.id,
            text:'Не удалось выполнить действие. Попробуйте ещё раз или напишите в поддержку, приложив скриншот ошибки.',
            reply_markup:supportErrorKeyboard({inline_keyboard:[[{text:'🏠 Главное меню',callback_data:'menu'}]]})
          }).catch(failure=>console.error('Error notice failed',failure.message));
        }
      }));
      return new Response('OK');
    } catch (error) {
      console.error(error);
      return new Response('Internal error', { status: 500 });
    }
  }
};
