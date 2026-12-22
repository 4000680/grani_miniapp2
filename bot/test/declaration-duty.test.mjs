import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDeclarationDuty, parseDeclarationDutyInput, declarationPriceRow } from '../src/declaration-flow.js';
import { calculateDeclarationPayment } from '../src/declaration-flow.js';

const vehicle = {category:'N3',year:2024,ageGroup:'new',totalKw:345,maxMass:19000,cargoType:'tractor-international'};
test('5% tariff on the documented tractor code changes both duty and VAT', () => {
  const input = {priceRub:10340794.83,vehicle,paidDutyRub:593334,paidVatRub:1495442,calculationYear:2026,tnVedCode:'8701211011'};
  // Rounded rubles are used by the existing calculation pipeline.
  const result = calculateDeclarationPayment(input);
  assert.equal(result.duty,517040);
  assert.equal(result.vat,2388724);
  assert.equal(result.util[0].dutyDifference,0);
  assert.equal(result.util[0].total,1743782);
});
test('verified tractor tariff codes distinguish new and used; specific and unknown codes are not guessed', () => {
  for (const [code,percent] of [['8701211011',5],['8701211019',10],['8701219019',10],['8701221011',5],['8701241010',10],['8701299012',10]]) {
    assert.equal(resolveDeclarationDuty({tnVedCode:code}).percent,percent);
  }
  assert.throws(()=>resolveDeclarationDuty({tnVedCode:'8701219011'}),/ставк/i);
  assert.throws(()=>resolveDeclarationDuty({tnVedCode:'8704999999'}),/ставк/i);
  assert.equal(resolveDeclarationDuty({tnVedCode:'8704999999',dutyPercent:7.5}).percent,7.5);
  assert.equal(resolveDeclarationDuty({dutyPercent:0}).percent,0);
  assert.equal(resolveDeclarationDuty({}).confirmed,false);
  assert.throws(()=>resolveDeclarationDuty({dutyPercent:-1}));
});
test('input parsing handles grouped code and decimal rate without confusing them', () => {
  assert.deepEqual(parseDeclarationDutyInput('8701 21 101 1'),{tnVedCode:'8701211011'});
  assert.deepEqual(parseDeclarationDutyInput('7,5%'),{dutyPercent:7.5});
  assert.equal(parseDeclarationDutyInput('123456789'),null);
});
test('price register returns the actual source row for both names',()=>{
  assert.equal(declarationPriceRow('VOLVO FH',10340794.83),7802);
  assert.equal(declarationPriceRow('VOLVO FH 4X2',10242090.18),7816);
});

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { parseFlexibleDate } from '../src/document-processing.js';
import { convertCurrencyToRub } from '../src/customs-calculation.js';
const source = readFileSync(new URL('../src/index.js',import.meta.url),'utf8');

test('declaration correction accepts a code and recalculates without a new document', async()=>{
  let state={mode:'declaration',stage:'declaration-duty',vehicle,priceRub:10340794.83,paidDutyRub:593334,paidVatRub:1495442,calculationYear:2026,country:'KZ',declarationResultId:50};
  let result;
  const messages=[];
  const context=vm.createContext({
    getCustomsState:async()=>state,
    setCustomsState:async(_e,_i,x)=>{state=x;},
    parseDeclarationDutyInput,resolveDeclarationDuty,
    finishDeclarationPayment:async(_e,_c,_u,x)=>{result=calculateDeclarationPayment(x);},
    declarationAdjustmentPrompt:()=>({text:'Введите ставку',reply_markup:{}}),
    escapeHtml:String,
    telegram:async(_e,_m,p)=>{messages.push(p);},
  });
  const start=source.indexOf('async function handleDeclarationReply(');
  vm.runInContext(source.slice(start,source.indexOf('async function handleDeclarationCallback(',start)),context);
  const msg={chat:{id:7},from:{id:7},text:'8701211011'};
  assert.equal(await context.handleDeclarationReply({},msg),true);
  assert.equal(result.duty,517040);
  assert.equal(result.util[0].total,1743782);
  result=null;
  await context.handleDeclarationReply({}, {...msg,text:'8704999999'});
  assert.equal(result,null);
  assert.equal(state.pendingTnVedCode,'8704999999');
  assert.match(messages.at(-1).text,/ставка не определена/);
  await context.handleDeclarationReply({}, {...msg,text:'7,5%'});
  assert.equal(result.dutyRate.percent,7.5);
  assert.equal(result.dutyRate.code,'8704999999');
});

test('changing the rate date recalculates both previously entered foreign payments',async()=>{
  const state={mode:'declaration',stage:'declaration-date',vehicle,priceRub:10340794.83,paidDuty:3300372.55,paidVat:8318267.95,country:'KZ',tnVedCode:'8701211011',calculationYear:2026};
  let complete;
  const context=vm.createContext({
    getCustomsState:async()=>state,
    parseFlexibleDate,formatDate:d=>d.toLocaleDateString('ru-RU',{timeZone:'UTC'}),
    DECLARATION_COUNTRIES:{KZ:{currency:'KZT'}},
    cbrCurrencyRate:async(code,date)=>{assert.equal(code,'KZT');assert.equal(date,'21.12.2026');return {unitRate:0.179778};},
    convertCurrencyToRub,finishDeclarationPayment:async(_e,_c,_u,x)=>{complete=x;},
  });
  const start=source.indexOf('async function handleDeclarationReply(');
  vm.runInContext(source.slice(start,source.indexOf('async function handleDeclarationCallback(',start)),context);
  await context.handleDeclarationReply({}, {chat:{id:7},from:{id:7},text:'21.12.2026'});
  assert.equal(complete.paidDutyRub,593334);
  assert.equal(complete.paidVatRub,1495442);
  assert.equal(calculateDeclarationPayment(complete).util[0].total,1743782);
});
