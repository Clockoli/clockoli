import { inRange, exactSum } from './ai-work.js';
import { estimateCost } from './ai-pricing.js';

const taskURL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*)(?:\/changes)?$/i;
const bucket = row => row.mixed ? ':mixed' : row.model || ':unknown';
export const modelLabel = model => model === ':unknown' ? 'Unknown model' : model === ':mixed' ? 'Multiple models · unallocated' : model;
const relations = row => row.requests ?? (row.request ? [row.request] : []);
const verifiedAgents = new Set(['codex', 'claude', 'hermes', 'opencode']);
export const metricOptions = [
  ['turns', 'Human turns'], ['tokens', 'Native tokens'], ['human', 'Human tracked time'],
  ['execution', 'AI execution time'], ['tokensPerTurn', 'Measured tokens per turn'],
  ['timePerTurn', 'Measured AI execution per turn'], ['cost', 'Estimated API cost'],
  ['costPerTurn', 'Estimated API cost per turn'],
];

export function resourceProfile(rows, human, catalog, incompleteSource = false) {
  const keys = new Set();
  rows = rows.filter(row => !row.key || !keys.has(row.key) && keys.add(row.key));
  const requests = new Set(), timed = new Set(), used = new Set(), turnModels = new Map(), grouped = new Map();
  const directModelEvidence = new Set();
  const hermesWorkers = new Set(), hermesParents = new Set();
  const observed = rows.filter(row => row.kind === 'request');
  for (const row of observed) if (verifiedAgents.has(row.agent)) requests.add(row.request);
  let partialExecution = false, missingUsage = false, outsideTime = false, outsideTokens = false;
  for (const row of rows) {
    if (row.kind === 'request') continue;
    if (row.kind === 'operation' && row.duration == null && row.interval) continue; // visual spill outside the period
    const name = bucket(row);
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push(row);
    const members = relations(row);
    const incompatible = !members.length || members.some(id=>!requests.has(id));
    if (row.duration != null && incompatible) outsideTime = true;
    if (row.tokens != null && incompatible) outsideTokens = true;
    if (row.kind === 'session_usage') {
      missingUsage ||= row.tokens == null;
      continue;
    }
    if (members.length === 1 && !name.startsWith(':')) directModelEvidence.add(members[0]);
    for (const id of members) {
      if (!turnModels.has(id)) turnModels.set(id, new Set());
      turnModels.get(id).add(name);
      if (row.duration != null) {
        timed.add(id);
        if (row.agent === 'hermes') {
          if (row.basis === 'derived-parent' || row.basis === 'derived-owned-parent') hermesParents.add(id);
          else hermesWorkers.add(id);
        }
      }
      if (row.tokens != null) used.add(id);
    }
    partialExecution ||= row.kind === 'operation' && (row.duration == null || row.basis === 'derived-prefix');
    missingUsage ||= row.kind === 'usage' && row.tokens == null;
  }
  const execution = exactSum(rows, 'duration'), tokens = exactSum(rows, 'tokens');
  const measuredRows = rows.some(row => row.kind !== 'request');
  const turns = requests.size || (observed.length || measuredRows || incompleteSource ? null : 0);
  const unknownTurnsInScope = observed.some(row => !requests.has(row.request));
  const incompleteTurns = incompleteSource || unknownTurnsInScope;
  const partialTime = incompleteSource || partialExecution || [...hermesWorkers].some(id=>!hermesParents.has(id)) || observed.some(row=>row.outsideMeasurements & 1) || [...requests].some(id => !timed.has(id));
  const partialTokens = incompleteSource || missingUsage || observed.some(row=>row.outsideMeasurements & 2) || [...requests].some(id => !used.has(id));
  const cost = estimateCost(rows, catalog, partialTokens);
  // A resource may cover several known turns or be a task-level session
  // counter. Require only that its entire published cohort fits this task
  // and period. The numerator is the same deduplicated task total as above.
  const ratio = (value, incompatible) =>
    turns > 0 && !unknownTurnsInScope && !incompatible && value != null ? Number(value) / turns : null;
  const attributed = new Map();
  // Model identity can be known even when the execution or usage is only partial.
  // Session totals and shared measurements alone do not identify a turn's model.
  const modelEvidenceOutsideScope = new Set(observed.filter(row => row.outsideMeasurements).map(row => row.request));
  for (const id of requests) {
    if (!directModelEvidence.has(id) || modelEvidenceOutsideScope.has(id)) continue;
    const names = turnModels.get(id);
    if (names.size !== 1) continue;
    const [name] = names;
    attributed.set(name, (attributed.get(name) ?? 0) + 1);
  }
  const unknownTurns = requests.size - [...attributed.values()].reduce((a,b)=>a+b,0);
  const models = [...grouped].map(([model, group]) => ({
    model, execution: exactSum(group, 'duration'), tokens: exactSum(group, 'tokens'),
    turns: attributed.get(model) ?? null, cost: estimateCost(group, catalog),
  })).sort((a,b) => (b.tokens ?? -1n) > (a.tokens ?? -1n) ? 1 : (b.tokens ?? -1n) < (a.tokens ?? -1n) ? -1 : a.model.localeCompare(b.model));
  return { human, execution, tokens, turns, partialTime, partialTokens, incompleteTurns, models, unknownTurns,
    tokensPerTurn: ratio(tokens, outsideTokens), timePerTurn: ratio(execution, outsideTime),
    costPerTurn: ratio(cost.value, outsideTokens),
    hasAI: observed.length > 0 || measuredRows,
    cost, shared: rows.some(row => row.tasks.length > 1) };
}

export function taskIdentity(url) {
  const match = taskURL.exec(url ?? '');
  if (!match) return null;
  const [, repository, kind, number] = match;
  const canonical = 'https://github.com/' + repository.toLowerCase() + '/' + kind.toLowerCase() + '/' + number;
  return { url: canonical, repository, number, reference: (kind.toLowerCase() === 'pull' ? 'PR #' : '#') + number };
}

export function taskDisplayTitle(task, identity) {
  if (!task.title || task.title===task.url || !identity) return task.title;
  const pieces=task.title.split(' · ');
  const generatedReference=/^(Issue|Pull Request) #([1-9]\d*)$/i.exec(pieces.at(-2)??'');
  return generatedReference?.[2]===identity.number && pieces.at(-1)?.toLowerCase()===identity.repository.toLowerCase()
    ? pieces.slice(0,-2).join(' · ') : task.title;
}

export function taskProfiles(dataset, range, catalog) {
  const byURL = new Map(), byIndex = new Map();
  for (const [index, task] of dataset.tasks.entries()) {
    const identity = taskIdentity(task.url);
    if (!identity) continue;
    if (!byURL.has(identity.url)) byURL.set(identity.url, { ...identity, title: '', human: 0, rows: [], hasHuman: false });
    const entry = byURL.get(identity.url);
    if (!entry.title && task.title && task.title !== task.url) {
      entry.title = taskDisplayTitle(task,identity);
    }
    byIndex.set(index, entry);
  }
  for (const row of dataset.human ?? []) {
    const entry = byIndex.get(row.task);
    const millis = Math.min(range.end, row.end) - Math.max(range.start, row.start);
    if (!entry || !(millis > 0 || millis === 0 && row.start === row.end && row.start >= range.start && row.start < range.end)) continue;
    entry.human += millis;
    entry.hasHuman = true;
  }
  for (const row of inRange(dataset.work, range.start, range.end)) {
    for (const entry of new Set(row.tasks.map(i=>byIndex.get(i)).filter(Boolean))) entry.rows.push(row);
  }
  const incompleteSource = Boolean(dataset.stale || dataset.unavailable);
  return [...byURL.values()].filter(entry=>entry.rows.length || entry.hasHuman).map(({rows, human, hasHuman, ...entry}) => ({
    ...entry, title: entry.title || entry.reference,
    ...resourceProfile(rows, dataset.humanUnavailable || dataset.incompleteOwners?.length || incompleteSource
      ? hasHuman ? human : null : human, catalog, incompleteSource),
    partialHuman: Boolean(dataset.humanUnavailable || dataset.incompleteOwners?.length || incompleteSource),
  })).sort((a,b)=>a.title.localeCompare(b.title) || a.url.localeCompare(b.url));
}

export function filterProfiles(tasks, { repository = '', search = '', model = '' }) {
  const query = search.trim().toLowerCase();
  return tasks.filter(task => (!repository || task.repository.toLowerCase() === repository)
    && (!query || (task.title+' '+task.repository+' '+task.reference).toLowerCase().includes(query))
    && (!model || task.models.some(row=>row.model === model)));
}

export const metricValue = (task, key) => key === 'cost' ? task.cost.value : task[key];
export function metricPartial(task, key) {
  if (key === 'tokensPerTurn') return task.partialTokens || task.incompleteTurns;
  if (key === 'timePerTurn') return task.partialTime || task.incompleteTurns;
  if (key === 'costPerTurn') return task.cost.state === 'partial' || task.incompleteTurns;
  return key === 'cost' ? task.cost.state === 'partial' : key === 'human' ? task.partialHuman
    : key === 'execution' ? task.partialTime : key === 'tokens' ? task.partialTokens : key === 'turns' ? task.incompleteTurns : false;
}

export function plotDomain(values, log, unit = 1) {
  let max = unit, min = Infinity, zero = false;
  for (const value of values) {
    const number=Number(value);
    max=Math.max(max,number);
    if (number>0) min=Math.min(min,number);
    else zero=true;
  }
  if (!log) {
    const step = 10 ** Math.floor(Math.log10(max/4));
    const ticks = [1,2,2.5,5,10].map(n=>n*step).find(n=>n>=max/5);
    max = ticks * Math.ceil(max / ticks);
    return { position: value => Number(value)/max, ticks: Array.from({length:Math.round(max/ticks)+1},(_,i)=>i*ticks) };
  }
  if (!zero && Number.isFinite(min)) {
    const low = Math.floor(Math.log10(min)), high = Math.max(low+1,Math.ceil(Math.log10(max)));
    const stride = Math.ceil((high-low)/6);
    const ticks=[];
    for (let exp=low; exp<high; exp+=stride) ticks.push(10**exp);
    ticks.push(10**high);
    return { position: value => (Math.log10(Number(value))-low)/(high-low), ticks };
  }
  const floor = Number.isFinite(min) ? Math.max(unit,10**(Math.floor(Math.log10(min))-1)) : unit;
  const ceiling = Math.max(1, Math.ceil(Math.log10(1+max/floor)));
  const step = Math.ceil(ceiling/6);
  const powers = Array.from({length:Math.floor(ceiling/step)},(_,i)=>(i+1)*step);
  if (powers.at(-1) !== ceiling) powers.push(ceiling);
  return { position: value => Math.log10(1+Number(value)/floor)/ceiling,
    ticks: [0,...powers.map(power=>10**power*floor).filter(value=>Math.log10(1+value/floor)<=ceiling)] };
}
