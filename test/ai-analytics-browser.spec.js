import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePriceCatalog } from '../src/domain/ai-pricing.js';

const root = new URL('../', import.meta.url);
const time = Date.UTC(2026,11,23,15);
const task = (title, index, repo='pipeline') => {
  const url = 'https://github.com/example/'+repo+'/issues/'+index;
  return {id:'url:'+url,kind:'github_issue',url,title};
};
const fixture = () => {
  const tasks=[task('Recover incremental checkpoints',21),task('Review transport changes',22),task('Prepare onboarding',9,'setup')];
  const work=[],human=[];
  for (const [i,j,model] of [[1,0,'openai/example'],[2,0,'anthropic/example'],[3,1,'openai/example']]) {
    const start=time+i*60000,end=start+i*120000,request='r'+i;
    const common={request,tasks:[j],agent:'codex',at:start,end,model};
    work.push({...common,kind:'request',end:start},
      {...common,kind:'operation',key:'op'+i,interval:[start,end],duration:String(i*120000)},
      {...common,kind:'usage',key:'u'+i,basis:'native-response',input:String(i*100000),cached:'0',write:'0',output:'5',tokens:String(i*100000+5)});
    human.push({task:j,start:start-600000,end});
  }
  human.push({task:2,start:time,end:time+450000});
  const catalog=parsePriceCatalog({data:[{id:'openai/example',pricing:{prompt:'0.00001',completion:'0.00003'}}]});
  return {dataset:{source:'git',configured:true,tasks,work,human,incompleteOwners:[],revisions:['fixture-a'],generated:time},
    prices:{status:'ready',asOf:time,catalog}};
};

async function openBrowser() {
  const profile=await mkdtemp(join(tmpdir(),'clockoli-explorer-'));
  const context=await chromium.launchPersistentContext(profile,{
    channel:'chromium',headless:true,
    args:[`--disable-extensions-except=${root.pathname}`,`--load-extension=${root.pathname}`],
    viewport:{width:1440,height:1020},timezoneId:'Europe/Podgorica',
  });
  const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');
  await expect.poll(()=>context.pages().some(page=>page.url().endsWith('/src/options/options.html'))).toBe(true);
  return {context,base:'chrome-extension://'+new URL(worker.url()).host+'/src/',async close(){
    await context.close();await rm(profile,{recursive:true,force:true});
  }};
}

async function provide(page, fixture) {
  await page.addInitScript(fixture=>{
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);
    const inActivity=location.pathname==='/src/times/times.html';
    if (inActivity) {
      const attach=Element.prototype.attachShadow;
      Element.prototype.attachShadow=function(options){return attach.call(this,{...options,mode:'open'});};
    }
    globalThis.fixtureState={calls:0,mode:'normal'};
    const respond=(data,callback,ok=true)=>callback?(callback({ok,data}),undefined):Promise.resolve({ok,data});
    chrome.runtime.sendMessage=(message,...args)=>{
      const callback=args.find(x=>typeof x==='function');
      if (message.type==='GET_LOCAL_PREFERENCES') return respond({reportingUtc:false},callback);
      if (message.type==='GET_AI_PRICING') return respond(fixtureState.mode==='offline-price'
        ? {status:'unavailable'} : fixture.prices,callback);
      if (message.type==='LOAD_AI_ANALYTICS') {
        fixtureState.calls++;
        fixtureState.last=message;
        if (fixtureState.mode==='error') return respond(null,callback,false);
        const value={...fixture.dataset};
        if (fixtureState.mode==='corrected') {
          value.generated+=3600000;
          value.work=value.work.map(row=>row.key==='u1'
            ? {...row,tokens:String(BigInt(row.tokens)+10000n),input:String(BigInt(row.input)+10000n)}:row);
        }
        return respond(value,callback);
      }
      if (inActivity && message.type==='GET_ACTIVITY_VIEW_MODE') return respond({mode:'calendar'},callback);
      if (inActivity && message.type==='GET_TASK_WORK') return respond(fixture.activity,callback);
      if (inActivity && ['GET_PAGE_STATE','GET_STATE','LOAD_RECENT','LOAD_TIMES','LOAD_WEEK'].includes(message.type))
        return respond({configured:true,active:null,recent:fixture.entries,pendingWrites:[],pendingCount:0,projects:[]},callback);
      return send(message,...args);
    };
  },fixture);
}

test('Task Explorer compares tasks, preserves all model resources, and refreshes Git on the existing page', async () => {
  const browser=await openBrowser();
  try {
    const page=await browser.context.newPage(), errors=[];
    page.setDefaultTimeout(6500);
    page.on('pageerror', error=>errors.push(error.message));
    await page.clock.install({time:new Date(time+12*60000)});
    await provide(page,fixture());
    await page.goto(browser.base+'analytics/analytics.html#from=2026-12-22&to=2026-12-24');
    await expect(page.getByRole('heading',{name:'Task Explorer'})).toBeVisible();
    await expect(page.locator('#plot-summary')).toHaveText('2 of 3 tasks plotted');
    await expect(page.locator('#plot-note')).toContainText('1 without observed AI');
    await expect(page.locator('.plot-label').first()).toBeVisible();
    await expect(page.getByLabel('X axis')).toHaveValue('turns');
    await page.getByRole('button',{name:/Recover incremental checkpoints/}).click();
    await page.getByRole('button',{name:/Review transport changes/}).click();
    const comparison=page.locator('#comparison');
    await expect(comparison.getByRole('link',{name:'Review transport changes'})).toHaveAttribute('href','https://github.com/example/pipeline/issues/22');
    const first=comparison.locator('[data-metric=tokens]').first();
    await expect(first).toContainText('300.01K');
    await page.getByText('Model filter',{exact:true}).click();
    await page.getByLabel('Model',{exact:true}).selectOption('openai/example');
    await expect(first).toContainText('300.01K');
    await comparison.locator('.model-breakdown > summary').first().click();
    await expect(comparison.getByText('anthropic/example',{exact:true})).toBeVisible();
    await expect(comparison.locator('.model-strip')).toHaveCount(2);
    await page.getByLabel('Model distribution by').selectOption('execution');
    await expect(comparison.getByText('Share of measured execution time').first()).toBeVisible();
    await expect(comparison.locator('.model-focus[data-model-metric=execution]').first()).toBeVisible();
    await expect(comparison.locator('.model-breakdown[open]')).toHaveCount(1);
    await page.getByLabel('Model distribution by').selectOption('tokens');
    const widths=await comparison.locator('[data-metric=tokens] .resource-track > span').evaluateAll(
      bars=>bars.map(bar=>Number.parseFloat(bar.style.width)));
    expect(widths[0]).toBe(100);
    expect(widths[1]).toBeCloseTo(300005/300010*100);
    await comparison.getByText('Differences',{exact:true}).click();
    await expect(comparison.locator('.delta-list')).toContainText('−');
    await comparison.getByText('Differences',{exact:true}).click();
    await page.getByLabel('Axis preset').selectOption('cost');
    await expect(page.getByLabel('Y axis')).toHaveValue('cost');
    await expect(comparison.locator('[data-metric=cost]').first()).toContainText('Partial');
    await page.getByLabel('Y axis').selectOption('tokens');
    await page.getByLabel('Repository').selectOption('example/setup');
    await expect(page.locator('#plot-summary')).toHaveText('0 of 0 tasks plotted');
    await page.getByLabel('Repository').selectOption('');
    await page.getByLabel('Model',{exact:true}).selectOption('');
    await page.getByLabel('Find a task').fill('onboarding');
    await page.getByLabel('Select a task').selectOption('https://github.com/example/setup/issues/9');
    await page.getByRole('button',{name:'Add',exact:true}).click();
    await expect(comparison.getByRole('link',{name:'Prepare onboarding'})).toBeVisible();
    await page.getByRole('button',{name:'Remove Prepare onboarding'}).click();
    expect(await page.evaluate(()=>fixtureState.calls)).toBe(1);
    expect(await page.evaluate(()=>fixtureState.last)).not.toHaveProperty('team');
    await page.evaluate(()=>{fixtureState.mode='corrected';});
    await page.clock.fastForward(61000);
    await expect(first).toContainText('310.01K');
    await page.evaluate(()=>{fixtureState.mode='error';});
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.locator('#notice')).toContainText('Git refresh unavailable');
    await expect(first).toContainText('310.01K');

    await page.evaluate(()=>{fixtureState.mode='offline-price';});
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.locator('#pricing-date')).toContainText('unavailable');
    await expect(comparison).toBeVisible();
    await page.getByLabel('From',{exact:true}).fill('2026-12-24');
    await expect(page.locator('#plot-summary')).toHaveText('0 of 0 tasks plotted');
    await page.getByLabel('Find a task').fill('');
    await page.getByLabel('Period',{exact:true}).selectOption('history');
    await expect(page.locator('#plot-summary')).toHaveText('2 of 3 tasks plotted');
    expect(await page.evaluate(()=>fixtureState.last)).toEqual({type:'LOAD_AI_ANALYTICS',history:true});
    await expect(page.getByText(/All recorded history · Available in Git/)).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

test('real Git snapshot renders the Task Explorer and Activity resource details', async () => {
  test.skip(!process.env.CLOCKOLI_EXPLORER_REAL, 'Local private Git snapshot required');
  test.setTimeout(150000);
  const input=JSON.parse(await readFile(process.env.CLOCKOLI_EXPLORER_REAL,'utf8'));
  const folder=process.env.ANALYTICS_SCREENSHOTS;
  if(folder) await mkdir(folder,{recursive:true});
  const browser=await openBrowser();
  try {
    const page=await browser.context.newPage(), errors=[];
    page.setDefaultTimeout(6500);
    page.on('pageerror',error=>errors.push(error.message));
    await page.clock.install({time:new Date(input.dataset.generated+1800000)});
    await provide(page,input);
    const url=browser.base+'analytics/analytics.html#from=2026-11-24&to=2026-12-23';
    const shot=name=>folder?page.screenshot({path:join(folder,name+'.png'),fullPage:true}):Promise.resolve();
    const worker=browser.context.serviceWorkers()[0];
    const zoom=async factor=>{
      await worker.evaluate(async ({factor,url})=>{
        const [tab]=await chrome.tabs.query({url});
        await chrome.tabs.setZoom(tab.id,factor);
      },{factor,url:page.url().split('#')[0]});
      await expect.poll(()=>page.evaluate(()=>devicePixelRatio)).toBeCloseTo(factor,2);
    };
    async function layout(theme) {
      await expect(page.locator('html')).toHaveAttribute('data-clockoli-theme',theme);
      const measure=()=>page.evaluate(()=>{
        const overflow=[];
        const rect=el=>el.getBoundingClientRect();
        const across=(a,b)=>a.left<b.right-.5&&a.right>b.left+.5&&a.top<b.bottom-.5&&a.bottom>b.top+.5;
        const labels=[...document.querySelectorAll('.plot-label')].map(rect);
        for (const field of document.querySelectorAll('.profile-field,.profile-identity,.model-metrics,.filters,.axes')) {
          const box=rect(field);
          if (field.getClientRects().length && field.scrollWidth>field.clientWidth+1) overflow.push(field.className);
          for (const child of field.children) {
            if (!child.getClientRects().length || getComputedStyle(child).position==='absolute') continue;
            const r=rect(child);
            if (r.right>box.right+.75||r.left<box.left-.75) overflow.push(child.className||child.tagName);
          }
          const dt=field.querySelector(':scope > dt'), dd=field.querySelector(':scope > dd');
          if(dt&&dd&&across(rect(dt),rect(dd))) overflow.push('overlapping metric');
        }
        return {
        chart:document.querySelector('.explorer').getBoundingClientRect().toJSON(),
        inspector:document.querySelector('.inspector').getBoundingClientRect().toJSON(),
        available:document.querySelector('.analytics').clientWidth,
        client:document.documentElement.clientWidth,
        scroll:document.documentElement.scrollWidth,
        overflow,labelOverlap:labels.some((a,i)=>labels.slice(i+1).some(b=>across(a,b))),
      };});
      await expect.poll(async()=>{
        const {overflow,labelOverlap}=await measure();
        return {overflow,labelOverlap};
      }).toEqual({overflow:[],labelOverlap:false});
      const {chart,inspector,client,scroll,available}=await measure();
      expect(scroll).toBe(client);
      if(available>=1240) expect(chart.right).toBeLessThan(inspector.left);
      else expect(chart.bottom).toBeLessThan(inspector.top);
    }
    await page.emulateMedia({colorScheme:'light'});
    async function sweep(screenshotPrefix) {
      for (const theme of ['light','dark']) {
        const switchTheme=page.getByRole('button',{name:'Switch to '+theme+' theme'});
        if(await switchTheme.count()) await switchTheme.click();
        for (const width of [1024,1280,1440,1920]) {
          await page.setViewportSize({width,height:1020});
          for(const factor of [1,1.25]) {
            await zoom(factor);
            await layout(theme);
            if(screenshotPrefix && factor===1 && [1024,1440].includes(width)) await shot(screenshotPrefix+'-'+theme+'-'+width);
          }
        }
      }
      await zoom(1);
      await page.setViewportSize({width:1440,height:1020});
      await page.getByRole('button',{name:'Switch to light theme'}).click();
    }
    await page.goto(url);
    await expect(page.locator('#plot-summary')).toContainText('tasks plotted');
    await sweep('task-explorer');
    for (const [index,url] of input.selection.entries()) {
      const point=page.locator('.plot-point[data-point='+JSON.stringify(url)+']');
      if (await point.count()) await point.click();
      else {
        await page.getByLabel('Select a task').selectOption(url);
        await page.getByRole('button',{name:'Add',exact:true}).click();
      }
      if(index===0) await sweep();
    }
    await expect(page.locator('.task-profile')).toHaveCount(input.selection.length);
    await page.locator('h1').click();
    await shot('task-comparison-light-1440');
    const models=page.locator('.task-profile .model-breakdown');
    for (const model of await models.all()) await model.locator(':scope > summary').click();
    await expect(page.locator('.task-profile .model-breakdown[open]')).toHaveCount(input.selection.length);
    await page.locator('h1').click();
    await shot('model-breakdown-light-1440');
    await page.getByLabel('Model distribution by').selectOption('execution');
    await sweep('workspace');
    await page.getByRole('button',{name:'Clear selection'}).click();
    const all=await page.locator('#pick-task option').evaluateAll(options=>options.map(option=>option.value).filter(Boolean));
    for (const task of all) {
      await page.getByLabel('Select a task').selectOption(task);
      await page.getByRole('button',{name:'Add',exact:true}).click();
    }
    await expect(page.locator('.task-profile')).toHaveCount(all.length);
    await sweep();
    await page.setViewportSize({width:1024,height:1020});
    await zoom(1.25);
    const point=page.locator('.plot-point').first();
    await point.hover();
    const tip=await point.locator('+ .point-info').boundingBox();
    const space=await page.evaluate(()=>({w:document.documentElement.clientWidth,h:document.documentElement.clientHeight}));
    expect(tip.x).toBeGreaterThanOrEqual(0);
    expect(tip.y).toBeGreaterThanOrEqual(0);
    expect(tip.x+tip.width).toBeLessThanOrEqual(space.w);
    expect(tip.y+tip.height).toBeLessThanOrEqual(space.h);
    await zoom(1);
    await page.setViewportSize({width:1440,height:1020});
    await page.getByRole('button',{name:'Switch to dark theme'}).click();
    await page.goto(browser.base+'times/times.html');
    await expect(page.locator('.work-entry').first()).toBeVisible();
    await page.locator('.work-entry').first().click();
    const dialog=page.getByRole('dialog');
    await expect(dialog.getByText('Human turns',{exact:true})).toBeVisible();
    await dialog.locator('.model-breakdown > summary').click();
    await shot('activity-task-details-dark');
    await page.getByRole('button',{name:'Close details'}).click();
    await page.getByRole('button',{name:'Switch to light theme'}).click();
    await page.setViewportSize({width:1024,height:1020});
    await page.locator('.work-entry').first().click();
    await dialog.locator('.model-breakdown > summary').click();
    await dialog.getByLabel('Model distribution by').selectOption('cost');
    await expect(dialog.getByText('Share of estimated API cost')).toBeVisible();
    await shot('activity-task-details-light');
    await zoom(1.25);
    expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
