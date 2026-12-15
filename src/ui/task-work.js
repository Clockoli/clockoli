const agents = { hermes: 'Hermes', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const counters = ['input', 'cached', 'write', 'output', 'reasoning', 'tokens'];
const number = n => n == null ? 'Unknown' : n.toLocaleString('en-US');
const date = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const clock = ms => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
const localStamp = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' ' + clock(ms);
const taskPeriod = data => 'Task totals · ' + localStamp(data.from) + ' – ' + localStamp(data.generated) + ' (local time)';
const sum = (rows, key) => rows.reduce((n, row) => row[key] == null ? n : (n ?? 0) + row[key], null);

function duration(ms, compact = false) {
  if (ms == null) return compact ? '—' : 'Unknown';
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

export function summarize(rows) {
  const activity = rows.filter(row => row.basis !== 'hermes-session');
  const totals = { duration: sum(rows, 'duration'), elapsed: null, shared: rows.filter(r => r.tasks.length > 1).length,
    requests: new Set(activity.map(r => r.request)).size, unknown: activity.filter(r => r.duration === null).length };
  for (const k of counters) totals[k] = sum(rows, k);
  let end = 0;
  const intervals = rows.filter(r => r.duration != null).map(r => [r.end - r.duration, r.end]).sort((a, b) => a[0] - b[0]);
  for (const [a, b] of intervals) {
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

function showDetails(data, { task, day, rows, human, interval, entry }) {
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
    const stamp = date(interval.end) + ' · ' + (interval.duration == null
      ? clock(interval.end) + ' · Duration unknown' : clock(interval.end - interval.duration) + ' – ' + clock(interval.end));
    dialog.append(node('p', 'work-selection', [stamp, agents[interval.agent], timingSource(interval), interval.duration == null ? '' : duration(interval.duration),
      interval.tokens == null ? '' : number(interval.tokens) + ' tokens'].filter(Boolean).join('  ·  ')));
  }
  dialog.append(node('p', 'work-period', day != null ? 'Daily totals' : taskPeriod(data)));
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
  if (task != null && stats.elapsed != null) {
    line('AI elapsed outside tracked time', duration(elapsedOutside(rows, data.tasks[task], stats.elapsed)));
  }
  const derived = rows.filter(r => r.basis?.startsWith('derived-') || r.basis === 'event-turn');
  if (derived.length) {
    line('Derived time included in execution', duration(sum(derived, 'duration')));
    if (derived.some(r => r.basis === 'derived-prefix'))
      dialog.append(node('p', 'work-foot', 'Some parent turns end at the last verified event. Later work is unknown.'));
  }
  line('Measured tokens', number(stats.tokens), true);
  const owned = new Set(rows.filter(r => r.basis === 'derived-owned-parent').map(r => r.request));
  if (rows.some(r => r.agent === 'hermes' && r.request && !owned.has(r.request)))
    dialog.append(node('p', 'work-foot', 'Some Hermes parent tokens could not be allocated. Totals include verified usage only.'));
  line('Input excluding cache reads', number(stats.input));
  line('Cache reads', number(stats.cached));
  if (stats.write != null) line('Cache writes', number(stats.write));
  line('Output', number(stats.output));
  if (stats.reasoning != null) line('Of which reasoning', number(stats.reasoning));
  line('Agent', 'Execution  ·  Tokens', true);
  for (const agent of new Set(rows.map(r => r.agent))) {
    const group = rows.filter(r => r.agent === agent), usage = summarize(group);
    const workers = group.filter(r => !r.basis && r.duration != null).length;
    line(agents[agent] + (agent === 'hermes' ? ' · ' + workers + (workers === 1 ? ' timed worker' : ' timed workers') : ''),
      duration(usage.duration) + '  ·  ' + number(usage.tokens));
  }
  const requests = rows.filter(row => row.basis !== 'hermes-session');
  if (day != null && requests.length) {
    line('Requests', 'Local time', true);
    const groups = new Map();
    const startOf = row => row.end - (row.duration ?? 0);
    for (const row of requests.sort((a, b) => startOf(a) - startOf(b))) {
      const key = [row.request, row.agent, ...row.tasks].join('/');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      const first = group[0], usage = summarize(group);
      const event = node('div', 'work-event');
      const timing = usage.duration === null ? 'Duration unknown' : duration(usage.duration);
      event.append(node('span', '', [clock(startOf(first)), agents[first.agent], timing, group.length === 1 ? timingSource(first) : '',
        first.tasks.length > 1 ? 'Shared' : '', usage.tokens == null ? '' : number(usage.tokens) + ' tokens'].filter(Boolean).join(' · ')));
      for (const id of first.tasks) {
        const task = data.tasks[id];
        const title = task.title || task.url;
        const outside = elapsedOutside(group, task, usage.elapsed);
        event.append(action('work-open', title, 'Task details · ' + title, () => showTask(data, id)));
        if (usage.duration != null) event.append(node('span', 'work-overlap',
          outside ? 'Outside this task’s tracked time · ' + duration(outside) + ' elapsed' : 'During this task’s tracked time'));
      }
      if (group.length > 1) {
        const runs = node('details', 'work-runs');
        runs.append(node('summary', '', group.length + ' intervals'));
        for (const row of group) {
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
  dialog.append(node('p', 'work-foot', (data.health?.partial === false && data.health.publication === data.generated ? '' : 'Partial coverage · ') + coverage + '. Parallel workers count once in elapsed time. Parent time excludes measured workers. Exported ' + date(data.generated) + ' at ' + clock(data.generated) + '.'));
  if (stats.shared) dialog.append(node('p', 'work-foot', stats.shared + ' shared operations. Each appears in all linked tasks and counts once in daily totals.'));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function showTask(data, task, interval, entry) {
  const human = data.tasks[task].human.reduce((total, [a, b]) => total + b - a, 0);
  const rows = inRange(data.work.filter(row => row.tasks.includes(task)), data.from, data.generated);
  showDetails(data, { task, human, rows, interval, entry });
}

export function taskWorkButton(data, url) {
  const id = data?.tasks.findIndex(t => t.url === url);
  if (!(id >= 0)) return null;
  const stats = summarize(inRange(data.work.filter(r => r.tasks.includes(id)), data.from, data.generated));
  return action('work-open', 'AI ' + duration(stats.duration, true) + ' · ' + number(stats.tokens) + ' tokens',
    taskPeriod(data) + (data.health?.partial === false && data.health.publication === data.generated ? '' : ' · Partial coverage'),
    () => showTask(data, id));
}

const phaseLabels = {
  collecting: 'Collecting', collected: 'Collected', waiting: 'Waiting for browser',
  matching: 'Matching', ready: 'Current', partial: 'Partial coverage',
  failed: 'Update failed', paused: 'Paused',
};
const updated = value => value ? date(value) + ' ' + clock(value) : 'Unavailable';

export function workStatus(data, now = Date.now()) {
  if (!data) return 'AI data unavailable';
  const age = now - data.generated;
  const state = age > 3600000 ? 'Delayed' : phaseLabels[data.health?.phase] || 'Partial coverage';
  const partial = data.health?.partial !== false || data.health?.publication !== data.generated;
  return ['AI · ' + state, partial && state !== 'Partial coverage' && 'Partial coverage',
    'Exported ' + updated(data.generated)].filter(Boolean).join(' · ');
}

function renderHealth(data) {
  const status = document.getElementById('task-work-status');
  if (!status) return;
  status.querySelector('summary').textContent = workStatus(data);
  const h = data?.health;
  status.querySelector('span').textContent = data
    ? [phaseLabels[h?.phase], 'Collected ' + updated(h?.collection), 'Matched ' + updated(h?.matching),
      'Exported ' + updated(data.generated), '— means unknown or outside coverage'].filter(Boolean).join(' · ')
    : 'Check Clockoli CLI bridge access in Settings and the local background service.';
}

export function observeTaskWork(onChange) {
  let sequence = 0, previous;
  async function refresh() {
    const request = ++sequence;
    let data = null;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'GET_TASK_WORK' });
      if (result?.ok) data = result.data;
    } catch { /* A missing bridge must never block the human calendar. */ }
    if (sequence !== request) return;
    renderHealth(data);
    const revision = JSON.stringify([data?.generated, data?.health?.partial, data?.health?.publication, data?.tasks, data?.work]);
    if (previous === revision) return;
    document.querySelector('dialog.task-work')?.close();
    previous = revision;
    onChange(data);
  }
  void refresh();
  window.addEventListener('focus', refresh);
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
    @container (max-width: 160px) {
      .work-entry { text-align:right; }
      .work-entry .work-separator { display:none; }
      .work-entry .work-daily { display:block; }
    }
    @container (max-height: 68px) or (max-width: 86px) { .work-entry { display:none; } }
    .work-open { color:var(--fgColor-accent, #0969da); white-space:normal; text-align:left; }
`;

export function calendarWork(data) {
  const visible = data ? inRange(data.work, data.from, data.generated) : [];
  const taskDays = new Map();
  function taskDay(task, day) {
    const key = task + '/' + day;
    if (!taskDays.has(key)) {
      const next = new Date(day);
      next.setDate(next.getDate() + 1);
      const rows = inRange(visible.filter(row => row.tasks.includes(task)), day, next.getTime());
      taskDays.set(key, { rows, total: sum(rows, 'duration') });
    }
    return taskDays.get(key);
  }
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
      if (!data) continue;
      const rows = inRange(visible, start, end);
      const stats = summarize(rows);
      const outside = start >= data.generated || end <= data.from;
      const complete = data.health?.partial === false && data.health.publication === data.generated;
      if (!rows.length && complete && start >= data.from && end <= data.generated) stats.duration = stats.elapsed = 0;
      const coverage = outside ? 'Outside the measured period' : complete ? 'Through last export' : 'Partial coverage';
      const summary = 'Human ' + duration(human) + ' · AI ' + duration(stats.duration) + ' · Elapsed ' + duration(stats.elapsed) + ' · ' + coverage + ' · Exported ' + date(data.generated) + ' ' + clock(data.generated);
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
        if (row.basis === 'hermes-session') continue;
        if (row.duration === null) {
          const task = data.tasks[row.tasks[0]];
          const label = (task.title || task.url) + ' · ' + clock(row.end) + ' · Duration unknown';
          const point = action('work-point', '', label, () => showTask(data, row.tasks[0], row));
          point.style.borderColor = color(task);
          point.style.top = Math.max(0, y(row.end) - 3) + 'px';
          rail.append(point);
          continue;
        }
        if (row.duration === 0) continue;
        const a = row.end - row.duration, b = row.end;
        const title = row.tasks.map(i => data.tasks[i].title || data.tasks[i].url).join(' · ');
        const label = title + ' · ' + agents[row.agent] + ' · ' + clock(a) + ' – ' + clock(b) + ' · ' + duration(row.duration) + ' · ' + timingSource(row);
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
    // Cards are already split at local midnight. Pick one per task and day
    // with room for the total, independent of where the AI runs fall.
    const entries = [], primary = new Map();
    for (const card of canvas.querySelectorAll('.calendar-task[data-task-key]')) {
      const item = sourceItem(card.dataset.taskKey);
      const task = data?.tasks.findIndex(t => t.url === item?.url);
      const start = Number(card.dataset.segmentStart), end = Number(card.dataset.segmentEnd);
      const day = new Date(start).setHours(0, 0, 0, 0);
      const group = task >= 0 ? taskDay(task, day) : null;
      const entry = { card, task, start, end, day, group, height: parseFloat(card.style.height) };
      entries.push(entry);
      const best = primary.get(group);
      if (!best || entry.height > best.height || (entry.height === best.height && start < best.start)) primary.set(group, entry);
    }
    for (const entry of entries) {
      const { card, task, start, end, day, group } = entry;
      const showTotal = primary.get(group) === entry;
      const key = [task, start, Math.floor(end / 1000), showTotal, data?.generated].join('|');
      if (memo.get(card) === key) continue;
      memo.set(card, key);
      card.querySelector('.work-entry')?.remove();
      if (!(group?.total > 0)) continue;
      const { rows, total } = group;
      const overlap = sum(inRange(rows, start, end), 'duration') ?? 0;
      const details = [
        'Human entry ' + clock(start) + ' – ' + clock(end) + ' · ' + duration(end - start),
        'AI for this task on ' + date(day) + ' · ' + duration(total),
        'AI during this entry · ' + duration(overlap),
      ].join('\n');
      const button = action('work-entry', 'Human ' + duration(end - start, true), details,
        () => showTask(data, task, null, details));
      if (showTotal) button.append(node('span', 'work-separator', ' · '), node('span', 'work-daily', 'Daily AI ' + duration(total, true)));
      card.append(button);
    }
  }
  return { render, details: url => taskWorkButton(data, url) };
}

if (globalThis.location?.pathname === '/src/times/times.html') {
  observeTaskWork(data => window.dispatchEvent(new CustomEvent('clockoli:task-work', { detail: calendarWork(data) })));
}

if (globalThis.location?.pathname === '/src/tasks/tasks.html') {
  observeTaskWork(data => document.getElementById('task-list').dispatchEvent(
    new CustomEvent('clockoli:task-work', { detail: data ? url => taskWorkButton(data, url) : null })));
}
