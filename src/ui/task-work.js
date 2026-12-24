import { taskPeriodRange } from '../domain/tasks.js';
import { exactSum, filterWork, inRange, intervalOf, measured, summarize } from '../domain/ai-work.js';
import { metricDefinitions } from '../domain/ai-analytics.js';
import { dayKey } from '../domain/ai-analytics-dates.js';
import { resourceProfile, taskDisplayTitle, taskIdentity } from '../domain/task-explorer.js';
import { pricingOrigin } from '../domain/ai-pricing.js';
import { formatMetric, pricingNote, externalLink } from '../analytics/components.js';
import { modelBreakdown } from '../analytics/views.js';
export { filterWork, inRange, summarize } from '../domain/ai-work.js';

const agents = { hermes: 'Hermes', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const number = n => n == null ? 'Unknown' : (typeof n === 'string' ? BigInt(n) : n).toLocaleString('en-US');
const agentName = agent => Object.hasOwn(agents, agent) ? agents[agent] : agent;
const periodEnd = data => data.to ?? data.generated;
const modelName = row => row.mixed ? 'Multiple models · execution unallocated' : row.model ?? 'Unknown';
const date = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const clock = ms => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
const localStamp = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' ' + clock(ms);
const taskPeriod = data => 'Task totals · ' + localStamp(data.from) + ' – ' + localStamp(periodEnd(data)) + ' (local time)';
const sum = (rows, key) => rows.reduce((n, row) => row[key] == null ? n : (n ?? 0) + row[key], null);

function duration(ms, compact = false) {
  if (ms == null) return compact ? '—' : 'Unknown';
  if (typeof ms === 'bigint' || typeof ms === 'string') {
    const seconds = BigInt(ms) / 1000n;
    const h = seconds / 3600n, m = seconds / 60n % 60n, s = seconds % 60n;
    if (compact) return BigInt(ms) > 0n && seconds < 60n ? '<1m' : h + ':' + String(m).padStart(2, '0');
    return [h && h + 'h', m && m + 'm', (s || !m && !h) && s + 's'].filter(Boolean).join(' ');
  }
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = seconds % 60;
  if (compact) return ms > 0 && seconds < 60 ? '<1m' : h + ':' + String(m).padStart(2, '0');
  return [h && h + 'h', m && m + 'm', (s || !m && !h) && s + 's'].filter(Boolean).join(' ');
}

const startOf = row => intervalOf(row)?.[0] ?? row.end;

function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function action(className, text, title, handler) {
  const el = node('button', className, text);
  el.type = 'button';
  el.title = title;
  el.setAttribute('aria-label', title);
  el.addEventListener('pointerdown', event => event.stopPropagation());
  el.addEventListener('click', event => { event.stopPropagation(); handler(); });
  return el;
}

function elapsedOutside(rows, task, elapsed) {
  const overlap = task.human.flatMap(([from, to]) => inRange(rows, from, to));
  return Math.max(0, elapsed - (summarize(overlap).elapsed ?? 0));
}

function timingSource(row) {
  if (row.basis === 'background-tool') return 'Background tool · lifetime observed through native exit receipt';
  if (row.basis === 'derived-prefix') return 'Parent · derived through last event';
  if (row.basis === 'derived-parent' || row.basis === 'derived-owned-parent') return 'Parent · derived';
  if (row.basis === 'event-turn') return 'Derived from turn events';
  if (row.basis === 'native-turn') return 'Native turn';
  return row.agent === 'hermes' && row.duration != null ? 'Worker · measured' : '';
}

function showGitDetails(data, { task, day, rows, human, interval, entry }) {
  document.querySelector('dialog.task-work')?.close();
  const dialog = node('dialog','task-work work-profile');
  dialog.setAttribute('aria-labelledby','work-name');
  const target = data.tasks[task];
  const identity=taskIdentity(target?.url);
  const label = node('h2','',target && taskDisplayTitle(target,identity) || target?.url || date(day) + ' · All tracked tasks');
  label.id = 'work-name';
  const note = day == null ? taskPeriod(data) : 'Daily totals · ' + date(day);
  dialog.append(action('work-close','×','Close details',()=>dialog.close()),label);
  if (identity) dialog.append(node('p','work-period',identity.reference + ' · ' + identity.repository));
  if (entry) {
    const selection=node('section','work-entry-details');
    selection.append(node('h3','','Selected calendar entry'),node('p','work-selection',entry));
    dialog.append(selection);
  }
  if (interval) {
    const span = intervalOf(interval);
    const stamp = date(interval.end) + ' · ' + (span ? clock(span[0]) + ' – ' + clock(span[1]) : clock(interval.end));
    dialog.append(node('p','work-selection',stamp + ' · ' + agentName(interval.agent) + ' · ' + modelName(interval)));
  }
  dialog.append(node('p','work-period',note));
  const content=node('div','profile-content');
  const coverage=node('details','work-extra profile-coverage');
  coverage.append(node('summary','','Measurement and pricing details'));
  const priceInfo=node('div','work-foot profile-pricing');
  coverage.append(priceInfo);
  const link = new URL('../analytics/analytics.html', import.meta.url);
  const from=day??data.from, end=day==null? Math.max(from,periodEnd(data)-1):day;
  const route = new URLSearchParams({from:dayKey(new Date(from)),to:dayKey(new Date(end)),basis:'local'});
  if (identity) route.set('task',identity.url);
  link.hash=route.toString();
  const analytics=node('a','work-analytics','Explore this period in AI Analytics');
  analytics.href=link.href;
  dialog.append(content,coverage,analytics);
  const incomplete = Boolean(data.stale || data.unavailable);
  function render(prices) {
    if (!dialog.open) return;
    const wasOpen=content.querySelector('.model-breakdown')?.open;
    const modelCoverageOpen=content.querySelector('.model-coverage')?.open;
    const metric=content.querySelector('.model-distribution-select')?.value;
    const profile = resourceProfile(rows,human,prices?.catalog,incomplete);
    const metrics=node('dl','profile-metrics');
    const background=exactSum(rows.filter(row=>row.basis==='background-tool' && measured(row)), 'duration');
    const values=[
      ['Human tracked',duration(human),false],
      ['AI execution',duration(profile.execution),profile.partialTime && profile.execution!=null],
      ['Human turns',number(profile.turns),profile.incompleteTurns && profile.turns!=null],
      ['Native tokens',number(profile.tokens),profile.partialTokens && profile.tokens!=null],
      ['Est. API cost',formatMetric(profile.cost.value,'cost'),profile.cost.state==='partial'],
    ];
    for (const [caption,value,partial] of values) {
      const wrapper=node('div','');
      const measurement=node('dd','',value);
      if (partial || caption==='Est. API cost' && profile.cost.approximate && profile.cost.value!=null && profile.cost.state!=='partial') {
        measurement.append(node('small','profile-status',partial?'Partial':'Approx.'));
      }
      wrapper.append(node('dt','',caption),measurement);
      if (caption==='Est. API cost') wrapper.title=pricingNote(profile.cost);
      metrics.append(wrapper);
    }
    const breakdown=modelBreakdown(profile,{metric});
    breakdown.open=Boolean(wasOpen);
    const modelCoverage=breakdown.querySelector('.model-coverage');
    if (modelCoverage) modelCoverage.open=Boolean(modelCoverageOpen);
    content.replaceChildren(metrics,breakdown);
    priceInfo.replaceChildren();
    if (values.some(value=>value[2])) priceInfo.append(node('p','','Partial values show the available measurements. Some activity is missing.'));
    if (incomplete) priceInfo.append(node('p','','Some Git data could not be refreshed.'));
    if (background != null) priceInfo.append(node('p','','AI execution includes '+duration(background)+' of background tool lifetime. Concurrent operations can overlap.'));
    if (profile.shared) priceInfo.append(node('p','','Shared work appears in each linked task and counts once in daily totals.'));
    if (prices?.asOf) {
      const source=node('p','');
      source.append(externalLink('OpenRouter pricing','https://openrouter.ai/api/v1/models'),
        document.createTextNode(' · '+localStamp(prices.asOf)+(prices.status==='stale'?' (cached)':'')+'. API-equivalent estimate.'));
      priceInfo.append(source,node('p','',pricingNote(profile.cost)));
    } else if (prices?.status==='disabled') {
      content.append(action('work-open','Enable cost estimates','Enable cost estimates',async()=>{
        try { if(await chrome.permissions.request({origins:[pricingOrigin]})) await loadPrices(); } catch { /* No changes on denial. */ }
      }));
    } else if (prices?.status==='unavailable') priceInfo.append(node('p','','OpenRouter pricing is temporarily unavailable.'));
    coverage.hidden=!priceInfo.childNodes.length;
  }
  async function loadPrices() {
    try { render((await chrome.runtime.sendMessage({type:'GET_AI_PRICING'}))?.data); }
    catch { /* Git measurements remain available. */ }
  }
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.body.append(dialog);dialog.showModal();
  render();void loadPrices();
}

function showDetails(data, { task, day, rows, human, interval, entry, agent = '', model = '', allRows = rows }) {
  if (data.source === 'git') return showGitDetails(data, { task, day, rows: allRows, human, interval, entry });
  rows = filterWork(allRows, agent, model);
  document.querySelector('dialog.task-work')?.close();
  const dialog = node('dialog', 'task-work');
  dialog.setAttribute('aria-labelledby', 'work-name');
  const stats = summarize(rows);
  if (day != null) {
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    if (!rows.length && data.health?.partial === false && data.health.publication === data.generated &&
        day >= data.from && next.getTime() <= data.generated) stats.duration = stats.elapsed = stats.tokens = 0;
  }
  const title = day != null ? date(day) + ' · All tracked tasks' : data.tasks[task].title || data.tasks[task].url;
  const name = node('h2', '', title);
  name.id = 'work-name';
  dialog.append(action('work-close', '×', 'Close details', () => dialog.close()), name);
  if (entry) dialog.append(node('p', 'work-selection', entry));
  if (interval) {
    const span = intervalOf(interval);
    const stamp = date(interval.end) + ' · ' + (span
      ? clock(span[0]) + ' – ' + clock(span[1]) : clock(interval.end) + (interval.duration == null ? ' · Duration unknown' : ' · Aggregate only'));
    dialog.append(node('p', 'work-selection', [stamp, agentName(interval.agent), interval.model || (interval.mixed ? modelName(interval) : ''), timingSource(interval), interval.duration == null ? '' : duration(interval.duration),
      interval.tokens == null ? '' : number(interval.tokens) + ' tokens'].filter(Boolean).join('  ·  ')));
  }
  dialog.append(node('p', 'work-period', day != null ? 'Daily totals' : taskPeriod(data)));
  const metrics = node('div', 'work-metrics');
  const humanLabel = day != null ? 'Human' : 'Human (completed)';
  for (const [label, value] of [[humanLabel, duration(human)], ['AI execution', duration(stats.duration)], ['AI elapsed', duration(stats.elapsed)]]) {
    const cell = node('div', '');
    cell.title = metricDefinitions[label === 'AI execution' ? 'duration' : label === 'AI elapsed' ? 'elapsed' : 'human'];
    cell.append(node('span', '', label), node('strong', '', value));
    metrics.append(cell);
  }
  dialog.append(metrics);
  function line(label, value, strong = false) {
    const el = node('div', strong ? 'work-line work-total' : 'work-line');
    el.append(node('span', '', label), node('span', '', value));
    dialog.append(el);
  }
  line('Measured tokens', number(stats.tokens), true);
  line('AI requests', String(stats.requests));
  const aggregateOnly = rows.filter(r => r.kind === 'operation' && !r.interval && r.duration != null);
  if (aggregateOnly.length) line('Execution without timestamps', duration(exactSum(aggregateOnly, 'duration')));
  if (task != null && stats.elapsed != null && data.tasks[task].humanAvailable !== false) {
    line('AI elapsed outside tracked time', duration(elapsedOutside(rows, data.tasks[task], stats.elapsed)));
  }
  const derived = rows.filter(r => r.basis?.startsWith('derived-') || r.basis === 'event-turn');
  if (derived.length) {
    line('Derived time included in execution', duration(sum(derived, 'duration')));
    if (derived.some(r => r.basis === 'derived-prefix'))
      dialog.append(node('p', 'work-foot', 'Some parent turns end at the last verified event. Later work is unknown.'));
  }
  const owned = new Set(rows.filter(r => r.basis === 'derived-owned-parent').map(r => r.request));
  if (rows.some(r => r.agent === 'hermes' && r.request && !owned.has(r.request)))
    dialog.append(node('p', 'work-foot', 'Some Hermes parent tokens could not be allocated. Totals include verified usage only.'));
  line('Agent', 'Execution  ·  Tokens', true);
  for (const agent of new Set(rows.map(r => r.agent))) {
    const group = rows.filter(r => r.agent === agent), usage = summarize(group);
    line(agentName(agent), duration(usage.duration) + '  ·  ' + number(usage.tokens));
  }
  const advanced = dialog;
  line('Input excluding cache reads', number(stats.input));
  line('Cache reads', number(stats.cached));
  if (stats.write != null) line('Cache writes', number(stats.write));
  line('Output', number(stats.output));
  if (stats.reasoning != null) line('Of which reasoning', number(stats.reasoning));
  const requests = rows.filter(row => row.kind !== 'session_usage' && row.basis !== 'hermes-session');
  if (day != null && requests.length) {
    line('Requests', 'Local time', true);
    const groups = new Map();
    for (const row of requests.sort((a, b) => startOf(a) - startOf(b))) {
      const key = [row.request, row.agent, ...row.tasks].join('/');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      const first = group[0], usage = summarize(group);
      const event = node('div', 'work-event');
      const timing = usage.duration === null ? 'Duration unknown' : duration(usage.duration);
      const models = [];
      event.append(node('span', '', [clock(startOf(first)), agentName(first.agent), models.join(' / '), timing, group.length === 1 ? timingSource(first) : '',
        first.tasks.length > 1 ? 'Shared' : '', usage.tokens == null ? '' : number(usage.tokens) + ' tokens'].filter(Boolean).join(' · ')));
      for (const id of first.tasks) {
        const task = data.tasks[id];
        const title = task.title || task.url;
        const outside = elapsedOutside(group, task, usage.elapsed);
        event.append(action('work-open', title, 'Task details · ' + title, () => showTask(data, id)));
        if (usage.duration != null) event.append(node('span', 'work-overlap',
          outside ? 'Outside this task’s tracked time · ' + duration(outside) + ' elapsed' : 'During this task’s tracked time'));
      }
      const operations = group.filter(measured);
      if (operations.length > 1) {
        const runs = node('details', 'work-runs');
        runs.append(node('summary', '', operations.length + ' operations'));
        for (const row of operations) {
          const label = [clock(startOf(row)), duration(row.duration), timingSource(row), row.tokens == null ? '' : number(row.tokens) + ' tokens'].filter(Boolean).join(' · ');
          runs.append(action('work-open', label, 'Run details · ' + label, () => showTask(data, first.tasks[0], row)));
        }
        event.append(runs);
      }
      advanced.append(event);
    }
  }
  const coverage = stats.requests + (stats.requests === 1 ? ' request' : ' requests') +
    (stats.unknown ? ' · ' + stats.unknown + (stats.unknown === 1 ? ' record' : ' records') + ' with unknown execution time' : '');
  dialog.append(node('p', 'work-foot', (data.health?.partial === false && data.health.publication === data.generated ? '' : 'Partial coverage · ') + coverage + '. Parallel workers count once in elapsed time. Parent time excludes measured workers. Exported ' + date(data.generated) + ' at ' + clock(data.generated) + '.'));
  if (stats.shared) dialog.append(node('p', 'work-foot', stats.shared + ' shared operations. Each appears in all linked tasks and counts once in daily totals.'));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function showTask(data, task, interval, entry) {
  const human = data.tasks[task].humanAvailable === false ? null : data.tasks[task].human.reduce((total, [a, b]) => total + b - a, 0);
  const rows = inRange(data.work.filter(row => row.tasks.includes(task)), data.from, periodEnd(data));
  showDetails(data, { task, human, rows, interval, entry });
}

export function taskWorkButton(data, url, destinationId) {
  const ids = data?.tasks.map((t, id) => t.url === url && (!destinationId || !t.destinationId || t.destinationId === destinationId) ? id : -1).filter(id => id >= 0);
  const id = ids?.length === 1 ? ids[0] : -1;
  if (!(id >= 0)) return null;
  const stats = summarize(inRange(data.work.filter(r => r.tasks.includes(id)), data.from, periodEnd(data)));
  return action('work-open', 'AI ' + duration(stats.duration, true) + ' · ' + number(stats.tokens) + ' tokens',
    taskPeriod(data) + (data.source === 'git' || data.health?.partial === false && data.health.publication === data.generated ? '' : ' · Partial coverage'),
    () => showTask(data, id));
}

export function observeTaskWork(onChange, initialPeriod) {
  let sequence = 0, previous, period = initialPeriod;
  window.addEventListener('clockoli:task-work-range', event => {
    const range = event.detail;
    if (range?.start === period?.start && range?.end === period?.end) return;
    period = range;
    void refresh();
  });
  async function refresh() {
    const request = ++sequence;
    let data = null;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'GET_TASK_WORK', ...(period && { from: period.start, to: period.end }) });
      const work = result?.data;
      if (result?.ok && Array.isArray(work?.work) && Array.isArray(work?.tasks)) data = work;
    } catch { /* Unavailable AI data must never block the human calendar. */ }
    if (sequence !== request) return;
    const revision = JSON.stringify([data?.revisions, data?.stale, data?.unavailable, data?.from, data?.to,
      data?.generated, data?.health?.partial, data?.health?.publication, data?.tasks]);
    if (previous === revision) return;
    document.querySelector('dialog.task-work')?.close();
    previous = revision;
    onChange(data);
  }
  void refresh();
  window.addEventListener('focus', refresh);
  // Returning to a tab in an already focused window need not fire focus.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
  setInterval(() => { if (!document.hidden) void refresh(); }, 60000);
}

// Reuse the vendor's current vertical map, including compressed hours.
// Header, column and editable human card geometry stay unchanged.
const railStyle = `
    .calendar-day-header.has-work { container-type:inline-size; gap:0; grid-template-rows: 1fr 1fr; }
    .has-work .calendar-day-tracked { display:none; }
    .work-day, .work-mark, .work-entry, .work-open {
      display:block; color:var(--tt-muted); padding:0; margin:0; border:0; background:none;
      font-family:inherit; font-size:11px; font-weight:600; cursor:pointer;
      font-variant-numeric:tabular-nums; white-space:nowrap;
    }
    .work-day { pointer-events:auto; display:flex; gap:8px; justify-content:center; align-items:center; }
    .work-day span + span { color:var(--fgColor-accent, #0969da); }
    .work-day:hover, .work-open:hover { text-decoration:underline; }
    @container (max-width:125px) {
      .work-day { font-size:10px; gap:4px; }
      .work-day span:first-child { font-size:0; }
      .work-day span:first-child::after { content:attr(data-short); font-size:10px; }
    }
    .work-rail { position:absolute; width:6px; pointer-events:none; z-index:9; overflow:hidden; }
    .work-mark {
      position:absolute; left:0; width:6px; pointer-events:auto;
      background:oklch(from var(--work-color) var(--work-lightness) c h);
    }
    .work-density-tip {
      position:fixed; inset:auto; margin:0; padding:10px 12px; max-width:min(320px, calc(100vw - 16px));
      box-sizing:border-box; border:1px solid var(--tt-border, #d0d7de); border-radius:8px;
      background:var(--tt-panel); color:var(--tt-text); box-shadow:0 4px 16px #0002;
      font:inherit; font-size:12px; line-height:1.4; pointer-events:none;
    }
    .work-density-tip strong { display:block; }
    .work-density-tip ul { margin:7px 0; padding:0; list-style:none; }
    .work-density-tip li { display:grid; grid-template-columns:7px minmax(0, 1fr); gap:0 7px; align-items:baseline; }
    .work-density-tip li + li { margin-top:5px; }
    .work-density-tip li::before { content:""; background:var(--work-color); width:7px; height:7px; border-radius:50%; }
    .work-density-tip li span { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; }
    .work-density-tip small { font-size:11px; color:var(--tt-muted); }
    .work-density-tip li small { grid-column:2; }
    .work-mark:hover, .work-mark:focus-visible { outline:2px solid var(--tt-text); outline-offset:-1px; }
    .work-entry { position:absolute; right:7px; bottom:7px; border-radius:4px; background:var(--tt-panel); color:var(--tt-text); padding:2px 4px; }
    .work-entry:hover { text-decoration:underline; }
    @container (max-width: 150px) and (min-height: 69px) {
      .work-entry { text-align:right; }
      .work-entry .work-separator { display:none; }
      .work-entry .work-ai { display:block; }
    }
    @container (max-height: 68px) {
      .work-entry { font-size:10px; right:4px; bottom:3px; padding:1px 3px; }
    }
    @container (max-height: 48px) and (max-width: 200px) {
      .calendar-task-time:has(~ .work-entry) { display:none; }
    }
    @container (max-height: 31px) {
      .calendar-task-name:has(~ .work-entry) { margin-right:114px; }
      .work-entry { bottom:50%; transform:translateY(50%); }
    }
    @container (max-width: 120px) and (max-height: 68px) {
      .work-entry { font-size:0; }
      .work-entry::after { content:attr(data-short); font-size:10px; }
    }
    @container (max-width: 120px) and (max-height: 31px) {
      .calendar-task-name:has(~ .work-entry) { margin-right:80px; }
    }
    .work-open { color:var(--fgColor-accent, #0969da); white-space:normal; text-align:left; }
`;

// Split only at native boundaries. Half-open intervals that touch at an
// endpoint never count as simultaneous, and gaps remain empty.
export function calendarRailSegments(marks, cards = []) {
  const boundaries = new Map();
  const at = time => {
    if (!boundaries.has(time)) boundaries.set(time, { begin: [], end: [] });
    return boundaries.get(time);
  };
  const index = (items, active) => {
    const seen = new Set();
    for (const item of [...items].sort((a, b) => (a.nativeStart ?? a.start) - (b.nativeStart ?? b.start)
      || String(a.key ?? a.color ?? '').localeCompare(String(b.key ?? b.color ?? '')))) {
      if (item.end <= item.start || item.key != null && seen.has(item.key)) continue;
      if (item.key != null) seen.add(item.key);
      at(item.start).begin.push([active, item]);
      at(item.end).end.push([active, item]);
    }
  };
  const active = new Set();
  const human = new Set();
  index(marks, active);
  index(cards, human);
  const segments = [];
  let previous;
  for (const [time, changes] of [...boundaries].sort(([a], [b]) => a - b)) {
    if (active.size) {
      const current = [...active];
      const color = (human.values().next().value ?? current[0]).color;
      const last = segments.at(-1);
      if (last?.end === previous && last.color === color
        && last.marks.length === current.length && last.marks.every(mark => active.has(mark))) last.end = time;
      else segments.push({ start: previous, end: time, marks: current, color });
    }
    for (const [set, item] of changes.end) set.delete(item);
    for (const [set, item] of changes.begin) set.add(item);
    previous = time;
  }
  return segments;
}

const taskName = (data, task) => data.tasks[task].title || data.tasks[task].url;
const segmentClock = at => clock(at) + (at % 1000 ? '.' + String(at % 1000).padStart(3, '0') : '');
const segmentDuration = ms => [
  ms >= 1000 ? duration(ms) : '', ms % 1000 ? ms % 1000 + ' ms' : '',
].filter(Boolean).join(' ');
const intervalCount = count => count + ' execution interval' + (count === 1 ? '' : 's');
const densityLightness = [0.84, 0.73, 0.61, 0.49];

function intervalsByTask(marks) {
  const groups = new Map();
  for (const { row } of marks) {
    for (const task of row.tasks) {
      if (!groups.has(task)) groups.set(task, []);
      groups.get(task).push(row);
    }
  }
  return groups;
}

function railTooltip(rail, data, color) {
  const tip = node('div', 'work-density-tip');
  tip.id = 'work-density-tip-' + rail.dataset.day;
  tip.setAttribute('popover', 'manual');
  tip.setAttribute('role', 'tooltip');
  rail.append(tip);
  let current = null;
  const hide = () => {
    if (!current) return;
    current.removeAttribute('aria-describedby');
    tip.hidePopover();
    current = null;
  };
  return (button, segment) => {
    const show = () => {
      if (current === button) return;
      hide();
      current = button;
      const list = node('ul', '');
      for (const [task, rows] of intervalsByTask(segment.marks)) {
        const agents = new Set(rows.map(row => row.agent).filter(Boolean).map(agentName));
        const item = node('li', '');
        item.style.setProperty('--work-color', color(data.tasks[task]));
        item.append(node('span', '', taskName(data, task)), node('small', '',
          [intervalCount(rows.length), [...agents].sort().join(', ')].filter(Boolean).join(' · ')));
        list.append(item);
      }
      tip.replaceChildren(node('strong', '', segmentClock(segment.start) + ' – ' + segmentClock(segment.end)),
        node('span', '', segmentDuration(segment.end - segment.start) + ' segment · '
          + intervalCount(segment.marks.length) + ' active'), list,
        node('small', '', 'Click or press Enter for full intervals'));
      button.setAttribute('aria-describedby', tip.id);
      tip.showPopover();
      const rect = button.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const x = rect.right + 10 + width <= innerWidth - 8 ? rect.right + 10 : rect.left - width - 10;
      tip.style.left = Math.max(8, x) + 'px';
      tip.style.top = Math.max(8, Math.min(rect.top, innerHeight - height - 8)) + 'px';
    };
    button.addEventListener('pointerenter', show);
    button.addEventListener('pointerleave', () => {
      if (current === button && button.getRootNode().activeElement !== button) hide();
    });
    button.addEventListener('focus', show);
    button.addEventListener('blur', () => { if (current === button) hide(); });
    button.addEventListener('click', hide);
    button.addEventListener('keydown', event => {
      if (event.key === 'Escape' && current === button) { hide(); event.stopPropagation(); }
    });
  };
}

function showConcurrent(data, segment, color) {
  document.querySelector('dialog.task-work')?.close();
  const dialog = node('dialog', 'task-work work-concurrent');
  const title = node('h2', '', segment.marks.length > 1 ? 'Overlapping AI intervals' : 'AI interval');
  title.id = 'work-interval-title';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(action('work-close', '×', 'Close details', () => dialog.close()), title,
    node('p', 'work-interval-summary', 'Selected segment · ' + clock(segment.start) + ' – ' + clock(segment.end)));
  for (const [task, rows] of intervalsByTask(segment.marks)) {
    const group = node('section', 'work-interval-group');
    group.style.setProperty('--work-color', color(data.tasks[task]));
    group.append(node('h3', '', taskName(data, task)));
    for (const row of rows) {
      const [start, end] = intervalOf(row);
      const agent = agentName(row.agent) || 'Unknown agent';
      const preciseRange = segmentClock(start) + ' – ' + segmentClock(end);
      const label = taskName(data, task) + ' · ' + agent + ' · ' + preciseRange
        + ' · ' + segmentDuration(end - start) + ' full interval';
      const button = action('work-open work-interval', '', label, () => showTask(data, task, row));
      button.append(node('strong', '', agent),
        node('span', '', end - start < 1000 ? preciseRange : clock(start) + ' – ' + clock(end)),
        node('span', 'work-interval-duration', end - start < 1000 ? segmentDuration(end - start) : duration(end - start)));
      group.append(button);
    }
    dialog.append(group);
  }
  document.body.append(dialog);
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.showModal();
}

export function calendarWork(data) {
  const visible = data ? inRange(data.work, data.from, periodEnd(data)) : [];
  const original = new Map(data?.work.filter(row => row.key != null).map(row => [row.key, row]));
  const latest = visible.reduce((end, row) => measured(row) ? Math.max(end, intervalOf(row)?.[1] ?? 0) : end, 0);
  const memo = new WeakMap();
  const rails = new WeakMap();
  function render(timeline, color, sourceItem) {
    const canvas = timeline.calendarCanvas, metrics = timeline._calendarMetrics;
    if (!canvas || !metrics || timeline.getViewMode() !== 'calendar') return;
    if (!timeline.shadow.querySelector('style[data-task-work]')) {
      const style = node('style', '', railStyle);
      style.dataset.taskWork = '';
      timeline.shadow.append(style);
    }
    const valid = new Set();
    const cards = [...canvas.querySelectorAll('.calendar-task[data-task-key]')];
    for (const header of canvas.querySelectorAll('.calendar-day-header[data-start]')) {
      const start = Number(header.dataset.start);
      const next = new Date(start);
      next.setDate(next.getDate() + 1);
      const end = next.getTime();
      const human = timeline._trackedDurationInRange(start, end);
      const geometry = [start, header.style.left, header.style.width, metrics.height, metrics.headerHeight].join('|');
      const cardSpans = cards.map(card => ({
        start: Math.max(start, Number(card.dataset.segmentStart)),
        end: Math.min(end, latest, Number(card.dataset.segmentEnd)),
        color: card.style.getPropertyValue('--clockoli-task-color'),
      })).filter(card => card.start < card.end && card.color);
      const railKey = geometry + '|' + JSON.stringify(cardSpans);
      const key = [geometry, Math.floor(human / 1000), data?.generated].join('|');
      let rail = canvas.querySelector('.work-rail[data-day="' + start + '"]');
      const old = header.querySelector('.work-day');
      if (!data || (!visible.length && !data.stale && !data.unavailable)) {
        old?.remove();
        header.classList.remove('has-work');
        continue;
      }
      const currentHeader = old && memo.get(header) === key && rail;
      const currentRail = rail && rails.get(rail) === railKey;
      if (currentHeader && currentRail) { valid.add(rail); continue; }
      const rows = inRange(visible, start, end);
      if (!currentHeader) {
        old?.remove();
        const stats = summarize(rows);
        const outside = start >= periodEnd(data) || end <= data.from;
        const complete = data.health?.partial === false && data.health.publication === data.generated;
        if (!rows.length && (complete || data.source === 'git' && !data.stale && !data.unavailable)
            && start >= data.from && end <= periodEnd(data)) stats.duration = stats.elapsed = 0;
        const coverage = outside ? 'Outside the measured period' : data.source === 'git'
          ? data.stale || data.unavailable ? 'Git AI refresh unavailable' : 'Published to Git' : complete ? 'Through last export' : 'Partial coverage';
        const summary = 'Human ' + duration(human) + ' · AI ' + duration(stats.duration) + ' · Elapsed ' + duration(stats.elapsed) + ' · ' + coverage + (data.generated ? ' · Updated ' + date(data.generated) + ' ' + clock(data.generated) : '');
        const daily = action('work-day', '', summary, () => showDetails(data, { day: start, rows, human }));
        daily.append(node('span', '', 'Human ' + duration(human, true)), node('span', '', 'AI ' + duration(stats.duration, true)));
        daily.firstChild.dataset.short = 'H ' + duration(human, true);
        header.classList.add('has-work');
        header.append(daily);
        memo.set(header, key);
      }
      if (currentRail) { valid.add(rail); continue; }
      rail?.remove();
      rail = node('div', 'work-rail');
      rails.set(rail, railKey);
      rail.style.left = 'calc(' + header.style.left + ' + ' + header.style.width + ' - 7px)';
      rail.dataset.day = String(start);
      const marks = [];
      rail.style.top = metrics.headerHeight + 'px';
      rail.style.height = metrics.height - metrics.headerHeight + 'px';
      const y = at => {
        const d = new Date(at);
        return metrics.verticalMap.toY(at === end ? 1440 : d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60000);
      };
      for (const row of rows) {
        if (!measured(row) || row.basis === 'hermes-session') continue;
        const interval = intervalOf(row);
        if (!interval || interval[0] === interval[1]) continue;
        const [a, b] = interval;
        const full = original.get(row.key) ?? row;
        const task = row.tasks.map(i => data.tasks[i]).sort((a, b) => a.url.localeCompare(b.url))[0];
        marks.push({ start:a, end:b, nativeStart:intervalOf(full)[0], key:row.key, row:full, color:color(task) });
      }
      const segments = calendarRailSegments(marks, cardSpans);
      const inspect = segments.length ? railTooltip(rail, data, color) : null;
      for (const segment of segments) {
        const { marks: active, start: lo, end: hi } = segment;
        const [first] = active;
        const label = intervalCount(active.length) + ' active · ' + segmentClock(lo) + ' – ' + segmentClock(hi)
          + ' · ' + [...new Set(active.flatMap(mark => mark.row.tasks))].map(task => taskName(data, task)).join(', ');
        const button = action('work-mark', '', label, () => {
          if (active.length > 1 || first.row.tasks.length > 1) showConcurrent(data, segment, color);
          else showTask(data, first.row.tasks[0], first.row);
        });
        button.removeAttribute('title');
        button.style.setProperty('--work-color', segment.color);
        button.style.setProperty('--work-lightness', densityLightness[Math.min(active.length, 4) - 1]);
        inspect(button, segment);
        button.style.top = y(lo) + 'px';
        button.style.height = (y(hi) - y(lo)) + 'px';
        rail.append(button);
      }
      canvas.append(rail);
      valid.add(rail);
    }
    for (const rail of canvas.querySelectorAll('.work-rail')) if (!valid.has(rail)) rail.remove();
    for (const card of cards) {
      const item = sourceItem(card.dataset.taskKey);
      const task = data?.tasks.findIndex(t => t.url === item?.url
        && (!item?.destinationId || !t.destinationId || t.destinationId === item.destinationId));
      const start = Number(card.dataset.segmentStart), end = Number(card.dataset.segmentEnd);
      const key = [task, start, Math.floor(end / 1000), data?.generated].join('|');
      if (memo.get(card) === key) continue;
      memo.set(card, key);
      card.querySelector('.work-entry')?.remove();
      if (!(task >= 0)) continue;
      const rows = inRange(visible.filter(row => row.tasks.includes(task)), start, end);
      const overlap = data.source === 'git' ? rows.map(intervalOf).filter(Boolean).reduce((n, [a, b]) => n + b - a, 0)
        : sum(rows, 'duration');
      if (!(overlap > 0)) continue;
      const details = [
        'Human entry ' + clock(start) + ' – ' + clock(end) + ' · ' + duration(end - start),
        'AI during this entry · ' + duration(overlap),
      ].join('\n');
      const human = duration(end - start, true), ai = duration(overlap, true);
      const button = action('work-entry', 'Human ' + human, details, () => showTask(data, task, null, details));
      button.append(node('span', 'work-separator', ' · '), node('span', 'work-ai', 'AI ' + ai));
      button.dataset.short = 'H ' + human + ' · AI ' + ai;
      card.append(button);
    }
  }
  return { render, details: (url, destinationId) => taskWorkButton(data, url, destinationId) };
}

if (globalThis.location?.pathname === '/src/times/times.html') {
  observeTaskWork(data => window.dispatchEvent(new CustomEvent('clockoli:task-work', { detail: calendarWork(data) })));
}

if (globalThis.location?.pathname === '/src/tasks/tasks.html') {
  const selector = document.getElementById('period');
  const taskRange = () => {
    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, '0')).join('-');
    const range = taskPeriodRange(selector.value || 'two-weeks', today);
    const end = new Date(range.endDate + 'T00:00:00');
    end.setDate(end.getDate() + 1);
    return { start: Date.parse(range.startDate + 'T00:00:00'), end: end.getTime() };
  };
  observeTaskWork(data => document.getElementById('task-list').dispatchEvent(
    new CustomEvent('clockoli:task-work', { detail: data ? (url, destinationId) => taskWorkButton(data, url, destinationId) : null })), taskRange());
  selector.addEventListener('change', () => window.dispatchEvent(new CustomEvent('clockoli:task-work-range', { detail: taskRange() })));
}
