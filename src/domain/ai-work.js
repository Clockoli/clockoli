export const counters = ['input', 'cached', 'write', 'output', 'reasoning', 'tokens'];
const sum = (rows, key) => rows.reduce((n, row) => row[key] == null ? n : (n ?? 0) + row[key], null);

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
export function exactSum(rows, key) {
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

export const measured = row => !row.kind || row.kind === 'operation';
export const intervalOf = row => row.kind ? row.interval : row.duration == null ? null : [row.end - row.duration, row.end];


export function summarize(rows) {
  const keys = new Set();
  rows = rows.filter(({ key }) => key == null || !keys.has(key) && keys.add(key));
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

