import test from 'node:test';
import assert from 'node:assert/strict';
import {withTask,appendStep,taskStep} from '../src/task-feed.js';
import {declarationCardPayload} from '../src/declaration-card.js';
test('private task details preserve confirmation, ignore other users and survive storage failures',async()=>{
 const entries=[];
 const env={ADMIN_ID:'9',APPLICATIONS:{getByName:()=>({recordTaskStep:async(id,s)=>entries.push([id,s])})}};
 const payload={text:'🧾 <b>Расчёт по декларации</b>\n\nЧитаю данные из PDF…',reply_markup:{inline_keyboard:[[{text:'Да',callback_data:'declaration:fts:confirm'}]]}};
 assert.equal(await withTask(env,8,1,payload),payload);
 const html=declarationCardPayload(await withTask(env,9,42,payload)).rich_message.html;
 assert.match(html,/declaration:fts:confirm.*web_app.*task\/42/);
 assert.equal(entries.length,1);
 assert.equal(entries[0][1].mode,'active');
 env.APPLICATIONS=null;
 assert.equal(await withTask(env,9,1,payload),payload);
});
test('bounded timeline deduplicates edits and renders final payment text',()=>{
 const s=taskStep({text:'✅ Итого',detailsTitle:'Подробности · ставки 2026 года',details:'<b>10 000 ₽</b>'});
 assert.equal(s.mode,'done');assert.match(s.body,/10 000 ₽/);
 assert.equal(appendStep([s],s).length,1);
 assert.equal(appendStep(Array(30).fill({title:'x'}),s).length,30);
});

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { taskPage } from '../src/task-page.js';

test('task routes support Telegram launches with legacy query and trailing slash, verify signed owner', async()=>{
 const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
 const section=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
 const route=vm.runInNewContext(section('function bytesToHex','function apiHeaders')+
   section('function declarationPilotAllowed','async function isCurrentDeclarationDocument')+
   section('function applicationsStub','async function getCustomsState')+
   '(async(request,env)=>{const url=new URL(request.url);'+
   section('if (/^\\/task','if (url.pathname === \'/api/website/fts\')')+'})',
   {URL,URLSearchParams,crypto,Response,TextEncoder,taskPage,canCheckSignature:async()=>false,canCheckFts:async()=>false});
 const env={BOT_TOKEN:'fixture',ADMIN_ID:'9',APPLICATIONS:{getByName:name=>{
   assert.equal(name,'9');
   return {readTask:async id=>id===42?{steps:[{title:'Готово',body:'Итог'}]}:null};
 }}};
 const get=(path,user)=>{
   const data=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:user})});
   const key=createHmac('sha256','WebAppData').update(env.BOT_TOKEN).digest();
   data.set('hash',createHmac('sha256',key).update([...data].map(([k,v])=>k+'='+v).join('\n')).digest('hex'));
   return route(new Request('https://example.org'+path,{headers:{'X-Telegram-Init-Data':data.toString()}}),env);
 };
 for(const path of ['/task?id=42','/task/?id=42','/task/42','/task/42/'])assert.equal(await (await get(path,9)).text(),taskPage);
 assert.equal((await get('/api/task?id=42',8)).status,403);
 assert.equal((await get('/api/task?id=43',9)).status,404);
 assert.equal((await (await get('/api/task/?id=42',9)).json()).steps[0].body,'Итог');
});

test('one accent, inline progress and secondary actions behind disclosures',async()=>{
 const env={ADMIN_ID:9,APPLICATIONS:{getByName:()=>({recordTaskStep:async()=>{}})}};
 const card=await withTask(env,9,42,{text:'Сверьте наименование',progress:['Файл получен'],reply_markup:{inline_keyboard:[
  [{text:'VIN',copy_text:{text:'XYZ'}}],[{text:'Подтверждаю',callback_data:'declaration:fts:confirm'}],
  [{text:'Заполнить договор',callback_data:'contract:start'}],[{text:'Сверить с ФТС',callback_data:'fts:check:1'}]
 ]}});
 const html=declarationCardPayload(card).rich_message.html;
 assert.equal(html.match(/style="primary"/g).length,1);
 assert.match(html,/fts:check:1.*Подтверждаю.*<summary>Ход расчёта<\/summary>.*Файл получен.*web_app.*<summary>Ещё<\/summary>.*VIN.*договор/);
});
