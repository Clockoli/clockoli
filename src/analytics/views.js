import { analyticsScope, breakdown, cacheShare, comparison, concurrency, metricDefinitions,
  modelLabel, taskKey, taskMeta } from '../domain/ai-analytics.js';
import { dayKey, dateWindow, offsetDay } from '../domain/ai-analytics-dates.js';
import { intervalOf, summarize } from '../domain/ai-work.js';
import {
  activityChart, activityHeat, agentLabel, button, choice, collaboration, dateOfLatest, dateText, definitions, durationDistribution,
  insightCards, kpis, link, node, number, panel, pct, ranking, scrollbox, taskName, time, timeText, timeline, title, tokenDetails, unknown, values,
} from './components.js';

const settings = (ctx, name, value) => ctx.update({[name]:value});
const sortedBy = (rows, get, descending) => [...rows].sort((a,b) => {
  const first=get(a), second=get(b);
  if (first == null || second == null) return first==null ? second==null?0:1 : -1;
  const ordering=typeof first==='string' ? first.localeCompare(second) : first<second?-1:first>second?1:0;
  return descending ? -ordering : ordering;
});

function chartPanel(ctx, scope, heading = 'Activity over time', description = 'Human tracking, cumulative AI execution and confirmed elapsed time.') {
  const options=node('div','inline-controls');
  options.append(choice('Group by',[['day','Day'],['week','Week'],['month','Month']],ctx.ui.grain,
    value=>settings(ctx,'grain',value)));
  options.append(choice('Show',[['time','Human & AI'],['agents','Agent execution'],['models','Model tokens']],ctx.ui.chart,
    value=>settings(ctx,'chart',value)));
  const root=panel(heading,description,options);
  root.append(activityChart(scope,ctx.dates,ctx.utc,ctx.ui.grain,ctx.ui.chart));
  return root;
}

function tablePanel(name, columns, rows, context, key, {limit=20, description='', controls=null, expandable=null}={}) {
  const sortKey=context.ui[key+'Sort']??columns.find(column=>column.default)?.id??columns[0].id;
  const current=columns.find(column=>column.id===sortKey)??columns[0];
  const desc=context.ui[key+'Descending']??current.numeric??false;
  const ordered=sortedBy(rows,current.get,desc);
  const pages=Math.max(1,Math.ceil(ordered.length/limit)), page=Math.min(context.ui[key+'Page']??0,pages-1);
  const root=panel(name,description,controls);
  if (!rows.length) {
    root.append(node('p','muted','No rows match these filters.'));
    return root;
  }
  const box=scrollbox('table-scroll',name), table=node('table'), thead=node('thead'), hdr=node('tr');
  for (const col of columns) {
    const head=node('th');
    head.scope='col';
    if (col.id===current.id) head.setAttribute('aria-sort',desc?'descending':'ascending');
    const label=col.label+(col.id===current.id?(desc?' ↓':' ↑'):'');
    head.append(button(label,()=>context.update({[key+'Sort']:col.id,[key+'Descending']:col.id===current.id?!desc:Boolean(col.numeric),[key+'Page']:0}),'text-button'));
    if (col.help) head.title=col.help;
    hdr.append(head);
  }
  thead.append(hdr);
  const body=node('tbody');
  for (const item of ordered.slice(page*limit,(page+1)*limit)) {
    const row=node('tr');
    for (const col of columns) {
      const value=col.get(item), cell=node('td',col.numeric?'number':col.cls);
      if (col.cell) cell.append(col.cell(item));
      else {
        cell.textContent=(col.format??String)(value??(col.format?null:unknown));
        if (value!=null && col.numeric) cell.title=col.format===time?time(value,true):col.format===number?number(value,false):cell.textContent;
      }
      row.append(cell);
    }
    body.append(row);
    if (expandable && item.key===context.ui[key+'Expanded']) {
      const expanded=node('tr','secondary'), cell=node('td');
      cell.colSpan=columns.length;
      cell.append(expandable(item));
      expanded.append(cell);
      body.append(expanded);
    }
  }
  table.append(thead,body);
  box.append(table);
  root.append(box);
  if (pages>1) {
    const controls=node('div','paginator');
    const back=button('Previous',()=>settings(context,key+'Page',page-1)), next=button('Next',()=>settings(context,key+'Page',page+1));
    back.disabled=page===0;
    next.disabled=page===pages-1;
    controls.append(back,node('span','muted',(page+1)+' / '+pages),next);
    root.append(controls);
  }
  return root;
}

const durationColumn=(get = item=>item.stats.duration) => ({id:'duration',label:'AI execution',get,format:time,
  help:metricDefinitions.duration,numeric:true,default:true});
const elapsedColumn={id:'elapsed',label:'AI elapsed',get:item=>item.stats.elapsed,format:time,help:metricDefinitions.elapsed,numeric:true};
const tokenColumn={id:'tokens',label:'Native tokens',get:item=>item.stats.tokens,format:number,help:metricDefinitions.tokens,numeric:true};
const requestColumn={id:'requests',label:'Requests',get:item=>item.stats.requests,format:number,help:metricDefinitions.requests,numeric:true};
const humanColumn={id:'human',label:'Human tracked',get:item=>item.humanTime,format:time,help:metricDefinitions.human,numeric:true};

function allTaskRows(ctx) {
  const keys = new Set([...ctx.scope.assisted,...ctx.scope.eligible]);
  const tasks = new Map();
  for (const task of ctx.data.tasks) {
    const key=taskKey(task);
    const prior=tasks.get(key);
    if (keys.has(key) && (!prior || title(prior)===prior.url && title(task)!==task.url)) tasks.set(key,task);
  }
  return [...tasks].map(([key,task])=>({task,key,...ctx.forTask(key)}));
}

function taskTable(ctx, compact = false) {
  const results = allTaskRows(ctx).filter(item=>!compact || item.assisted.size).filter(item=>
    compact || [title(item.task),item.key,taskMeta(item.task).repository].join(' ').toLowerCase().includes(ctx.ui.search.toLowerCase()));
  const columns = [
    {id:'task',label:'Task',get:item=>title(item.task),cell:item=>taskName(item.task,ctx.onTask)},
    humanColumn,durationColumn(),tokenColumn,
  ];
  if (!compact) columns.push(elapsedColumn,requestColumn,
    {id:'agents',label:'Agents',get:item=>[...item.namedAgents].map(agentLabel).sort().join(', ')||null},
    {id:'models',label:'Models',cls:'model-cell',get:item=>[...item.namedModels].sort().join(', ')||null},
    {id:'ratio',label:'AI / human',numeric:true,help:metricDefinitions.ratio,
      get:item=>item.humanTime&&item.stats.duration!=null?Number(item.stats.duration)/item.humanTime:null,format:value=>value==null?unknown:value.toFixed(2)+'×'});
  const controls=node('div','inline-controls');
  if (!compact) {
    const input=node('input');
    input.type='search';
    input.placeholder='Search tasks';
    input.value=ctx.ui.search;
    input.setAttribute('aria-label','Search tasks');
    input.addEventListener('input',()=>ctx.update({search:input.value,tasksPage:0},'search'));
    controls.append(input);
  } else controls.append(button('See all tasks',()=>ctx.go('tasks')));
  return tablePanel(compact?'Top AI-assisted tasks':'Work by task',columns,results,ctx,compact?'top':'tasks',{
    limit:compact?6:15,controls,description:compact?'Ranked by measured execution. Select a task to inspect its work.':
      'Task totals can share measurements. Global totals count each measurement once.',
  });
}

function distribution(ctx) {
  const controls=node('div','inline-controls');
  const model=ctx.ui.distribution==='model';
  const metric=ctx.ui.distributionMetric;
  controls.append(choice('Group',[['agent','Agents'],['model','Models']],ctx.ui.distribution,value=>settings(ctx,'distribution',value)));
  controls.append(choice('Rank by',[['duration','Execution'],['tokens','Native tokens'],['requests','Requests']],metric,
    value=>settings(ctx,'distributionMetric',value)));
  const root=panel('Resource distribution',model&&metric==='requests'?'Requests can appear under more than one model.':'Compare where confirmed AI resources went.',controls);
  root.append(ranking(model?ctx.models:ctx.agents,metric,{model}));
  root.append(button('Explore agents & models',()=>ctx.go('agents'),'text-button'));
  return root;
}

function periodComparison(ctx, scoped = ctx.scope, before = ctx.previous) {
  const root=panel('Period comparison','The preceding equivalent period uses the same filters.');
  const earlier=values(before,ctx.verified);
  const items=values(scoped,ctx.verified).map(([label,,value,format],index)=>[label,value,earlier[index][2],format]);
  const region=scrollbox('table-scroll','Current and preceding period'), table=node('table'), head=node('thead'), body=node('tbody'), hr=node('tr');
  for (const label of ['Metric','Selected period','Preceding period','Change']) {
    const cell=node('th','',label); cell.scope='col'; hr.append(cell);
  }
  head.append(hr);
  for(const [label,a,b,format] of items){
    const row=node('tr'), term=node('th','',label); term.scope='row'; row.append(term);
    for (const value of [format(a),format(b),ctx.verified?pct(comparison(a,b),true):unknown]) row.append(node('td','number',value));
    body.append(row);
  }
  table.append(head,body);
  region.append(table);
  root.append(region);
  return root;
}

export function overview(ctx) {
  const root=node('div','stack'), top=node('div','analytics-grid'), bottom=node('div','analytics-grid even');
  root.append(kpis(ctx.scope,ctx.previous,ctx.verified));
  top.append(chartPanel(ctx,ctx.scope),collaboration(ctx.scope));
  root.append(top);
  const insights=insightCards(ctx.scope,ctx.agents,ctx.models,ctx.verified?ctx.previous:null);
  bottom.append(distribution(ctx),insights??periodComparison(ctx));
  root.append(bottom,taskTable(ctx,true));
  if (insights) root.append(periodComparison(ctx));
  return root;
}

function parallelPanel(scope) {
  const root=panel('Parallel execution','Timestamped activity across distinct requests and agents.');
  const metrics=concurrency(scope.rows);
  const timing=scope.rows.filter(row=>intervalOf(row));
  const sum=timing.reduce((total,row)=>total+intervalOf(row)[1]-intervalOf(row)[0],0);
  root.append(definitions([
    ['Peak concurrent requests',number(metrics.peakRequests),metricDefinitions.parallel],
    ['Peak distinct agents',number(metrics.peakAgents)],
    ['Time with parallel requests',time(metrics.parallelRequests),metricDefinitions.parallel],
    ['Time with parallel agents',time(metrics.parallelAgents)],
    ['Average concurrent requests',metrics.meanRequests?.toFixed(2)??unknown,'Active request-interval sum divided by the union of these request intervals.'],
    ['Timestamped execution above elapsed',scope.stats.elapsed==null?unknown:time(Math.max(0,sum-scope.stats.elapsed)),
      'Sum of timestamped interval lengths minus their union, including overlap within a request.'],
    ...(scope.individualElapsed!=null&&new Set(timing.map(row=>row.owner)).size>1?
      [['Sum of individual elapsed',time(scope.individualElapsed),'Each person’s interval union is calculated separately before summing.']]:[]),
  ]));
  return root;
}

function taskRequests(ctx, scope) {
  const groups = new Map();
  for (const row of scope.rows) {
    // Shared resource rows stay in task/session totals, outside per-request amounts.
    if (row.kind === 'session_usage' || row.requests?.length > 1 || !row.request) continue;
    if (!groups.has(row.request)) groups.set(row.request, []);
    groups.get(row.request).push(row);
  }
  const items = [...groups].map(([key, rows]) => {
    const request = rows.find(row => row.kind === 'request');
    const when = request?.at ?? Math.min(...rows.map(row => intervalOf(row)?.[0] ?? row.end));
    return {key, when, stats:summarize(rows), agent:rows[0].agent, models:[...new Set(rows.map(row => row.model).filter(Boolean))],
      unallocated:rows.some(row=>row.mixed)};
  });
  return tablePanel('Requests linked to this task',[
    {id:'when',label:'Observed',default:true,numeric:true,get:item=>item.when,
      format:when=>dateText(dayKey(new Date(when),ctx.utc))+' · '+timeText(when,ctx.utc)},
    {id:'agent',label:'Agent',get:item=>agentLabel(item.agent)},
    {id:'model',label:'Observed models',cls:'model-cell',get:item=>[...item.models,...(item.unallocated?['Mixed · unallocated']:[])].join(', ')||null},
    durationColumn(), elapsedColumn, tokenColumn,
  ],items,ctx,'request',{limit:12,description:'Includes requests with missing measurements. Shared and session-level usage is included in task totals only.'});
}

function detailTask(ctx) {
  const key=ctx.ui.detail;
  const item=ctx.data.tasks.find(task=>taskKey(task)===key);
  if (!item) {
    const root=panel('Task unavailable','No record for this task in the loaded periods.');
    root.append(button('Back to tasks',()=>ctx.onTask('')));
    return root;
  }
  const scope=ctx.forTask(key), prior=ctx.forTask(key,true);
  const agents=breakdown(scope,ctx.data,'agent'), models=breakdown(scope,ctx.data,'model');
  const root=node('div','stack'), heading=panel(title(item),'Task analytics · '+(taskMeta(item).repository||'Tracked work'),
    button('Back to tasks',()=>ctx.onTask('')));
  if (/^https?:\/\//i.test(item.url)) {
    const open=link('Open task',item.url); open.target='_blank';open.rel='noreferrer noopener';heading.append(open);
  }
  root.append(heading,kpis(scope,prior,ctx.verified));
  const grid=node('div','analytics-grid');
  grid.append(chartPanel(ctx,scope),collaboration(scope));
  root.append(grid);
  const resources=node('div','analytics-grid even');
  const tokens=panel('Native token breakdown','Only provider-reported categories are shown.');
  tokens.append(tokenDetails(scope.stats));
  const tools=panel('Agents & models',scope.stats.incomplete?scope.stats.incomplete+' requests have incomplete measurements.':'');
  tools.append(ranking(agents,'duration'),node('h3','','Measured model tokens'),ranking(models,'tokens',{model:true}));
  resources.append(tokens,tools);
  root.append(resources);
  const insights=insightCards(scope,agents,models,ctx.verified?prior:null);
  if (insights) root.append(insights);
  const filtered={...ctx,scope,filters:{...ctx.filters,task:key}};
  root.append(dailyTimeline(filtered),taskRequests(ctx,scope),parallelPanel(scope),periodComparison(ctx,scope,prior));
  return root;
}

export function tasks(ctx) { return ctx.ui.detail ? detailTask(ctx) : taskTable(ctx); }

function usageSummary(item, ctx) {
  const box=node('div','stack');
  const groupScope={...ctx.scope,rows:item.rows,namedAgents:new Set(item.rows.map(row=>row.agent)),humanTime:null};
  const model=item.dimension==='model';
  const previous=breakdown(ctx.previous,ctx.data,item.dimension).find(row=>row.key===item.key);
  box.append(activityChart(groupScope,ctx.dates,ctx.utc,ctx.ui.grain,model?'models':'agents'));
  if (!model) {
    const models=breakdown(groupScope,ctx.data,'model');
    box.append(node('h3','','Models used'),ranking(models,'tokens',{model:true,limit:20}));
  }
  box.append(definitions([
    ['Execution share',ctx.scope.stats.duration>0n&&item.stats.duration!=null?pct(Number(item.stats.duration)/Number(ctx.scope.stats.duration)):unknown],
    ['Measured token share',ctx.scope.stats.tokens>0n&&item.stats.tokens!=null?pct(Number(item.stats.tokens)/Number(ctx.scope.stats.tokens)):unknown],
    ['Input cache share', item.agents.size===1?pct(cacheShare(item.rows)):unknown, metricDefinitions.cache],
    ['Median measured request duration',time(item.median)],
    ['Average measured request duration',time(item.average)],
    ['P90 measured request duration',time(item.p90)],
    ['Comparable tokens per execution hour',number(item.tokensPerHour)],
    ['Comparable tokens per request',number(item.tokensPerRequest)],
    ['Execution change vs prior period',ctx.verified?pct(comparison(item.stats.duration,previous?.stats.duration),true):unknown],
    ['Token change vs prior period',ctx.verified?pct(comparison(item.stats.tokens,previous?.stats.tokens),true):unknown],
  ]),tokenDetails(item.stats));
  const samples=item.durationSample;
  if (samples.length>1) {
    const dist=node('p','muted',`${number(samples.length)} timed requests range from ${time(samples[0])} to ${time(samples.at(-1))}. The median and P90 use this measured subset.`);
    box.append(durationDistribution(samples),dist);
  }
  return box;
}

export function agents(ctx) {
  const root=node('div','stack');
  const idCol=(key,model)=>({id:'name',label:model?'Model identifier':'Agent',get:item=>model?modelLabel(item.key):agentLabel(item.key),cls:'model-cell',
    cell:item=>{
      const expanded=ctx.ui[key+'Expanded']===item.key;
      const control=button((expanded?'− ':'+ ')+(model?modelLabel(item.key):agentLabel(item.key)),
        ()=>settings(ctx,key+'Expanded',expanded?'':item.key),'text-button');
      control.setAttribute('aria-expanded',String(expanded));
      return control;
    }});
  const groupCols=[
    durationColumn(),elapsedColumn,tokenColumn,requestColumn,
    {id:'tasks',label:'Tasks',numeric:true,format:number,get:item=>item.taskCount},
  ];
  root.append(tablePanel('Agents',[idCol('agents',false),...groupCols,
    {id:'models',label:'Known models',numeric:true,format:number,get:item=>item.models.size},
    {id:'shareTime',label:'Execution share',numeric:true,format:pct,get:item=>ctx.scope.stats.duration>0n&&item.stats.duration!=null?
      Number(item.stats.duration)/Number(ctx.scope.stats.duration):null},
    {id:'shareTokens',label:'Token share',numeric:true,format:pct,get:item=>ctx.scope.stats.tokens>0n&&item.stats.tokens!=null?
      Number(item.stats.tokens)/Number(ctx.scope.stats.tokens):null},
  ],ctx.agents,ctx,'agents',{description:'Expand an agent for usage over time, native metrics and the models it reported.',
    expandable:item=>usageSummary({...item,dimension:'agent'},ctx)}));
  root.append(tablePanel('Models',[idCol('models',true),
    {id:'agent',label:'Observed in',get:item=>[...item.agents].map(agentLabel).sort().join(', ')},...groupCols,
    {id:'median',label:'Median timed request',numeric:true,format:time,get:item=>item.median},
  ],ctx.models,ctx,'models',{description:'One request can use several models, so these request counts can overlap. Mixed and unknown resources remain separate.',
    expandable:item=>usageSummary({...item,dimension:'model'},ctx)}));
  const grid=node('div','analytics-grid even');
  const categories=panel('Native resource consumption','Reasoning can be included in output. The native total is used as reported.');
  categories.append(tokenDetails(ctx.scope.stats));
  const cache=panel('Measured input cache share','Cache reads ÷ (cache reads + non-cached input), for records reporting both. Each agent is shown separately.');
  const amounts=ctx.agents.map(agent=>[agentLabel(agent.key),pct(cacheShare(agent.rows)),metricDefinitions.cache]);
  cache.append(amounts.length?definitions(amounts):node('p','muted','No comparable input measurements.'));
  grid.append(categories,cache);
  root.append(grid);
  return root;
}

function dailyTimeline(ctx) {
  const last = dateOfLatest(ctx.scope,ctx.utc);
  const candidate = ctx.ui.day || last || ctx.dates.to;
  const day=candidate<ctx.dates.from?ctx.dates.from:candidate>ctx.dates.to?ctx.dates.to:candidate;
  const controls=node('div','inline-controls');
  const prev=button('Previous day',()=>settings(ctx,'day',offsetDay(day,-1))), next=button('Next day',()=>settings(ctx,'day',offsetDay(day,1)));
  const field=node('input'); field.type='date'; field.min=ctx.dates.from;field.max=ctx.dates.to;field.value=day;
  field.setAttribute('aria-label','Timeline date');
  field.addEventListener('change',()=>{if(field.validity.valid&&field.value) settings(ctx,'day',field.value);});
  prev.disabled=day===ctx.dates.from;
  next.disabled=day===ctx.dates.to;
  controls.append(prev,field,next);
  const root=panel('Execution timeline',dateText(day)+' · '+(ctx.utc?'UTC':'Local time')+' · Confirmed intervals only.',controls);
  const range=dateWindow({from:day,to:day},ctx.utc), scope=analyticsScope(ctx.data,range,ctx.filters);
  if (scope.tracked.length || scope.rows.some(row=>intervalOf(row))) root.append(timeline(ctx.data,scope,range,ctx.utc,ctx.onTask));
  else root.append(node('p','muted','No timestamped activity for this day.'));
  return root;
}

export function timelineView(ctx) {
  const root=node('div','stack'), grid=node('div','analytics-grid');
  const control=choice('Heatmap',[['ai','AI elapsed'],['human','Human tracked']],ctx.ui.heat,value=>settings(ctx,'heat',value));
  const heat=panel('Activity by weekday & hour','Each cell totals confirmed elapsed in that hour across the selected period.',control);
  heat.append(...activityHeat(ctx.scope,ctx.utc,ctx.ui.heat));
  grid.append(heat,parallelPanel(ctx.scope));
  root.append(dailyTimeline(ctx),grid);
  return root;
}
