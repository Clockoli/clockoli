import { metricOptions, metricPartial, metricValue, modelLabel, plotDomain } from '../domain/task-explorer.js';
import { button, externalLink, formatCost, formatMetric, node, pricingNote } from './components.js';

const labels = Object.fromEntries(metricOptions);
const colors = ['#0969da','#8250df','#09816b','#a54b0b','#bc3a78','#4d7c0f'];
const modelColor = model => colors[Array.from(model).reduce((n,c)=>(n*31+c.codePointAt(0))>>>0,0)%colors.length];
const axisUnit = key => ['human','execution','timePerTurn'].includes(key) ? 1000 : key === 'cost' ? .01 : 1;
const measuredTitle = 'Known measurements in the selected period. Additional resources may be missing.';
const taskName = task => task.reference + ' · ' + task.title;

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

function axisLines(frame, axis, key, domain) {
  const dimension=axis==='x';
  for(const value of domain.ticks) {
    const tick=node('div', 'tick tick-'+axis);
    place(tick,dimension?domain.position(value)*100:0,dimension?0:domain.position(value)*100);
    tick.append(node('span','', formatMetric(value,key,true)));
    frame.append(tick);
  }
}

function tooltip(task, x, y, partial) {
  const item = node('div','point-info');
  item.append(node('strong','',taskName(task)));
  for (const key of new Set([x,y,'human','execution','turns','tokens'])) item.append(node('span','',
    labels[key] + ' · ' + formatMetric(metricValue(task,key),key,true)));
  if (task.models.length) item.append(node('span','point-models',task.models.map(m=>modelLabel(m.model)).join(' · ')));
  if (partial) item.append(node('span','point-models','Plotted value includes known measurements only'));
  return item;
}

export function scatter(root, tasks, { x, y, scale, selected, toggle, cluster, width }) {
  const plotTasks=tasks.filter(task=>metricValue(task,x)!=null && metricValue(task,y)!=null);
  const hidden=tasks.length-plotTasks.length;
  if (!plotTasks.length) {
    root.replaceChildren(node('div','plot-empty', tasks.length
      ? 'No tasks have values for both axes. Change an axis or use the task picker.'
      : 'No GitHub tasks match this period and filters.'));
    return {count:0,hidden,log:false};
  }
  const xv=plotTasks.map(task=>metricValue(task,x)), yv=plotTasks.map(task=>metricValue(task,y));
  const logX=scale==='log'|| scale==='auto'&&autoLog(xv,axisUnit(x));
  const logY=scale==='log'|| scale==='auto'&&autoLog(yv,axisUnit(y));
  const xd=plotDomain(xv,logX,axisUnit(x)), yd=plotDomain(yv,logY,axisUnit(y));
  const frame=node('div','plot-frame');
  frame.setAttribute('role','group');
  frame.setAttribute('aria-label',labels[x]+' by '+labels[y]);
  axisLines(frame,'x',x,xd);
  axisLines(frame,'y',y,yd);
  frame.append(node('div','axis-label x-label', labels[x]), node('div','axis-label y-label',labels[y]));
  const groups=new Map(), columns=Math.max(8, Math.floor((width-115)/21)), lines=16;
  for(const task of plotTasks) {
    const a=xd.position(metricValue(task,x))*100,b=yd.position(metricValue(task,y))*100;
    const cell=Math.round(a*columns/100)+':'+Math.round(b*lines/100);
    if (!groups.has(cell)) groups.set(cell,[]);
    groups.get(cell).push({task,a,b});
  }
  for(const [key, group] of groups) {
    const {task,a,b}=group[0];
    const multiple=group.length>1;
    const members=group.map(point=>point.task);
    const selectedCount=members.filter(member=>selected.includes(member.url)).length;
    const partial=members.some(member=>metricPartial(member,x) || metricPartial(member,y));
    const trigger=button(multiple?String(group.length):'',()=>multiple?cluster(members):toggle(task.url),
      'plot-point'+(multiple?' cluster':'')+(selectedCount?' selected':'')+(partial?' partial':''));
    trigger.dataset.point=multiple?key:task.url;
    trigger.setAttribute('aria-label',multiple?group.length+' overlapping tasks, '+selectedCount+' selected':taskName(task));
    if (multiple) trigger.setAttribute('aria-haspopup','dialog');
    else trigger.setAttribute('aria-pressed',String(Boolean(selectedCount)));
    const point=node('div','point-wrap'+(a>72?' align-right':'')+(b>64?' place-below':''));
    place(point,a,b);
    point.append(trigger,multiple?node('div','point-info',group.length+' tasks at this position. Open to inspect them.'):tooltip(task,x,y,partial));
    frame.append(point);
  }
  root.replaceChildren(frame);
  const log=[logX?'X':null,logY?'Y':null].filter(Boolean).join(' and ');
  return {count:plotTasks.length,hidden,log};
}

function metricDetail(profile,key) {
  if (key==='cost') return pricingNote(profile.cost);
  if (metricPartial(profile,key)) return measuredTitle;
  if ((key==='tokensPerTurn'||key==='timePerTurn') && profile[key]==null)
    return 'This ratio needs compatible, measured resources for the same published human turns.';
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

export function modelBreakdown(profile) {
  const details=node('details','model-breakdown');
  details.append(node('summary','',profile.models.length?profile.models.length+' model '+(profile.models.length===1?'group':'groups'):'Model breakdown'));
  if (!profile.models.length) { details.append(node('p','', 'No model measurements for this period.')); return details; }
  const table=node('table','model-table'), head=node('thead'), labels=node('tr');
  for (const text of ['Model','Execution','Turns','Tokens','Est. API cost']) labels.append(node('th','',text));
  head.append(labels); table.append(head);
  const body=node('tbody');
  for (const model of profile.models) {
    const tr=node('tr'), th=node('th');
    const indicator=node('span','model-dot'); indicator.style.backgroundColor=modelColor(model.model);
    th.scope='row';
    th.append(indicator,document.createTextNode(modelLabel(model.model)));
    tr.append(th);
    for (const [key,label] of [['execution',formatMetric(model.execution,'execution')],['turns',formatMetric(model.turns,'turns')],
      ['tokens',formatMetric(model.tokens,'tokens',true)],['cost',formatCost(model.cost)]]) {
      const td=node('td','',label);
      td.title=key==='cost'?pricingNote(model.cost):valueTitle(model[key],key);
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body); details.append(table);
  if (profile.cost.state !== 'complete') details.append(node('p','',pricingNote(profile.cost)));
  if (profile.unknownTurns) details.append(node('p','',profile.unknownTurns+' human turns without an exclusive measured model.'));
  return details;
}

function valueTitle(value,key) {
  return value==null?'Measurement unavailable':formatMetric(value,key);
}

export function comparison(root, tasks, { remove, clear, period }) {
  const expanded = new Set([...root.querySelectorAll('[data-task-models][open]')].map(details=>details.dataset.taskModels));
  const header=node('header','comparison-head'), heading=node('div');
  const title=node('h2','','Compare tasks');title.id='comparison-title';
  heading.append(title,node('p','',tasks.length?period:'Select points or use the task picker to compare resource profiles.'));
  header.append(heading);
  if (tasks.length) header.append(button('Clear selection',clear));
  if (!tasks.length) { root.replaceChildren(header); return; }
  const grid=node('div','comparison-scroll'), table=node('table','compare-table'), head=node('thead'), titles=node('tr');
  titles.append(node('th','metric-heading','Resource'));
  tasks.forEach((task,i)=>{
    const th=node('th');
    const selected=node('div','compare-task');
    const name=externalLink(task.title,task.url);
    selected.append(node('span','task-ref',task.repository+' · '+task.reference), name);
    const close=button('×',()=>remove(task.url),'remove');
    close.setAttribute('aria-label','Remove '+task.title);
    if (i===0 && tasks.length>1) selected.append(node('small','','Reference'));
    th.append(selected,close);
    titles.append(th);
  });
  if (tasks.length===2) titles.append(node('th','difference','Difference'));
  head.append(titles); table.append(head);
  const body=node('tbody');
  for (const [key,label] of [metricOptions[2],metricOptions[3],...metricOptions.slice(0,2),...metricOptions.slice(4)]) {
    const row=node('tr'), caption=node('th','',label);
    caption.scope='row'; row.append(caption);
    const max=Math.max(0,...tasks.map(task=>Number(metricValue(task,key))||0));
    for (const task of tasks) {
      const metric=metricValue(task,key), cell=node('td'), approximate=metricPartial(task,key) && metric!=null;
      const display=key==='cost'?formatCost(task.cost):formatMetric(metric,key,key==='tokens'||key==='tokensPerTurn');
      cell.append(node('span','comparison-value',display+(approximate && key!=='cost'?' *':'')));
      cell.title=[valueTitle(metric,key),metricDetail(task,key)].filter(Boolean).join('. ');
      if (metric!=null && max>0 && tasks.length>1) {
        const track=node('span','bar'), amount=node('i');
        amount.style.width=(Number(metric)/max)*100+'%';track.append(amount);cell.append(track);
      }
      row.append(cell);
    }
    if (tasks.length===2) {
      const partial=tasks.some(task=>metricPartial(task,key) || key==='cost'&&task.cost.approximate);
      const values=tasks.map(task=>metricValue(task,key));
      const delta=difference(...values,key,!partial);
      const cell=node('td','difference',delta+(partial&&delta!=='—'?' *':''));
      if (partial) cell.title='Difference between available measurements. Coverage or pricing assumptions may differ.';
      row.append(cell);
    }
    body.append(row);
  }
  const footer=node('tr'); footer.append(node('th','','Models'));
  for (const task of tasks) {
    const cell=node('td'), models=modelBreakdown(task);
    models.dataset.taskModels=task.url;
    models.open=expanded.has(task.url);
    cell.append(models);footer.append(cell);
  }
  if (tasks.length===2) footer.append(node('td'));
  body.append(footer); table.append(body); grid.append(table);
  const notes=node('div','compare-notes');
  if (tasks.length>2) notes.append(node('p','', 'Bars compare each resource across the selected tasks.'));
  if (tasks.some(task=>['human','execution','tokens','turns'].some(key=>metricPartial(task,key) && metricValue(task,key)!=null)))
    notes.append(node('p','','* Includes known measurements. Coverage varies by task.'));
  if (tasks.some(task=>task.shared)) notes.append(node('p','','Shared work appears in each linked task.'));
  if (tasks.some(task=>task.cost.state!=='unavailable')) {
    const estimates=tasks.map(task=>task.cost).filter(cost=>cost.state!=='unavailable');
    if (estimates.some(cost=>cost.state==='partial'||cost.approximate))
      notes.append(node('p','','Estimates may cover only part of the usage or use base prices when the exact tier is unknown.'));
  }
  if (tasks.length===1) notes.append(node('p','','Select another task to compare.'));
  root.replaceChildren(header,grid,notes);
}
