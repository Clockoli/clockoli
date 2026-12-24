import { filterWork, inRange, intervalOf, summarize } from './ai-work.js';

export const metricDefinitions = {
  human: 'Completed human tracking intervals in the selected dates, people and tasks. Agent and model filters do not allocate human time.',
  duration: 'Cumulative AI execution, including observed background tool lifetime where available. Concurrent operations can overlap. Selected by completion time.',
  elapsed: 'Union of confirmed AI intervals clipped to the period. Overlapping intervals count once.',
  tokens: 'Native reported total tokens, counted once per measurement. Shared session totals stay at session scope.',
  requests: 'Deduplicated confirmed logical requests. A request can appear under several tasks or models.',
  assisted: 'Tasks with attributed AI activity. The assisted share uses tasks with completed human time as its denominator.',
  outside: 'The union of confirmed AI activity outside completed human tracking in the selected context.',
  ratio: 'Measured AI execution divided by completed human tracked time in this scope.',
  incomplete: 'Requests without measured duration or individually reported native total tokens.',
  cache: 'Cache reads divided by cache reads plus non-cached input on measurements reporting both.',
  parallel: 'Time with two or more distinct logical requests active. Shared intervals without a verifiable single request are excluded from concurrency.',
};
export const taskKey = task => task.url || task.kind + ':' + task.id;
export function taskMeta(task) {
  const parts = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)/i.exec(task.url ?? '');
  const legacy = /^([\w.-]+\/[\w.-]+)\/(\d+)-/.exec(task.url ?? '');
  return { repository: parts?.[1] ?? legacy?.[1] ?? '', reference: parts ? (parts[2] === 'pull' ? 'PR #' : '#') + parts[3] : legacy ? '#' + legacy[2] : '' };
}

export function union(spans) {
  const result = [];
  for (const [start, end] of spans.filter(span => span && span[1] > span[0]).sort((a,b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start,end]);
  }
  return result;
}
const length = spans => spans.reduce((ms, [a,b]) => ms + b-a, 0);

function intersections(left, right) {
  const a = union(left), b = union(right), result = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const from = Math.max(a[i][0], b[j][0]), to = Math.min(a[i][1], b[j][1]);
    if (from < to) result.push([from,to]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return result;
}
const group = (items, key) => {
  const groups = new Map();
  for (const row of items) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
};

const modelKey = row => row.mixed ? ':mixed' : row.model ?? ':unknown';
export const modelLabel = key => key === ':mixed' ? 'Multiple models · unallocated' : key === ':unknown' ? 'Unknown' : key;
const resolvedModels = rows => new Set(rows.filter(row => row.model && !row.mixed).map(row => row.model));

export function indexAnalytics({ tasks, work, human = [] }) {
  const keys = tasks.map(taskKey);
  const indices = group([...tasks.keys()], i => keys[i]);
  const byWork = new Map();
  for (const row of work) {
    for (const key of new Set(row.tasks.map(i => keys[i]))) {
      if (!byWork.has(key)) byWork.set(key, []);
      byWork.get(key).push(row);
    }
  }
  return {indices,work:byWork,human:group(human,row=>keys[row.task])};
}

export function analyticsScope(data, range, filters = {}) {
  const { tasks, work, human = [], taskIndex } = data;
  const pool = filters.task && taskIndex ? [...(taskIndex.indices.get(filters.task) ?? [])] : [...tasks.keys()];
  const indices = new Set(pool.filter(i => {
    const task = tasks[i];
    return (
    (!filters.repository || taskMeta(task).repository.toLowerCase() === filters.repository.toLowerCase()) &&
    (!filters.task || taskKey(task) === filters.task) &&
    (!filters.owner || String(task.owner) === filters.owner) &&
    (!filters.storage || task.destinationId === filters.storage));
  }));
  const workPool = filters.task && taskIndex ? taskIndex.work.get(filters.task) ?? [] : work;
  const humanPool = filters.task && taskIndex ? taskIndex.human.get(filters.task) ?? [] : human;
  const broad = workPool.filter(row => row.tasks.some(i => indices.has(i)));
  const periodRows = inRange(broad, range.start, range.end);
  const observedRequests = new Set(periodRows.filter(row => row.kind === 'request').map(row => row.request));
  const rows = filterWork(periodRows, filters.agent, filters.model)
    .filter(row => !filters.model || row.kind !== 'request')
    .map(row => ({ ...row, tasks: row.tasks.filter(id => indices.has(id)) }));
  const tracked = humanPool.filter(row => indices.has(row.task) && row.end > range.start && row.start < range.end)
    .map(row => ({...row,start:Math.max(row.start,range.start),end:Math.min(row.end,range.end)}));
  const timed = rows.filter(row => intervalOf(row));
  const spans = timed.map(intervalOf);
  const humanByOwner = group(tracked, row => row.owner);
  const humanTime = [...humanByOwner.values()].reduce((sum, items) => sum + length(union(items.map(r => [r.start,r.end]))), 0);
  const humanRecorded = tracked.reduce((sum,r) => sum + r.end-r.start,0);
  const anySpans = intersections(spans, tracked.map(r => [r.start,r.end]));
  const byTask = group(tracked, row => row.task);
  const humanSpansByTask = new Map([...byTask].map(([id,runs]) => [id, union(runs.map(r => [r.start,r.end]))]));
  const sameSpans = timed.flatMap(row => row.tasks.flatMap(id => intersections([intervalOf(row)], humanSpansByTask.get(id) ?? [])));
  const humanOverlap = [...humanByOwner.values()].reduce((sum, items) => sum + length(intersections(spans,items.map(r=>[r.start,r.end]))),0);
  const assisted = new Set(rows.flatMap(row => row.tasks.filter(i => indices.has(i)).map(i => taskKey(tasks[i]))));
  const eligible = new Set(tracked.map(row => taskKey(tasks[row.task])));
  const available = !data.humanUnavailable && !(data.incompleteOwners ?? []).some(owner => !filters.owner || String(owner) === filters.owner);
  const stats = summarize(rows);
  const namedAgents = new Set(rows.map(row => row.agent));
  const individualElapsed = [...group(timed,row => row.owner).values()]
    .reduce((sum, items) => sum + length(union(items.map(intervalOf))), 0);
  return { rows, tracked, stats, assisted, eligible, observedRequests, namedAgents, namedModels:resolvedModels(rows),
    humanTime: available ? humanRecorded : null, comparableHuman: available ? humanTime : null,
    humanOverlap: available && spans.length ? humanOverlap : null,
    overlap: { any: available && spans.length ? length(anySpans) : null, same: available && spans.length ? length(union(sameSpans)) : null },
    assistedShare: available && eligible.size ? [...eligible].filter(key => assisted.has(key)).length / eligible.size : null,
    individualElapsed: spans.length ? individualElapsed : null,
  };
}

export function concurrency(rows) {
  const timed = rows.filter(row => intervalOf(row)?.[0] < intervalOf(row)?.[1]);
  const requests = timed.filter(row => (row.requests ?? [row.request]).length === 1);
  const sweep = (items, key) => {
    const boundaries = new Map();
    for (const member of group(items,key).values()) {
      for (const [a,b] of union(member.map(intervalOf))) {
        boundaries.set(a,(boundaries.get(a) ?? 0)+1);
        boundaries.set(b,(boundaries.get(b) ?? 0)-1);
      }
    }
    let active = 0, peak = 0, overlap = 0, weighted = 0, elapsed = 0, last = 0;
    for (const [at,delta] of [...boundaries].sort((a,b)=>a[0]-b[0])) {
      if (active) {
        weighted += active*(at-last);
        elapsed += at-last;
        if (active > 1) overlap += at-last;
      }
      active += delta;
      peak = Math.max(peak,active);
      last = at;
    }
    return { peak, overlap, mean:elapsed ? weighted/elapsed : null };
  };
  const byRequest = sweep(requests, row => row.requests?.[0] ?? row.request);
  const byAgent = sweep(timed, row => row.agent);
  return { peakRequests:requests.length ? byRequest.peak : null, parallelRequests:requests.length ? byRequest.overlap : null,
    meanRequests:byRequest.mean, peakAgents:timed.length ? byAgent.peak : null, parallelAgents:timed.length ? byAgent.overlap : null };
}

export function comparison(current, previous) {
  return current == null || previous == null || Number(previous) === 0 ? null : (Number(current)-Number(previous))/Number(previous);
}

export function breakdown(scoped, dataset, dimension) {
  const rows = dimension === 'model' ? scoped.rows.filter(row=>row.kind !== 'request') : scoped.rows;
  return [...group(rows, dimension === 'model' ? modelKey : row => row.agent)].map(([key, items]) => {
    const stats = summarize(items);
    const taskCount = new Set(items.flatMap(r=>r.tasks.map(id=>taskKey(dataset.tasks[id])))).size;
    const native = items.filter(row => row.kind === 'usage' && !(row.requests?.length > 1) && row.tokens != null);
    const timed = items.filter(row => row.kind === 'operation' && row.duration != null && intervalOf(row) &&
      !(row.requests?.length > 1) && scoped.observedRequests?.has(row.request));
    const timedRows = new Set(timed);
    const byRequest = group(timed,row=>row.request);
    const durations = [...byRequest.values()].map(records=>length(union(records.map(intervalOf)))).sort((a,b)=>a-b);
    // Compatible populations must contain the same request IDs. Do not
    // transfer task-wide, shared, or anonymous session usage into the cohort.
    const totalsByRequest = group(native,row=>row.request);
    const comparable = byRequest.size > 0 && totalsByRequest.size === byRequest.size &&
      [...totalsByRequest.keys()].every(request=>byRequest.has(request)) &&
      items.every(row=>row.kind !== 'session_usage' && !(row.requests?.length > 1) &&
        (row.kind !== 'operation' || row.duration == null || timedRows.has(row)));
    const tokens = comparable ? summarize(native).tokens : null;
    const percentile = pct => durations.length ? durations[Math.ceil(durations.length*pct)-1] : null;
    return {key, rows:items, stats, taskCount, agents:new Set(items.map(r=>r.agent)), models:resolvedModels(items),
      median:percentile(.5), p90:percentile(.9), average:durations.length ? durations.reduce((a,b)=>a+b,0)/durations.length : null,
      tokensPerHour: tokens == null || !stats.duration ? null : Number(tokens) * 3600000 / Number(stats.duration),
      tokensPerRequest: tokens == null ? null : Number(tokens)/durations.length,
      durationSample:durations};
  });
}

export function cacheShare(rows) {
  const comparable = rows.filter(row=>row.cached != null && row.input != null);
  const totals = summarize(comparable);
  const denominator = (totals.cached ?? 0n) + (totals.input ?? 0n);
  return denominator ? Number(totals.cached)/Number(denominator) : null;
}

export function heatmap(spans, utc = false) {
  const values = Array.from({length:7},()=>Array(24).fill(0));
  for (const [start,end] of union(spans)) {
    for (let at=start; at<end;) {
      const d=new Date(at);
      const weekday=(utc ? d.getUTCDay() : d.getDay())+6;
      const hour=utc ? d.getUTCHours() : d.getHours();
      let next=Math.min(end, at + 3600000-(d.getMinutes()*60000+d.getSeconds()*1000+d.getMilliseconds()));
      if (utc) next=Math.min(end,Math.floor(at/3600000)*3600000+3600000);
      else if (new Date(next-1).getTimezoneOffset() !== d.getTimezoneOffset()) {
        let lo=at+1, hi=next;
        while(lo<hi) {
          const mid=Math.floor((lo+hi)/2);
          if(new Date(mid).getTimezoneOffset()===d.getTimezoneOffset()) lo=mid+1;
          else hi=mid;
        }
        next=hi;
      }
      values[weekday%7][hour]+=next-at;
      at=next;
    }
  }
  return values;
}
