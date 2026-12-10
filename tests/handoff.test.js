import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../handoff/actions.js';
import { archive,customer,desk,handoffOptions,supervision } from '../handoff/projections.js';
import { ordered } from '../handoff/queue.js';
import { waitMarks } from '../handoff/wait-marks.js';
import { pulse } from '../handoff/review.js';
import { scenario } from './scenario.js';

function activeHandoff(app,id,seat,target,minute,summary) {
  const receipt=app.step('handoff',{ id,seat,target,minute,...(summary ? { summary } : {}) });
  return receipt;
}

test('改派保留原服务号和已问内容，住户视角只换负责队列',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  app.step('claim',{ id,seat:'G1',minute:2 });
  app.step('reply',{ id,seat:'G1',minute:3,summary:'综合席已问到账务争议' });
  activeHandoff(app,id,'G1','payment',4,'住户主张多扣月费');
  const call=app.read().calls[id];
  assert.equal(call.lane,'payment');
  assert.equal(call.phase,'queued');
  assert.equal(call.seat,null);
  assert.equal(call.queued,4);
  assert.equal(call.firstClaimed,2);
  assert.equal(call.firstQueued,1);
  assert.deepEqual(call.messages.map(row => [row.actor,row.body]),
    [['visitor','合成服务问题'],['agent','综合席已问到账务争议']]);
  const view=customer(app.read(),id,app.proof(id));
  assert.equal(view.phase,'queued');
  assert.equal(view.lane,'账务与资料');
  assert.equal(view.position,1);
  assert.match(view.reason,/跨队列改派/);
  assert.equal(desk(app.read(),'G1').active,undefined);
  assert.deepEqual(desk(app.read(),'G1').sent.map(row => row.id),[id]);
  assert.deepEqual(desk(app.read(),'P1').waiting.map(row => [row.id,row.transferred]),[[id,true]]);
});

test('账务席忙时原坐席可留说明，空闲后改派单按入队规则参与排队',() => {
  const app=scenario();
  const blocker=app.start('privacy','ordinary',1);
  const id=app.start('complaint','ordinary',2);
  app.step('claim',{ id:blocker,seat:'P1',minute:3 });
  app.step('claim',{ id,seat:'G1',minute:4 });
  app.step('reply',{ id,seat:'G1',minute:5,summary:'确认是账务争议' });
  const options=handoffOptions(app.read(),'G1');
  assert.deepEqual(options.targets.map(row => [row.lane,row.seatBusy,row.head]),
    [['payment',true,null]]);
  activeHandoff(app,id,'G1','payment',6,'首条处理说明');
  app.step('handoffNote',{ id,seat:'G1',minute:7,summary:'第二条处理说明' });
  const latest=app.read().calls[id].handoffs.at(-1);
  assert.deepEqual(latest.notes.map(row => row.body),['首条处理说明','第二条处理说明']);
  assert.equal(latest.acceptedBy,null);
  app.reject('handoffNote',{ id,seat:'G2',minute:8,summary:'非原坐席' },'seat',403);
  app.reject('handoffNote',{ id,seat:'G1',minute:8 },'words',422);
  // 账务席忙，不能领取
  app.reject('claim',{ id,seat:'P1',minute:8 },'busy',409);
  app.step('reply',{ id:blocker,seat:'P1',minute:9,summary:'占用单答复' });
  app.step('resolve',{ id:blocker,seat:'P1',minute:10,summary:'占用单办结' });
  assert.equal(desk(app.read(),'P1').next,id);
  app.step('claim',{ id,seat:'P1',minute:11 });
  assert.equal(app.read().calls[id].handoffs.at(-1).acceptedBy,'P1');
  assert.equal(app.read().calls[id].handoffs.at(-1).acceptedMinute,11);
  assert.deepEqual(desk(app.read(),'G1').sent,[]);
});

test('账务席正式接下后只能由接下者继续办理，原坐席操作全部拒绝',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  app.step('claim',{ id,seat:'G1',minute:2 });
  activeHandoff(app,id,'G1','payment',3);
  app.step('claim',{ id,seat:'P1',minute:4 });
  app.reject('reply',{ id,seat:'G1',minute:5,summary:'原坐席不能再答复' },'seat',403);
  app.reject('resolve',{ id,seat:'G1',minute:5,summary:'原坐席不能办结' },'seat',403);
  app.reject('handoffNote',{ id,seat:'G1',minute:5,summary:'接下后不能补说明' },'phase',409);
  app.reject('handoff',{ id,seat:'G1',minute:5,target:'general',summary:'原坐席不能再改派' },'seat',403);
  app.step('reply',{ id,seat:'P1',minute:6,summary:'账务正式答复' });
  app.step('resolve',{ id,seat:'P1',minute:7,summary:'账务办结结果' });
  const doc=archive(app.read(),id);
  assert.equal(doc.phase,'resolved');
  assert.equal(doc.result,'账务办结结果');
  assert.deepEqual(doc.trail.map(row => [row.action,row.seat]),
    [['start',null],['claim','G1'],['handoff','G1'],['claim','P1'],['reply','P1'],['resolve','P1']]);
});

test('改派单与正常账务等候共用优先规则，改派等候和首次接待分别可查',() => {
  const app=scenario();
  const transferred=app.start('complaint','ordinary',1);
  const normal=app.start('privacy','ordinary',2);
  const urgent=app.start('account','urgent',3);
  assert.equal(app.read().calls[urgent].rank,0);
  assert.equal(app.read().calls[urgent].queued,3);
  app.step('claim',{ id:transferred,seat:'G1',minute:4 });
  app.step('handoff',{ id:transferred,seat:'G1',target:'payment',minute:5 });
  assert.deepEqual(ordered(app.read(),'payment').map(row => row.id),[urgent,normal,transferred]);
  const marks=waitMarks(app.read());
  // wait-marks 按已等待时长排序：normal(min2) 比 urgent(min3) 多等一分钟
  assert.deepEqual(marks.queue.map(row => [row.id,row.transferred]),
    [[normal,false],[urgent,false],[transferred,true]]);
  assert.deepEqual(marks.lanes.find(row => row.id === 'payment').transferred,1);
  app.step('claim',{ id:urgent,seat:'P1',minute:6 });
  app.step('reply',{ id:urgent,seat:'P1',minute:7,summary:'紧急答复' });
  app.step('resolve',{ id:urgent,seat:'P1',minute:8,summary:'紧急办结' });
  app.step('claim',{ id:normal,seat:'P1',minute:9 });
  app.step('reply',{ id:normal,seat:'P1',minute:10,summary:'普通答复' });
  app.step('resolve',{ id:normal,seat:'P1',minute:11,summary:'普通办结' });
  app.step('claim',{ id:transferred,seat:'P1',minute:12 });
  const doc=archive(app.read(),transferred);
  assert.equal(doc.firstHuman,4);
  assert.equal(doc.firstWait,3);
  assert.equal(doc.handoffWaits.length,1);
  assert.equal(doc.handoffWaits[0].wait,7);
  assert.equal(doc.handoffWaits[0].minute,5);
  assert.equal(doc.handoffWaits[0].fromLane,'general');
  assert.equal(doc.handoffWaits[0].toLane,'payment');
  const summary=supervision(app.read()).summary;
  assert.equal(summary.handoffServed,1);
  assert.equal(summary.handoffP90,7);
  assert.equal(summary.handoffWaiting,0);
  // 首次等待：urgent 3、normal 7、改派单 3，P90 取 7；改派 P90 只看改派段
  assert.equal(summary.p90,7);
});

test('改派动作的边界校验不改变时钟和版本',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  app.step('claim',{ id,seat:'G1',minute:2 });
  app.reject('handoff',{ id,seat:'G1',target:'general',minute:3 },'target',422);
  app.reject('handoff',{ id,seat:'G1',target:'unknown',minute:3 },'missing',404);
  app.reject('handoff',{ id,seat:'G2',target:'payment',minute:3 },'seat',403);
  app.reject('handoff',{ id,seat:'G1',target:'payment',minute:3,summary:'长'.repeat(161) },'words',422);
  assert.equal(app.read().revision,2);
  assert.equal(app.read().minute,2);
  // 非接待中的单子不能改派
  const other=app.start('privacy','ordinary',3);
  app.reject('handoff',{ id:other,seat:'P1',target:'general',minute:4 },'phase',409);
});

test('改派后住户离队和再次改派仍沿用同一服务号',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  app.step('claim',{ id,seat:'G1',minute:2 });
  app.step('handoff',{ id,seat:'G1',target:'payment',minute:3 });
  app.step('abandon',{ id,minute:4 });
  const doc=archive(app.read(),id);
  assert.equal(doc.phase,'left');
  assert.equal(doc.id,id);
  assert.equal(doc.handoffWaits.length,1);
  // P1 视角反向改派回综合
  const back=app.start('privacy','ordinary',5);
  app.step('claim',{ id:back,seat:'P1',minute:6 });
  app.step('handoff',{ id:back,seat:'P1',target:'general',minute:7,summary:'退回综合' });
  assert.equal(app.read().calls[back].lane,'general');
  assert.deepEqual(handoffOptions(app.read(),'P1').targets.map(row => row.lane),['general']);
  assert.equal(desk(app.read(),'P1').sent.map(row => row.id)[0],back);
});

test('改派进入时段统计的改派入队，目标队列存量不会出现负数',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  app.step('claim',{ id,seat:'G1',minute:2 });
  app.step('handoff',{ id,seat:'G1',target:'payment',minute:3 });
  app.step('claim',{ id,seat:'P1',minute:8 });
  const payment=pulse(app.read(),{ lane:'payment',from:0,until:8 });
  assert.deepEqual(payment.bins.map(row => [row.requests,row.transfers,row.claims,row.waitingAfter]),
    [[0,1,1,0]]);
  const whole=pulse(app.read(),{ from:0,until:8 });
  assert.deepEqual(whole.bins.map(row => [row.requests,row.transfers,row.claims,row.waitingAfter]),
    [[1,1,2,0]]);});

test('同一修订号上的并发操作只有一个生效，改派幂等回执可重放',() => {
  const app=scenario();
  const id=app.start('complaint','ordinary',1);
  const claim=app.body('claim',{ id,seat:'G1',minute:2 });
  const before=app.read();
  const won=execute(before,claim);
  assert.equal(won.state.calls[id].phase,'active');
  const handoff={ ...app.body('handoff',{ id,seat:'G1',target:'payment',minute:3 }),
    revision:won.state.revision };
  const moved=execute(won.state,handoff);
  assert.equal(moved.state.calls[id].lane,'payment');
  assert.throws(() => execute(moved.state,handoff),{ code:'stale' });
  // 旧版状态上重放同一动作：修订号匹配，但该单在旧版上仍处于 active 且归属 G1，
  // 改派目标仍是另一队列，因此会再次成功——这正是乐观并发要靠修订号拦截的原因
  const again=execute(won.state,handoff);
  assert.equal(again.state.calls[id].lane,'payment');
  assert.equal(before.calls[id].lane,'general');
});
