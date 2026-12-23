import { taskPeriodRange } from '../domain/tasks.js';

const agents = { hermes: 'Hermes', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const counters = ['input', 'cached', 'write', 'output', 'reasoning', 'tokens'];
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

// Day clipping affects effort, never the amount of an indivisible token
// measurement. Count those once on the local date of completion.
export function inRange(work, start, end) {
  const rows = [];
  for (const row of work) {
    const completes = start <= row.end && row.end < end;
    if (row.kind) {
      const span = row.interval;
      const interval = span && Math.min(end, span[1]) > Math.max(start, span[0])
        ? [Math.max(start, span[0]), Math.min(end, span[1])] : null;
      if (!completes && !interval) continue;
      const part = { ...row, interval };
      if (!completes) for (const key of ['duration', ...counters]) part[key] = null;
      rows.push(part);
      continue;
    }
    if (row.duration === null || row.duration === 0) {
      if (completes) rows.push(row);
      continue;
    }
    const to = Math.min(end, row.end), from = Math.max(start, row.end - row.duration);
    if (to <= from && !completes) continue;
    const part = { ...row, end: to, duration: Math.max(0, to - from) };
    if (!completes) for (const key of counters) part[key] = null;
    rows.push(part);
  }
  return rows;
}

const maxMetric = 9223372036854775807n;
function exactSum(rows, key) {
  let result = null;
  for (const row of rows) {
    if (row[key] == null) continue;
    result = (result ?? 0n) + BigInt(row[key]);
    if (result > maxMetric) throw new Error('AI metric total exceeds signed 64-bit range');
  }
  return result;
}

export function filterWork(rows, agent = '', model = '') {
  return rows.filter(row => (!agent || row.agent === agent) && (!model
    || (model === ':unknown' ? !row.model && !row.mixed
      : model === ':mixed' ? row.mixed : row.model === model)));
}

const measured = row => !row.kind || row.kind === 'operation';
const intervalOf = row => row.kind ? row.interval : row.duration == null ? null : [row.end - row.duration, row.end];
const startOf = row => intervalOf(row)?.[0] ?? row.end;

export function summarize(rows) {
  const modern = rows.some(row => row.kind);
  const activity = rows.filter(row => row.kind !== 'session_usage' && row.basis !== 'hermes-session');
  const durations = modern ? exactSum(rows, 'duration') : sum(rows, 'duration');
  const timed = new Set(rows.filter(r => r.duration != null || intervalOf(r)).flatMap(r => r.requests ?? [r.request]));
  const requests = new Set(activity.flatMap(r => r.requests ?? [r.request]));
  const tokens = new Set(activity.filter(row => row.kind === 'usage' && row.tokens != null).flatMap(r => r.requests ?? [r.request]));
  const totals = { duration: durations, elapsed: null, shared: rows.filter(r => r.tasks.length > 1).length,
    requests: requests.size, incomplete: modern ? [...requests].filter(id => !timed.has(id) || !tokens.has(id)).length : null, unknown: modern ? [...requests].filter(id => !timed.has(id)).length : activity.filter(r => r.duration === null).length };
  for (const k of counters) totals[k] = modern ? exactSum(rows, k) : sum(rows, k);
  let end = 0;
  for (const [a, b] of rows.map(intervalOf).filter(Boolean).sort((a, b) => a[0] - b[0])) {
    totals.elapsed = (totals.elapsed ?? 0) + Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return totals;
}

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
  if (row.basis === 'derived-prefix') return 'Parent · derived through last event';
  if (row.basis === 'derived-parent' || row.basis === 'derived-owned-parent') return 'Parent · derived';
  if (row.basis === 'event-turn') return 'Derived from turn events';
  if (row.basis === 'native-turn') return 'Native turn';
  return row.agent === 'hermes' && row.duration != null ? 'Worker · measured' : '';
}

function showDetails(data, { task, day, rows, human, interval, entry, agent = '', model = '', allRows = rows }) {
  rows = filterWork(allRows, agent, model);
  const modern = data.source === 'git';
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
  if (modern && allRows.length) {
    const filters = node('div', 'work-filters');
    const control = (label, choices, selected, update) => {
      const wrapper = node('label', '', label);
      const select = node('select', '');
      for (const [value, label] of choices) {
        const option = node('option', '', label);
        option.value = value;
        select.append(option);
      }
      select.value = selected;
      select.addEventListener('change', () => update(select.value));
      wrapper.append(select);
      filters.append(wrapper);
    };
    const redraw = (nextAgent, nextModel, field) => {
      showDetails(data, { task, day, rows, allRows, human, interval, entry, agent: nextAgent, model: nextModel });
      document.querySelectorAll('dialog.task-work[open] select')[field]?.focus();
    };
    control('Agent', [['', 'All agents'], ...[...new Set(allRows.map(r => r.agent))].sort().map(a => [a, agentName(a)])],
      agent, next => redraw(next, '', 0));
    const available = filterWork(allRows, agent).filter(row => row.kind !== 'request' || row.point);
    const models = [...new Set(available.map(row => row.mixed ? ':mixed' : row.model ?? ':unknown'))].sort();
    control('Model', [['', 'All models'], ...models.map(m => [m, m === ':unknown' ? 'Unknown' : m === ':mixed' ? 'Multiple models' : m])],
      model, next => redraw(agent, next, 1));
    dialog.append(filters);
  }
  const metrics = node('div', 'work-metrics');
  const humanLabel = day != null ? 'Human' : 'Human (completed)';
  for (const [label, value] of [[humanLabel, duration(human)], ['AI execution', duration(stats.duration)], ['AI elapsed', duration(stats.elapsed)]]) {
    const cell = node('div', '');
    cell.append(node('span', '', label), node('strong', '', value));
    metrics.append(cell);
  }
  dialog.append(metrics);
  function line(label, value, strong = false) {
    const el = node('div', strong ? 'work-line work-total' : 'work-line');
    el.append(node('span', '', label), node('span', '', value));
    dialog.append(el);
  }
  const aggregateOnly = rows.filter(r => r.kind === 'operation' && !r.interval && r.duration != null);
  if (aggregateOnly.length) line('Execution without timestamps', duration(exactSum(aggregateOnly, 'duration')));
  if (task != null && stats.elapsed != null && data.tasks[task].humanAvailable !== false) {
    line('AI elapsed outside tracked time', duration(elapsedOutside(rows, data.tasks[task], stats.elapsed)));
  }
  const derived = rows.filter(r => r.basis?.startsWith('derived-') || r.basis === 'event-turn');
  if (derived.length) {
    line('Derived time included in execution', duration(modern ? exactSum(derived, 'duration') : sum(derived, 'duration')));
    if (derived.some(r => r.basis === 'derived-prefix'))
      dialog.append(node('p', 'work-foot', 'Some parent turns end at the last verified event. Later work is unknown.'));
  }
  line('Measured tokens', number(stats.tokens), true);
  const owned = new Set(rows.filter(r => r.basis === 'derived-owned-parent').map(r => r.request));
  if (!modern && rows.some(r => r.agent === 'hermes' && r.request && !owned.has(r.request)))
    dialog.append(node('p', 'work-foot', 'Some Hermes parent tokens could not be allocated. Totals include verified usage only.'));
  line('Input excluding cache reads', number(stats.input));
  line('Cache reads', number(stats.cached));
  if (stats.write != null) line('Cache writes', number(stats.write));
  line('Output', number(stats.output));
  if (stats.reasoning != null) line('Of which reasoning', number(stats.reasoning));
  line('Agent', 'Execution  ·  Tokens', true);
  for (const agent of new Set(rows.map(r => r.agent))) {
    const group = rows.filter(r => r.agent === agent), usage = summarize(group);
    line(agentName(agent), duration(usage.duration) + '  ·  ' + number(usage.tokens));
    if (!modern) continue;
    const buckets = new Map();
    for (const row of group.filter(r => r.kind !== 'request' || r.point)) {
      const label = modelName(row);
      if (!buckets.has(label)) buckets.set(label, []);
      buckets.get(label).push(row);
    }
    for (const [label, modelRows] of buckets) {
      const stats = summarize(modelRows);
      line('↳ ' + label, duration(stats.duration) + '  ·  ' + number(stats.tokens));
    }
  }
  if (modern && rows.some(r => r.kind === 'session_usage')) {
    line('Session-level tokens', number(summarize(rows.filter(r => r.kind === 'session_usage')).tokens));
  }
  const requests = rows.filter(row => row.kind !== 'session_usage' && row.basis !== 'hermes-session');
  if ((day != null || (modern && interval)) && requests.length) {
    line('Requests', 'Local time', true);
    const groups = new Map();
    for (const row of requests.sort((a, b) => startOf(a) - startOf(b))) {
      const key = modern ? row.request : [row.request, row.agent, ...row.tasks].join('/');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      const first = group[0], usage = summarize(group);
      const event = node('div', 'work-event');
      const timing = usage.duration === null ? 'Duration unknown' : duration(usage.duration);
      const models = modern ? [...new Set(group.filter(r => r.model).map(r => r.model))] : [];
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
      dialog.append(event);
    }
  }
  const coverage = stats.requests + (stats.requests === 1 ? ' request' : ' requests') +
    (stats.unknown ? ' · ' + stats.unknown + (stats.unknown === 1 ? ' record' : ' records') + ' with unknown execution time' : '');
  if (modern) {
    const incomplete = stats.incomplete ? ' · ' + stats.incomplete + ' with incomplete time or individual token usage' : '';
    dialog.append(node('p', 'work-foot', stats.requests + ' requests' + incomplete
      + '. Elapsed time is the union of confirmed intervals. Session totals are shared without per-request allocation.'));
    if (data.stale || data.unavailable) dialog.append(node('p', 'work-foot', 'Some Git AI data could not be refreshed.'));
  } else dialog.append(node('p', 'work-foot', (data.health?.partial === false && data.health.publication === data.generated ? '' : 'Partial coverage · ') + coverage + '. Parallel workers count once in elapsed time. Parent time excludes measured workers. Exported ' + date(data.generated) + ' at ' + clock(data.generated) + '.'));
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
    .work-rail { position:absolute; width:6px; pointer-events:none; z-index:5; overflow:hidden; }
    .work-mark { position:absolute; left:0; width:6px; min-height:1px; border-radius:2px; box-shadow:0 0 0 1px var(--tt-panel); pointer-events:auto; }
    .work-point { position:absolute; width:6px; height:6px; padding:0; border:2px solid; border-radius:50%; box-sizing:border-box; cursor:pointer; pointer-events:auto; background:var(--tt-panel); }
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

export function calendarWork(data) {
  const visible = data ? inRange(data.work, data.from, periodEnd(data)) : [];
  const memo = new WeakMap();
  function render(timeline, color, sourceItem) {
    const canvas = timeline.calendarCanvas, metrics = timeline._calendarMetrics;
    if (!canvas || !metrics || timeline.getViewMode() !== 'calendar') return;
    if (!timeline.shadow.querySelector('style[data-task-work]')) {
      const style = node('style', '', railStyle);
      style.dataset.taskWork = '';
      timeline.shadow.append(style);
    }
    const valid = new Set();
    for (const header of canvas.querySelectorAll('.calendar-day-header[data-start]')) {
      const start = Number(header.dataset.start);
      const next = new Date(start);
      next.setDate(next.getDate() + 1);
      const end = next.getTime();
      const human = timeline._trackedDurationInRange(start, end);
      const key = [start, header.style.left, header.style.width, metrics.height, Math.floor(human / 1000), data?.generated].join('|');
      let rail = canvas.querySelector('.work-rail[data-day="' + start + '"]');
      const old = header.querySelector('.work-day');
      if (old && memo.get(header) === key && rail) { valid.add(rail); continue; }
      old?.remove();
      rail?.remove();
      header.classList.remove('has-work');
      if (!data || (!visible.length && !data.stale && !data.unavailable)) continue;
      const rows = inRange(visible, start, end);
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
      rail = node('div', 'work-rail');
      rail.dataset.day = String(start);
      rail.style.left = 'calc(' + header.style.left + ' + ' + header.style.width + ' - 7px)';
      rail.style.top = metrics.headerHeight + 'px';
      rail.style.height = metrics.height - metrics.headerHeight + 'px';
      const y = at => {
        const d = new Date(at);
        return metrics.verticalMap.toY(at === end ? 1440 : d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60000);
      };
      for (const row of rows) {
        if ((row.kind && !measured(row) && !row.point) || row.basis === 'hermes-session') continue;
        const interval = intervalOf(row);
        if (!interval && row.duration === null) {
          const task = data.tasks[row.tasks[0]];
          const label = (task.title || task.url) + ' · ' + clock(row.end) + ' · Duration unknown';
          const point = action('work-point', '', label, () => showTask(data, row.tasks[0], row));
          point.style.borderColor = color(task);
          point.style.top = Math.max(0, y(row.end) - 3) + 'px';
          rail.append(point);
          continue;
        }
        if (!interval || interval[0] === interval[1]) continue;
        const [a, b] = interval;
        const title = row.tasks.map(i => data.tasks[i].title || data.tasks[i].url).join(' · ');
        const label = title + ' · ' + agentName(row.agent) + ' · ' + clock(a) + ' – ' + clock(b) + ' · ' + duration(b - a) + ' · ' + timingSource(row);
        const mark = action('work-mark', '', label, () => showTask(data, row.tasks[0], row));
        const colors = row.tasks.map(i => color(data.tasks[i]));
        mark.style.background = colors.length === 1 ? colors[0] : 'linear-gradient(to right,' + colors.map((c, i) => c + ' ' + (100 * i / colors.length) + '% ' + (100 * (i + 1) / colors.length) + '%').join(',') + ')';
        mark.style.top = y(a) + 'px';
        mark.style.height = Math.max(1, y(b) - y(a)) + 'px';
        rail.append(mark);
      }
      canvas.append(rail);
      valid.add(rail);
    }
    for (const rail of canvas.querySelectorAll('.work-rail')) if (!valid.has(rail)) rail.remove();
    for (const card of canvas.querySelectorAll('.calendar-task[data-task-key]')) {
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
