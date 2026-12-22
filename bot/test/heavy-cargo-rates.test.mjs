import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { cargoTypeCandidates, detectCargoType, selectUtilRate } from '../../shared/util-rate-selector.js';
import { calculateDeclarationPayment, internationalDeclarationPayment, internationalDeclarationAlternatives, internationalTractorBasis } from '../src/declaration-flow.js';

test('current N3 rates apply above 20 tonnes, including above 50 tonnes, for every rate year', () => {
  const expected = [[28.67,60.4],[31.53,66.44],[34.69,73.09],[38.16,80.39],[41.97,88.43],[46.17,97.28]];
  for (const mass of [20001,31000,50001]) for (const type of ['cargo','tractor','dump-truck','van']) {
    for (const [i, pair] of expected.entries()) for (const [idx,age] of ['new','old'].entries()) {
      const rate = selectUtilRate({category:'N3',vehicleType:type,maxMass:mass,year:2025+i,age});
      assert.equal(rate?.coefficient,pair[idx],`${type} ${mass} ${2025+i} ${age}`);
      assert.equal(rate.amount,Math.round(150000*pair[idx]));
    }
  }
  assert.equal(selectUtilRate({category:'N3',vehicleType:'tractor',maxMass:20000,year:2026,age:'new'}).coefficient,19.83);
});

test('international tractor coefficients and ordinary tractor document detection', () => {
  for (const [maxMass, expected] of [[20000,[5.67,23.13]],[20001,[6.68,13.57]],[31000,[6.68,13.57]],[51000,[6.68,13.57]]]) {
    for (const year of [2025,2026,2027,2028,2029,2030]) for (const [i,age] of ['new','old'].entries()) {
      assert.equal(selectUtilRate({category:'N3',vehicleType:'tractor-international',maxMass,year,age})?.coefficient,expected[i]);
      assert.ok(cargoTypeCandidates({category:'N3',maxMass,year,age}).some(x=>x.id==='tractor-international'));
    }
  }
  assert.equal(detectCargoType('Седельный тягач, Евро-6'), 'tractor');
  assert.equal(detectCargoType('Седельный тягач для международных перевозок'), 'tractor');
});

test('Volvo declaration uses standard rate and an independently calculated special alternative', () => {
  const vehicle={category:'N3',cargoType:'tractor',maxMass:31000,year:2024,ageGroup:'new',totalKw:375};
  const data={priceRub:10340794.83,vehicle,paidDutyRub:591031,paidVatRub:1489635,calculationYear:2026};
  const standard=calculateDeclarationPayment(data).util[0];
  assert.equal(standard.coefficient,31.53);
  assert.equal(standard.amount,4729500);
  assert.equal(standard.total,6816174);
  const special=internationalDeclarationPayment({...data,tnVedCode:'8701211011'}).util[0];
  assert.equal(special.coefficient,6.68);
  assert.equal(special.amount,1002000);
  assert.equal(special.total,1901089);
});

test('N1 mass below 2.5 t uses the first mass bracket', () => {
  for (const maxMass of [2000,2499,2500]) assert.equal(selectUtilRate({category:'N1',maxMass,year:2026,age:'new'}).coefficient,6.13);
  assert.equal(selectUtilRate({category:'N1',maxMass:2501,year:2026,age:'new'}).coefficient,6.6);
});


test('international source is mass dependent and not available to other vehicle types', () => {
  const vehicle = {category:'N3',cargoType:'tractor',maxMass:20000};
  assert.match(internationalTractorBasis(vehicle), /п\. 12, сноска 9/);
  assert.match(internationalTractorBasis({...vehicle,maxMass:31000}), /п\. 17\(1\), сноска 9/);
  assert.match(internationalTractorBasis(vehicle), /Без подтверждения применяется обычная ставка/);
  assert.equal(internationalDeclarationPayment({vehicle:{...vehicle,cargoType:'dump-truck'}}),null);
});

test('declaration button is limited to tractors; callback previews special total without replacing original', async () => {
  const source = await readFile(new URL('../src/index.js',import.meta.url),'utf8');
  const keyboardSource = source.slice(source.indexOf('function declarationResultKeyboard('),source.indexOf('function declarationYearReferenceKeyboard('));
  const resultSource = source.slice(source.indexOf('function declarationResultMessage('),source.indexOf('  if (!state.declarationCardId && !state.declarationPilotResult) return',source.indexOf('function declarationResultMessage('))) + 'return {reply_markup};}';
  const callbackSource = source.slice(source.indexOf('async function handleDeclarationCallback('),source.indexOf("  if (query.data === 'declaration:result:year:2027'",source.indexOf('async function handleDeclarationCallback('))) + '}';
  const vehicle = {category:'N3',cargoType:'tractor',maxMass:31000,year:2024,ageGroup:'new',totalKw:375};
  const state = {mode:'declaration',stage:'result',declarationResultId:42,vehicle,priceRub:10340794.83,paidDutyRub:591031,paidVatRub:1489635,calculationYear:2026};
  const calls = [];
  const context = vm.createContext({internationalTractorBasis,internationalDeclarationAlternatives,formatMoney:String,ageLabel:String,
    getCustomsState: async()=>state, telegram: async(_env,method,data)=>calls.push({method,data}),
    declarationResultText:(s,p)=>`${s.vehicle.cargoType} ${p.util[0].total}`});
  vm.runInContext(keyboardSource+resultSource+callbackSource,context);
  const button = 'declaration:result:international';
  const controls=context.declarationResultMessage(state,{calculationYear:2026}).reply_markup.inline_keyboard.flat();
  assert.ok(controls.some(x=>x.callback_data===button));
  assert.ok(!controls.some(x=>x.callback_data==='declaration:result:date'));
  assert.ok(!context.declarationResultMessage({...state,vehicle:{...vehicle,cargoType:'dump-truck'}},{calculationYear:2026}).reply_markup.inline_keyboard.flat().some(x=>x.callback_data===button));
  await context.handleDeclarationCallback({}, {data:button,message:{message_id:41,chat:{id:123}},from:{id:123}});
  assert.equal(calls.length,0);
  await context.handleDeclarationCallback({}, {data:button,message:{message_id:42,chat:{id:123}},from:{id:123}});
  assert.equal(calls.length,1);
  assert.equal(calls[0].method,'sendMessage');
  assert.match(calls[0].data.text,/tractor-international 1901089/);
  assert.match(calls[0].data.text,/Альтернативная пошлина 10%/);
  assert.match(calls[0].data.text,/2457885/);
  assert.doesNotMatch(calls[0].data.text,/15%/);
  assert.match(calls[0].data.text,/Не заменяет основной расчёт/);
  assert.equal(state.vehicle.cargoType,'tractor');
});

test('special calculation must not silently reuse unsupported 15% fallback', () => {
  const state = {vehicle:{category:'N3',cargoType:'tractor',maxMass:19000,year:2024,ageGroup:'new',totalKw:345},priceRub:10340794.83,paidDutyRub:593334,paidVatRub:1495442,calculationYear:2026};
  assert.equal(internationalDeclarationPayment(state), null);
  const alternatives = internationalDeclarationAlternatives(state);
  assert.deepEqual(alternatives.map(x=>x.payment.dutyRate.percent),[5,10]);
  assert.deepEqual(alternatives.map(x=>x.payment.util[0].total),[1743782,2298275]);
  assert.ok(alternatives.every(x=>x.payment.util[0].coefficient===5.67 && !x.payment.dutyRate.confirmed));
  const verified = internationalDeclarationAlternatives({...state,tnVedCode:'8701219019'});
  assert.equal(verified.length,1);
  assert.equal(verified[0].payment.dutyRate.percent,10);
  assert.equal(verified[0].payment.util[0].total,2298275);
  assert.deepEqual(internationalDeclarationAlternatives({...state,vehicle:{...state.vehicle,year:2018}}),[]);

});

test('quick duty button recalculates with the chosen rate and cannot act on an old message',async()=>{
  const source=await readFile(new URL('../src/index.js',import.meta.url),'utf8');
  const callback=source.slice(source.indexOf('async function handleDeclarationCallback('),source.indexOf("  if (query.data === 'declaration:result:year:2027'"))+'}';
  const state={mode:'declaration',stage:'declaration-duty',declarationAdjustmentPromptId:42,vehicle:{category:'N3',cargoType:'tractor-international',maxMass:19000,year:new Date().getUTCFullYear()-2,ageGroup:'new',totalKw:345},priceRub:10340794.83,paidDutyRub:593334,paidVatRub:1495442,calculationYear:2026};
  const results=[];
  const context=vm.createContext({getCustomsState:async()=>state,internationalTractorBasis,
    finishDeclarationPayment:async(_e,_c,_u,complete)=>results.push(calculateDeclarationPayment(complete))});
  vm.runInContext(callback,context);
  const query={data:'declaration:adjust:rate:5',message:{message_id:41,chat:{id:123}},from:{id:123}};
  await context.handleDeclarationCallback({},query);
  assert.equal(results.length,0);
  query.message.message_id=42;
  await context.handleDeclarationCallback({},query);
  assert.equal(results.length,1);
  assert.equal(results[0].duty,517040);
  assert.equal(results[0].util[0].total,1743782);
});
