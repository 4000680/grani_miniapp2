import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');

test('автомобиль до 3 лет сначала выбирается по шаблону, затем вводятся объём, валюта и стоимость', () => {
  assert.match(source, /Сначала найдём автомобиль в шаблоне СЭП/);
  assert.match(source, /Введите марку, модель и год выпуска автомобиля/);
  assert.doesNotMatch(source, /Найти автомобиль/);
  assert.match(source, /🔄 Начать сначала/);
  assert.match(source, /customsKeyboard\(\[/);
  assert.match(source, /\], 'customs:start'\)/);
  assert.match(source, /stage: 'under3-selected-volume'/);
  assert.match(source, /sendCustomsCurrencyPrompt\(env, message\.chat\.id, userId, 'under3'/);
  assert.match(source, /under3: 'under3-selected-value'/);
  assert.doesNotMatch(source, /Предварительный расчёт по стоимости/);
});

test('итог до 3 лет содержит объяснение ставки, оба утильсбора и дополнительные расходы', () => {
  assert.match(source, /Таможенный платёж по единой ставке/);
  assert.match(source, /Применён минимальный платёж за объём двигателя/);
  assert.match(source, /<b>Льготный утильсбор:/);
  assert.match(source, /<b>Итого с льготным утильсбором:/);
  assert.match(source, /<i>Коммерческий утильсбор:/);
  assert.match(source, /<i>Итого с коммерческим утильсбором:/);
  assert.match(source, /<b>Коммерческий утильсбор:/);
  assert.doesNotMatch(source, /Льготный для личного пользования: <b>не применяется<\/b>/);
  assert.match(source, /услуги таможенного представителя/);
  assert.match(source, /доставка, СВХ, оформление СБКТС и ЭПТС/);
  assert.doesNotMatch(source, /• лаборатория;/);
  assert.match(source, /customs\.selectedBy === 'minimum'/);
  assert.match(source, /const KW_TO_HP = 1\.35962/);
  assert.match(source, /function formatPower\(kw\)/);
  assert.match(source, /\$\{Math\.round\(kilowatts \* KW_TO_HP\)\} л\. с\./);
  assert.match(source, /function combustionPowerLines/);
  assert.match(source, /function formatKw\(kw\)/);
  assert.match(source, /Мощность ДВС:<\/b> \$\{formatKw\(combustionKw\)\}/);
  assert.match(source, /Расчётная мощность:<\/b> \$\{combustionKw\} \+ \$\{electricKw\}/);
  assert.match(source, /function under3CustomsResultKeyboard/);
  assert.match(source, /customs:under3:edit:/);
  assert.match(source, /Исправьте предполагаемую таможенную стоимость автомобиля/);
});

test('чистый электромобиль сразу переводится в электрорасчёт без запроса объёма', () => {
  const candidateFlow = source.slice(
    source.indexOf('async function showCatalogCandidate'),
    source.indexOf('async function showCatalogModification')
  );
  assert.match(candidateFlow, /source\?\.customsMode === 'under3'/);
  assert.match(candidateFlow, /!candidate\.combustionKw && candidate\.electricKw/);
  assert.match(source, /Неправильно выбран раздел для расчёта/);
  assert.match(source, /🪫 Перейти в «Электро\/гибриды»/);
  assert.match(source, /customs:electric:route:/);
  assert.match(source, /showElectricCustomsCurrencyPrompt/);
});

test('для автомобилей старше 3 лет таможенный сбор выбирается по шести диапазонам', () => {
  assert.match(source, /const OVER3_CUSTOMS_FEE_BRACKETS = \[/);
  assert.match(source, /450 тыс\. – 1,2 млн ₽/);
  assert.match(source, /1,2 – 2,7 млн ₽/);
  assert.match(source, /2,7 – 4,2 млн ₽/);
  assert.match(source, /4,2 – 5,5 млн ₽/);
  assert.match(source, /5,5 – 10 млн ₽/);
  assert.match(source, /Свыше 10 млн ₽/);
  assert.match(source, /stage: 'over3-fee'/);
  assert.match(source, /Стоимость на пошлину не влияет/);
  assert.doesNotMatch(source, /sendCustomsCurrencyPrompt\(env, message\.chat\.id, userId, 'over3'/);
});

test('переход к расчёту утильсбора из таможенного расчёта имеет кнопку назад', () => {
  const catalogPrompt = source.slice(
    source.indexOf('async function sendCustomsCatalogPrompt'),
    source.indexOf('async function sendUnder3CatalogPrompt')
  );
  assert.match(catalogPrompt, /reply_markup: customsKeyboard\(\[], back\)/);
  assert.match(catalogPrompt, /: 'customs:over3'/);
  assert.match(catalogPrompt, /Введите марку, полную модель и год выпуска автомобиля/);
});

test('пикап выбирается по шаблону СЭП, а не по ручному вводу массы', () => {
  assert.match(source, /Выбрать пикап/);
  assert.doesNotMatch(source, /Выберите возраст автомобиля:/);
  assert.match(source, /Введите марку, полную модель и год выпуска пикапа, чтобы я смог подобрать его в шаблоне СЭП/);
  assert.match(source, /source\?\.customsMode === 'pickup'/);
  assert.match(source, /Полную массу возьмём из выбранного варианта/);
  assert.match(source, /customs:pickup:vehicle:/);
  assert.match(source, /pickupMass: mass/);
  assert.match(source, /pickupAgeGroup = state\.ageGroup/);
  assert.match(source, /fuel: state\.fuel/);
  assert.doesNotMatch(source, /Укажите полную технически допустимую массу по шильдику/);
});

test('возраст пикапа уточняется только для пограничных годов', () => {
  assert.match(source, /async function sendPickupAgePrompt/);
  assert.match(source, /function pickupAgeResolution/);
  assert.match(source, /if \(ageInYears < 3\) return \{ ageGroup: '0-3' \}/);
  assert.match(source, /if \(ageInYears === 3\) return \{ choices: \[\['0-3'/);
  assert.match(source, /if \(ageInYears === 5\) return \{ choices: \[\['3-5'/);
  assert.match(source, /if \(ageInYears === 7\) return \{ choices: \[\['5-7'/);
  assert.match(source, /Укажите, сколько полных лет автомобилю по дате выпуска на дату таможенного оформления/);
  assert.match(source, /stage: 'pickup-age'/);
  assert.match(source, /stage: 'pickup-fuel'/);
});

test('пикап объясняет запрос объёма и показывает ставку таможенной пошлины', () => {
  assert.match(source, /В шаблоне СЭП объём двигателя не указан/);
  assert.match(source, /function pickupVolumeExplanation/);
  assert.match(source, /function pickupDutyLabel/);
  assert.match(source, /Таможенная пошлина \(ставка/);
  assert.match(source, /Объём двигателя:<\/b> \$\{ccm\} см³/);
  assert.doesNotMatch(source, /Ввозная пошлина: \$\{formatMoney\(result\.duty\)\}/);
});

test('результат пикапа позволяет исправить стоимость и принимает сокращённый ввод', () => {
  assert.match(source, /function pickupCustomsResultKeyboard/);
  assert.match(source, /customs:pickup:edit:/);
  assert.match(source, /Исправьте предполагаемую таможенную стоимость пикапа/);
  assert.match(source, /Можно написать: 8 млн, 8m, 500 тыс\. или 800 000/);
  assert.match(source, /parseCurrencyAmount\(message\.text\)/);
});

test('лошадиные силы выводятся и в итогах документов, и в электрорасчёте', () => {
  assert.match(source, /Мощность ДВС:<\/b> \$\{formatKw/);
  assert.match(source, /30-минутная мощность электромотора:<\/b> \$\{electricDetails\} кВт/);
  assert.match(source, /Суммарная мощность для акциза:<\/b> \$\{exciseFormula\}\$\{formatPower/);
  assert.match(source, /Мощность для утильсбора:<\/b> \$\{formatPower/);
});

test('ошибки и ручные вводы сохраняют навигацию', () => {
  assert.match(source, /async function sendCustomsNotice/);
  assert.match(source, /reply_markup: customsKeyboard\(\[\], state\?\.backCallback \|\| 'customs:start'\)/);
  assert.match(source, /function calculationNavigationKeyboard/);
  assert.match(source, /reply_markup: calculationNavigationKeyboard\(\)/);
  assert.match(source, /catalogWeightQuery: parsed/);
});

test('льготный таможенный расчёт работает из обеих возрастных веток без СЭП', async t => {
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === 'cloudflare:workers'
        ? { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true }
        : next(specifier, context);
    }
  });
  const { default: worker } = await import('../src/index.js').finally(() => hooks.deregister());
  let state = null;
  let flow = null;
  let sequence = 100;
  const calls = [];
  const archived = [];
  const store = {
    async touchProfile() {},
    async getCustomsState() { return state; },
    async setCustomsState(value) { state = value; },
    async clearCustomsState() { state = null; },
    async getMessageFlowState() { return flow; },
    async setMessageFlowState(value) { flow = value; },
    async clearMessageFlowState() { flow = null; },
    async add(application) { archived.push(application); }
  };
  const env = {
    EUR_RATE: '90.2736',
    BOT_TOKEN: 'test',
    WEBHOOK_SECRET: 'secret',
    APPLICATIONS: { getByName: () => store }
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(String(url), /^https:\/\/api\.telegram\.org\/bottest\//);
    const method = String(url).split('/').at(-1);
    const data = JSON.parse(options.body);
    const id = method === 'editMessageText' ? data.message_id : ++sequence;
    calls.push({ method, data, id });
    return Response.json({ ok: true, result: { message_id: id } });
  });
  const chat = { id: 21, type: 'private' };
  const from = { id: chat.id };
  async function update(body) {
    const tasks = [];
    const response = await worker.fetch(new Request('https://test/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'secret' },
      body: JSON.stringify(body)
    }), env, { waitUntil: promise => tasks.push(promise) });
    assert.equal(response.status, 200);
    await Promise.all(tasks);
    assert.ok(!calls.some(call => call.data.text?.startsWith('Не удалось выполнить действие')));
  }
  const callback = (data, messageId = calls.at(-1)?.id || 1) => update({
    callback_query: { id: String(++sequence), from, data, message: { chat, message_id: messageId } }
  });
  const input = text => update({ message: { from, chat, text, message_id: ++sequence } });
  const buttons = call => call.data.reply_markup.inline_keyboard.flat().map(button => button.callback_data);

  await callback('customs:over3:3-5');
  await input('1500');
  await callback('customs:over3:fee:1200-2700');
  const dutyCard = calls.at(-1);
  assert.ok(buttons(dutyCard).includes('customs:over3:personal'));
  await callback('customs:over3:personal', dutyCard.id - 1);
  assert.equal(archived.length, 0);
  await callback('customs:over3:personal', dutyCard.id);
  const oldResult = calls.at(-1);
  assert.equal(oldResult.id, dutyCard.id);
  assert.match(oldResult.data.text, /Льготный утильсбор: 5\s200 ₽/);
  assert.match(oldResult.data.text, /Итого с льготным утильсбором: 248\s939 ₽/);
  assert.ok(buttons(oldResult).some(item => item.startsWith('customs:catalog:')));
  assert.equal(archived[0].amount, 248939);
  await callback('customs:over3:personal', dutyCard.id);
  assert.equal(archived.length, 1);
  await callback('customs:over3:personal:edit', oldResult.id);
  assert.ok(buttons(calls.at(-1)).includes('customs:over3:fee:1200-2700'));
  await callback('customs:over3:3-5');
  await input('3001');
  await callback('customs:over3:fee:1200-2700');
  assert.ok(!buttons(calls.at(-1)).includes('customs:over3:personal'));

  await callback('customs:under3');
  assert.ok(buttons(calls.at(-1)).includes('customs:under3:personal'));
  await callback('customs:under3:personal');
  await input('3001');
  assert.match(calls.at(-1).data.text, /от 1 до 3000/);
  await input('1500');
  assert.ok(buttons(calls.at(-1)).includes('customs:currency:under3-personal:RUB'));
  await callback('customs:currency:under3-personal:RUB');
  await input('1 млн');
  assert.match(calls.at(-1).data.text, /Льготный утильсбор: 3\s400 ₽/);
  assert.equal(archived[1].amount, archived[1].customsDuty + archived[1].customsFee + 3400);
  assert.equal(archived.length, 2);
  const newResult = calls.at(-1);
  await callback('customs:under3:personal:edit:1500:RUB', newResult.id);
  assert.match(calls.at(-1).data.text, /Исправьте предполагаемую таможенную стоимость/);
  assert.ok(buttons(calls.at(-1)).includes('customs:under3:personal:currency:1500'));
  assert.ok(!calls.some(call => call.method === 'deleteMessage' && [oldResult.id, newResult.id].includes(call.data.message_id)));
});
