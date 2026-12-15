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
 assert.match(html,/web_app.*task\?id=42.*declaration:fts:confirm/);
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
