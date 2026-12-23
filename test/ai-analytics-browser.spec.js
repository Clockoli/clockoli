import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);
const fixture = (count=120) => {
  const tasks = [
    {id:'url:a',kind:'github_issue',url:'https://github.com/example/pipeline/issues/21',title:'Review ingestion and repair failed checkpoints',owner:'1'},
    {id:'url:b',kind:'github_pr',url:'https://github.com/example/pipeline/pull/22',title:'Reduce repeated reads on incremental indexing',owner:'1'},
    {id:'url:c',kind:'github_issue',url:'https://github.com/example/workspace/issues/9',title:'Make workspace setup consistent across local environments and clean profiles',owner:'2'},
  ];
  const work=[], human=[];
  for (let i=0;i<count;i++) {
    const start=Date.UTC(2026,11,2+i%28,9+(i%8),((i*11)%60)), request='q'+i;
    const duration=600000+(i%12)*150000, end=start+duration, task=i%3, owner=tasks[task].owner;
    const agent=i%2?'codex':'hermes', model=i%11===0?null:i%2?'provider/Exact-Model-v2':'example-model-2026-12';
    const meta={request,tasks:[task],agent,owner};
    work.push({...meta,kind:'request',at:start,end:start},
      {...meta,kind:'operation',key:'o'+i,at:start,end,interval:[start,end],duration:String(duration),model},
      {...meta,kind:'usage',key:'t'+i,at:start,end,model,tokens:String((i+1)*60003),input:'1256',cached:'18000',output:'670',reasoning:'255'});
    if (i%4!==0) human.push({task,owner,start:start-180000,end:end-180000});
  }
  return {source:'git', configured:true, teamSupported:true, tasks,work,human,incompleteOwners:[],revisions:['fixture-a'],
    generated:Date.UTC(2026,11,31,19),people:[{id:'1',label:'Alice',own:true},{id:'2',label:'Bob',own:false}]};
};

test('Analytics renders all views, keeps filters and updates without extra reads during interactions', async () => {
  test.setTimeout(65000);
  const profile=await mkdtemp(join(tmpdir(),'clockoli-analytics-'));
  const folder=process.env.ANALYTICS_SCREENSHOTS;
  if(folder)await mkdir(folder,{recursive:true});
  let context;
  try {
    context=await chromium.launchPersistentContext(profile,{
      channel:'chromium',headless:true,
      args:[`--disable-extensions-except=${root.pathname}`,`--load-extension=${root.pathname}`],
      viewport:{width:1440,height:1000},timezoneId:'Europe/Podgorica',
    });
    const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');
    const base='chrome-extension://'+new URL(worker.url()).host+'/src/';
    const page=await context.newPage(), errors=[];
    const timing={};
    let started;
    page.setDefaultTimeout(7000);
    await page.clock.install({time:new Date('2026-12-23T17:00:00Z')});
    page.on('pageerror',error=>errors.push(error.message));
    const shot=async name=>{if(folder)await page.screenshot({path:join(folder,name+'.png'),fullPage:true});};
    await page.addInitScript(data=>{
      const send=chrome.runtime.sendMessage.bind(chrome.runtime);
      const inActivity=location.pathname==='/src/times/times.html';
      if (inActivity) {
        const attachShadow=Element.prototype.attachShadow;
        Element.prototype.attachShadow=function(options){ return attachShadow.call(this,{...options,mode:'open'}); };
      }
      const date='2026-12-22';
      const timeEntry={
        id:'test-entry', taskUrl:data.tasks[0].url, taskTitle:data.tasks[0].title, entryDate:date, timezone:'UTC',
        startedAt:date+'T11:00:00Z', endedAt:date+'T13:00:00Z', durationSeconds:7200,
        _path:'times/2026-12/alice.jsonl', _sha:'fixture', _index:0, destinationId:'fixture',
      };
      globalThis.fixtureState={calls:0,mode:location.hash.includes('fixtureLoad')?'loading':'normal'};
      const respond=(result,cb)=>cb?(cb(result),undefined):Promise.resolve(result);
      chrome.runtime.sendMessage=(message,...args)=>{
        const callback=args.find(x=>typeof x==='function');
        if(inActivity && message.type==='GET_ACTIVITY_VIEW_MODE') return respond({ok:true,data:{mode:'calendar'}},callback);
        if(inActivity && ['GET_PAGE_STATE','GET_STATE','LOAD_RECENT','LOAD_TIMES','LOAD_WEEK'].includes(message.type))
          return respond({ok:true,data:{configured:true,active:null,recent:[timeEntry],pendingWrites:[],pendingCount:0,projects:[]}},callback);
        if(message.type==='GET_LOCAL_PREFERENCES') return respond({ok:true,data:{reportingUtc:true}},callback);
        if(message.type==='LOAD_AI_ANALYTICS'){
          fixtureState.calls++;
          if(fixtureState.mode==='loading') return new Promise(()=>{});
          if(fixtureState.mode==='changed') {
            const item={...data.work[0],request:'just-published'};
            return respond({ok:true,data:{...data,work:[...data.work.filter(row=>row.owner==='1'),item],
              human:data.human.filter(row=>row.owner==='1'),revisions:['fixture-new'],
              generated:Date.UTC(2026,11,31,20),people:data.people.filter(person=>person.own)}},callback);
          }
          if(fixtureState.mode==='error') return respond({ok:false,error:'temporary'},callback);
          const indices=new Set(message.team?[0,1,2]:[0,1]);
          const value={...data,work:data.work.filter(row=>indices.has(row.tasks[0])),human:data.human.filter(r=>indices.has(r.task)),
            people:data.people.filter(p=>message.team||p.own)};
          if(fixtureState.mode==='empty') Object.assign(value,{work:[],human:[],tasks:[]});
          if(fixtureState.mode==='partial') Object.assign(value,{unavailable:true,incompleteOwners:['1']});
          if(fixtureState.mode==='corrected') {
            value.work=value.work.map(row=>row.key==='t1'?{...row,tokens:String(BigInt(row.tokens)+1000000000n)}:row);
            value.revisions=['fixture-corrected'];
            value.generated=Date.UTC(2026,11,31,21);
          }
          return respond({ok:true,data:value},callback);
        }
        if(message.type==='GET_TASK_WORK'){
          const {tasks,work}=data;
          const value={source:'git',tasks:tasks.map(task=>({...task,human:[]})),work,from:Date.UTC(2026,11,1),
            to:Date.UTC(2027,0,1),generated:data.generated,revisions:['fixture'],stale:false};
          return respond({ok:true,data:value},callback);
        }
        return send(message,...args);
      };
    },fixture(process.env.ANALYTICS_BIG_FIXTURE?2500:120));
    started=performance.now();
    await page.goto(base+'analytics/analytics.html#from=2026-12-01&to=2026-12-31');
    await expect(page.getByRole('heading',{name:'AI Analytics',exact:true})).toBeVisible();
    await expect(page.getByRole('heading',{name:'Human & AI collaboration'})).toBeVisible();
    await expect(page.locator('.kpi-value').nth(4)).toHaveText(process.env.ANALYTICS_BIG_FIXTURE?'1.67K':'80');
    timing.initial=performance.now()-started;
    await shot('overview');
    started=performance.now();
    await page.getByLabel('Agent',{exact:true}).selectOption('codex');
    await page.getByLabel('Model',{exact:true}).selectOption('provider/Exact-Model-v2');
    timing.twoFilters=performance.now()-started;
    started=performance.now();
    await page.getByRole('button',{name:'Tasks',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Work by task'})).toBeVisible();
    timing.switchView=performance.now()-started;
    await expect(page.getByLabel('Agent',{exact:true})).toHaveValue('codex');
    await expect(page.getByLabel('Model',{exact:true})).toHaveValue('provider/Exact-Model-v2');
    await page.getByLabel('Repository',{exact:true}).selectOption('example/pipeline');
    await expect(page.getByRole('table').first().getByText('AI execution')).toBeVisible();
    await shot('tasks');
    started=performance.now();
    await page.getByRole('button',{name:'Review ingestion and repair failed checkpoints'}).click();
    await expect(page.getByRole('heading',{name:'Requests linked to this task'})).toBeVisible();
    await expect(page.getByRole('link',{name:'Open task'})).toHaveAttribute('href','https://github.com/example/pipeline/issues/21');
    timing.drillDown=performance.now()-started;
    await shot('task-detail');
    await page.getByRole('button',{name:'Agents & Models',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Native resource consumption'})).toBeVisible();
    await expect(page.getByRole('button',{name:/provider\/Exact-Model-v2/})).toBeVisible();
    await page.getByRole('button',{name:/provider\/Exact-Model-v2/}).click();
    await expect(page.getByText('P90 measured request duration')).toBeVisible();
    await shot('agents-models');
    await page.getByRole('button',{name:'Timeline',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Activity by weekday & hour'})).toBeVisible();
    await page.getByLabel('Timeline date').fill('2026-12-03');
    await expect(page.getByRole('region',{name:'Execution lanes'})).toBeVisible();
    await shot('timeline');
    expect(await page.evaluate(()=>fixtureState.calls)).toBe(1);
    await page.evaluate(()=>{fixtureState.mode='changed';});
    await page.clock.fastForward(61000);
    await expect(page.locator('#source')).toHaveText(/Updated Dec 31, 09:00 PM/);
    expect(await page.evaluate(()=>fixtureState.calls)).toBe(2);
    await page.getByRole('button',{name:'Overview',exact:true}).click();
    const tokenKpi=page.locator('.kpi-item').nth(3);
    const priorTokens=await tokenKpi.getAttribute('title');
    const priorRequests=await page.locator('.kpi-value').nth(4).textContent();
    const exactNumber=/([0-9,]+)\.$/.exec(priorTokens);
    expect(exactNumber).not.toBeNull();
    const corrected=(BigInt(exactNumber[1].replaceAll(',',''))+1000000000n).toLocaleString('en');
    await page.evaluate(()=>{fixtureState.mode='corrected';});
    await page.clock.fastForward(61000);
    await expect(page.locator('#source')).toHaveText(/Updated Dec 31, 10:00 PM/);
    await expect(tokenKpi).toHaveAttribute('title',priorTokens.replace(exactNumber[1],corrected));
    await expect(page.locator('.kpi-value').nth(4)).toHaveText(priorRequests);
    expect(await page.evaluate(()=>fixtureState.calls)).toBe(3);
    await page.evaluate(()=>{fixtureState.mode='normal';});
    await page.getByRole('button',{name:'Timeline',exact:true}).click();
    await page.getByRole('button',{name:'Switch to dark theme'}).click();
    await expect(page.locator('html')).toHaveAttribute('data-clockoli-theme','dark');
    await shot('dark');
    await page.setViewportSize({width:405,height:850});
    await page.getByRole('button',{name:'Overview',exact:true}).click();
    await shot('narrow');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(406);
    await page.getByLabel('People',{exact:true}).selectOption('team');
    await expect(page.getByLabel('People',{exact:true}).locator('option[value="2"]')).toHaveText('Bob');
    await page.getByLabel('People',{exact:true}).selectOption('2');
    await page.getByLabel('Repository',{exact:true}).selectOption('');
    await page.getByLabel('Agent',{exact:true}).selectOption('');
    await page.getByLabel('Model',{exact:true}).selectOption('');
    await expect(page.getByRole('heading',{name:'Top AI-assisted tasks'})).toBeVisible();
    expect(await page.evaluate(()=>fixtureState.calls)).toBe(4);
    started=performance.now();
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();
    timing.unchangedRefresh=performance.now()-started;
    await page.evaluate(()=>{fixtureState.mode='partial';});
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.getByText(/Partial data\. Some branch/)).toBeVisible();
    await shot('partial');
    await page.evaluate(()=>{fixtureState.mode='error';});
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Analytics temporarily unavailable'})).toBeVisible();
    await shot('error');
    await page.evaluate(()=>{fixtureState.mode='empty';});
    await page.getByRole('button',{name:'Clear filters'}).click();
    await expect(page.getByRole('heading',{name:'No published AI activity for this period'})).toBeVisible();
    await shot('empty');
    await page.goto(base+'analytics/analytics.html?fixture=loading#fixtureLoad=1');
    await expect(page.getByRole('heading',{name:'Loading analytics'})).toBeVisible();
    await shot('loading');
    await page.setViewportSize({width:1440,height:1000});
    await page.goto(base+'tasks/tasks.html');
    await expect(page.getByRole('link',{name:'AI Analytics',exact:true})).toHaveAttribute('href','../analytics/analytics.html');
    await page.evaluate(async()=>{
      const data=await chrome.runtime.sendMessage({type:'GET_TASK_WORK'});
      const {taskWorkButton}=await import('/src/ui/task-work.js');
      const control=taskWorkButton(data.data,data.data.tasks[0].url);
      control.id='fixture-task-work';
      document.body.append(control);
    });
    await page.locator('#fixture-task-work').click();
    const dialog=page.getByRole('dialog');
    await expect(dialog.getByRole('link',{name:'View AI analytics'})).toHaveAttribute('href',/view=tasks/);
    await shot('top-task-dialog');
    await dialog.getByRole('link',{name:'View AI analytics'}).click();
    await expect(page.getByRole('heading',{name:'Requests linked to this task'})).toBeVisible();
    await page.goto(base+'times/times.html');
    const publishedDay=page.locator('.work-day').filter({hasText:/AI /}).and(page.getByRole('button',{name:/Human 2h.*Published to Git/}));
    await publishedDay.click();
    const dayDialog=page.getByRole('dialog');
    await expect(dayDialog.getByRole('link',{name:'View AI analytics'})).toHaveAttribute('href',/from=2026-12-22&to=2026-12-22&basis=local/);
    await shot('activity-detail');
    await dayDialog.getByRole('link',{name:'View AI analytics'}).click();
    await expect(page.locator('#range-label')).toHaveText(/Dec 22 · Europe\/Podgorica/);
    expect(errors).toEqual([]);
    if(process.env.ANALYTICS_MEASURE) console.log(JSON.stringify(timing));
  } finally {
    await context?.close();
    await rm(profile,{recursive:true,force:true});
  }
});
