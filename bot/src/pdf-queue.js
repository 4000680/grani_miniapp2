// Dedicated ApplicationsStore instances; no user, FTS or contract state is shared.
const PREFIX = 'pdf-job:';
const KEEP_MS = 24 * 60 * 60 * 1000;
const WATCHDOG_MS = 120000;
export function pdfQueueName(chatId) {
  return 'pdf-queue:v1:' + (Math.abs(Number(chatId)) % 2);
}
export async function enqueuePdf(storage, job, now = Date.now(), announce) {
  const key = await storage.transaction(async tx => {
    const seen = 'pdf-seen:' + job.id;
    if ((await tx.get(seen)) > now) return null;
    const seq = (await tx.get('pdf-sequence') || 0) + 1;
    const key = PREFIX + String(seq).padStart(16,'0');
    const head = (await tx.list({prefix:PREFIX,limit:1})).size;
    await tx.put('pdf-queue-shard',true);
    await tx.put('pdf-sequence',seq);
    await tx.put(seen,now+KEEP_MS);
    await tx.put(key,{...job,state:'queued',notBefore:announce ? now+5000 : now});
    if (!head) await tx.setAlarm(announce ? now+5000 : now+1);
    return key;
  });
  if (!key) return false;
  if (announce) {
    let statusId;
    try { statusId=await announce(); } catch { /* Telegram may be temporarily unavailable. */ }
    await storage.transaction(async tx=>{
      const entry=await tx.get(key);
      if (entry?.state==='queued') {
        await tx.put(key,{...entry,statusId,notBefore:Date.now()});
        const head=[...(await tx.list({prefix:PREFIX,limit:1})).keys()][0];
        if(head===key) await tx.setAlarm(Date.now()+1);
      }
    });
  }
  return true;
}
export async function runPdfQueue(storage, handlers, now = Date.now()) {
  const claimed=await storage.transaction(async tx=>{
    const head=[...(await tx.list({prefix:PREFIX,limit:1})).entries()][0];
    if(!head){
      // Keep only small deduplication markers; no documents or task payloads.
      for(const [key,expires] of await tx.list({prefix:'pdf-seen:'})) if(expires<=now) await tx.delete(key);
      await tx.deleteAlarm();
      return null;
    }
    const [key,job]=head;
    if(job.notBefore>now){await tx.setAlarm(job.notBefore);return null;}
    await tx.setAlarm(now+WATCHDOG_MS);
    if(job.state==='running') return {key,job,recover:true};
    await tx.put(key,{...job,state:'running'});
    return {key,job,recover:false};
  });
  if(!claimed)return;
  const {key,job,recover}=claimed;
  const progress=async patch=>storage.transaction(async tx=>{
    const current=await tx.get(key);
    if(current?.state==='running')await tx.put(key,{...current,...patch});
  });
  try{
    if(recover)await handlers.interrupted(job);
    else await handlers.process(job,progress);
  }catch{
    // Never replay an operation whose result may already have been delivered.
    // A failed notification must not stop the rest of the queue.
    if(!recover) await handlers.interrupted(await storage.get(key)||job).catch(()=>{});
  }finally{
    await storage.transaction(async tx=>{
      await tx.delete(key);
      await tx.setAlarm(Date.now()+1);
    });
  }
}

// Only retry read-only network operations, never result delivery or paid actions.
export async function retryPdfRead(read, pause = ms => new Promise(resolve=>setTimeout(resolve,ms))) {
  try { return await read(); } catch(error) {
    const code=Number(error?.telegramCode);
    const seconds=Number(error?.telegramParameters?.retry_after || 0);
    if(!(error instanceof TypeError || error?.code==='DOCUMENT_TIMEOUT' || code>=500 || (code===429 && seconds<=2))) throw error;
    await pause(Math.max(300, seconds*1000));
    return read();
  }
}
