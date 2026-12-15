import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PAYMENT_QR_PAYLOAD,PAYMENT_QR_PNG} from '../src/payment-qr.js';
const source=fs.readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
test('payment QR sends the supplied image with payer instructions and keeps the menu available',async()=>{
 const calls=[];
 const context=vm.createContext({SERVICES:{},FormData,Blob,Uint8Array,atob,PAYMENT_QR_PNG,
 INFO:{payment_qr:{text:'Укажите сумму и ИНН заявителя'}},
 telegram:async(_env,method,data)=>{calls.push({method,data});return {message_id:2}},
 trackTemporaryMessage:async()=>{}});
 vm.runInContext(source.slice(source.indexOf('async function showInfo('),source.indexOf('async function showServices(')),context);
 await context.showInfo({}, {chat:{id:1},message_id:1},'payment_qr');
 assert.equal(calls.length,1);assert.equal(calls[0].method,'sendPhoto');
 const form=calls[0].data;
 const buttons=JSON.parse(form.get('reply_markup')).inline_keyboard.flat();
 assert.deepEqual(buttons.map(x=>x.callback_data),['paymentnav:back','paymentnav:menu']);
 assert.equal(form.get('chat_id'),'1');assert.match(form.get('caption'),/ИНН заявителя/);
 assert.deepEqual(Buffer.from(await form.get('photo').arrayBuffer()),Buffer.from(PAYMENT_QR_PNG,'base64'));
 assert.match(PAYMENT_QR_PAYLOAD,/Purpose=Внесение авансовых платежей/);
 assert.doesNotMatch(PAYMENT_QR_PAYLOAD,/\|(?:Sum|PayerINN)=/);
});
test('payment details come from the Worker binding',()=>{
 const block=source.slice(source.indexOf('  payment_details: {'),source.indexOf('  payment_qr: {'));
 assert.match(block,/env\.FTS_PAYMENT_DETAILS/);
 assert.doesNotMatch(block,/\b\d{9,}\b/);
});

test('requisites export is readable UTF-8 text with full details and safe document navigation',async()=>{
 const text='<b>ИНН заявителя</b>\nРеквизиты из настроек';
 const calls=[];
 const context=vm.createContext({SERVICES:{},FormData,Blob,INFO:{payment_details:{text:env=>env.FTS_PAYMENT_DETAILS}},
 telegram:async(_env,method,data)=>{calls.push({method,data});return {message_id:3}},trackTemporaryMessage:async()=>{}});
 vm.runInContext(source.slice(source.indexOf('async function showInfo('),source.indexOf('async function showServices(')),context);
 await context.showInfo({FTS_PAYMENT_DETAILS:text}, {chat:{id:1},message_id:2},'payment_copy');
 assert.equal(calls[0].method,'sendDocument');
 const file=calls[0].data.get('document');assert.equal(file.name,'rekvizity-fts.txt');
 const content=await file.text();assert.match(content,/ИНН заявителя/);assert.match(content,/Реквизиты из настроек/);
 assert.doesNotMatch(content,/<b>|Основание платежа|Номер документа|Дата документа/);
 assert.deepEqual(JSON.parse(calls[0].data.get('reply_markup')).inline_keyboard.flat().map(x=>x.callback_data),['paymentnav:details','paymentnav:menu']);
});
