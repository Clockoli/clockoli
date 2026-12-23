import { cacheShare, comparison, heatmap, metricDefinitions, modelLabel, taskKey, taskMeta } from '../domain/ai-analytics.js';
import { dayKey, dateBuckets } from '../domain/ai-analytics-dates.js';
import { inRange, intervalOf, summarize } from '../domain/ai-work.js';

const shortNumbers = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:2 });
const fullNumbers = new Intl.NumberFormat('en');
export const unknown = '—';
const agentNames={ codex:'Codex', hermes:'Hermes', claude:'Claude Code', opencode:'OpenCode' };
export const agentLabel = id => Object.hasOwn(agentNames,id) ? agentNames[id] :
  (id ? id.replace(/^./,value=>value.toUpperCase()) : 'Unknown');
export const pct = (value, signed = false) => value == null || !Number.isFinite(value) ? unknown :
  new Intl.NumberFormat('en',{style:'percent',maximumFractionDigits:1,signDisplay:signed?'exceptZero':'auto'}).format(value);
export const number = (value, compact = true) => value == null ? unknown : (compact ? shortNumbers : fullNumbers).format(value);
export const humanColor = 'var(--human-color)';
export const aiColor = 'var(--execution-color)';
export const elapsedColor = 'var(--elapsed-color)';
export function seriesColor(value) {
  let hash=0;
  for (const char of value) hash=(Math.imul(hash,31)+char.codePointAt(0))>>>0;
  return 'var(--palette-'+(hash%6+1)+')';
}

export function time(value, exact = false) {
  if (value == null) return unknown;
  const milliseconds = typeof value === 'bigint' ? value : BigInt(Math.max(0,Math.round(value)));
  const h=milliseconds/3600000n, m=milliseconds/60000n%60n, s=milliseconds/1000n%60n;
  if (exact) return h+':'+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0')+'.'+String(milliseconds%1000n).padStart(3,'0');
  return [h ? h+'h' : '', m ? m+'m' : '', !h && !m ? s ? s+'s' : milliseconds ? '<1s' : '0m' : ''].filter(Boolean).join(' ');
}

export const timeText = (at, utc = false) => new Intl.DateTimeFormat('en',{hour:'2-digit',minute:'2-digit',
  hourCycle:'h23',...(utc && {timeZone:'UTC'})}).format(at);
export const dateText = key => new Intl.DateTimeFormat('en',{month:'short',day:'numeric',timeZone:'UTC'}).format(new Date(key+'T00:00:00Z'));
export const title = task => task.title || task.url || task.id;

export function node(tag, cls = '', value) {
  const element = document.createElement(tag);
  if (cls) element.className=cls;
  if (value != null) element.textContent=value;
  return element;
}

export function button(label, action, cls = '') {
  const el=node('button',cls,label);
  el.type='button';
  el.addEventListener('click',action);
  return el;
}

export function link(label, href) {
  const el=node('a','',label);
  el.href=href;
  return el;
}

export function choice(label, values, selected, action) {
  const container=node('label','',label);
  const field=node('select');
  field.setAttribute('aria-label',label);
  for (const [value,text] of values) {
    const option=node('option','',text);
    option.value=value;
    field.append(option);
  }
  field.value=selected;
  field.addEventListener('change',()=>action(field.value));
  container.append(field);
  return container;
}

export function panel(heading, description = '', controls) {
  const root=node('section','panel'), header=node('header','panel-header'), copy=node('div');
  copy.append(node('h2','',heading));
  if (description) copy.append(node('p','',description));
  header.append(copy);
  if (controls) header.append(controls);
  root.append(header);
  return root;
}

export function scrollbox(cls, label) {
  const root=node('div',cls);
  root.tabIndex=0;
  root.setAttribute('role','region');
  root.setAttribute('aria-label',label);
  return root;
}

export function definitions(pairs) {
  const list=node('dl','definition-list');
  for (const [label,value,help] of pairs) {
    const term=node('dt','',label);
    if (help) term.title=help;
    list.append(term,node('dd','',value));
  }
  return list;
}

export function values(scope, verified = true) {
  const stats=scope.stats;
  return [
    ['Human tracked','human',scope.humanTime,time],
    ['AI execution','duration',stats.duration ?? (verified && !scope.rows.length ? 0n : null),time],
    ['AI elapsed','elapsed',stats.elapsed ?? (verified && !scope.rows.length ? 0 : null),time],
    ['Native tokens','tokens',stats.tokens ?? (verified && !scope.rows.length ? 0n : null),number],
    ['AI requests','requests',stats.requests,number],
    ['AI-assisted tasks','assisted',scope.assisted.size,number],
  ];
}

export function kpis(scope, previous, verified) {
  const root=node('section','panel kpi');
  const before=values(previous,verified);
  for (const [i,[label,key,val,display]] of values(scope,verified).entries()) {
    const cell=node('div','kpi-item');
    const exact = val == null ? 'Not measured in this scope' : display===time ? time(val,true) : number(val,false);
    cell.append(node('div','kpi-label',label),node('strong','kpi-value',display(val)));
    cell.title=metricDefinitions[key]+' '+exact+'.';
    cell.setAttribute('aria-description',metricDefinitions[key]+' '+exact+'.');
    const context=node('div','kpi-context');
    const delta=verified ? comparison(val,before[i][2]) : null;
    if (delta != null) context.append(node('span','kpi-delta',pct(delta,true)),document.createTextNode(' vs prior period'));
    else if (verified && val != null && Number(val)>0 && before[i][2]!=null && Number(before[i][2])===0) context.textContent='Prior period: '+before[i][3](before[i][2]);
    else if (val == null) context.textContent='Not measured';
    if (context.textContent) cell.append(context);
    const evidence = key==='requests' && scope.stats.incomplete ? scope.stats.incomplete+' with incomplete measurements' :
      key==='assisted' && scope.assistedShare!=null ? pct(scope.assistedShare)+' of human-tracked tasks' :
      key==='duration' && scope.namedAgents.size ? number(scope.namedAgents.size)+' active agents' :
      key==='tokens' && scope.namedModels.size ? number(scope.namedModels.size)+' known models' : '';
    if (evidence) cell.append(node('div','kpi-context kpi-evidence',evidence));
    root.append(cell);
  }
  return root;
}

function legend(series) {
  const list=node('div','legend');
  for (const item of series) {
    const entry=node('span','',item.name), icon=node('span','swatch');
    icon.style.setProperty('--series',item.color);
    entry.prepend(icon);
    list.append(entry);
  }
  return list;
}

export function activityChart(scope, dates, utc, grain, mode) {
  const buckets=dateBuckets(dates,utc,grain);
  const agents=[...scope.namedAgents].sort();
  const series=mode==='agents' ? agents.map(agent=>({name:agentLabel(agent),color:seriesColor(agent),agent})) :
    mode==='models' ? [...new Set(scope.rows.filter(row=>row.kind!=='request').map(row=>row.mixed?':mixed':row.model??':unknown'))]
      .map(model=>({name:modelLabel(model),color:seriesColor(model),model})) :
      [{name:'Human tracked',color:humanColor},{name:'AI execution',color:aiColor},{name:'AI elapsed',color:elapsedColor}];
  const modelMode=mode==='models';
  const samples=buckets.map(bucket=>{
    const rows=inRange(scope.rows,bucket.start,bucket.end);
    const {duration,elapsed} = summarize(rows);
    const human = scope.humanTime == null ? null : scope.tracked.reduce((sum,row)=>
      sum+Math.max(0,Math.min(bucket.end,row.end)-Math.max(bucket.start,row.start)),0);
    if (mode==='agents') return series.map(({agent})=>summarize(rows.filter(row=>row.agent===agent)).duration);
    if (modelMode) return series.map(({model})=>summarize(rows.filter(row=>row.kind!=='request' &&
      (row.mixed?':mixed':row.model??':unknown')===model)).tokens);
    return [human, duration, elapsed];
  });
  const display=modelMode?number:time;
  const maximum=Math.max(...samples.flat().map(value=>Number(value??0)),modelMode?1:3600000);
  if (!series.length || !samples.some(sample=>sample.some(value=>value!=null && Number(value)>0))) {
    return node('p','muted','No measured '+(modelMode?'tokens':'time')+' in this view.');
  }
  const chart=node('div'), scroll=scrollbox('chart-scroll','Time series'), grid=node('div','bar-chart'), axis=node('div','chart-axis');
  const body=node('div','chart-body'), detail=node('p','chart-detail','Select or focus a bar for its value.');
  detail.setAttribute('aria-live','polite');
  grid.style.setProperty('--chart-width',Math.max(0,buckets.length*Math.max(26,series.length*7))+'px');
  body.style.setProperty('--columns',buckets.length);
  for (const frac of [1,.75,.5,.25,0]) axis.append(node('span','',display(maximum*frac)));
  for (const [i,bucket] of buckets.entries()) {
    const column=node('div','chart-bucket'), plot=node('div','chart-plot');
    const label=bucket.from===bucket.to ? dateText(bucket.from) : dateText(bucket.from)+' – '+dateText(bucket.to);
    for (const [j,item] of series.entries()) {
      const value=samples[i][j];
      const described=label+' · '+item.name+' · '+(value==null?'Not measured':modelMode?number(value,false):time(value,true));
      const bar=button('',()=>{ detail.textContent=described; },'chart-bar');
      bar.title=described;
      bar.setAttribute('aria-label',described);
      bar.addEventListener('focus',()=>{ detail.textContent=described; });
      if (value==null || !Number(value)) { bar.hidden=true; }
      bar.style.setProperty('--series',item.color);
      bar.style.setProperty('--height', (Number(value??0)/maximum*100)+'%');
      plot.append(bar);
    }
    const shown=buckets.length<=9 || i%Math.ceil(buckets.length/7)===0 || i===buckets.length-1;
    const date=node('div','chart-groups');
    if (shown) date.append(node('span','',dateText(bucket.from)));
    date.title=label;
    column.append(plot,date);
    body.append(column);
  }
  grid.append(axis,body);
  scroll.append(grid);
  chart.append(legend(series),scroll,detail);
  return chart;
}

export function ranking(entries, metric, opts = {}) {
  const get=entry=>entry.stats[metric];
  const shown=entries.filter(entry=>get(entry)!=null).sort((a,b)=>get(a)<get(b)?1:get(a)>get(b)?-1:0).slice(0,opts.limit??7);
  const list=node('ul','rank-list'), format=metric==='duration'?time:number;
  const max=Number(get(shown[0]??{stats:{}}))||1;
  if (!shown.length) return node('p','muted','No comparable measurements for this metric.');
  for (const item of shown) {
    const li=node('li'), label=node('div','rank-label');
    const text = opts.model ? modelLabel(item.key) : agentLabel(item.key);
    label.append(node('span','',text),node('strong','rank-value',format(get(item))));
    const track=node('div','bar-track'), fill=node('div','bar-fill');
    track.setAttribute('aria-hidden','true');
    fill.style.setProperty('--width',(100*Number(get(item))/max)+'%');
    fill.style.setProperty('--series',seriesColor(item.key));
    li.title=text+' · '+format(get(item),metric==='duration');
    track.append(fill);
    li.append(label,track);
    list.append(li);
  }
  return list;
}

export function collaboration(scope) {
  const root=panel('Human & AI collaboration','Percentages use the confirmed AI interval union and the sum of each person’s tracked interval union.');
  const { any,same }=scope.overlap;
  const elapsed=scope.stats.elapsed;
  const outside=elapsed==null||any==null?null:elapsed-any;
  const comparison=(value,whole,left,right,color)=>{
    if (whole==null || value==null || !whole) return;
    const track=node('div','compare-band');
    const fill=node('span');
    fill.style.setProperty('--width',Math.min(100,value/whole*100)+'%');
    fill.style.setProperty('--series',color);
    track.append(fill);
    const labels=node('div','compare-label');
    labels.append(node('span','',left+' · '+pct(value/whole)),node('span','',right+' · '+pct((whole-value)/whole)));
    root.append(track,labels);
  };
  if (any==null) root.append(node('p','muted','Overlap needs completed human records and timestamped AI execution.'));
  comparison(any,elapsed,'AI during tracked time','AI outside',aiColor);
  comparison(scope.humanOverlap,scope.comparableHuman,'Human with AI overlap','Human without observed AI',humanColor);
  root.append(definitions([
    ['AI elapsed during any tracked work',time(any)],['AI elapsed during the same task',time(same)],
    ['AI elapsed outside tracked time',time(outside),metricDefinitions.outside],
    ['Human elapsed with AI overlap',time(scope.humanOverlap)],
    ['Human elapsed without observed AI',scope.humanOverlap==null?unknown:time(scope.comparableHuman-scope.humanOverlap)],
    ['AI execution / human tracked', scope.humanTime && scope.stats.duration!=null ? (Number(scope.stats.duration)/scope.humanTime).toFixed(2)+'×' : unknown,metricDefinitions.ratio],
  ]));
  return root;
}

export function insightCards(scope, agents, models, prior) {
  const items=[];
  const biggest=(entries,metric)=>entries.filter(item=>item.stats[metric]!=null)
    .sort((a,b)=>a.stats[metric]<b.stats[metric]?1:a.stats[metric]>b.stats[metric]?-1:0)[0];
  const agent=biggest(agents,'duration'), model=biggest(models.filter(item=>!item.key.startsWith(':')),'tokens');
  if (agent?.stats.duration>0n && scope.stats.duration>0n && agents.length>1 && !agents.some(other=>other!==agent&&other.stats.duration===agent.stats.duration)) items.push(agentLabel(agent.key)+' accounted for '+
    pct(Number(agent.stats.duration)/Number(scope.stats.duration))+' of measured AI execution.');
  if (model?.stats.tokens>0n) items.push(modelLabel(model.key)+' had '+number(model.stats.tokens)+' measured tokens, the most among identifiable models.');
  if (scope.stats.elapsed>0 && scope.overlap.any!=null && scope.stats.elapsed>scope.overlap.any) {
    items.push(time(scope.stats.elapsed-scope.overlap.any)+' of confirmed AI elapsed fell outside human tracked intervals.');
  }
  const delta=prior && comparison(scope.stats.duration,prior.stats.duration);
  if (delta!=null && Math.abs(delta)>=.1) items.push('Measured AI execution '+(delta>0?'rose ':'fell ')+pct(Math.abs(delta))+' compared with the preceding period.');
  const cached=agent && cacheShare(agent.rows);
  if (items.length<3 && cached!=null && cached>.5) items.push(pct(cached)+' of '+agentLabel(agent.key)+' measured input was cache reads.');
  if (!items.length) return null;
  const root=panel('What stands out'), list=node('ul','insights');
  for (const item of items.slice(0,3)) list.append(node('li','',item));
  root.append(list);
  return root;
}

export function durationDistribution(samples) {
  const steps = [['Under 5m', 300000], ['5–15m', 900000], ['15–45m',2700000], ['45m or more', Infinity]];
  const counts=steps.map(()=>0);
  for (const duration of samples) counts[steps.findIndex(([,end])=>duration<end)]++;
  const list=node('ul','rank-list');
  for (const [i,[name]] of steps.entries()) {
    const item=node('li'), label=node('div','rank-label'), track=node('div','bar-track'), fill=node('div','bar-fill');
    label.append(node('span','',name),node('strong','rank-value',number(counts[i])));
    fill.style.setProperty('--width',pct(counts[i]/samples.length));
    track.setAttribute('aria-hidden','true');
    track.append(fill);
    item.append(label,track);
    list.append(item);
  }
  const section=node('section','duration-distribution');
  section.append(node('h3','','Measured request durations'),list);
  return section;
}

export function tokenDetails(stats) {
  return definitions([['Native total',number(stats.tokens,false),metricDefinitions.tokens],
    ['Input excluding cache reads',number(stats.input,false)],['Cache reads',number(stats.cached,false)],
    ['Cache writes',number(stats.write,false)],['Output',number(stats.output,false)],
    ['Of which reasoning',number(stats.reasoning,false),'Reasoning can be included in output; the categories are not added to native totals.']]);
}

function intervalTitle(data, row, scope) {
  const entries=row.kind==='human'?[data.tasks[row.task]]:row.tasks.map(id=>data.tasks[id]);
  return { label:entries.filter(Boolean).map(title).join(' · '), entries, span:row.kind==='human'?[row.start,row.end]:intervalOf(row),
    actor:row.kind==='human'?'Human':agentLabel(row.agent), model:row.kind==='human'?'':modelLabel(row.mixed?':mixed':row.model??':unknown'),
    owner:scope.people?.find(p=>p.id===row.owner)?.label };
}

export function timeline(data, scope, range, utc, onTask) {
  const table=node('div','timeline-frame');
  const clock=node('div','lane'), axis=node('div','lane-axis');
  clock.append(node('span','lane-label','Time'),axis);
  for(let i=0;i<=4;i++) axis.append(node('span','',timeText(range.start+(range.end-range.start)*i/4,utc)));
  table.append(clock);
  const groups=new Map([['human',scope.tracked.map(row=>({...row,kind:'human'}))]]);
  for (const row of scope.rows.filter(row=>intervalOf(row)?.[0]<intervalOf(row)?.[1])) {
    if(!groups.has(row.agent)) groups.set(row.agent,[]);
    groups.get(row.agent).push(row);
  }
  const view=scrollbox('timeline-scroll','Execution lanes');
  for(const [agent,items] of groups) {
    const lane=node('div','lane'), track=node('div','lane-track'), ends=[];
    const color=agent==='human'?humanColor:seriesColor(agent);
    lane.append(node('strong','lane-label',agent==='human'?'Human':agentLabel(agent)),track);
    const listed=items.map(row=>({row,...intervalTitle(data,row,data)})).sort((a,b)=>a.span[0]-b.span[0]);
    for (const item of listed) {
      const [start,end]=item.span;
      let level=ends.findIndex(x=>x<=start);
      if(level<0) level=ends.length;
      ends[level]=end;
      const caption=item.actor+' · '+timeText(start,utc)+'–'+timeText(end,utc)+' · '+item.label+(item.model?' · '+item.model:'');
      const mark=button(' ',()=>{
        const dialog=node('dialog','interval-dialog');
        const heading=node('h2','',item.label);
        heading.id='analytics-interval-title';
        dialog.setAttribute('aria-labelledby',heading.id);
        dialog.append(heading,definitions([['Actor',item.actor],['Model',item.model||'—'],['Person',item.owner||'—'],
          ['Interval',timeText(start,utc)+' – '+timeText(end,utc)],['Elapsed',time(end-start,true)]]));
        for (const task of item.entries.filter(Boolean)) dialog.append(button('Open task analytics',()=>{dialog.close();onTask(taskKey(task));}));
        dialog.append(button('Close',()=>dialog.close()));
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog);
        dialog.showModal();
      },'interval');
      mark.title=caption;
      mark.setAttribute('aria-label',caption);
      mark.style.setProperty('--series',color);
      mark.style.setProperty('--left', (100*(start-range.start)/(range.end-range.start))+'%');
      mark.style.setProperty('--width', (100*(end-start)/(range.end-range.start))+'%');
      mark.style.setProperty('--top', (level*21+2)+'px');
      track.append(mark);
    }
    track.style.setProperty('--lane-height',Math.max(23,21*ends.length+4)+'px');
    table.append(lane);
  }
  view.append(table);
  return view;
}

export function activityHeat(scope, utc, mode) {
  const human=mode==='human';
  const spans=human?scope.tracked.map(row=>[row.start,row.end]):scope.rows.map(intervalOf).filter(Boolean);
  if (!spans.length) return node('p','muted','No timestamped '+(human?'human':'AI')+' activity to place by hour.');
  const grid=node('div','heat-grid'), detail=node('p','chart-detail','Focus a cell to see the weekday, hour and elapsed time.');
  detail.setAttribute('aria-live','polite');
  const values=heatmap(spans,utc);
  const max=Math.max(1,...values.flat()), days=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  grid.append(node('span'));
  for(let h=0;h<24;h++) grid.append(node('span','heat-axis',h%3===0?String(h).padStart(2,'0'):''));
  for(const [d,hours] of values.entries()) {
    grid.append(node('span','',days[d]));
    for (const [h,ms] of hours.entries()) {
      const text=days[d]+' '+String(h).padStart(2,'0')+':00 · '+time(ms,true);
      const cell=button('',()=>{detail.textContent=text;},'heat-cell');
      cell.setAttribute('aria-label',text);
      cell.title=text;
      cell.addEventListener('focus',()=>{detail.textContent=text;});
      cell.style.setProperty('--heat-color',human?humanColor:aiColor);
      cell.style.setProperty('--shade',(ms?12+88*ms/max:0)+'%');
      grid.append(cell);
    }
  }
  const region=scrollbox('heat-scroll','Activity by weekday and hour');
  region.append(grid);
  return [region,detail];
}

export function taskName(task,onTask) {
  const {repository,reference}=taskMeta(task);
  const block=node('div');
  block.append(button(title(task),()=>onTask(taskKey(task)),'text-button task-link'));
  if (repository) block.append(node('small','',repository+(reference?' · '+reference:'')));
  return block;
}

export const dateOfLatest = (scope, utc)=> {
  const ends = scope.rows.map(row=>intervalOf(row)?.[1]??row.end).filter(Number.isFinite);
  return ends.length ? dayKey(new Date(ends.reduce((a,b)=>Math.max(a,b),0)),utc) : null;
};
