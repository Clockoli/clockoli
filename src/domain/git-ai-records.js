// AI Record v1 is an independent, read-only analytics format. Human records
// are used only to label tasks and show overlaps.
const opaque = /^ar1_[a-f0-9]{64}$/;
const ulid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const identifier = /^[a-z][a-z0-9-]{0,30}$/;
const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/[1-9]\d*(\/changes)?$/;
const legacy = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][\w.-]{0,99}\/[1-9]\d*-[A-Za-z0-9][\w.-]{0,175}$/;
const alternateTask = /^(?:[A-Z][A-Z0-9]{1,15}-[1-9]\d{0,9}|[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const fields = {
  'ai.execution': 'duration', 'ai.tokens_input': 'input', 'ai.tokens_cached_input': 'cached',
  'ai.tokens_cache_write': 'write', 'ai.tokens_output': 'output', 'ai.tokens_reasoning': 'reasoning', 'ai.tokens_total': 'tokens',
};
const maxMetric = 9223372036854775807n;
const maxMs = 253402300799999;
const ms = value => Number.isSafeInteger(value) && value >= 0 && value <= maxMs;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const ordered = values => values.every((value, i) => i === 0 || values[i - 1] < value);
const taskID = t => t.kind + ':' + t.id;
const invalid = message => { throw new Error(message || 'Invalid AI Record v1'); };

const zones = new Map();
export function partitionAI(time, zone) {
  if (!ms(time) || typeof zone !== 'string' || !zone || zone.length > 64 || zone === 'Local' || zone.includes('..')) invalid();
  let formatter = zones.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    zones.set(zone, formatter);
  }
  // en-US always yields month/day/year for this Gregorian formatter.
  const [month, day, year] = formatter.format(time).split('/');
  return year.padStart(4, '0') + '-' + month + '-' + day;
}

export function validAIPath(path) {
  if (!/^agents\/\d{4}-\d{2}\/\d{2}\.jsonl$/.test(path)) return false;
  const date = path.slice(7, 14) + '-' + path.slice(15, 17);
  const timestamp = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

function validTask(t) {
  if (!object(t) || typeof t.kind !== 'string' || !identifier.test(t.kind.replaceAll('_', '-')) || typeof t.id !== 'string') return false;
  if (t.kind === 'url') return typeof t.url === 'string' && t.id === 'url:' + t.url && (github.test(t.url) || legacy.test(t.url));
  if (t.kind === 'github_issue' || t.kind === 'github_pr') {
    return typeof t.url === 'string' && t.id === 'url:' + t.url && github.test(t.url)
      && (t.kind === 'github_pr' ? /\/pull\/\d/.test(t.url) : /\/issues\/\d+$/.test(t.url));
  }
  return t.url == null && (ulid.test(t.id) || alternateTask.test(t.id));
}

function tasks(value) {
  if (!Array.isArray(value) || !value.length || value.length > 128 || !value.every(validTask)
      || !ordered(value.map(t => t.kind + '\0' + t.id))) invalid();
  return value.map(({ kind, id, url }) => ({ kind, id, ...(url && { url }) }));
}

function measure(m, r) {
  if (!object(m) || typeof m.key !== 'string' || !opaque.test(m.key) || !ms(m.at_ms)
      || !['operation', 'usage', 'session_usage'].includes(m.kind)
      || (m.basis != null && (typeof m.basis !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(m.basis)))
      || (m.model != null && (typeof m.model !== 'string' || !(m.model.length <= 128 && /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/)?[A-Za-z0-9][A-Za-z0-9_.:@+-]*$/.test(m.model))))) invalid();
  const requests = m.requests ?? [r.source_key];
  if (!Array.isArray(requests) || !requests.includes(r.source_key) || !requests.every(key => typeof key === 'string' && opaque.test(key))
      || !ordered(requests)) invalid();
  if (m.metrics != null && !object(m.metrics)) invalid();
  const metrics = {};
  for (const [name, entry] of Object.entries(m.metrics ?? {})) {
    if (!Object.hasOwn(fields, name)) continue;
    if (!object(entry) || typeof entry.value !== 'string' || !/^\d{1,19}$/.test(entry.value)
        || BigInt(entry.value) > maxMetric || entry.aggregation !== 'sum' || entry.source !== 'native'
        || entry.unit !== (name === 'ai.execution' ? 'millisecond' : 'token')) invalid();
    metrics[fields[name]] = entry.value;
  }
  const duration = metrics.duration;
  if (m.kind === 'operation') {
    if (Object.keys(metrics).some(name => name !== 'duration')
        || (m.start_ms != null && (!ms(m.start_ms) || m.start_ms > m.at_ms || duration == null
          || BigInt(m.at_ms - m.start_ms) !== BigInt(duration)))) invalid();
  } else if (duration != null || m.start_ms != null) invalid();
  return { key: m.key, kind: m.kind, at: m.at_ms, start: m.start_ms ?? null,
    basis: m.basis ?? null, model: m.model ?? null, requests, tasks: m.tasks == null ? r.tasks : tasks(m.tasks), metrics };
}

export function decodeAIDay(path, text) {
  if (!validAIPath(path) || !text.endsWith('\n') || new TextEncoder().encode(text).byteLength > 16 * 1024 * 1024) invalid('Invalid AI daily file');
  const date = path.slice(7, 14) + '-' + path.slice(15, 17);
  const parsed = text.slice(0, -1).split('\n').map(line => {
    const r = JSON.parse(line);
    if (r?.schema_version !== 1) invalid('Unsupported AI record version');
    if (typeof r.id !== 'string' || !ulid.test(r.id) || typeof r.source_key !== 'string' || !opaque.test(r.source_key)
        || typeof r.agent !== 'string' || !identifier.test(r.agent) || r.date !== date || partitionAI(r.observed_ms, r.timezone) !== date
        || !ms(r.created_ms) || !ms(r.updated_ms) || r.updated_ms < r.created_ms
        || (r.start_ms != null && !ms(r.start_ms)) || (r.end_ms != null && !ms(r.end_ms))
        || (r.start_ms != null && r.end_ms != null && r.end_ms < r.start_ms)
        || (r.measurements != null && (!Array.isArray(r.measurements) || r.measurements.length > 20000))) invalid();
    const record = { id: r.id, source_key: r.source_key, agent: r.agent, date, timezone: r.timezone,
      observed: r.observed_ms, created: r.created_ms, updated: r.updated_ms, start: r.start_ms ?? null, end: r.end_ms ?? null, tasks: tasks(r.tasks) };
    record.measurements = (r.measurements ?? []).map(m => measure(m, record));
    if (!ordered(record.measurements.map(m => m.key))) invalid('Duplicate or unsorted AI measurement');
    return record;
  });
  if (!ordered(parsed.map(r => r.source_key))) invalid('Duplicate or unsorted AI request');
  return parsed;
}

export function validateAISnapshot(records) {
  const requests = new Map(), ids = new Set(), measurements = new Set();
  for (const r of records) {
    if (ids.has(r.id) || requests.has(r.source_key)) invalid('Duplicate AI record');
    ids.add(r.id);
    requests.set(r.source_key, r);
  }
  for (const r of records) {
    for (const m of r.measurements) {
      if (measurements.has(m.key)) invalid('Duplicate AI measurement');
      measurements.add(m.key);
      const members = m.requests.map(key => {
        const member = requests.get(key);
        if (!member || member.agent !== r.agent) invalid('Unknown request in AI measurement');
        return member;
      });
      if (m.tasks.some(task => !members.some(member => member.tasks.some(t => taskID(t) === taskID(task) && t.url === task.url)))) invalid('Unknown task in AI measurement');
    }
  }
  return records;
}

export function projectAI(records, human = [], namespace = '', range = null) {
  const work = [], list = [], taskMap = new Map(), labels = new Map();
  for (const row of human) {
    if (!row.taskUrl) continue;
    if (!labels.has(row.taskUrl)) labels.set(row.taskUrl, { title: row.taskTitle || '', human: [] });
    const a = Date.parse(row.startedAt), b = Date.parse(row.endedAt);
    if (ms(a) && ms(b) && a < b) labels.get(row.taskUrl).human.push([a, b]);
  }
  const index = task => {
    const key = taskID(task);
    if (!taskMap.has(key)) {
      taskMap.set(key, list.length);
      list.push({ ...task, url: task.url ?? '', title: labels.get(task.url)?.title || task.url || task.id,
        human: labels.get(task.url)?.human ?? [], namespace });
    }
    return taskMap.get(key);
  };
  const hasOperation = new Set();
  // A later measurement linked to an in-period request makes the turn
  // incomplete for that metric in this period. Session counters are task-only.
  const outside = new Map();
  for (const record of records) {
    for (const m of record.measurements) {
      if (m.kind === 'session_usage') continue;
      for (const id of m.requests) {
        if (m.kind === 'operation') hasOperation.add(id);
        if (range && (m.at < range.start || m.at >= range.end)) {
          outside.set(id, (outside.get(id) ?? 0) | (m.kind === 'operation' ? 1 : 2));
        }
      }
    }
  }
  const atInRange = at => !range || (at >= range.start && at < range.end);
  for (const r of records) {
    const request = namespace + r.source_key;
    if (atInRange(r.observed)) work.push({ kind: 'request', request, agent: r.agent, tasks: r.tasks.map(index),
      at: r.observed, end: r.observed, duration: null, point: !hasOperation.has(r.source_key),
      ...(outside.has(r.source_key) && { outsideMeasurements: outside.get(r.source_key) }) });
    for (const m of r.measurements) {
      if (!atInRange(m.at) && !(range && m.start != null && m.start < range.end && m.at > range.start)) continue;
      const { duration, ...counters } = m.metrics;
      work.push({ kind: m.kind, key: namespace + m.key, request, requests: m.requests.map(key => namespace + key),
        agent: r.agent, model: m.model === 'mixed' ? null : m.model, mixed: m.model === 'mixed',
        tasks: m.tasks.map(index), at: r.observed, end: m.at, interval: m.start == null ? null : [m.start, m.at],
        duration: duration == null ? null : duration, basis: m.basis, ...counters });
    }
  }
  return { tasks: list, work };
}
