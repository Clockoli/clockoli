import assert from 'node:assert/strict';
import test from 'node:test';
import { taskProfiles, filterProfiles, plotDomain, resourceProfile } from '../src/domain/task-explorer.js';
import { parsePriceCatalog, estimateCost, createPriceLoader } from '../src/domain/ai-pricing.js';

const range = { start: 100, end: 200 };
const url = 'https://github.com/acme/project/issues/12';
const other = 'https://github.com/acme/project/pull/7';
const request = (request, tasks, at = 110) => ({kind:'request',request,tasks,at,end:at,agent:'codex'});
const usage = (request, key, tasks, model, base) => ({kind:'usage',request,requests:[request],key,tasks,model,end:150,
  agent:'codex',basis:'native-response',input:String(base),cached:'1',output:'2',write:'0',reasoning:'1',tokens:String(base+3)});
const rates = parsePriceCatalog({data:[
  {id:'openai/test',canonical_slug:'openai/test-20261212',pricing:{prompt:'0.01',completion:'0.03',input_cache_read:'0.001',
    overrides:[{min_prompt_tokens:20,prompt:'0.02',completion:'0.04',input_cache_read:'0.002'}]}},
  {id:'openai/test:batch',canonical_slug:'openai/test-20261212',pricing:{prompt:'0.005',completion:'0.01'}},
  {id:'anthropic/test',pricing:{prompt:'0.03',completion:'0.04'}},
]});

test('profiles keep the complete task across storage and model filters and deduplicate shared resources', () => {
  const a=usage('a','ua',[0,1],'openai/test',5);
  const data={tasks:[{url,title:'Fix search'},{url,title:url},{url:other,title:'Review'},{url:'https://example.com'}],
    human:[{task:0,start:50,end:130},{task:2,start:160,end:190}],
    work:[request('a',[0,1]),a,{...a},usage('a','ub',[1],'anthropic/test',9),
      {kind:'operation',key:'o',request:'a',requests:['a'],tasks:[0],model:'openai/test',end:150,interval:[120,150],duration:'30'}]};
  const tasks=taskProfiles(data,range,rates);
  assert.equal(tasks.length,2);
  const [profile]=filterProfiles(tasks,{model:'openai/test',search:'#12',repository:'acme/project'});
  assert.equal(profile.turns,1);
  assert.equal(profile.tokens,20n);
  assert.equal(profile.human,30);
  assert.equal(profile.models.length,2);
  assert.equal(profile.models[0].turns,null);
  assert.equal(tasks.find(p=>p.url===other).turns,0);
  assert.equal(tasks.find(p=>p.url===other).tokens,null);
});

test('boundary requests, session totals and partial execution do not produce misleading ratios', () => {
  const m=usage('a','x',[0],null,2);
  const result=resourceProfile([m,{...m,key:'y',kind:'session_usage',tokens:'100'},request('b',[0]),
    {kind:'operation',key:'z',request:'b',requests:['b'],tasks:[0],end:170,duration:'40',basis:'derived-prefix'}],0,rates);
  assert.equal(result.turns,1);
  assert.equal(result.tokens,105n);
  assert.equal(result.tokensPerTurn,null);
  assert.equal(result.timePerTurn,40);
  assert.equal(result.partialTime,true);
  assert.equal(result.cost.state,'unavailable');
});

test('catalog matches versions without batch aliases, applies supported tiers and prices complete or partial resources', () => {
  const a=usage('a','a',[0],'openai/test-20261212',20);
  const expected=20*.02+.002+2*.04;
  const near=(got,expected)=>assert.ok(Math.abs(got-expected)<1e-12);
  near(estimateCost([a],rates).value,expected);
  assert.equal(estimateCost([a],rates).state,'complete');
  const partial=estimateCost([a,{...a,key:'b',model:'unlisted'}],rates);
  assert.equal(partial.state,'partial');
  near(partial.value,expected);
  assert.equal(partial.pricedTokens,23n);
  assert.equal(estimateCost([{...a,key:'c',model:'test'}],rates).state,'unavailable');
  assert.equal(estimateCost([{...a,basis:'native-counter'}],rates).approximate,true);
  const write= {...a,model:'openai/test',input:'5',cached:'1',output:'2',write:'2',tokens:'8'};
  const writeRates = parsePriceCatalog({data:[{id:'openai/test',pricing:{prompt:'0.01',completion:'0.03',input_cache_read:'0.001',input_cache_write:'0.02'}}]});
  near(estimateCost([write],writeRates).value,3*.01+.001+2*.03+2*.02);
});

test('public catalog uses a single anonymous request, refreshes at seven days and retains stale prices on failure', async () => {
  let calls=0, now=86400000, stored;
  const load=createPriceLoader({read:async()=>stored,write:async next=>{stored=next;},now:()=>now,
    allowed:async()=>true,fetchCatalog:async (url, options)=>{
      calls++;
      assert.equal(url,'https://openrouter.ai/api/v1/models');
      assert.equal(options.credentials,'omit');
      assert.equal(options.body,undefined);
      if(calls===2) throw Error();
      return {ok:true,json:async()=>({data:[{id:'openai/test',pricing:{prompt:'0.01',completion:'0.03'}}]})};
    }});
  await Promise.all([load(),load()]);
  assert.equal(calls,1);
  now+=7*86400000-1;
  assert.equal((await load()).status,'ready');
  assert.equal(calls,1);
  now++;
  assert.equal((await load()).status,'stale');
  assert.equal((await load()).catalog.length,1);
  assert.equal(calls,2);
  const restarted=createPriceLoader({read:async()=>stored,write:async()=>{},now:()=>now,allowed:async()=>true,
    fetchCatalog:async()=>{calls++;throw Error('offline');}});
  assert.equal((await restarted()).status,'stale');
  assert.equal(calls,2);
});

test('log chart keeps measured zero and separates very skewed populations',()=>{
  const log=plotDomain([0,1,1000,1e12],true);
  assert.equal(log.position(0),0);
  assert.ok(log.position(1000)>.2);
  assert.ok(log.position(1e12)>.9);
});

test('public pricing cannot be invoked by content scripts or supplied a URL or private payload', async()=>{
  const { pricingRequest }=await import('../src/background/message-policy.js');
  const origin='chrome-extension://sample/';
  const sender={url:origin+'src/analytics/analytics.html#from=2026-12-20'};
  const request={type:'GET_AI_PRICING'};
  assert.doesNotThrow(()=>pricingRequest(request,sender,origin));
  assert.throws(()=>pricingRequest({...request,url:'https://example.com'},sender,origin));
  assert.throws(()=>pricingRequest(request,{url:'https://github.com/example/project/issues/12',tab:{id:1}},origin));
  assert.throws(()=>pricingRequest(request,{url:origin+'src/reports/reports.html'},origin));
});


test('task ratios divide deduplicated shared and session totals by all compatible confirmed turns', () => {
  const a=usage('a','u1',[0],'openai/test',8);
  const b=usage('b','u2',[0],'openai/test',18);
  const profile=resourceProfile([
    request('a',[0]),request('b',[0]),request('c',[0]),
    a,a,{...b,requests:['a','b']},{...b,key:'session',requests:['a','b'],kind:'session_usage',tokens:'1000'},
    {kind:'operation',request:'a',requests:['a','b'],key:'shared',tasks:[0,1],duration:'360000',basis:'shared-turn'},
  ],0,rates);
  assert.equal(profile.tokens,1032n);
  assert.equal(profile.turns,3);
  assert.equal(profile.tokensPerTurn,344);
  assert.equal(profile.timePerTurn,120000);
  assert.equal(profile.costPerTurn,profile.cost.value/3);
  assert.equal(profile.partialTokens,true);
  assert.equal(profile.partialTime,true);
});

test('task ratios reject measurements that depend on turns outside the compatible scope', ()=>{
  const b=usage('b','b',[0],'openai/test',18);
  const task=resourceProfile([request('a',[0]),{...b,requests:['a','outside']}],0,rates);
  assert.equal(task.turns,1);
  assert.equal(task.tokens,21n);
  assert.equal(task.tokensPerTurn,null);
  assert.equal(task.costPerTurn,null);
});
