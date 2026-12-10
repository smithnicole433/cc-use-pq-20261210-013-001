import { box,button,field,form,make,stateText } from './ui.js';
import { get,qs,write } from './http-client.js';

export async function handoffPanel(place,{ id,seat,revision,clockMinute,onDone,signal }) {
  const feedback=make('div',{ 'aria-live':'polite' });
  const target=make('select',{ name:'target',required:true });
  const summary=box('summary','',{ maxlength:160,placeholder:'账务席忙时可先留处理说明（可选）' });
  const time=box('minute',clockMinute,{ type:'number',min:clockMinute,max:1440,step:1,required:true });
  const submit=button('提交改派','submit');
  const element=form(submit,[
    field('改派队列',target),
    field('处理说明',summary),
    field('改派分钟',time),
  ],async data => {
    submit.disabled=true;
    try {
      const result=await write({ id,seat,revision,action:'handoff',minute:Number(data.minute),
        target:data.target,summary:data.summary });
      if (signal.aborted) return;
      feedback.replaceChildren(stateText('改派已确认 · 第 '+result.revision+' 版 · '+result.id));
      place.replaceChildren();
      await onDone();
    } catch (error) {
      if (!signal.aborted) feedback.replaceChildren(stateText(error.message,true));
    } finally { submit.disabled=false; }
  });
  place.replaceChildren(make('h3',{},'跨队列改派'),stateText('正在读取改派候选…'),feedback);
  try {
    const options=await get('handoff-options?'+qs({ id:seat }),signal);
    if (signal.aborted) return;
    target.replaceChildren(...options.targets.map(row => {
      const head=row.head ?? '无等候';
      const state=row.seatBusy ? '（对方坐席忙，队首 '+head+'）' : '（空闲，队首 '+head+'）';
      return make('option',{ value:row.lane },row.name+state);
    }));
    const board=make('p',{},options.targets.map(row =>
      row.name+'：'+(row.seatBusy ? '忙' : '空闲')+'，等候 '+row.depth+' 件，队首 '+(row.head ?? '无')+'。'));
    place.replaceChildren(make('h3',{},'跨队列改派'),board,element,feedback);
  } catch (error) {
    if (!signal.aborted) place.replaceChildren(make('h3',{},'跨队列改派'),stateText(error.message,true));
  }
}
