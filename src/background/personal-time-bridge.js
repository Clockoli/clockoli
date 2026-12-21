import { normalizeTaskUrl } from '../domain/values.js';

// Privileged, alarm-only bridge orchestration. No runtime message exposes the folder or snapshot.
const NONCE = /^[0-9a-f]{32}$/;
const REQUEST_LIMIT = 128;

async function fileIfPresent(dir, name) {
  try { return await dir.getFileHandle(name); }
  catch (error) { if (error?.name === 'NotFoundError') return null; throw error; }
}
async function directoryIfPresent(dir, name) {
  try { return await dir.getDirectoryHandle(name); }
  catch (error) { if (error?.name === 'NotFoundError') return null; throw error; }
}
async function requestFrom(root) {
  const handle = await fileIfPresent(root, 'request.json');
  if (!handle) return null;
  const file = await handle.getFile();
  if (file.size > REQUEST_LIMIT) return null;
  const text = await file.text();
  if (new TextEncoder().encode(text).length > REQUEST_LIMIT) return null;
  const request = JSON.parse(text);
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).sort().join(',') !== 'nonce,version'
    || request.version !== 1 || typeof request.nonce !== 'string' || !NONCE.test(request.nonce)
    || text !== `{"version":1,"nonce":"${request.nonce}"}\n`) return null;
  return request;
}
function scopeFrom(value) {
  const registry = value?.registry;
  const destinations = registry?.destinations;
  if (!destinations || Object.keys(destinations).length !== 1 || !registry.defaultDestinationId
    || value.destinationId !== registry.defaultDestinationId || !Object.hasOwn(destinations, value.destinationId)
    || !value.config || JSON.stringify(value.config) !== JSON.stringify(destinations[value.destinationId])
    || !Number.isSafeInteger(value.generation)) return null;
  const { repoId, branch, storageLogin } = value.config;
  if (!Number.isSafeInteger(repoId) || repoId <= 0 || !/^clockoli\/users\/[1-9]\d*$/.test(branch)
    || typeof storageLogin !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(storageLogin)) return null;
  return { repoId, branch, storageLogin };
}
const retryable = reason => ({ status: 'retryable', reason });
async function publishRetryable(root, request, reason) {
  // Only a canonical, still-pending request can receive a status. A complete
  // generation always takes precedence in the CLI and must never be replaced.
  if (!root || !request || (await requestFrom(root))?.nonce !== request.nonce
    || await fileIfPresent(root, `${request.nonce}.complete.json`)) return retryable(reason);
  const file = await root.getFileHandle(`${request.nonce}.retryable.json`, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(`${JSON.stringify({ version: 1, nonce: request.nonce, status: 'retryable', reason })}\n`);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(); } catch { /* Keep the original failure private. */ }
    throw error;
  }
  return retryable(reason);
}
async function clearRetryable(root, request) {
  if (await fileIfPresent(root, `${request.nonce}.retryable.json`))
    await root.removeEntry(`${request.nonce}.retryable.json`);
}
async function stateFor(store, readingCalendar = false) {
  const [configuration, auth, tracking] = await Promise.all([
    store.getConfigurationSnapshot(), store.getAuthSnapshot(), store.getTrackingSnapshot(),
  ]);
  const scope = scopeFrom(configuration);
  const destinationId = configuration?.destinationId;
  if (!scope || tracking?.dataVersion !== 5 || !auth?.auth
    || auth.configurationGeneration !== configuration.generation || !Number.isSafeInteger(auth.authGeneration)
    || !tracking.destinationStates?.entries?.[destinationId]) return null;
  if (Object.values(tracking.destinationStates.entries).some(state => !Array.isArray(state?.pendingWrites))) return null;
  if (!readingCalendar && Object.values(tracking.destinationStates.entries).some(state => state.pendingWrites.length))
    return { retryableReason: 'local_work_pending' };
  const active = tracking.activeTimer;
  if (active !== null && (!active || typeof active !== 'object' || Array.isArray(active)
    || active.destinationId !== destinationId || !active.record || typeof active.record !== 'object'
    || Array.isArray(active.record) || active.record.user !== configuration.config.storageLogin)) return null;
  return { destinationId, config: configuration.config, generation: configuration.generation,
    authGeneration: auth.authGeneration, scope, activeTimer: JSON.stringify(tracking.activeTimer ?? null),
    provisionalTimer: active ? { ...structuredClone(active.record), destinationId } : null,
    trackingRevision: tracking.trackingRevision ?? 0 };
}
function sameState(initial, current) {
  return current?.scope && current.destinationId === initial.destinationId
    && current.generation === initial.generation && current.authGeneration === initial.authGeneration
    && JSON.stringify(current.config) === JSON.stringify(initial.config)
    && current.activeTimer === initial.activeTimer
    && current.trackingRevision === initial.trackingRevision;
}

// Never recurse-delete a directory with unknown content. Only remove known generated
// names in the nonce namespace; unexpected files preserve the entire partial.
async function cleanPartial(root, nonce, login) {
  const generation = await directoryIfPresent(root, nonce);
  const manifest = await fileIfPresent(root, `${nonce}.manifest.json`);
  if (!generation && !manifest) return true;
  const removals = [];
  async function inspect(dir, path) {
    if (typeof dir.values !== 'function' || typeof dir.removeEntry !== 'function') return false;
    for await (const entry of dir.values()) {
      const next = path ? `${path}/${entry.name}` : entry.name;
      if (entry.kind === 'directory' && (next === '.clockoli' || next === 'active' || next === 'times'
        || /^times\/\d{4}-\d{2}$/.test(next))) {
        const child = await dir.getDirectoryHandle(entry.name);
        if (!await inspect(child, next)) return false;
        removals.push([dir, entry.name]);
      } else if (entry.kind === 'file' && (next === '.clockoli/tasks.json'
        || next === '.clockoli/attribution-relationships.json'
        || next === '.clockoli/provisional-active-context.json'
        || next === `active/${login}.json` || /^times\/\d{4}-\d{2}\//.test(next)
          && next.endsWith(`/${login}.jsonl`))) removals.push([dir, entry.name]);
      else return false;
    }
    return true;
  }
  if (generation && !await inspect(generation, '')) return false;
  for (const [dir, name] of removals) await dir.removeEntry(name);
  if (generation) await root.removeEntry(nonce);
  if (manifest) await root.removeEntry(`${nonce}.manifest.json`);
  return true;
}

const inFlight = new WeakMap();
export function servicePersonalTimeBridge(options) {
  const key = options.store;
  if (inFlight.has(key)) return inFlight.get(key);
  const run = serviceRequest(options).finally(() => { if (inFlight.get(key) === run) inFlight.delete(key); });
  inFlight.set(key, run);
  return run;
}
async function serviceRequest({ getHandle, store, githubForConfig, readSnapshot, writeTransport, commitMarker }) {
  let root, request;
  const defer = async reason => publishRetryable(root, request, reason);
  try {
    root = await getHandle();
    if (root?.kind !== 'directory' || root.name !== 'bridge'
      || typeof root.queryPermission !== 'function'
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted') return retryable('access_unavailable');
    request = await requestFrom(root);
    if (!request) return { status: 'ignored' };
    if (await fileIfPresent(root, `${request.nonce}.complete.json`)) return { status: 'complete' };
    await clearRetryable(root, request);
    const initial = await stateFor(store);
    if (!initial?.scope) return defer(initial?.retryableReason ?? 'state_unavailable');
    const github = githubForConfig(initial.config);
    let snapshot;
    try { snapshot = await readSnapshot({ github, store, destinationId: initial.destinationId }); }
    catch (error) {
      return defer(error?.code === 'time_snapshot_local_work_pending' ? 'local_work_pending' : 'snapshot_unavailable');
    }
    const current = await stateFor(store);
    if (!sameState(initial, current)
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted'
      || (await requestFrom(root))?.nonce !== request.nonce
      || await fileIfPresent(root, `${request.nonce}.complete.json`)) return defer(current?.retryableReason ?? 'local_state_changed');
    if (!await cleanPartial(root, request.nonce, current.scope.storageLogin)) return defer('partial_output_blocked');
    // Re-read after cleanup as it performs asynchronous FSA operations.
    const final = await stateFor(store);
    if (!sameState(initial, final)
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted'
      || (await requestFrom(root))?.nonce !== request.nonce
      || await fileIfPresent(root, `${request.nonce}.complete.json`)) return defer(final?.retryableReason ?? 'local_state_changed');
    const beforeComplete = async () => {
      const latest = await stateFor(store);
      return Boolean(sameState(initial, latest)
        && await root.queryPermission({ mode: 'readwrite' }) === 'granted'
        && (await requestFrom(root))?.nonce === request.nonce
        && !await fileIfPresent(root, `${request.nonce}.complete.json`));
    };
    await writeTransport({ root, request, snapshot, scope: final.scope,
      provisionalActive: { destinationId: final.destinationId, timer: final.provisionalTimer,
        trackingRevision: final.trackingRevision }, beforeComplete, commitMarker });
    // Publication is already durable. A failed cleanup cannot turn a complete
    // nonce into a retryable one; the CLI gives the marker precedence.
    try { await clearRetryable(root, request); } catch { /* Marker takes precedence over stale status. */ }
    return { status: 'complete' };
  } catch {
    // Do not log native paths, record bodies, or credentials; the next alarm retries.
    try { return await defer('unavailable'); } catch { return retryable('unavailable'); }
  }
}

// Only a bounded, task-scoped projection can reach the two trusted pages.
// The sender cannot choose a path or retrieve arbitrary bridge contents.
const WORK_LIMIT = 2 * 1024 * 1024;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const exact = (obj, keys) => obj && !Array.isArray(obj) && typeof obj === 'object'
  && Object.keys(obj).sort().join(',') === keys;

function validCounters(row) {
  if (!['input', 'cached', 'write', 'output', 'reasoning', 'tokens'].every(k => row[k] === null || natural(row[k]))) return false;
  if (row.reasoning != null && row.output != null && row.reasoning > row.output &&
      !(row.agent === 'opencode' && row.tokens === null)) return false;
  if (row.tokens === null) return true;
  // Both CLI adapters remove inclusive cache reads before exporting input.
  // Claude already includes cache creation. Reasoning is part of output.
  const parts = [row.input, row.cached, row.output];
  if (row.agent === 'hermes' || row.agent === 'opencode') parts.push(row.write);
  return parts.every(natural) && parts.reduce((a, b) => a + b, 0) === row.tokens;
}

function taskProjection(data, scope) {
  if (!exact(data, 'branch,from,generated,login,repo,tasks,version,work') || data.version !== 1 ||
      data.repo !== scope.repoId || data.branch !== scope.branch || data.login !== scope.storageLogin) return null;
  const { generated, from, tasks, work } = data;
  if (!natural(generated) || !natural(from) || generated <= from || generated - from > 8 * 86400000 ||
      generated > Date.now() ||
      !Array.isArray(tasks) || !Array.isArray(work) || work.length > 8192 || tasks.length > 2048) return null;
  const urls = new Set();
  for (const task of tasks) {
    if (!exact(task, 'human,title,url') || normalizeTaskUrl(task.url) !== task.url || urls.has(task.url) ||
        typeof task.title !== 'string' || task.title.length > 600 || !Array.isArray(task.human) ||
        !task.human.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(natural) &&
          pair[0] >= from && pair[1] > pair[0] && pair[1] <= generated)) return null;
    urls.add(task.url);
  }
  const linked = new Set();
  for (const row of work) {
    const fields = 'agent,at,cached,duration,end,input,output,reasoning,request,tasks,tokens,write';
    const owned = row?.basis === 'derived-owned-parent';
    const parent = owned || row?.basis === 'derived-parent' || row?.basis === 'derived-prefix';
    // Interrupted Codex turns can have verified counters without a complete duration.
    const codexTurn = row?.agent === 'codex' && ['native-turn', 'event-turn', 'shared-turn'].includes(row.basis);
    const eventTurn = row?.basis === 'event-turn' && ['claude', 'opencode'].includes(row.agent);
    const session = row?.basis === 'hermes-session';
    if (session) {
      // Zero is reserved for task-only usage. No native session identifier crosses the bridge.
      if (!exact(row, fields.replace('at,cached', 'at,basis,cached')) || row.agent !== 'hermes' ||
          row.request !== 0 || row.duration !== null || row.at !== row.end || row.tasks?.length !== 1 ||
          row.tokens === null || row.reasoning === null) return null;
    } else if (parent || codexTurn || eventTurn) {
      if (!exact(row, fields.replace('at,cached', 'at,basis,cached'))) return null;
      if (parent && (row.agent !== 'hermes' || !natural(row.duration) || row.end - row.duration < row.at ||
          (owned ? row.tokens === null : ['input', 'cached', 'write', 'output', 'reasoning', 'tokens'].some(key => row[key] !== null)))) return null;
      if (eventTurn && (!natural(row.duration) || row.duration === 0 || row.end - row.duration !== row.at)) return null;
    } else if (!exact(row, fields)) return null;
    if (
        !['claude', 'codex', 'hermes', 'opencode'].includes(row.agent) || !natural(row.request) || (!session && !row.request) ||
        !natural(row.at) || !natural(row.end) || row.at > row.end || row.end < from || row.end >= generated ||
        !(row.duration === null || natural(row.duration) && row.duration <= row.end) || !validCounters(row) ||
        !Array.isArray(row.tasks) || !row.tasks.length || row.tasks.length !== new Set(row.tasks).size ||
        !row.tasks.every(i => natural(i) && i < tasks.length)) return null;
    for (const id of row.tasks) linked.add(id);
  }
  return linked.size === tasks.length ? { generated, from, tasks, work } : null;
}

// Health is optional. Never let a malformed status file authorize data or
// disclose provider diagnostics, account identifiers or native history.
async function readHealth(root, scope) {
  try {
    const file = await (await root.getFileHandle('task-work.status.json')).getFile();
    if (!natural(file.size) || file.size > 1024) return null;
    const raw = await file.text();
    if (new TextEncoder().encode(raw).length > 1024) return null;
    const value = JSON.parse(raw);
    if (!exact(value, 'branch,collection,login,matching,partial,phase,publication,repo,version') ||
        value.version !== 1 || value.repo !== scope.repoId || value.branch !== scope.branch ||
        value.login !== scope.storageLogin || typeof value.partial !== 'boolean' ||
        !['collecting', 'collected', 'waiting', 'matching', 'ready', 'partial', 'failed', 'paused'].includes(value.phase)) return null;
    const { collection, matching, publication, phase, partial } = value;
    if (![collection, matching, publication].every(n => natural(n) && n <= Date.now())) return null;
    return { collection, matching, publication, phase, partial };
  } catch { return null; }
}

export async function readTaskWork({ getHandle, store }) {
  try {
    const root = await getHandle();
    if (root?.kind !== 'directory' || root.name !== 'bridge' ||
        await root.queryPermission({ mode: 'read' }) !== 'granted') return null;
    const initial = await stateFor(store, true);
    if (!initial?.scope) return null;
    const file = await (await root.getFileHandle('task-work.v1.json')).getFile();
    if (!natural(file.size) || file.size > WORK_LIMIT) return null;
    const raw = await file.text();
    if (new TextEncoder().encode(raw).length > WORK_LIMIT) return null;
    const result = taskProjection(JSON.parse(raw), initial.scope);
    if (!result) return null;
    const health = await readHealth(root, initial.scope);
    if (health) result.health = health;
    const current = await getHandle();
    if (await current?.queryPermission({ mode: 'read' }) !== 'granted') return null;
    if (root.isSameEntry && (!current || !await root.isSameEntry(current))) return null;
    return sameState(initial, await stateFor(store, true)) ? result : null;
  } catch { return null; }
}
