import { box,button,field,form,make,minute,panel,stateText,stats,table } from './ui.js';
import { get,qs,write } from './http-client.js';

import { conversation } from './transcript.js';

function handoffHistory(rows) {
  if (!rows.length) return null;
  return make('div',{},rows.map(row => make('p',{},'第 '+row.seq+' 次：'+row.fromLaneName+' → '+row.toLaneName
    +' · '+minute(row.minute)+(row.acceptedBy ? ' · 已由 '+row.acceptedBy+' 于 '+minute(row.acceptedMinute)+' 接下' : ' · 等待接下'))));
}
function current(view,commit,refresh) {
  const item=view.active;
  if (!item) return panel(make('h2',{},'当前接待'),stateText('本坐席暂未接待。'));
  const base={ id:item.id,seat:view.seat,revision:view.revision };
  const clock=() => box('minute',view.minute,{ type:'number',min:view.minute,max:1440,step:1,required:true });
  const response=form(button('记录人工答复','submit'),[
    field('人工回复',box('summary','',{ required:true,maxlength:160 })),
    field('答复分钟',clock()),
  ],data => commit({ ...base,action:'reply',minute:Number(data.minute),summary:data.summary }));
  const finish=form(button('确认办结','submit'),[
    field('办理结果',box('summary','',{ required:true,maxlength:160 })),
    field('办结分钟',clock()),
  ],data => commit({ ...base,action:'resolve',minute:Number(data.minute),summary:data.summary }));
  const handoffArea=make('div');
  const openHandoff=button('跨队列改派');
  openHandoff.addEventListener('click',async () => {
    openHandoff.disabled=true;
    try {
      const mod=await import('./handoff-panel.js');
      if (refresh.signal.aborted) return;
      await mod.handoffPanel(handoffArea,{
        id:item.id, seat:view.seat, revision:view.revision, clockMinute:view.minute,
        onDone:refresh.update, signal:refresh.signal,
      });
    } catch (error) {
      if (!refresh.signal.aborted) handoffArea.replaceChildren(stateText(error.message,true));
    } finally { openHandoff.disabled=false; }
  });
  return panel(make('h2',{},'正在接待 '+item.id),make('p',{},item.category+' · '+item.reason),
    stats([['首次办理',minute(item.claimed)],['排队时间',item.waited+' 分钟']]),
    handoffHistory(item.handoffs),conversation(item.messages),
    make('div',{ class:'fields' },response,finish),
    make('div',{ class:'actions' },openHandoff),handoffArea);
}
function sentPanel(view,commit) {
  if (!view.sent.length) return null;
  const rows=view.sent.map(row => [row.id,row.category,row.target,minute(row.queued),row.waited+' 分钟',
    row.notes.length ? row.notes.map(note => note.body).join('；') : '暂无说明']);
  const forms=view.sent.map(row => {
    const note=form(button('补充改派说明 '+row.id,'submit'),[
      field('处理说明',box('summary','',{ required:true,maxlength:160 })),
      field('说明分钟',box('minute',view.minute,{ type:'number',min:view.minute,max:1440,step:1,required:true })),
    ],data => commit({ id:row.id,seat:view.seat,revision:view.revision,action:'handoffNote',
      minute:Number(data.minute),summary:data.summary }));
    return make('div',{},make('h3',{},row.id+' · 等待'+row.target+'接下'),note);
  });
  return panel(make('h2',{},'已改派等候（由本坐席负责说明）'),
    table('改派等候',['服务号','类别','目标队列','改派时点','已等待','处理说明'],rows),...forms);
}
function waiting(view,commit) {
  const pick=button('领取队首');
  pick.disabled=Boolean(view.active || !view.next);
  pick.addEventListener('click',async () => {
    if (pick.disabled) return;
    pick.disabled=true;
    try { await commit({ id:view.next,action:'claim',revision:view.revision,minute:view.minute,seat:view.seat }); }
    finally { pick.disabled=false; }
  });
  const rows=view.waiting.map(row => [row.id,row.category,row.priority ? '优先':'普通',
    row.transferred ? '改派' : '常规', minute(row.queued),row.waited+' 分钟']);
  return panel(make('h2',{},'等待接待'),
    rows.length ? table('待接待队列',['服务号','类别','顺序','来源','入队','已等待'],rows) : stateText('没有待接咨询。'),pick);
}
export async function show(main,seat,signal) {
  const feedback=make('div',{ 'aria-live':'polite' });
  const content=make('div');
  const refresh=button('更新坐席');
  main.replaceChildren(content,feedback,refresh);
  async function update() {
    const view=await get('seat?'+qs({ id:seat }),signal);
    if (signal.aborted) return;
    content.dataset.seatRevision=view.revision;
    content.replaceChildren(make('h1',{},view.name),make('p',{},'演练时钟 '+minute(view.minute)),
      current(view,commit,{ update,signal }),sentPanel(view,commit),waiting(view,commit));
  }
  let busy=false;
  async function commit(body) {
    if (busy) return;
    busy=true;
    try {
      const result=await write(body);
      if (signal.aborted) return;
      feedback.replaceChildren(stateText('第 '+result.revision+' 版已确认 · '+result.id));
      await update();
    } catch (error) {
      if (!signal.aborted) feedback.replaceChildren(stateText(error.message,true));
    } finally { busy=false; }
  }
  refresh.addEventListener('click',async () => {
    refresh.disabled=true;
    try { await update(); }
    catch (error) { if (!signal.aborted) feedback.replaceChildren(stateText(error.message,true)); }
    finally { refresh.disabled=false; }
  });
  await update();
}
