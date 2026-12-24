import { dateWindow, periodDates, presets } from '../domain/ai-analytics-dates.js';
import { filterProfiles, metricOptions, metricValue, modelLabel, taskIdentity, taskProfiles } from '../domain/task-explorer.js';
import { pricingOrigin } from '../domain/ai-pricing.js';
import { comparison, scatter } from './views.js';
import { button, externalLink, node, setOptions } from './components.js';

const form=document.querySelector('#filters'), fields=form.elements;
const plot=document.querySelector('#plot'), notice=document.querySelector('#notice');
const source=document.querySelector('#source'), refresh=document.querySelector('#refresh');
const axisX=document.querySelector('#axis-x'), axisY=document.querySelector('#axis-y'), scale=document.querySelector('#axis-scale');
const axisPreset=document.querySelector('#axis-preset');
const picker=document.querySelector('#pick-task'), add=document.querySelector('#pick-add');
const coverageDetails=document.querySelector('#coverage-details'), coverageList=document.querySelector('#coverage-list');
const enablePrices=document.querySelector('#enable-prices'), pricingDate=document.querySelector('#pricing-date');
const route=new URLSearchParams(location.hash.slice(1));
const initialTask=taskIdentity(route.get('task'))?.url;
const ui={ selected:initialTask?[initialTask]:[], repository:'',model:'',search:'', x:'turns', y:'tokens', scale:'auto', modelMetric:'tokens' };
let utc=false, prices=null, dataset=null, profiles=[], activeRange=null, loadedRange=null;
let generation=0, requestInFlight=false, lastRefresh=0, failed=false, preferencesReady=false, chosenAxes=false;
let focusPoint=null, lastPlotSize='';
const custom={from:route.get('from'),to:route.get('to')};
const send=message=>chrome.runtime.sendMessage(message);
const option=(...args)=>setOptions(...args);

function readPeriod() {
  const period=fields.preset.value==='custom' ? {from:fields.from.value,to:fields.to.value}
    : periodDates(fields.preset.value,new Date(),utc);
  for(const name of ['from','to']) {
    document.querySelector('#'+name+'-field').hidden=fields.preset.value!=='custom';
    if(fields.preset.value!=='custom') fields[name].value=period[name];
  }
  if (fields.preset.value==='history') return {history:true,label:'All recorded history · Available in Git'};
  const range=dateWindow(period,utc);
  if(range) return {...range,label:period.from+' – '+period.to+' · '+(utc?'UTC':'Local time')};
  return null;
}

function plotStatus(text) {
  plot.replaceChildren(node('div','plot-empty',text));
  coverageDetails.hidden=true;
  for(const id of ['plot-summary','plot-note','scale-note']) document.querySelector('#'+id).textContent='';
}

function draw() {
  axisPreset.value=ui.x==='turns'&&['tokens','cost','human'].includes(ui.y)?ui.y:'';
  if(!dataset || !loadedRange || activeRange?.history!==loadedRange.history || !loadedRange.history && (activeRange?.start!==loadedRange.start || activeRange?.end!==loadedRange.end)) {
    plotStatus(failed?'Task data is unavailable for this period. Try Refresh.':'Reading confirmed work from Git…');
    comparison(document.querySelector('#comparison'),[],{});
    picker.replaceChildren();
    add.disabled=true;
    return;
  }
  const models=[...new Set(profiles.flatMap(p=>p.models.map(row=>row.model)))].sort();
  const repositories=new Map(profiles.map(p=>[p.repository.toLowerCase(),p.repository]));
  if (ui.repository && !repositories.has(ui.repository)) ui.repository='';
  if (ui.model && !models.includes(ui.model)) ui.model='';
  option(fields.repository,[['','All repositories'],...[...repositories].sort()],ui.repository);
  option(fields.model,[['','All models'],...models.map(model=>[model,modelLabel(model)])],ui.model);
  form.querySelector('.secondary-filter summary').textContent=ui.model?'Model · '+modelLabel(ui.model):'Model filter';
  const visible=filterProfiles(profiles,ui);
  const selected=ui.selected.map(url=>profiles.find(task=>task.url===url)).filter(Boolean);
  const choices=visible.filter(task=>!ui.selected.includes(task.url));
  const keep=choices.some(task=>task.url===picker.value)?picker.value:'';
  option(picker,[['','Choose a task…'],...choices.map(p=>[p.url,p.reference+' · '+p.title])],keep);
  add.disabled=!keep;
  if(!dataset.configured) plotStatus('Connect your Clockoli time repository in Settings to explore tasks.');
  else {
    const result=scatter(plot,visible,{...ui,toggle,cluster:openCluster,width:plot.clientWidth});
    document.querySelector('#plot-summary').textContent=result.count+' of '+visible.length+' tasks plotted';
    const noAI=result.excluded.filter(({task})=>!task.hasAI).length;
    const unmeasured=result.excluded.length-noAI;
    document.querySelector('#plot-note').textContent=[
      noAI ? noAI+' without observed AI' : '', unmeasured ? unmeasured+' missing an axis measurement' : '',
    ].filter(Boolean).join(' · ') || 'Select a point to compare.';
    coverageDetails.hidden=!result.excluded.length;
    coverageList.replaceChildren(...result.excluded.map(({task,missing})=>node('li','',
      task.reference+' · '+task.title+' — '+(task.hasAI?missing.join(', ')+' unavailable':'No observed AI in this scope'))));
    document.querySelector('#scale-note').textContent=result.log ? result.log+' axis uses logarithmic spacing. Measured zero stays visible.' : '';
  }
  comparison(document.querySelector('#comparison'), selected,{
    remove:toggle, clear:()=>{ui.selected=[];draw();}, period:loadedRange.label,
    modelMetric:ui.modelMetric,setModelMetric:value=>{
      ui.modelMetric=value;draw();
      document.querySelector('.comparison-model-controls select')?.focus({preventScroll:true});
    },
  });
  if(focusPoint) {
    [...plot.querySelectorAll('[data-point]')].find(el=>el.dataset.point===focusPoint)?.focus({preventScroll:true});
    focusPoint=null;
  }
}

function toggle(url) {
  if (document.activeElement?.dataset.point) focusPoint=document.activeElement.dataset.point;
  ui.selected=ui.selected.includes(url)?ui.selected.filter(key=>key!==url):[...ui.selected,url];
  draw();
}

function openCluster(tasks) {
  const current=document.activeElement?.dataset.point;
  const dialog=node('dialog','cluster-dialog');
  dialog.setAttribute('aria-labelledby','cluster-title');
  const heading=node('h2','','Tasks at this position'); heading.id='cluster-title'; dialog.append(heading);
  for(const task of tasks) {
    const row=node('div','cluster-task');
    row.append(externalLink(task.reference+' · '+task.title,task.url));
    const select=button(ui.selected.includes(task.url)?'Remove':'Compare',()=>{
      toggle(task.url);
      const pressed=ui.selected.includes(task.url);
      select.textContent=pressed?'Remove':'Compare';
      select.setAttribute('aria-pressed',String(pressed));
    });
    select.setAttribute('aria-pressed',String(ui.selected.includes(task.url)));
    row.append(select); dialog.append(row);
  }
  dialog.append(button('Done',()=>dialog.close()));
  dialog.addEventListener('close',()=>{
    dialog.remove();
    if(current) [...plot.querySelectorAll('[data-point]')].find(el=>el.dataset.point===current)?.focus({preventScroll:true});
  },{once:true});
  document.body.append(dialog);dialog.showModal();
}

function status() {
  const warnings=[];
  if (failed) warnings.push('Git refresh unavailable.');
  if (dataset?.stale) warnings.push('Showing the last readable Git snapshot.');
  if (dataset?.humanUnavailable || dataset?.incompleteOwners?.length) warnings.push('Some human time is unavailable.');
  if (dataset?.unavailable) warnings.push('Some Git data is unavailable.');
  if (requestInFlight && !dataset) source.textContent='Reading Git…';
  else if (dataset?.generated) source.textContent='Updated '+new Date(dataset.generated).toLocaleString('en',{
    month:'short',day:'numeric',hour:'numeric',minute:'2-digit',...(utc&&{timeZone:'UTC'}),
  });
  else source.textContent='';
  notice.hidden=!warnings.length;
  notice.textContent=warnings.join(' ');
  plot.setAttribute('aria-busy',String(requestInFlight));
  refresh.disabled=requestInFlight;
}

function recompute() {
  if (!dataset || !loadedRange) return;
  profiles=taskProfiles(dataset,loadedRange,prices?.catalog);
  if (!chosenAxes && profiles.length) {
    const pairs=[['turns','tokens'],['human','execution'],['human','tokens'],['human','human']];
    const [x,y]=pairs.find(([a,b])=>profiles.some(task=>metricValue(task,a)!=null&&metricValue(task,b)!=null))??pairs[0];
    ui.x=axisX.value=x;ui.y=axisY.value=y;
    chosenAxes=true;
  }
  draw();
}

async function load() {
  if(!preferencesReady) return;
  const range=readPeriod(), token=++generation;
  if (!range) {
    activeRange=null;
    requestInFlight=false;
    status();
    notice.hidden=false; notice.textContent='Choose a valid date range of up to 366 days.';
    plotStatus('Choose a date range to explore tasks.');
    comparison(document.querySelector('#comparison'),[],{});
    return;
  }
  activeRange=range;
  requestInFlight=true;
  lastRefresh=Date.now();
  failed=false;
  status();draw();
  try {
    const query=range.history ? {history:true} : {from:range.start,to:range.end};
    const result=await send({type:'LOAD_AI_ANALYTICS',...query});
    if(token!==generation) return;
    if (!result?.ok) throw new Error('Git refresh unavailable');
    dataset=result.data??{tasks:[],work:[],configured:false};
    loadedRange=range.history ? {...range,start:dataset.from??0,end:dataset.to??Date.now()+1} : range;
    recompute();
  } catch {
    if(token!==generation) return;
    failed=true;
    draw();
  } finally {
    if(token===generation) {requestInFlight=false;status();}
  }
}

async function readPrices() {
  try { prices=(await send({type:'GET_AI_PRICING'}))?.data; }
  catch { prices=null; }
  pricingDate.textContent=prices?.asOf ? ' · Snapshot '+new Date(prices.asOf).toLocaleDateString('en',{
    month:'short',day:'numeric',year:'numeric',
  })+(prices.status==='stale'?' (cached)':'') : prices?.status==='unavailable'?' · Temporarily unavailable':'';
  enablePrices.hidden=prices?.status!=='disabled';
  recompute();
}

form.addEventListener('submit',event=>event.preventDefault());
form.addEventListener('change',event=>{
  const field=event.target.name;
  if(['preset','from','to'].includes(field)) void load();
  if(['model','repository'].includes(field)){ui[field]=event.target.value;draw();}
});
fields.search.addEventListener('input',()=>{ui.search=fields.search.value;draw();});
for(const [select,key] of [[axisX,'x'],[axisY,'y'],[scale,'scale']]) select.addEventListener('change',()=>{
  ui[key]=select.value;chosenAxes=true;draw();
});
axisPreset.addEventListener('change',()=>{
  if(!axisPreset.value) {
    axisX.focus();
    draw();
    return;
  }
  ui.x=axisX.value='turns';
  ui.y=axisY.value=axisPreset.value;
  chosenAxes=true;
  draw();
});
picker.addEventListener('change',()=>{add.disabled=!picker.value;});
add.addEventListener('click',()=>{if(picker.value)toggle(picker.value);});
refresh.addEventListener('click',()=>{void load();void readPrices();});
enablePrices.addEventListener('click',async()=>{
  try {
    if (await chrome.permissions.request({origins:[pricingOrigin]})) await readPrices();
  } catch { /* The existing browser grant may be declined. */ }
});
const refreshVisible=()=>{
  if(document.visibilityState!=='visible'||requestInFlight||Date.now()-lastRefresh<60000) return;
  void load();void readPrices();
};
document.addEventListener('visibilitychange',refreshVisible);
window.addEventListener('focus',refreshVisible);
setInterval(refreshVisible,60000);
function redrawPlotOnResize() {
  const size=[plot.clientWidth,plot.clientHeight,devicePixelRatio].join('|');
  if (size===lastPlotSize) return;
  lastPlotSize=size;
  draw();
}
new ResizeObserver(redrawPlotOnResize).observe(plot);
window.addEventListener('resize',redrawPlotOnResize);

async function initialize() {
  option(axisX,metricOptions,ui.x);
  option(axisY,metricOptions,ui.y);
  option(fields.preset,[...presets.slice(0,-1),['history','All recorded history'],presets.at(-1)],'last30');
  try {
    const prefs=await send({type:'GET_LOCAL_PREFERENCES'});
    utc=route.get('basis')!=='local'&&prefs?.data?.reportingUtc===true;
  } catch { /* A fresh extension still uses the local date basis. */ }
  if(dateWindow(custom,utc)) {
    fields.preset.value='custom';fields.from.value=custom.from;fields.to.value=custom.to;
  }
  preferencesReady=true;
  await Promise.all([load(), readPrices()]);
}
void initialize();
