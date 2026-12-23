import { analyticsScope, breakdown, indexAnalytics, modelLabel, taskKey, taskMeta } from '../domain/ai-analytics.js';
import { dateWindow, periodDates, presets, previousDates } from '../domain/ai-analytics-dates.js';
import { agentLabel, button, dateText, link, node, title } from './components.js';
import { agents, overview, tasks, timelineView } from './views.js';

const form=document.querySelector('#filters');
const root=document.querySelector('#analytics-content');
const source=document.querySelector('#source');
const alert=document.querySelector('#alerts');
const refreshButton=document.querySelector('#refresh');
const fields=form.elements;
const views={overview,tasks,agents,timeline:timelineView};
const initialUI={view:'overview',preset:'last30',person:'me',repository:'',task:'',agent:'',model:'',
  detail:'',search:'',grain:'day',chart:'time',distribution:'agent',distributionMetric:'duration',heat:'ai',day:''};
let ui={...initialUI};
let dataset=null;
let loaded=null;
let utc=false;
let preferredUtc=false;
let sequence=0;
let fetching=null;
let error='';
let dateError='';
let scopeCache=null;
let refreshNeeded=false;
let lastRefresh=0;

function options(field, choices, selected) {
  const available=new Set(choices.map(([value])=>value));
  const previous=Array.from(field.options).map(option=>[option.value,option.textContent]);
  if (JSON.stringify(previous)!==JSON.stringify(choices)) {
    field.replaceChildren(...choices.map(([value,text])=>{
      const option=node('option','',text);option.value=value;return option;
    }));
  }
  field.value=available.has(selected)?selected:choices[0]?.[0]??'';
}

function readRoute() {
  const hash=new URLSearchParams(location.hash.slice(1));
  utc=hash.get('basis')==='local'?false:preferredUtc;
  const validView=hash.get('view');
  const next={...initialUI,view:Object.hasOwn(views,validView)?validView:'overview'};
  for (const key of ['person','repository','task','agent','model','detail']) next[key]=hash.get(key)?.slice(0,400) || initialUI[key];
  const from=hash.get('from'), to=hash.get('to');
  if (dateWindow({from,to},utc)) Object.assign(next,{preset:'custom',from,to});
  else if (presets.some(([key])=>key===hash.get('preset')&&key!=='custom')) next.preset=hash.get('preset');
  return next;
}

function writeRoute(push) {
  const route=new URLSearchParams();
  if(utc!==preferredUtc) route.set('basis','local');
  for(const key of ['view','person','repository','task','agent','model','detail']) if (ui[key]!==initialUI[key] && ui[key]) route.set(key,ui[key]);
  if(ui.preset==='custom') { route.set('from',ui.from);route.set('to',ui.to); }
  else if(ui.preset!==initialUI.preset) route.set('preset',ui.preset);
  const hash=route.size?'#'+route.toString():'';
  if(hash!==location.hash) history[push?'pushState':'replaceState'](null,'',location.pathname+hash);
}

const dates=()=>ui.preset==='custom'?{from:ui.from,to:ui.to}:periodDates(ui.preset,new Date(),utc);
const team=()=>ui.person!=='me';
function wanted(datesToLoad) {
  const previous=previousDates(datesToLoad);
  return { start:dateWindow(previous,utc)?.start ?? dateWindow(datesToLoad,utc).start,
    end:dateWindow(datesToLoad,utc).end,team:team() };
}
const contains=(big,small)=>big && big.start<=small.start && big.end>=small.end && big.team===small.team;
const activeFilters=()=>({repository:ui.repository,task:ui.task,agent:ui.agent,model:ui.model,
  owner:!['me','team'].includes(ui.person)?ui.person:''});

function fillFilters(period) {
  const art=dataset?.tasks??[], rows=dataset?.work??[];
  const filter=activeFilters();
  const repositories = new Map();
  const labels = new Map();
  let agentChoices = new Set(), modelChoices = new Set();
  for (const task of art) {
    if (filter.owner && task.owner!==filter.owner) continue;
    const meta=taskMeta(task);
    if (meta.repository) repositories.set(meta.repository.toLowerCase(),meta.repository);
    if (!filter.repository || meta.repository.toLowerCase()===filter.repository) {
      const key=taskKey(task);
      const display=title(task);
      if (!labels.has(key) || labels.get(key)===key) labels.set(key,display);
    }
  }
  for(const row of rows){
    if(filter.owner&&row.owner!==filter.owner) continue;
    agentChoices.add(row.agent);
    if(row.kind!=='request') modelChoices.add(row.mixed?':mixed':row.model??':unknown');
  }
  const pinned=(entries,key,label)=>!key || entries.some(([value])=>value===key)?entries:[...entries,[key,label]];
  options(fields.preset,presets,ui.preset);
  options(fields.person,[['me','My activity'],...(dataset?.teamSupported!==false?[
    ['team','Team activity'],...((dataset?.people??[]).map(person=>[person.id,person.label+(person.own?' (me)':'')])
      .sort((a,b)=>a[1].localeCompare(b[1])))]:[])],ui.person);
  options(fields.repository,pinned([['','All repositories'],...[...repositories].sort((a,b)=>a[1].localeCompare(b[1]))],ui.repository,ui.repository),ui.repository);
  options(fields.task,pinned([['','All tasks'],...[...labels].sort((a,b)=>a[1].localeCompare(b[1]))],ui.task,ui.task),ui.task);
  options(fields.agent,pinned([['','All agents'],...[...agentChoices].sort().map(key=>[key,agentLabel(key)])],ui.agent,agentLabel(ui.agent)),ui.agent);
  options(fields.model,pinned([['','All models'],...[...modelChoices].sort().map(key=>[key,modelLabel(key)])],ui.model,modelLabel(ui.model)),ui.model);
  document.querySelector('#from-field').hidden=ui.preset!=='custom';
  document.querySelector('#to-field').hidden=ui.preset!=='custom';
  if (document.activeElement!==fields.from) fields.from.value=period.from;
  if (document.activeElement!==fields.to) fields.to.value=period.to;
  for (const trigger of document.querySelectorAll('[data-view]')) {
    if(trigger.dataset.view===ui.view) trigger.setAttribute('aria-current','page');
    else trigger.removeAttribute('aria-current');
  }
  document.querySelector('#range-label').textContent=(period.from===period.to?dateText(period.from):dateText(period.from)+' – '+dateText(period.to))+
    ' · '+(utc?'UTC':Intl.DateTimeFormat().resolvedOptions().timeZone);
  document.querySelector('#filter-label').textContent=['person','repository','task','agent','model']
    .filter(key=>ui[key]&&ui[key]!==initialUI[key]).map(key=>fields[key].selectedOptions[0]?.textContent).filter(Boolean).join(' · ');
}

function statePanel(heading, description, action) {
  const el=node('section','empty-panel');
  el.append(node('h2','',heading),node('p','',description));
  if(action) el.append(action);
  return el;
}

function context(period) {
  const range=dateWindow(period,utc), earlier=dateWindow(previousDates(period),utc)??{start:0,end:range.start};
  const filters=activeFilters();
  const key=JSON.stringify([period,utc,filters]);
  if (!scopeCache || scopeCache.key!==key) {
    const scope=analyticsScope(dataset,range,filters), previous=analyticsScope(dataset,earlier,filters);
    const tasks=new Map();
    scopeCache={key,scope,previous,agents:breakdown(scope,dataset,'agent'),models:breakdown(scope,dataset,'model'),
      forTask(id,before=false) {
        const taskCache=JSON.stringify([id,before]);
        if (!tasks.has(taskCache)) tasks.set(taskCache,analyticsScope(dataset,before?earlier:range,{...filters,task:id}));
        return tasks.get(taskCache);
      }};
  }
  const automaticGrain=range.end-range.start>160*86400000?'month':range.end-range.start>45*86400000?'week':'day';
  return {...scopeCache, data:dataset, dates:period, utc, filters, ui:{...ui,grain:ui.grainUser??automaticGrain},
    verified: !dataset.stale&&!dataset.unavailable&&!dataset.humanUnavailable&&!dataset.incompleteOwners?.length,
    update(patch,focus) {
      if (patch.grain) patch.grainUser=patch.grain;
      Object.assign(ui,patch);
      render(focus);
    }, go, onTask(key) { Object.assign(ui,{view:'tasks',detail:key});writeRoute(true);render(); focusView(); }};
}

function focusView() {
  const heading=root.querySelector('h2');
  if (heading) { heading.tabIndex=-1;heading.focus({preventScroll:true}); }
}

function render(trackFocus = '') {
  const period=dates();
  fillFilters(period);
  alert.className='';
  alert.textContent='';
  refreshButton.disabled=Boolean(fetching);
  const current=dataset && contains(loaded,wanted(period));
  root.setAttribute('aria-busy',String(Boolean(fetching)));
  if (dateError) { alert.className='notice';alert.textContent=dateError; }
  if (!current) {
    source.textContent=error?'Git data unavailable':'Loading published activity…';
    if (error==='auth') root.replaceChildren(statePanel('Connect Clockoli','Connect your Clockoli time repository to see confirmed AI activity.',
      link('Open Settings','../options/options.html')));
    else if (error) root.replaceChildren(statePanel('Analytics temporarily unavailable',
      'Clockoli could not read the selected Git scope. Your tracker and human reports are still available.',
      button('Try again',()=>void load(true))));
    else {
      const panel=statePanel('Loading analytics','Reading confirmed activity from Git.');
      panel.prepend(node('span','loading-marker'));
      root.replaceChildren(panel);
    }
    return;
  }
  if (!dataset.configured) {
    source.textContent='No connected repository';
    root.replaceChildren(statePanel('Connect a time repository','AI Analytics uses confirmed activity published to your Clockoli time repository.',
      link('Open Settings','../options/options.html')));
    return;
  }
  if (!dateError && (dataset.stale || dataset.unavailable || dataset.humanUnavailable || dataset.incompleteOwners?.length || error)) {
    alert.className='notice';
    alert.textContent=error||dataset.stale?'Showing the last available Git snapshot. Refresh is temporarily unavailable.':
      'Partial data. Some branch or human measurements could not be read.';
  }
  source.textContent=fetching?'Checking Git…':dataset.generated?
    'Updated '+new Intl.DateTimeFormat('en',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(dataset.generated):
    'Git snapshot';
  const ctx=context(period);
  if (!ctx.scope.rows.length && !ctx.scope.tracked.length && !ui.detail) {
    const filtered=Object.values(ctx.filters).some(Boolean);
    const unavailable=dataset.unavailable && !dataset.revisions?.length;
    root.replaceChildren(unavailable?statePanel('Could not read AI analytics','Check repository access or try again.',
      button('Try again',()=>void load(true))):filtered?
      statePanel('No activity matches these filters','Choose another period or clear filters.',button('Clear filters',clear)):
      statePanel('No published AI activity for this period',
        'AI Analytics connects confirmed agent activity to Clockoli tasks. Use Clockoli CLI to publish work, or choose dates with existing activity.',
        link('Get Clockoli CLI','https://github.com/Clockoli/cli/releases')));
    return;
  }
  if (!dataset.work.length && !dateError && !dataset.unavailable) {
    alert.className='notice';
    const setup=link('Get Clockoli CLI','https://github.com/Clockoli/cli/releases');
    alert.replaceChildren(document.createTextNode('No AI activity is published in these dates. Human tracking is shown for context. '),setup);
  }
  const focused = trackFocus==='search' ? root.querySelector('input[type=search]')?.selectionStart : null;
  const active=document.activeElement;
  const name=active?.getAttribute('aria-label');
  const text=active?.tagName==='BUTTON'?active.textContent:null;
  root.replaceChildren(views[ui.view](ctx));
  if (trackFocus==='search') {
    const input=root.querySelector('input[type=search]');input?.focus();
    if (focused!=null) {
      try { input.setSelectionRange(focused,focused); } catch { /* platform search control */ }
    }
  } else if (active && !active.isConnected && (name || text)) {
    const replacement=[...root.querySelectorAll('button,select,input')].find(el=>name?
      el.getAttribute('aria-label')===name:el.textContent.replace(/[ ↓↑]+$/,'')===text.replace(/[ ↓↑]+$/,''));
    replacement?.focus({preventScroll:true});
  }
}

async function load(force=false) {
  const period=dates();
  if (!dateWindow(period,utc)) return;
  const requested=wanted(period);
  if (!force && contains(loaded,requested)) { render();return; }
  if (fetching && contains(fetching,requested)) return;
  const read=contains(loaded,requested)?loaded:requested;
  const id=++sequence;
  fetching=read;
  error='';
  render();
  try {
    const result=await chrome.runtime.sendMessage({type:'LOAD_AI_ANALYTICS',from:read.start,to:read.end,team:read.team});
    if (id!==sequence) return;
    if (!result?.ok) throw new Error('Read unavailable');
    if (result.data==null) {dataset=null;loaded=null;scopeCache=null;error='auth';return;}
    if (!Array.isArray(result.data.work) || !Array.isArray(result.data.tasks) || !Array.isArray(result.data.human)) throw new Error('Incomplete response');
    const next=result.data;
    // The worker decides when a scoped cached Git snapshot may be displayed.
    next.taskIndex=indexAnalytics(next);
    dataset=next;
    loaded=read;
    scopeCache=null;
    lastRefresh=Date.now();
  } catch {
    if(id!==sequence) return;
    error='unavailable';
    dataset=null; loaded=null; scopeCache=null;
  } finally {
    if(id===sequence){
      fetching=null;
      render();
    }
  }
}

function go(view) {
  ui.view=view;
  ui.detail='';
  writeRoute(true);
  render();
  focusView();
}
function clear() {
  const view=ui.view;
  ui={...initialUI,view};
  utc=preferredUtc;
  dateError='';
  writeRoute(false);
  void load();
}

form.addEventListener('submit',event=>event.preventDefault());
form.addEventListener('change',event=>{
  const field=event.target;
  if (field.name==='preset') {
    if(field.value==='custom') Object.assign(ui,dates());
    ui.preset=field.value;
    ui.day='';
  } else if (field.name==='from'||field.name==='to') {
    const newDates={from:fields.from.value,to:fields.to.value};
    if(!dateWindow(newDates,utc)){
      dateError='Enter a valid date range of up to one year.';
      alert.className='notice';alert.textContent=dateError;return;
    }
    Object.assign(ui,newDates);
    ui.day='';
  } else {
    ui[field.name]=field.value;
    if (field.name==='repository') ui.task='';
    ui.tasksPage=0;
  }
  dateError='';
  writeRoute(false);
  void load();
});
for (const trigger of document.querySelectorAll('[data-view]')) trigger.addEventListener('click',()=>go(trigger.dataset.view));
document.querySelector('#clear').addEventListener('click',clear);
refreshButton.addEventListener('click',()=>void load(true));
window.addEventListener('popstate',()=>{ ui=readRoute();void load(); });
function refreshVisible() {
  if(!document.hidden && (refreshNeeded || Date.now()-lastRefresh>=55000)) {
    refreshNeeded=false;
    void load(true);
  }
}
window.addEventListener('focus',refreshVisible);
window.addEventListener('pageshow',event=>{if(event.persisted)refreshVisible();});
document.addEventListener('visibilitychange',refreshVisible);
setInterval(refreshVisible,60000);

chrome.storage?.onChanged?.addListener((changes, area)=>{
  // Auth/destination changes can invalidate the browser-side copy as well as the Git cache.
  if(area==='local'&&Object.keys(changes).some(key=>/auth|destination|config/i.test(key))) {
    dataset=null;loaded=null;scopeCache=null; fetching=null; ++sequence;
    refreshNeeded=true;
    if(!document.hidden) refreshVisible();
  }
});

async function start() {
  try {
    const preferences=await chrome.runtime.sendMessage({type:'GET_LOCAL_PREFERENCES'});
    preferredUtc=preferences?.ok&&preferences.data?.reportingUtc===true;
  } catch { /* use the standard local calendar if preferences are unavailable */ }
  ui=readRoute();
  void load();
}
void start();
