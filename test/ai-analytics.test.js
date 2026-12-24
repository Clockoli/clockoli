import test from 'node:test';
import assert from 'node:assert/strict';
import { analyticsScope, concurrency, comparison } from '../src/domain/ai-analytics.js';
import { periodDates, previousDates, dateWindow } from '../src/domain/ai-analytics-dates.js';

const range = { start: 0, end: 100 };
const tasks = [{id:'url:a',kind:'url',url:'https://github.com/acme/a/issues/1',owner:'1'},
  {id:'url:b',kind:'url',url:'https://github.com/acme/b/pull/2',owner:'1'}];
const op = (key, request, agent, interval, model, ids = [0]) => ({ key, request, requests:[request], kind:'operation',
  interval, end:interval[1], duration:String(interval[1]-interval[0]), tasks:ids, agent, model, owner:'1' });
const work = [
  op('a','q','codex',[10,50],'provider/A-1',[0,1]),
  op('b','q','codex',[35,60],'provider/B-1'),
  op('c','s','hermes',[45,80],null),
  { kind:'request',request:'q',end:10,tasks:[0,1],agent:'codex',owner:'1' },
  { kind:'request',request:'s',end:45,tasks:[0],agent:'hermes',owner:'1' },
  { kind:'session_usage',key:'u',requests:['q'],request:'q',end:80,tasks:[0],agent:'codex',model:'provider/A-1',
    tokens:'1234567890123456',input:'20',cached:'80',output:'5',reasoning:'3',owner:'1' },
];
const human = [{task:0,start:0,end:25,owner:'1'},{task:1,start:65,end:90,owner:'1'}];

test('scoped analytics preserve shared identities, exact native totals, and independent filters', () => {
  const all = analyticsScope({tasks,work,human},range);
  assert.equal(all.stats.duration,100n);
  assert.equal(all.stats.elapsed,70);
  assert.equal(all.stats.tokens,1234567890123456n);
  assert.equal(all.stats.requests,2);
  assert.equal(all.humanTime,50);
  assert.equal(all.overlap.any,30);
  assert.equal(all.overlap.same,15);
  const model = analyticsScope({tasks,work,human},range,{model:'provider/A-1'});
  assert.equal(model.stats.duration,40n);
  assert.equal(model.stats.requests,1);
  assert.equal(model.humanTime,50);
  assert.equal(analyticsScope({tasks,work,human},range,{repository:'acme/b'}).stats.duration,40n);
  assert.equal(analyticsScope({tasks,work,human},range,{model:':unknown'}).stats.duration,35n);
  assert.equal(analyticsScope({tasks,work,human},range,{agent:'hermes',model:'provider/A-1'}).stats.duration,null);
  assert.equal(comparison(null,2n),null);
  assert.equal(comparison(1n,0n),null);
});

test('parallel turns merge overlapping measurements of the same logical request', () => {
  const m = concurrency(work);
  assert.deepEqual([m.peakRequests,m.peakAgents,m.parallelRequests,m.parallelAgents],[2,2,15,15]);
  assert.equal(m.meanRequests,85/70);
});

test('calendar presets and preceding periods use whole calendar days', () => {
  const now = new Date(2026,11,23,14);
  assert.deepEqual(periodDates('lastWeek',now),{from:'2026-12-14',to:'2026-12-20'});
  assert.deepEqual(periodDates('yesterday',now),{from:'2026-12-22',to:'2026-12-22'});
  assert.deepEqual(periodDates('lastMonth',now),{from:'2026-11-01',to:'2026-11-30'});
  assert.deepEqual(previousDates({from:'2026-03-28',to:'2026-03-30'}),{from:'2026-03-25',to:'2026-03-27'});
  assert.equal(dateWindow({from:'2026-02-31',to:'2026-03-05'}),null);
});

test('repository, task and authorized person context preserves shared measurements once globally', () => {
  const otherTask={...tasks[0],owner:'2'};
  const team={tasks:[...tasks,otherTask],work:[...work,op('d','u','codex',[20,60],null,[2]),
    {...work[0]}],human:[...human,{task:2,start:0,end:30,owner:'2'}]};
  team.work.at(-2).owner='2';
  const both=analyticsScope(team,range);
  assert.equal(both.stats.duration,140n);
  assert.equal(both.stats.elapsed,70);
  assert.equal(both.individualElapsed,110);
  assert.equal(both.humanTime,80);
  assert.equal(both.assisted.size,2);
  assert.equal(analyticsScope(team,range,{owner:'2'}).stats.duration,40n);
  assert.equal(analyticsScope(team,range,{task:tasks[0].url,owner:'2'}).humanTime,30);
});

test('heatmap accounts for the repeated DST hour without placing aggregate-only time', async () => {
  const { heatmap } = await import('../src/domain/ai-analytics.js');
  const before=process.env.TZ;
  try {
    process.env.TZ='America/New_York';
    const from=Date.parse('2026-11-01T05:30:00Z'), to=Date.parse('2026-11-01T07:30:00Z');
    const heat=heatmap([[from,to],null]);
    assert.equal(heat[6][1],5400000);
    assert.equal(heat[6][2],1800000);
    assert.equal(heat.flat().reduce((a,b)=>a+b),7200000);
  } finally { if(before===undefined) delete process.env.TZ;else process.env.TZ=before; }
});

test('only the dedicated analytics page may request a personal read, with no team or branch selectors', async () => {
  const { analyticsRequest }=await import('../src/background/message-policy.js');
  const extension='chrome-extension://test/';
  const valid={type:'LOAD_AI_ANALYTICS',from:10,to:100};
  const page=extension+'src/analytics/analytics.html';
  assert.deepEqual(analyticsRequest(valid,{url:page+'#view=tasks'},extension),{start:10,end:100});
  assert.throws(()=>analyticsRequest(valid,{url:extension+'src/reports/reports.html'},extension));
  assert.throws(()=>analyticsRequest(valid,{url:'https://example.com'},extension));
  assert.throws(()=>analyticsRequest({...valid,branch:'unexpected'},{url:page},extension));
  assert.throws(()=>analyticsRequest({...valid,team:true},{url:page},extension));
  assert.deepEqual(analyticsRequest({type:valid.type,history:true},{url:page},extension,123),{start:0,end:124});
  assert.throws(()=>analyticsRequest({...valid,history:true},{url:page},extension));
  assert.throws(()=>analyticsRequest({...valid,from:1000},{url:page},extension));
});
