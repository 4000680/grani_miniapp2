export const taskPage = String.raw`<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Грани · Ход расчёта</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:660px;padding:0 18px 110px;font:16px/1.45 system-ui;color:var(--tg-theme-text-color,#18191e);background:var(--bg)}
:root{--bg:var(--tg-theme-bg-color,#fff);--panel:var(--tg-theme-secondary-bg-color,#f2f4f7);--muted:var(--tg-theme-hint-color,#696f79);--blue:var(--tg-theme-button-color,#1876df)}
@media(prefers-color-scheme:dark){:root{--bg:var(--tg-theme-bg-color,#09090b);--panel:var(--tg-theme-secondary-bg-color,#1b1b20);--muted:var(--tg-theme-hint-color,#aaa)}body{color:var(--tg-theme-text-color,#fff)}}
header{position:sticky;top:0;background:var(--bg);z-index:2;padding:20px 0 14px;border-bottom:1px solid var(--panel)}
.row,summary{display:flex;align-items:center;gap:10px}time{margin-left:auto;font:300 40px system-ui;font-variant-numeric:tabular-nums}
.logo{background:var(--blue);color:white;border-radius:16px;width:46px;height:46px;text-align:center;font:bold 29px/46px system-ui}
h1{font-size:23px;margin:16px 0 4px}small,select,#status{color:var(--muted);font-size:14px}
select{max-width:100%;border:0;background:var(--bg);padding:10px 0}
details{position:relative;padding:14px 0 14px 40px;animation:enter .35s ease}
details:before{content:'';position:absolute;left:13px;top:0;bottom:0;width:2px;background:var(--panel)}
summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}summary::-webkit-details-marker{display:none}
summary:before{content:'·';position:absolute;left:0;width:28px;line-height:28px;text-align:center;border-radius:50%;background:var(--panel);color:var(--muted)}
.done summary:before{content:'✓';color:#17ae78}.active summary:before{content:'●';color:var(--blue);animation:pulse 1.4s infinite}.error summary:before{content:'!';color:#ee5353}
summary:after{content:'›';color:var(--muted)}[open] summary:after{transform:rotate(90deg)}summary small{margin-left:auto;white-space:nowrap;font-weight:400}
article{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--panel);border-radius:18px;padding:16px;margin-top:12px;animation:enter .25s ease}
button{border:none;border-radius:16px;font:600 15px system-ui;padding:14px;background:var(--panel);color:inherit;cursor:pointer}
footer:not([hidden]){display:grid;grid-template-columns:1fr 1fr;gap:8px}button:first-child{background:var(--blue);color:var(--tg-theme-button-text-color,white)}
#jump{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);border-radius:30px;box-shadow:0 3px 20px #0002}
#note{color:var(--muted)}@keyframes enter{from{opacity:0;transform:translateY(7px)}}@keyframes pulse{50%{opacity:.42}}
@media(prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<script async src="https://telegram.org/js/telegram-web-app.js"></script>
<header><div class="row"><div class="logo">Г</div><b>Грани</b><time>00:00</time></div>
<h1>Расчёт по декларации</h1><div id="status" role="status">Открываю расчёт…</div></header>
<select aria-label="Последние расчёты" hidden></select><main></main><p id="note" role="status"></p>
<footer hidden><button id="copy">Скопировать</button><button id="share">Поделиться</button><button id="pdf">Скачать PDF</button><button id="again">Новый расчёт</button></footer>
<button id="jump" hidden>К текущему ↓</button>
<script>
const $=q=>document.querySelector(q);
let id=new URLSearchParams(location.search).get('id') || location.pathname.match(/^\/task\/(\d+)\/?$/)?.[1];
const launchData=new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');
let tg=window.Telegram?.WebApp;
tg?.ready();tg?.expand();
const endpoint=()=>'/api/task?id='+encodeURIComponent(id), headers={'X-Telegram-Init-Data':launchData||tg?.initData||''};
const note=$('#note'), main=$('main'), jump=$('#jump');
let retries=0,steps=[],offset=0,output='',timer;
function clock(){
 let ms=0;
 steps.forEach((s,i)=>{if(s.mode==='active')ms+=Math.max(0,(steps[i+1]?.at??Date.now()+offset)-s.at)});
 const n=Math.floor(ms/1000);
 $('time').textContent=[Math.floor(n/60),n%60].map(v=>String(v).padStart(2,'0')).join(':');
}
function visibility(){jump.hidden=!main.lastElementChild||main.lastElementChild.getBoundingClientRect().top<innerHeight-60}
window.onscroll=visibility;
jump.onclick=()=>main.lastElementChild.scrollIntoView({behavior:'smooth',block:'center'});
function draw(data){
 offset=data.now-Date.now();
 const changed=JSON.stringify(steps)!==JSON.stringify(data.steps);
 steps=data.steps;
 const last=steps.at(-1);
 $('h1').textContent=last.documentTask?'Расчёт утильсбора':'Расчёт по декларации';
 $('#again').hidden=!!last.documentTask;
 $('#status').textContent=({active:'В работе',wait:'Ожидаю действия в чате',done:'Готово',error:'Требуется внимание'})[last.mode]+' · '+last.title;
 const select=$('select');
 if(select.length!==data.history.length){
 select.replaceChildren(...data.history.map(t=>new Option(new Date(t.at).toLocaleTimeString('ru-RU')+' · '+t.title,t.id,false,String(t.id)===id)));
 select.hidden=select.length<2;select.onchange=()=>{id=select.value;steps=[];retries=0;main.replaceChildren();$('footer').hidden=true;load()};
 }
 if(!changed)return;
 const opened=new Set([...main.querySelectorAll('[open]')].map(d=>d.dataset.at));
 main.replaceChildren();
 steps.forEach((s,i)=>{
 const next=steps[i+1], d=document.createElement('details'),head=document.createElement('summary'),duration=document.createElement('small'),body=document.createElement('article');
 d.dataset.at=s.at; d.className=next&&s.mode!=='error'?'done':s.mode;
 head.textContent=s.title;
 duration.textContent=next&&s.mode==='active'?((next.at-s.at)/1000).toFixed(1)+' с':new Date(s.at).toLocaleTimeString('ru-RU');
 head.append(duration);body.textContent=s.body;d.append(head,body);d.open=opened.has(String(s.at))||(!next&&s.mode!=='active');main.append(d);
 });
 output=last.body;$('footer').hidden=last.mode!=='done';clock();visibility();
}
async function load(){
 clearTimeout(timer);
 tg=window.Telegram?.WebApp;
 headers['X-Telegram-Init-Data'] ||= tg?.initData||'';
 if(!headers['X-Telegram-Init-Data']){
   $('#status').textContent='Жду данные Telegram. Если окно не откроется, вернитесь к карточке в чате.';
   timer=setTimeout(load,1500);return;
 }
 if(!id){$('#status').textContent='Откройте нужный расчёт из его карточки';return}
 if(document.hidden)return;
 try{
 const requested=id;const r=await fetch(endpoint(),{headers});if(requested!==id)return;
 if(r.status===404 && retries++<2){timer=setTimeout(load,900);return}
 if([403,404].includes(r.status)){main.replaceChildren();$('footer').hidden=true;$('select').hidden=true;$('#status').textContent=r.status===403?'Telegram не подтвердил доступ администратора. Откройте карточку из личного чата.':'Расчёт №'+id+' не найден в последних шести за сутки. Итог остался в чате.';return}
 if(!r.ok)throw Error();
 draw(await r.json());
 if(steps.at(-1).mode==='done')return;
 }catch{$('#status').textContent='Восстанавливаю связь…'}
 timer=setTimeout(load,steps.at(-1)?.mode==='active'?1200:4000);
}
window.addEventListener('load',()=>{tg=window.Telegram?.WebApp;tg?.ready();tg?.expand()});
document.onvisibilitychange=load;setInterval(clock,1000);load();
$('#copy').onclick=async()=>{try{await navigator.clipboard.writeText(output);note.textContent='Расчёт скопирован'}catch{note.textContent='Выделите текст итога для копирования'}};
$('#share').onclick=async()=>{try{if(navigator.share)await navigator.share({text:output});else tg.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent('https://grani-br.ru')+'&text='+encodeURIComponent(output))}catch(e){if(e.name!=='AbortError')note.textContent='Перешлите итог из чата'}};
$('#again').onclick=async e=>{
 e.target.disabled=true;
 try{const r=await fetch(endpoint()+'&new=1',{method:'POST',headers});if(r.ok)tg.close();else note.textContent='Вернитесь в чат и нажмите «Новый расчёт»'}catch{note.textContent='Проверьте соединение'}finally{e.target.disabled=false}
};
$('#pdf').onclick=exportPdf;
function exportPdf(){
 const canvas=document.createElement('canvas'), ctx=canvas.getContext('2d');
 canvas.width=1240;canvas.height=1754;
 const pages=[];
 function start(){ctx.fillStyle='white';ctx.fillRect(0,0,1240,1754);ctx.fillStyle='#174e91';ctx.font='bold 38px sans-serif';ctx.fillText('Грани   /   '+$('h1').textContent,80,105);ctx.fillStyle='#151924';ctx.font='29px sans-serif'}
 function save(){pages.push(atob(canvas.toDataURL('image/jpeg',.94).split(',')[1]))}
 start();let y=185;
 function line(t){if(y>1660){save();start();y=185}ctx.fillText(t,80,y);y+=43}
 for(const text of output.split('\n')){
 let buf='';for(const c of text){if(ctx.measureText(buf+c).width>1070){line(buf);buf=''}buf+=c}line(buf)}
 save();
 let pdf='%PDF-1.4\n',offsets=[0];
 function obj(body){offsets.push(pdf.length);pdf+=(offsets.length-1)+' 0 obj\n'+body+'\nendobj\n'}
 obj('<< /Type /Catalog /Pages 2 0 R >>');
 obj('<< /Type /Pages /Count '+pages.length+' /Kids ['+pages.map((_,i)=>(3+i*3)+' 0 R').join(' ')+'] >>');
 pages.forEach((jpg,i)=>{
 const n=3+i*3,cmd='q 595 0 0 842 0 0 cm /Img Do Q';
 obj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Img '+(n+1)+' 0 R >> >> /Contents '+(n+2)+' 0 R >>');
 obj('<< /Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+jpg.length+' >>\nstream\n'+jpg+'\nendstream');
 obj('<< /Length '+cmd.length+' >>\nstream\n'+cmd+'\nendstream');
 });
 const pos=pdf.length;
 pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+pos+'\n%%EOF';
 const file=new File([Uint8Array.from(pdf,c=>c.charCodeAt(0))],'grani.pdf',{type:'application/pdf'});
 if(navigator.canShare?.({files:[file]})){navigator.share({files:[file]}).catch(()=>{});return}
 const a=document.createElement('a');a.href=URL.createObjectURL(file);a.download=file.name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000)
}
</script></html>`;
