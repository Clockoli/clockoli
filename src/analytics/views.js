import { metricOptions, metricPartial, metricValue, modelLabel, plotDomain } from '../domain/task-explorer.js';
import { button, externalLink, formatCost, formatMetric, node, pricingNote } from './components.js';

const labels = Object.fromEntries(metricOptions);
const taskColors = ['#285dbb','#7b43ae','#a4511e','#087969','#a43e70','#526834'];
const modelColors = ['#5b86dc','#a65ca2','#8a9849','#6a72ca','#bc764d','#5888a0','#a05f76',
  '#746fa5','#6f8d56','#a98a42','#418b86','#79838e','#986ec5','#8c6a55'];
const modelColor = model => model.startsWith(':') ? '#768391' : modelColors[
  Array.from(model).reduce((n,c)=>Math.imul(n^c.codePointAt(0),16777619)>>>0,2166136261)%modelColors.length];
const axisUnit = key => ['human','execution','timePerTurn'].includes(key) ? 1000 : ['cost','costPerTurn'].includes(key) ? .01 : 1;
const measuredTitle = 'Known measurements in the selected period. Additional resources may be missing.';
const taskName = task => task.title===task.reference?task.reference:task.reference+' · '+task.title;
const selectionColor = index => taskColors[index%taskColors.length];
const selectionBadge = index => String(index+1);

function chartLabels(frame, candidates, markers) {
  const box=frame.getBoundingClientRect(), occupied=[...markers.map(marker=>marker.getBoundingClientRect())];
  const intersects=(a,b)=>a.left<b.right+4&&a.right+4>b.left&&a.top<b.bottom+3&&a.bottom+3>b.top;
  for (const {point,text,reference,active} of candidates) {
    const label=node('span','plot-label'+(active?' active':''),text);
    label.setAttribute('aria-hidden','true');
    point.append(label);
    let placed=false;
    for (const value of new Set([text,reference])) {
      label.textContent=value;
      for(const placement of ['right','left','above','below']) {
        label.dataset.placement=placement;
        const rect=label.getBoundingClientRect();
        if(rect.left<box.left-5||rect.right>box.right+5||rect.top<box.top-4||rect.bottom>box.bottom+4
           ||occupied.some(other=>intersects(rect,other))) continue;
        occupied.push(rect);placed=true;break;
      }
      if(placed) break;
    }
    if(!placed) label.remove();
  }
}


function autoLog(values, unit) {
  let min=Infinity, max=0;
  for (const value of values) {
    const number=Number(value);
    if (number>0) min=Math.min(min,number);
    max=Math.max(max,number);
  }
  return max/Math.max(unit,min)>30;
}

function place(element,x,y) {
  element.style.left = x+'%';
  element.style.bottom = y+'%';
}

const axisNumber = new Intl.NumberFormat('en',{maximumSignificantDigits:3});
function tickLabel(value,key) {
  if (!['human','execution','timePerTurn'].includes(key)) return formatMetric(value,key,true);
  const seconds=Number(value)/1000;
  const [factor,unit]=seconds>=3600?[3600,'h']:seconds>=60?[60,'m']:[1,'s'];
  return axisNumber.format(seconds/factor)+unit;
}

function axisLines(frame, axis, key, domain) {
  const dimension=axis==='x';
  for(const value of domain.ticks) {
    const tick=node('div', 'tick tick-'+axis);
    place(tick,dimension?domain.position(value)*100:0,dimension?0:domain.position(value)*100);
    tick.append(node('span','',tickLabel(value,key)));
    frame.append(tick);
  }
}

function tooltip(task, x, y, partial) {
  const item = node('div','point-info');
  item.append(node('span','point-reference',task.reference+' · '+task.repository),node('strong','',task.title));
  const metrics=node('dl','point-metrics');
  for (const key of new Set([x,y,'human','execution','turns','tokens'])) {
    metrics.append(node('dt','',labels[key]),node('dd','',formatMetric(metricValue(task,key),key)));
  }
  item.append(metrics);
  if (task.models.length) {
    const names=task.models.slice(0,3).map(m=>modelLabel(m.model));
    if (task.models.length>names.length) names.push('+'+(task.models.length-names.length)+' more');
    item.append(node('span','point-models',names.join(' · ')));
  }
  if (partial) item.append(node('span','point-models','Plotted value includes known measurements only'));
  return item;
}

function keepPointTooltipVisible(point, trigger) {
  const tip=trigger.nextElementSibling;
  const fit=()=>{
    tip.style.removeProperty('--tip-x');
    tip.style.removeProperty('--tip-y');
    const box=tip.getBoundingClientRect(), edge=8;
    if (!box.width) return;
    const x=Math.max(edge,Math.min(box.left,document.documentElement.clientWidth-box.width-edge));
    const y=Math.max(edge,Math.min(box.top,document.documentElement.clientHeight-box.height-edge));
    tip.style.setProperty('--tip-x',x-box.left+'px');
    tip.style.setProperty('--tip-y',y-box.top+'px');
  };
  point.addEventListener('pointerenter',fit);
  trigger.addEventListener('focus',fit);
}

export function scatter(root, tasks, { x, y, scale, selected, toggle, cluster, width }) {
  const plotTasks=tasks.filter(task=>metricValue(task,x)!=null && metricValue(task,y)!=null);
  const excluded=tasks.filter(task=>metricValue(task,x)==null||metricValue(task,y)==null).map(task=>({
    task, missing:[...new Set([x,y])].filter(key=>metricValue(task,key)==null).map(key=>labels[key]),
  }));
  if (!plotTasks.length) {
    root.replaceChildren(node('div','plot-empty', tasks.length
      ? 'No tasks have values for both axes. Change an axis or use the task picker.'
      : 'No GitHub tasks match this period and filters.'));
    return {count:0,excluded,log:false};
  }
  const xv=plotTasks.map(task=>metricValue(task,x)), yv=plotTasks.map(task=>metricValue(task,y));
  const logX=scale==='log'|| scale==='auto'&&autoLog(xv,axisUnit(x));
  const logY=scale==='log'|| scale==='auto'&&autoLog(yv,axisUnit(y));
  const xd=plotDomain(xv,logX,axisUnit(x)), yd=plotDomain(yv,logY,axisUnit(y));
  const frame=node('div',plotTasks.length<=7?'plot-frame sparse':'plot-frame');
  frame.setAttribute('role','group');
  frame.setAttribute('aria-label',labels[x]+' by '+labels[y]);
  axisLines(frame,'x',x,xd);
  axisLines(frame,'y',y,yd);
  frame.append(node('div','axis-label x-label', labels[x]), node('div','axis-label y-label',labels[y]));
  root.replaceChildren(frame);
  const groups=[], cells=new Map(), spacing=24;
  const pixels=frame.getBoundingClientRect();
  for(const task of plotTasks) {
    const a=xd.position(metricValue(task,x))*100,b=yd.position(metricValue(task,y))*100;
    const px=a*pixels.width/100,py=b*pixels.height/100;
    const col=Math.floor(px/spacing),line=Math.floor(py/spacing);
    let group;
    for(let i=col-1;i<=col+1&&!group;i++) for(let j=line-1;j<=line+1&&!group;j++) {
      group=cells.get(i+':'+j)?.find(item=>Math.hypot(item.px-px,item.py-py)<spacing);
    }
    if (!group) {
      group={key:task.url,members:[],a,b,px,py};
      const cell=col+':'+line;
      if(!cells.has(cell)) cells.set(cell,[]);
      cells.get(cell).push(group);
      groups.push(group);
    }
    group.members.push(task);
  }
  const candidates=[],markers=[];
  for(const {key,members,a,b} of groups) {
    const [task]=members, multiple=members.length>1;
    const chosen=members.map(member=>selected.indexOf(member.url)).filter(index=>index>=0).sort((a,b)=>a-b);
    const selectedCount=chosen.length;
    const partial=members.some(member=>metricPartial(member,x)||metricPartial(member,y));
    const mark=selectedCount===1?selectionBadge(chosen[0]):multiple?String(members.length):'';
    const trigger=button(mark,()=>multiple?cluster(members):toggle(task.url),
      'plot-point'+(multiple?' cluster':'')+(selectedCount?' selected':'')+(partial?' partial':''));
    trigger.dataset.point=multiple?'cluster:'+key:task.url;
    trigger.setAttribute('aria-label',multiple?members.length+' overlapping tasks, '+selectedCount+' selected':taskName(task));
    if (selectedCount) trigger.style.setProperty('--selection',selectionColor(chosen[0]));
    if (multiple) trigger.setAttribute('aria-haspopup','dialog');
    else trigger.setAttribute('aria-pressed',String(Boolean(selectedCount)));
    const point=node('div','point-wrap'+(a>72?' align-right':'')+(b>64?' place-below':''));
    place(point,a,b);
    if(multiple) {
      const pop=node('div','point-info');
      pop.append(node('strong','',members.length+' tasks at this position'));
      for(const member of members.slice(0,4)) pop.append(node('span','',taskName(member)));
      if(members.length>4) pop.append(node('span','', 'Open to see every task'));
      point.append(trigger,pop);
    } else point.append(trigger,tooltip(task,x,y,partial));
    keepPointTooltipVisible(point,trigger);
    frame.append(point);
    markers.push(trigger);
    if (selectedCount || groups.length<=9) {
      const names=selectedCount?chosen.map(index=>members.find(member=>member.url===selected[index])).filter(Boolean):members;
      const short=names.length===1 ? taskName(names[0]) : names.length>1&&selectedCount
        ? names.map((member,i)=>selectionBadge(chosen[i])+' '+member.reference).join(' · ') : members.length+' tasks';
      const reference=names.length===1?names[0].reference:short;
      candidates.push({point,text:short,reference,active:Boolean(selectedCount)});
    }
  }
  chartLabels(frame,candidates.sort((a,b)=>Number(b.active)-Number(a.active)),markers);
  const log=[logX?'X':null,logY?'Y':null].filter(Boolean).join(' and ');
  return {count:plotTasks.length,excluded,log};
}

function metricDetail(profile,key) {
  if (key==='cost') return pricingNote(profile.cost);
  if (['tokensPerTurn','timePerTurn','costPerTurn'].includes(key)) {
    if (profile[key]==null) return 'The corresponding resources and confirmed turns must have compatible task and date scopes.';
    return 'Measured task resources ÷ '+profile.turns+' confirmed turns in this scope.';
  }
  if (metricPartial(profile,key)) return measuredTitle;
  if (key==='turns' && profile.turns==null) return 'No verifiable user observations in this period.';
  return '';
}

function difference(a,b,key,relativeAllowed=true) {
  if (a==null||b==null||a===b) return a==null||b==null?'—':'Same';
  const diff=typeof a==='bigint'&&typeof b==='bigint'?b-a:Number(b)-Number(a);
  const absolute=diff<0?-diff:diff;
  const relative=relativeAllowed && Number(a)>0?' · '+(diff<0?'−':'+')+new Intl.NumberFormat('en',{
    style:'percent',maximumFractionDigits:1,notation:'compact',
  }).format(Number(absolute)/Number(a)):'';
  return (diff<0?'−':'+')+formatMetric(absolute,key,true)+relative;
}

const modelMetrics=[['tokens','Native tokens'],['execution','AI execution'],['cost','Estimated API cost']];
const shareLabels={tokens:'measured tokens',execution:'measured execution time',cost:'estimated API cost'};

function modelPalette(tasks) {
  const colors=new Map(), assigned=new Set();
  for (const id of [...new Set(tasks.flatMap(task=>task.models.map(model=>model.model)))].sort()) {
    const preferred=modelColor(id), offset=modelColors.indexOf(preferred);
    const color=id.startsWith(':') ? preferred :
      [...modelColors.slice(offset),...modelColors.slice(0,offset)].find(candidate=>!assigned.has(candidate)) ?? preferred;
    colors.set(id,color);
    assigned.add(color);
  }
  return colors;
}

function compositionSelect(metric) {
  const select=node('select','model-distribution-select');
  select.setAttribute('aria-label','Model distribution by');
  for (const [key,label] of modelMetrics) {
    const option=node('option','',label);
    option.value=key;
    select.append(option);
  }
  select.value=metric;
  return select;
}

export function modelBreakdown(profile, {metric='tokens', colors=modelPalette([profile]), picker=true}={}) {
  const details=node('details','model-breakdown');
  const summary=node('summary','');
  summary.append(node('span','','Models'),node('span','model-count',String(profile.models.length)));
  details.append(summary);
  if (!profile.models.length) {
    details.append(node('p','profile-note','No model measurements for this period.'));
    return details;
  }
  const composition=node('div','model-composition');
  details.append(composition);
  const selector=picker ? compositionSelect(metric) : null;
  if (selector) {
    const controls=node('label','model-controls','Distribution by');
    controls.append(selector);
    composition.before(controls);
  }
  const list=node('ul','model-list');
  const showDistribution=key=>{
    const total=profile.models.reduce((sum,model)=>sum+Number(metricValue(model,key)??0),0);
    const strip=node('div','model-strip');
    strip.setAttribute('aria-hidden','true');
    const caption=node('p','model-caption',total>0
      ? 'Share of '+shareLabels[key] : 'Distribution unavailable for this metric');
    composition.replaceChildren(caption);
    if (total>0) {
      for (const model of profile.models) {
        const value=Number(metricValue(model,key));
        if (!(value>0)) continue;
        const segment=node('span','');
        segment.style.flexGrow=String(value/total);
        segment.style.backgroundColor=colors.get(model.model);
        segment.title=modelLabel(model.model)+' · '+formatMetric(metricValue(model,key),key);
        strip.append(segment);
      }
      composition.append(strip);
    }
    const incomplete=metricPartial(profile,key) || profile.models.some(model=>metricValue(model,key)==null
      || key==='cost' && model.cost.state==='partial');
    if (incomplete) composition.append(node('p','profile-note','Partial coverage · unavailable values excluded'));
    for (const field of list.querySelectorAll('[data-model-metric]')) {
      field.classList.toggle('model-focus',field.dataset.modelMetric===key);
    }
  };
  for (const model of profile.models) {
    const row=node('li','model-row'), name=node('strong','model-name');
    const indicator=node('span','model-dot');
    indicator.style.backgroundColor=colors.get(model.model);
    name.append(indicator,document.createTextNode(modelLabel(model.model)));
    const metrics=node('dl','model-metrics');
    for (const [key,label] of [['execution','Execution'],['turns','Turns'],['tokens','Tokens'],['cost','Est. API cost']]) {
      const value=key==='cost'?model.cost.value:model[key];
      const item=node('div','');
      item.dataset.modelMetric=key;
      const amount=node('dd','',key==='cost'?formatCost(model.cost):formatMetric(value,key,key==='tokens'));
      amount.title=key==='cost'?pricingNote(model.cost):valueTitle(value,key);
      item.append(node('dt','',label),amount);
      metrics.append(item);
    }
    row.append(name,metrics);
    list.append(row);
  }
  details.append(list);
  showDistribution(metric);
  selector?.addEventListener('change',()=>showDistribution(selector.value));
  if (profile.unknownTurns) details.append(node('p','profile-note',profile.unknownTurns+' human turns without an exclusive measured model.'));
  const coverage=node('details','model-coverage');
  coverage.append(node('summary','','Model measurement details'),node('p','profile-note',pricingNote(profile.cost)));
  if (profile.cost.approximate || profile.cost.state==='partial') {
    coverage.append(node('p','profile-note','The estimate covers available pricing evidence and may use base rates.'));
  }
  details.append(coverage);
  return details;
}

function valueTitle(value,key) {
  return value==null?'Measurement unavailable':formatMetric(value,key);
}

const primaryKeys=['human','turns','execution','tokens','cost'];
const perTurnKeys=['timePerTurn','tokensPerTurn','costPerTurn'];

function profileMetric(task, key, max) {
  const metric=metricValue(task,key), partial=metric!=null&&metricPartial(task,key);
  const value=key==='cost'?formatCost(task.cost):formatMetric(metric,key,key==='tokens'||key==='tokensPerTurn');
  const field=node('div','profile-field'), measurement=node('dd','');
  field.dataset.metric=key;
  field.title=[valueTitle(metric,key),metricDetail(task,key)].filter(Boolean).join('. ');
  const costPartial=key==='cost'&&task.cost.state==='partial';
  const amount=node('span','profile-value',costPartial?formatMetric(metric,key):value);
  measurement.append(amount);
  if (partial || key==='cost'&&task.cost.approximate&&metric!=null) {
    measurement.append(node('small','measurement-status',partial?'Partial':'Approx.'));
  }
  if (max>0 && metric!=null) {
    const track=node('span','resource-track'), amount=node('span','');
    amount.style.width=(Number(metric)/max)*100+'%';
    track.setAttribute('aria-hidden','true');
    track.append(amount);
    field.append(track);
  }
  const caption=({timePerTurn:'AI execution',tokensPerTurn:'Native tokens',costPerTurn:'Est. API cost'})[key]??labels[key];
  field.prepend(node('dt','',caption),measurement);
  return field;
}

function differences(tasks) {
  const details=node('details','comparison-disclosure');
  const values=node('dl','delta-list');
  details.append(node('summary','','Differences'),node('p','',tasks[1].reference+' compared with '+tasks[0].reference),values);
  for (const key of [...primaryKeys,...perTurnKeys]) {
    const partial=tasks.some(task=>metricPartial(task,key) || key==='cost'&&task.cost.approximate);
    const delta=difference(...tasks.map(task=>metricValue(task,key)),key,!partial);
    const value=node('dd','',delta);
    if (partial&&delta!=='—') {
      value.append(node('small','measurement-status','Partial'));
      value.title='Difference between available measurements. Coverage or pricing assumptions may differ.';
    }
    values.append(node('dt','',labels[key]),value);
  }
  return details;
}

export function comparison(root, tasks, { remove, clear, period, modelMetric='tokens', setModelMetric }) {
  const expanded=new Map([...root.querySelectorAll('.task-profile')].map(profile=>[
    profile.dataset.task,[...profile.querySelectorAll('details')].filter(el=>el.open).map(el=>el.className),
  ]));
  const openDisclosures=[...root.querySelectorAll(':scope > details[open]')].map(el=>el.dataset.section);
  const header=node('header','comparison-head'), heading=node('div');
  const title=node('h2','','Compare tasks');
  title.id='comparison-title';
  heading.append(title);
  if (tasks.length) heading.append(node('p','comparison-period',period));
  header.append(heading);
  if (tasks.length) header.append(button('Clear selection',clear,'quiet'));
  if (!tasks.length) {
    root.replaceChildren(header,node('p','comparison-empty','Select a point on the chart or choose a task below.'));
    return;
  }
  const scales=Object.fromEntries(primaryKeys.map(key=>[
    key,tasks.length>1 ? Math.max(0,...tasks.map(task=>Number(metricValue(task,key)??0))) : 0,
  ]));
  const colorByModel=modelPalette(tasks);
  const controls=node('label','model-controls comparison-model-controls','Model distribution by');
  const select=compositionSelect(modelMetric);
  select.addEventListener('change',()=>setModelMetric(select.value));
  controls.append(select);
  const grid=node('div','profiles');
  grid.dataset.multiple=String(tasks.length>1);
  for (const [index,task] of tasks.entries()) {
    const profile=node('article','task-profile'), identity=node('header','profile-identity');
    profile.dataset.task=task.url;
    profile.style.setProperty('--selection',selectionColor(index));
    const reference=node('div','task-ref');
    const referenceText=node('span','reference-text',task.reference+' · '+task.repository);
    referenceText.title=referenceText.textContent;
    reference.append(node('span','selection-id',selectionBadge(index)),referenceText);
    const name=externalLink(task.title,task.url);
    name.title=task.title;
    const close=button('×',()=>remove(task.url),'remove');
    close.setAttribute('aria-label','Remove '+task.title);
    identity.append(reference,name,close);
    const primary=node('dl','primary-metrics');
    primary.append(...primaryKeys.map(key=>profileMetric(task,key,scales[key])));
    const intensity=node('div','profile-intensity');
    const ratios=node('dl','intensity-metrics');
    ratios.append(...perTurnKeys.map(key=>profileMetric(task,key)));
    intensity.append(node('h3','','Per turn'),ratios);
    const models=modelBreakdown(task,{metric:modelMetric,colors:colorByModel,picker:false});
    models.dataset.taskModels=task.url;
    profile.append(identity,primary,intensity,models);
    const states=expanded.get(task.url)??[];
    for (const details of profile.querySelectorAll('details')) details.open=states.includes(details.className);
    grid.append(profile);
  }
  const disclosures=[];
  if (tasks.length===2) {
    const delta=differences(tasks);
    delta.dataset.section='differences';
    disclosures.push(delta);
  }
  const notes=node('details','comparison-disclosure');
  notes.dataset.section='measurements';
  notes.append(node('summary','','Measurement notes'),
    node('p','','Partial values show the measurements available for this period. A dash indicates an unavailable value.'),
    node('p','','Per-turn values divide measured resources by confirmed human turns in the same scope.'));
  if (tasks.some(task=>task.shared)) notes.append(node('p','','Shared work appears in each linked task.'));
  if (tasks.some(task=>task.cost.state!=='unavailable')) {
    for (const task of tasks) notes.append(node('p','',task.reference+' · '+pricingNote(task.cost)));
  }
  disclosures.push(notes);
  for (const details of disclosures) details.open=openDisclosures.includes(details.dataset.section);
  root.replaceChildren(header,controls,grid,...disclosures);
}
