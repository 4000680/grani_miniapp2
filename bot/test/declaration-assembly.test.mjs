import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {calculateDeclarationPayment, DECLARATION_COUNTRIES} from '../src/declaration-flow.js';
import {parseCurrencyAmount,convertCurrencyToRub} from '../src/customs-calculation.js';
import {declarationCardPayload,editDeclarationCard} from '../src/declaration-card.js';

const source=fs.readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
const vehicle={brand:'ACME',model:'AX12',category:'M1',year:2026,ccm:1998,totalKw:126,maxMass:2150,hybridType:'combustion'};
function harness(initial={}, env={}, { failResult = false } = {}) {
  let state={mode:'declaration',stage:'country',vehicle,priceRub:2000000,ftsName:'ACME AX12',...initial};
  const messages=[],saved=[],rates=[];
  const context=vm.createContext({
    DECLARATION_COUNTRIES,calculateDeclarationPayment,parseCurrencyAmount,convertCurrencyToRub,
    declarationCardPayload,editDeclarationCard,releaseTemporaryMessage:async()=>{},
    getCustomsState:async()=>state,
    setCustomsState:async(_env,_id,next)=>{state=next;},
    telegram:async(_env,method,payload)=>{
      if (failResult && method === 'sendMessage' && payload.text.includes('<blockquote expandable>')) throw new Error('Temporary outage');
      messages.push({method,...payload});return {message_id:messages.length};
    },
    discardWorkingCard:async(_env,message)=>messages.push({method:'discardWorkingCard',message_id:message.message_id}),
    deleteBotMessage:async(_env,_chatId,id)=>messages.push({method:'deleteMessage',message_id:id}),
    trackTemporaryMessage:async()=>{},saveApplication:async(...args)=>saved.push(args),
    applicationFromVehicle:()=>({}),escapeHtml:String,formatMoney:String,
    formatCurrencyAmount:(value,code)=>`${value} ${code}`,formatPower:String,ageLabel:()=> 'до 3 лет',
    formatCbrRate:rate=>`Курс ${rate.code}`,
    cbrCurrencyRate:async code=>{rates.push(code);return {code,unitRate:2,nominal:1,value:2};}
  });
  vm.runInContext(source.slice(source.indexOf('function declarationKeyboard('),source.indexOf('async function sendCalculationStart(')),context);
  const callback=(data,message_id=1)=>context.handleDeclarationCallback(env, {data,from:{id:123},message:{chat:{id:123},message_id}});
  const reply=(text,message_id)=>context.handleDeclarationReply(env, {text,message_id,from:{id:123},chat:{id:123}});
  return {state:()=>state,messages,saved,rates,callback,reply};
}
test('rich pilot updates the same message through payments and keeps the final calculation there', async () => {
  const h=harness({declarationCardId:51,declarationRichCard:true}, {ADMIN_ID:'123'});
  await h.callback('declaration:country:KZ',51);
  await h.reply('не число',60);
  await h.reply('0',61);
  await h.reply('0',62);
  const edits = h.messages.filter(message=>message.method==='editMessageText');
  assert.equal(edits.length,5);
  assert.ok(edits.every(message=>message.message_id===51 && !message.text));
  assert.ok(edits.every(message=>message.reply_markup.inline_keyboard.length===0));
  assert.match(edits[0].rich_message.html, /<tg-button-row>.*data="declaration:assembly:KZ"/);
  assert.match(edits[3].rich_message.html,/Рассчитываю итог/);
  assert.match(edits[3].rich_message.html,/Стоимость по перечню найдена<br>✓ Пошлина принята<br>✓ НДС принят/);
  assert.match(edits[4].rich_message.html,/<tg-button type="copy_text"/);
  const finalHtml = edits[4].rich_message.html;
  assert.match(finalHtml, /Автомобиль:.+<blockquote expandable><p><b>Подробности .+?<\/b><br>.+Российские платежи.+Доплата НДС.+Итого к оплате.+?<\/p><\/blockquote><tg-button-row>/s);
  const quote = finalHtml.split('<blockquote expandable>')[1].split('</blockquote>')[0];
  assert.equal((quote.match(/<p>/g) || []).length, 1);
  assert.doesNotMatch(quote, /<tg-button/);
  assert.deepEqual(h.messages.filter(message=>message.method==='deleteMessage').map(message=>message.message_id),[61,62]);
  assert.equal(h.messages.filter(message=>message.method==='sendMessage').length,0);
  assert.equal(h.state().declarationResultId,51);
  assert.equal(h.saved.length,1);
});

test('declaration card uses one accent and folds navigation', () => {
  const { rich_message } = declarationCardPayload({
    text: 'Сверка с ФТС',
    reply_markup: { inline_keyboard: [[
      { text: 'Сверить с ФТС', callback_data: 'fts:check:fixture' },
      { text: 'Подтверждаю', callback_data: 'declaration:fts:confirm' },
      { text: '← Назад', callback_data: 'declaration:back:start' }
    ]] }
  });
  assert.match(rich_message.html, /data="fts:check:fixture" style="primary"/);
  assert.doesNotMatch(rich_message.html, /style="success"/);
  assert.match(rich_message.html, /declaration:fts:confirm.*<details><summary>Ещё<\/summary>/);
  assert.match(rich_message.html, /data="declaration:back:start" style="link"/);
});
test('declaration pilot reuses the work card, sends a forwardable result, then deletes the source', async () => {
  const h=harness({declarationCardId:51,declarationSourceId:59}, {ADMIN_ID:'123'});
  await h.callback('declaration:country:KZ');
  assert.equal(h.messages.length,0,'buttons from an old card must do nothing');
  await h.callback('declaration:country:KZ',51);
  await h.reply('0');
  assert.ok(h.messages.every(message=>message.method==='editMessageText'&&message.message_id===51));
  await h.reply('0');
  const result=h.messages.find(message=>message.method==='sendMessage');
  assert.match(result.text,/<blockquote expandable>[\s\S]+Доплата НДС/);
  assert.match(buttons(result).find(button=>button.copy_text).copy_text.text,/Итого к оплате/);
  assert.equal(result.protect_content,undefined);
  assert.deepEqual(h.messages.slice(-2).map(message=>message.message_id),[51,59]);
  assert.equal(h.state().stage,'result');
  assert.equal(h.state().declarationSourceId,null);
  assert.equal(h.saved.length,1);
});

test('failed result delivery keeps both the pilot card and the original file', async () => {
  const h=harness({stage:'paid-vat',country:'BY',paidDuty:0,paidDutyRub:0,declarationCardId:51,declarationSourceId:59},
    {ADMIN_ID:'123'}, {failResult:true});
  await h.reply('0');
  assert.equal(h.state().stage,'paid-vat');
  assert.equal(h.saved.length,0);
  assert.equal(h.messages.length,1);
  assert.equal(h.messages[0].method,'editMessageText');
  assert.match(h.messages[0].text,/Temporary outage/);
});
function buttons(message){return message.reply_markup.inline_keyboard.flat();}

test('assembly buttons are country-specific and keep navigation at payment prompts',async()=>{
  for(const [country,label] of [['KZ','Казахская сборка'],['BY','Белорусская сборка'],['KG',null],['AM',null]]) {
    const h=harness();await h.callback(`declaration:country:${country}`);
    assert.equal(h.state().stage,'paid-duty');
    const keys=buttons(h.messages.at(-1));
    assert.equal(keys.some(button=>button.text===label),Boolean(label));
    assert.equal(keys.filter(button=>button.callback_data.startsWith('declaration:assembly:')).length,label?1:0);
    assert.ok(keys.some(button=>button.text==='← Назад'));
    assert.ok(keys.some(button=>button.callback_data==='calc:menu'));
  }
});

test('both assembly choices zero both payments, skip CBR and save the complete original formula',async()=>{
  for(const country of ['KZ','BY']) {
    const h=harness({stage:'paid-duty',country,paidDuty:900,paidVat:800,paidDutyRub:1800,paidVatRub:1600,currencyRate:{code:'OLD',unitRate:2}});
    await h.callback(`declaration:assembly:${country}`);
    const state=h.state();assert.equal(state.stage,'result');
    assert.equal(state.localAssembly,country);
    for(const field of ['paidDuty','paidVat','paidDutyRub','paidVatRub'])assert.equal(state[field],0);
    assert.equal(state.currencyRate,null);assert.deepEqual(h.rates,[]);
    const expected=calculateDeclarationPayment({...state,calculationYear:2026});
    for(const item of expected.util) {
      assert.equal(item.dutyDifference,expected.duty);
      assert.equal(item.vatDifference,expected.vat);
      assert.equal(item.total,expected.duty+expected.vat+expected.excise+item.amount);
      assert.ok(h.messages.at(-1).text.includes(`Итого к оплате: ${item.total}`));
    }
    assert.match(h.messages.at(-1).text,/по выбору пользователя/);
    assert.doesNotMatch(h.messages.at(-1).text,/Курс/);
    assert.equal(h.saved.length,1);
    assert.equal(h.saved[0][3],h.messages.at(-1).text);
    assert.ok(buttons(h.messages.at(-1)).some(button=>button.callback_data==='declaration:back:paid-vat'));
    assert.ok(buttons(h.messages.at(-1)).some(button=>button.callback_data==='declaration:result:year:2027'));
    await h.callback(`declaration:assembly:${country}`);
    assert.equal(h.saved.length,1,'repeated completed click is ignored');
  }
});

test('zero input works for both payments without changing price parsing',async()=>{
  for(const zero of ['0','0,00','0.000']) {
    const h=harness({stage:'paid-duty',country:'KZ'});
    await h.reply(zero);assert.equal(h.state().stage,'paid-vat');
    assert.ok(buttons(h.messages.at(-1)).some(button=>button.text==='Казахская сборка'));
    await h.reply(zero);assert.equal(h.state().stage,'result');
    assert.equal(h.state().paidDutyRub,0);assert.equal(h.state().paidVatRub,0);
    assert.deepEqual(h.rates,[]);assert.equal(h.saved.length,1);
  }
  assert.equal(parseCurrencyAmount('0'),null,'vehicle price parser must still reject zero');
});

test('invalid and negative inputs stay at the payment prompt with assembly and navigation',async()=>{
  for(const input of ['', '-1','-0','нет','NaN']) {
    const h=harness({stage:'paid-duty',country:'BY'});await h.reply(input);
    assert.equal(h.state().stage,'paid-duty');assert.equal(h.saved.length,0);
    assert.ok(buttons(h.messages.at(-1)).some(button=>button.text==='Белорусская сборка'));
  }
});

test('stale or mismatched assembly callbacks cannot change other countries or flows',async()=>{
  for(const state of [
    {country:'KG',stage:'paid-duty'},{country:'AM',stage:'paid-vat'},
    {country:'BY',stage:'paid-duty'},{country:'KZ',stage:'country'},
    {country:'KZ',stage:'result'},{country:'KZ',stage:'paid-duty',mode:'util'}
  ]) {
    const h=harness(state),before=h.state();await h.callback('declaration:assembly:KZ');
    assert.equal(h.state(),before);assert.equal(h.saved.length,0);assert.equal(h.messages.length,0);
  }
});

test('back, manual correction and country changes do not keep a stale assembly or exchange rate',async()=>{
  const h=harness({stage:'paid-duty',country:'KZ'});
  await h.callback('declaration:assembly:KZ');
  await h.callback('declaration:back:paid-vat');assert.equal(h.state().stage,'paid-vat');
  await h.reply('100');assert.equal(h.state().localAssembly,null);
  assert.equal(h.state().paidVatRub,200);assert.deepEqual(h.rates,['KZT']);
  await h.callback('declaration:back:paid-vat');
  await h.callback('declaration:back:country');assert.equal(h.state().stage,'country');
  await h.callback('declaration:assembly:KZ');assert.equal(h.state().stage,'country');
  await h.callback('declaration:country:BY');assert.equal(h.state().currencyRate,null);
  assert.equal(h.state().paidVatRub,null);assert.equal(h.state().localAssembly,null);
  await h.reply('100');await h.reply('200');
  assert.equal(h.state().paidDutyRub,200);assert.equal(h.state().paidVatRub,400);
  assert.deepEqual(h.rates,['KZT','BYN']);
});

test('assembly remains selectable at the VAT step and resets an earlier positive duty',async()=>{
  const h=harness({stage:'paid-duty',country:'BY'});
  await h.reply('100');assert.equal(h.state().paidDutyRub,200);
  await h.callback('declaration:assembly:BY');
  assert.equal(h.state().stage,'result');assert.equal(h.state().paidDutyRub,0);
  assert.equal(h.state().paidVatRub,0);
});

test('pilot closes first declaration screen, protects results and ignores stale Back',async()=>{
  let state=null, flow={temporaryMessageIds:[10,11]}, seq=11;
  const removed=[], cards=new Map([[10,{text:'Меню'}],[11,{text:'✅ Расчёт утильсбора'}]]);
  const store={getAdminCardPilot:async()=>true,getAdminPilotCard:async id=>cards.get(id)};
  const env={ADMIN_ID:'123',APPLICATIONS:{getByName:()=>store}};
  const noop=async()=>{};
  const ctx=vm.createContext({
    MENU_TEXT:'Меню',START_MENU_TEXT:'Привет',UTIL_START_TEXT:'Утиль',DECLARATION_START_TEXT:'Расчёт',
    declarationCardPayload, applicationsStub:()=>store, isPermanentResultText:t=>t.startsWith('✅'),
    getCustomsState:async()=>state,setCustomsState:async(e,id,next)=>{state=next;},
    resetCustomsFlowForMainMenu:async()=>{state=null;},cleanupCustomsMessages:noop,
    getMessageFlowState:async()=>flow,setMessageFlowState:async(e,id,next)=>{flow=next;},
    clearMessageFlowState:async()=>{flow=null;},personalMenuKeyboard:noop,
    closePassportOcrTest:noop,closeBlueInkPrompt:noop,clearSupportSession:noop,clearOrganizationCatalogState:noop,
    telegram:async(e,method,data)=>{
      if(method==='deleteMessage'){removed.push(data.message_id);return true;}
      cards.set(++seq,data);return {message_id:seq};
    }
  });
  for (const [a,b] of [['function mergeTemporaryMessageIds','function mergeCustomsMessageIds'],
    ['async function sendMenu(','async function editMenu('],['function declarationKeyboard(','async function sendCalculationStart(']]) {
    vm.runInContext(source.slice(source.indexOf(a),source.indexOf(b)),ctx);
  }
  await ctx.sendDeclarationStart(env,123);
  assert.deepEqual(removed,[10]);
  const back=id=>ctx.handleDeclarationCallback(env,{data:'declaration:back:start',from:{id:123},message:{chat:{id:123},message_id:id}});
  await back(55);
  assert.equal(state.declarationCardId,12);
  await back(12);
  assert.deepEqual(removed,[10,12]);
  assert.equal(cards.get(13).text,'Меню');
  assert.equal(state,null);
  state={stage:'result',declarationRichCard:true,declarationResultId:14};
  await ctx.sendMenu(env,123);
  assert.ok(!removed.includes(14));
  const command={chat:{type:'private',id:123},from:{id:123},text:'/menu',message_id:17};
  await assert.rejects(ctx.acceptedPilotCommand(env,command,async()=>{throw Error('offline')}));
  assert.ok(!removed.includes(17));
  await ctx.acceptedPilotCommand(env,command,noop);
  assert.equal(removed.at(-1),17);
});
