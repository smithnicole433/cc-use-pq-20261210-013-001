import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { listen } from '../handoff/http.js';
import { browserView } from './capture.js';

const action=(page,name) => page.getByRole('button',{ name,exact:true });
const title=(page,name) => page.getByRole('heading',{ name,exact:true });
const dataAvailable=(page,revision) => page.locator('.customer-body[data-revision="'+revision+'"]').waitFor();
const seatAvailable=(page,revision) => page.locator('[data-seat-revision="'+revision+'"]').waitFor();

async function visit(page,category,need,minute,summary) {
  await page.getByLabel('咨询类别').selectOption(category);
  await page.getByLabel('办理情形').selectOption(need);
  await page.getByLabel('现场分钟').fill(String(minute));
  await page.getByLabel('咨询说明').fill(summary);
  await action(page,'开始咨询').click();
}
async function showOrigin(app) {
  await new Promise((ready,fail) => {
    app.once('error',fail);
    app.listen(0,'127.0.0.1',ready);
  });
  return 'http://127.0.0.1:'+app.address().port;
}
async function query(origin,path,options) {
  const response=await fetch(origin+'/api/'+path,options);
  assert.equal(response.status,200,path);
  return response.json();
}
async function command(origin,operation,body) {
  const response=await fetch(origin+'/api/work',{ method:'POST',
    headers:{ 'Content-Type':'application/json','X-Operation-Id':operation },
    body:JSON.stringify(body) });
  assert.ok([200,201].includes(response.status),`work ${operation} -> ${response.status}`);
  return response.json();
}
async function begin(mobile,origin) {
  await mobile.step('低速手机冷开',async page => {
    await page.goto(origin);
    await dataAvailable(page,0);
    await title(page,'描述服务问题').waitFor();
  },{ navigation:true });
  await mobile.step('账单自助内容和人工入口',async page => {
    await visit(page,'account','ordinary',0,'本地样例账单需要核看');
    await dataAvailable(page,1);
    await title(page,'自助中').waitFor();
    await page.getByText('查月账单',{ exact:true }).waitFor();
  });
  await mobile.step('确认丢失后重试原转人工',async page => {
    let first;
    await page.route('**/api/work',async route => {
      first=route.request().headers()['x-operation-id'];
      const response=await route.fetch();
      assert.equal(response.status(),201);
      await route.abort('connectionreset');
    },{ times:1 });
    await page.getByLabel('办理分钟').fill('3');
    await action(page,'转人工').click();
    await action(page,'重试上次提交').waitFor();
    const accepted=page.waitForResponse(response => response.url().endsWith('/api/work'));
    await action(page,'重试上次提交').click();
    const response=await accepted;
    assert.equal(response.status(),200);
    assert.equal(response.request().headers()['x-operation-id'],first);
    await dataAvailable(page,2);
    await page.getByText('顾客选择人工。当前第 1 位。',{ exact:true }).waitFor();
  });
}
async function reception(urgent,seat,mobile,origin) {
  await urgent.step('争议优先直达人工',async page => {
    await page.goto(origin);
    await dataAvailable(page,2);
    await visit(page,'account','dispute',12,'本地样例发生账务争议');
    await dataAvailable(page,3);
    await page.getByText('业务争议需要人工。当前第 1 位。',{ exact:true }).waitFor();
  },{ navigation:true });
  await mobile.step('普通用户读取新的顺位',async page => {
    await action(page,'读取最新服务状态').click();
    await dataAvailable(page,3);
    await page.getByText('顾客选择人工。当前第 2 位。',{ exact:true }).waitFor();
  });
  await seat.step('账务席领取优先来件',async page => {
    await page.goto(origin+'/seat/P1');
    await seatAvailable(page,3);
    assert.equal((await query(origin,'seat?id=G1')).next,null);
    await action(page,'领取队首').click();
    await seatAvailable(page,4);
    await title(page,'正在接待 R00002').waitFor();
  },{ navigation:true });
  await seat.step('答复与办结后接普通来件',async page => {
    await page.getByLabel('人工回复').fill('已复核账务争议');
    await page.getByLabel('答复分钟').fill('15');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,5);
    await page.getByLabel('办理结果').fill('争议单核对完成');
    await page.getByLabel('办结分钟').fill('18');
    await action(page,'确认办结').click();
    await seatAvailable(page,6);
    await action(page,'领取队首').click();
    await seatAvailable(page,7);
    await title(page,'正在接待 R00001').waitFor();
    await page.getByLabel('人工回复').fill('普通账单已经人工核验');
    await page.getByLabel('答复分钟').fill('19');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,8);
    await page.getByLabel('办理结果').fill('同一服务号下确认核验');
    await page.getByLabel('办结分钟').fill('20');
    await action(page,'确认办结').click();
    await seatAvailable(page,9);
  });
  return mobile.step('刷新后按需查原对话',async page => {
    await page.reload();
    await dataAvailable(page,9);
    await title(page,'已办结').waitFor();
    await action(page,'查看本次咨询记录').click();
    const table=page.getByRole('table',{ name:'咨询上下文' });
    await table.getByText('普通账单已经人工核验').waitFor();
    return table.innerText();
  },{ navigation:true });
}
async function seedHandoff(origin) {
  // 用 API 准备账务席忙的局面：一笔隐私来件由账务席领取中
  const busy=await command(origin,'seed-busy-0001',{ action:'start',category:'privacy',need:'ordinary',
    proof:'seed-proof-busy', summary:'合成：占用账务席的隐私来件',revision:9,minute:20 });
  await command(origin,'seed-busy-0002',{ action:'claim',id:busy.id,seat:'P1',minute:21,revision:10 });
  // 一笔正常账务等候件，用于核对改派单与常规件的先后
  const normal=await command(origin,'seed-normal-001',{ action:'start',category:'privacy',need:'ordinary',
    proof:'seed-proof-normal', summary:'合成：正常账务等候件',revision:11,minute:22 });
  return { busyId:busy.id, normalId:normal.id };
}
async function handoffFlow(mobile,desk,origin) {
  const { busyId,normalId }=await seedHandoff(origin);
  await mobile.step('低速手机打开普通坐席页',async page => {
    await page.goto(origin+'/seat/G1');
    await seatAvailable(page,12);
    await title(page,'综合一席').waitFor();
  },{ navigation:true });
  const caseId=await mobile.step('综合席登记一笔投诉并接待',async page => {
    await page.goto(origin);
    // 上一流程的会话已办结，清掉单案凭证后回到空白登记页
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await title(page,'描述服务问题').waitFor();
    await visit(page,'complaint','ordinary',23,'合成住户投诉：实为账务争议');
    await dataAvailable(page,13);
    await page.goto(origin+'/seat/G1');
    await seatAvailable(page,13);
    const generalNext=(await query(origin,'seat?id=G1')).next;
    await action(page,'领取队首').click();
    await seatAvailable(page,14);
    await title(page,'正在接待 '+generalNext).waitFor();
    await page.getByLabel('人工回复').fill('综合席已问清：住户主张账单多扣');
    await page.getByLabel('答复分钟').fill('24');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,15);
    return generalNext;
  },{ navigation:true });
  await mobile.step('打开改派候选并核对账务席忙',async page => {
    await page.goto(origin+'/seat/G1');
    await seatAvailable(page,15);
    const candidate=page.waitForResponse(response => response.url().includes('/api/handoff-options'));
    await action(page,'跨队列改派').click();
    const response=await candidate;
    assert.equal(response.status(),200);
    const payload=await response.json();
    assert.deepEqual(payload.targets.map(row => [row.lane,row.seatBusy,row.head]),
      [['payment',true,normalId]]);
    await page.getByText('账务与资料：忙，等候 1 件，队首 '+normalId).waitFor();
  },{ navigation:true });
  await mobile.step('提交改派并留下处理说明，住户保留原服务号',async page => {
    await page.getByLabel('处理说明').fill('住户主张多扣月费，账单编号已抄录，请账务核对');
    await page.getByLabel('改派分钟').fill('25');
    await action(page,'提交改派').click();
    await seatAvailable(page,16);
    await title(page,'已改派等候（由本坐席负责说明）').waitFor();
    await page.getByRole('table',{ name:'改派等候' }).getByText(caseId).waitFor();
    // 同一服务号下能查到改派记录和首次人工接待
    const evidence=await query(origin,'archive?id='+caseId);
    assert.equal(evidence.lane,'payment');
    assert.equal(evidence.firstHuman,23);
    assert.equal(evidence.handoffWaits[0].fromSeat,'G1');
    assert.equal(evidence.handoffWaits[0].acceptedBy,null);
  });
  await mobile.step('账务席忙时原坐席补充改派说明',async page => {
    await page.getByRole('button',{ name:'补充改派说明 '+caseId }).click();
    await page.locator('form',{ hasText:'补充改派说明 '+caseId }).getByLabel('处理说明').fill('住户电话已核对，可直接外呼');
    await page.locator('form',{ hasText:'补充改派说明 '+caseId }).getByLabel('说明分钟').fill('26');
    await page.locator('form',{ hasText:'补充改派说明 '+caseId }).getByRole('button').click();
    await seatAvailable(page,17);
  });
  await desk.step('账务席办结占用单后队首先指向正常来件',async page => {
    await page.goto(origin+'/seat/P1');
    await seatAvailable(page,17);
    assert.equal((await query(origin,'seat?id=P1')).next,normalId);
    await title(page,'正在接待 '+busyId).waitFor();
    await page.getByLabel('人工回复').fill('占用账务席的隐私答复');
    await page.getByLabel('答复分钟').fill('27');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,18);
    await page.getByLabel('办理结果').fill('隐私单办结');
    await page.getByLabel('办结分钟').fill('28');
    await action(page,'确认办结').click();
    await seatAvailable(page,19);
    // 正常账务件(min22)早于改派单(min25)，队首先指向正常件
    assert.equal((await query(origin,'seat?id=P1')).next,normalId);
  },{ navigation:true });
  await desk.step('正常件办结后队首指向住户原号并正式接下',async page => {
    await action(page,'领取队首').click();
    await seatAvailable(page,20);
    await title(page,'正在接待 '+normalId).waitFor();
    await page.getByLabel('人工回复').fill('正常账务来件答复');
    await page.getByLabel('答复分钟').fill('29');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,21);
    await page.getByLabel('办理结果').fill('正常账务来件办结');
    await page.getByLabel('办结分钟').fill('30');
    await action(page,'确认办结').click();
    await seatAvailable(page,22);
    assert.equal((await query(origin,'seat?id=P1')).next,caseId);
    await action(page,'领取队首').click();
    await seatAvailable(page,23);
    await title(page,'正在接待 '+caseId).waitFor();
    const evidence=await query(origin,'archive?id='+caseId);
    assert.equal(evidence.firstHuman,23);
    assert.equal(evidence.handoffWaits[0].acceptedBy,'P1');
    assert.equal(evidence.handoffWaits[0].wait,5);
    assert.deepEqual(evidence.handoffWaits[0].notes.map(row => row.body),
      ['住户主张多扣月费，账单编号已抄录，请账务核对','住户电话已核对，可直接外呼']);
  });
  await desk.step('接下后仅账务席可答复，正式答复留在原服务号下',async page => {
    await page.getByLabel('人工回复').fill('账务正式答复：多扣费用将冲正');
    await page.getByLabel('答复分钟').fill('31');
    await action(page,'记录人工答复').click();
    await seatAvailable(page,24);
    await page.getByLabel('办理结果').fill('冲正已受理，三个工作日到账');
    await page.getByLabel('办结分钟').fill('32');
    await action(page,'确认办结').click();
    await seatAvailable(page,25);
    const docket=await query(origin,'archive?id='+caseId);
    assert.equal(docket.phase,'resolved');
    assert.equal(docket.messages,undefined);
    const notes=await query(origin,'archive-notes?id='+caseId+'&version=25&size=10');
    assert.deepEqual(notes.rows.map(row => [row.actor,row.body]),
      [['visitor','合成住户投诉：实为账务争议'],
       ['agent','综合席已问清：住户主张账单多扣'],
       ['agent','账务正式答复：多扣费用将冲正']]);
  });
  await mobile.step('改派候选详情按需加载，首屏脚本不包含改派面板',async page => {
    const reload=page.goto(origin+'/seat/G1');
    const early=page.waitForResponse(response => response.url().includes('/api/handoff-options'),
      { timeout:3000 }).then(() => 'loaded').catch(() => 'not-requested');
    await reload;
    await seatAvailable(page,25);
    assert.equal(await early,'not-requested');
  },{ navigation:true });
}
async function reports(audit,origin) {
  await audit.step('复盘先显示摘要',async page => {
    await page.goto(origin+'/report');
    await title(page,'班次复盘').waitFor();
    assert.equal(await page.getByRole('table',{ name:'冻结后的查证范围' }).count(),0);
  },{ navigation:true });
  await audit.step('查询时段和绘制趋势',async page => {
    await action(page,'查看各时段').click();
    await action(page,'绘制接待走势').click();
    await page.locator('canvas').waitFor();
  });
  const finalRevision=(await query(origin,'supervision')).revision;
  await audit.step('查看领取前版本与分页证据',async page => {
    await action(page,'查看当时尚未领取').click();
    await title(page,'未领取时间核查').waitFor();
    await action(page,'分页查看班次原据').click();
    await page.getByText('原据截止第 '+finalRevision+' 版').waitFor();
    // 切到最大页长后一次可看全，条数与最终修订数一致
    await page.getByLabel('原据页长').selectOption('32');
    await page.getByText('原据截止第 '+finalRevision+' 版，已显示 '+finalRevision+' 条。').waitFor();
  });
  const csv=await audit.step('下载复盘口径的 CSV',async page => {
    const response=page.waitForEvent('download');
    await page.getByRole('link',{ name:'下载此范围 CSV' }).click();
    const artifact=await response;
    const parts=[];
    for await (const piece of await artifact.createReadStream()) parts.push(piece);
    return Buffer.concat(parts).toString();
  });
  const pulse=await query(origin,'pulse?version=9');
  assert.deepEqual(pulse.bins.map(row => [row.requests,row.claims,row.resolved,row.waitingAfter]),
    [[2,1,0,1],[0,1,2,0]]);
  const initialWait=await query(origin,'wait-marks?version=3');
  assert.deepEqual(initialWait.queue.map(row => [row.id,row.waited]),[['R00001',9],['R00002',0]]);
  // 改派发生后的冻结时点：改派单以 transferred 标记出现在账务队列
  const handoffMarks=await query(origin,'wait-marks?version=17');
  const transferred=handoffMarks.queue.find(row => row.transferred);
  assert.ok(transferred,'改派等候件应在冻结时点可见');
  assert.equal(transferred.lane,'payment');
  assert.equal(transferred.transferred,true);
  return { csv,pulse,initialWait,handoffMarks,final:await query(origin,'supervision') };
}
async function track(browser,mode) {
  const server=listen(resolve('dist',mode));
  const origin=await showOrigin(server);
  const clients=[];
  try {
    for (const mobile of [true,true,false,false]) clients.push(await browserView(browser,{ mobile }));
    const [visitor,urgent,desk,review]=clients;
    await begin(visitor,origin);
    const history=await reception(urgent,desk,visitor,origin);
    await handoffFlow(visitor,desk,origin);
    const result=await reports(review,origin);
    const captures=await Promise.all(clients.map(client => client.finish()));
    for (const report of captures) {
      assert.deepEqual(report.faults,[]);
      assert.equal(report.steps.some(row => row.overflow),false);
      assert.ok(report.execution.length);
    }
    return { outcome:{ history,...result },captures };
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await new Promise(done => server.close(done));
  }
}
function checkBudget(manifest,measured) {
  const [visitor,,,report]=measured.captures;
  const first=visitor.steps[0];
  const loaded=manifest.chunks.filter(row => first.scripts.paths.includes(row.file));
  assert.ok(loaded.length > 0);
  const blocked=/\/(?:seat|report|pulse-view|wait-review|series|event-trace|transcript|handoff-panel)\.js$/;
  assert.equal(loaded.some(row => row.modules.some(file => blocked.test(file))),false);
  // 冷开最初收到的脚本正文不超过 18 KiB
  assert.ok(first.scripts.body <= 18*1024,`首屏脚本正文 ${first.scripts.body} 超过 18 KiB`);
  const trend=report.steps.find(row => row.title === '查询时段和绘制趋势');
  assert.ok(trend.scripts.paths.some(path => path.includes('/series-')));
  assert.ok(trend.data.paths.includes('/api/pulse'));
  assert.ok(first.scripts.body > 0);
  // 改派候选详情只在坐席点开改派时才请求，且加载独立的 handoff-panel chunk
  const candidate=visitor.steps.find(row => row.title === '打开改派候选并核对账务席忙');
  assert.ok(candidate,'缺少改派候选联动步骤');
  assert.ok(candidate.scripts.paths.some(path => path.includes('/handoff-panel-')));
  assert.ok(candidate.data.paths.includes('/api/handoff-options'));
  const seatOpen=visitor.steps.find(row => row.title === '低速手机打开普通坐席页');
  assert.equal(seatOpen.data.paths.includes('/api/handoff-options'),false);
  assert.equal(seatOpen.scripts.paths.some(path => path.includes('/handoff-panel-')),false);
}

const browser=await chromium.launch({ args:['--no-sandbox','--disable-dev-shm-usage'] });
try {
  const manifest=JSON.parse(await readFile('dist/split/manifest.json','utf8'));
  const split=await track(browser,'split');
  const single=await track(browser,'single');
  assert.deepEqual(split.outcome,single.outcome);
  checkBudget(manifest,split);
  const compact=split.captures[0].steps[0].scripts.body;
  const full=single.captures[0].steps[0].scripts.body;
  assert.ok(compact < full*.72,`首屏脚本正文：拆包 ${compact}，整包 ${full}`);
  console.log(JSON.stringify({ chromium:browser.version(),coldScriptBytes:{ split:compact,single:full },
    split:split.captures,single:single.captures,business:split.outcome },null,2));
} finally {
  await browser.close();
}
