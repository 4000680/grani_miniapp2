import test from 'node:test';
import assert from 'node:assert/strict';
import {enqueuePdf, runPdfQueue, pdfQueueName} from '../src/pdf-queue.js';

class Storage {
  data = new Map();
  alarm = null;
  chain = Promise.resolve();
  transaction(fn) {
    const task = this.chain.then(() => fn(this));
    this.chain = task.catch(() => {});
    return task;
  }
  async get(k) { return this.data.get(k); }
  async put(k,v) { this.data.set(k,structuredClone(v)); }
  async delete(k) { this.data.delete(k); }
  async list({prefix,limit=Infinity}) { return new Map([...this.data].filter(([k])=>k.startsWith(prefix)).sort(([a],[b])=>a.localeCompare(b)).slice(0,limit)); }
  async setAlarm(t) { this.alarm=t; }
  async deleteAlarm() { this.alarm=null; }
}
const job=i=>({id:'private:10:'+i,kind:'private',message:{chat:{id:10},message_id:i}});
test('mass upload is durable, FIFO and duplicate webhook does not start another calculation', async()=>{
  const storage=new Storage();
  await Promise.all(Array.from({length:20},(_,i)=>enqueuePdf(storage,job(i),100)));
  assert.equal(await enqueuePdf(storage,job(5),100),false);
  const processed=[];
  for(let i=0;i<20;i++) await runPdfQueue(storage,{process:async j=>processed.push(j.message.message_id),interrupted:async()=>assert.fail()},1000+i);
  assert.deepEqual(processed,Array.from({length:20},(_,i)=>i));
  assert.equal(await enqueuePdf(storage,job(5),2000),false);
  assert.equal((await storage.list({prefix:'pdf-job:'})).size,0);
});
test('interrupted job is not replayed after a crash; the next file still runs',async()=>{
  const storage=new Storage();
  await enqueuePdf(storage,job(1),100);
  await enqueuePdf(storage,job(2),100);
  const first=[...(await storage.list({prefix:'pdf-job:'})).entries()][0];
  await storage.put(first[0],{...first[1],state:'running',statusId:77,phase:'reading'});
  const failed=[],done=[];
  const handlers={process:async j=>done.push(j.message.message_id),interrupted:async j=>failed.push([j.message.message_id,j.statusId])};
  await runPdfQueue(storage,handlers,200);
  await runPdfQueue(storage,handlers,201);
  assert.deepEqual(failed,[[1,77]]);
  assert.deepEqual(done,[2]);
});
test('same chat uses one shard and processing failures release queue',async()=>{
  const storage=new Storage();
  assert.equal(pdfQueueName(10),pdfQueueName('10'));
  assert.notEqual(pdfQueueName(10),pdfQueueName(11));
  await enqueuePdf(storage,job(1),100);
  await enqueuePdf(storage,job(2),100);
  const failed=[];
  await runPdfQueue(storage,{process:async(_j,progress)=>{await progress({statusId:19,phase:'reading'});throw Error('failure');},interrupted:async j=>failed.push(j.statusId)},200);
  assert.deepEqual(failed,[19]);
  await runPdfQueue(storage,{process:async j=>assert.equal(j.message.message_id,2),interrupted:async()=>assert.fail()},201);
});

test('a queued read retries transient failure once without replaying other side effects',async()=>{
  const {retryPdfRead}=await import('../src/pdf-queue.js');
  let reads=0;
  assert.equal(await retryPdfRead(async()=>{
    if(++reads===1)throw Object.assign(Error('temporarily unavailable'),{telegramCode:503});
    return 'PDF';
  },async()=>{}),'PDF');
  assert.equal(reads,2);
  let bad=0;
  await assert.rejects(retryPdfRead(async()=>{bad++;throw Object.assign(Error('bad file'),{telegramCode:400});},async()=>{}));
  assert.equal(bad,1);
});
