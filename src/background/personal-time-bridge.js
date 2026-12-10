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
async function stateFor(store) {
  const [configuration, auth, tracking] = await Promise.all([
    store.getConfigurationSnapshot(), store.getAuthSnapshot(), store.getTrackingSnapshot(),
  ]);
  const scope = scopeFrom(configuration);
  const destinationId = configuration?.destinationId;
  if (!scope || tracking?.dataVersion !== 5 || !auth?.auth
    || auth.configurationGeneration !== configuration.generation || !Number.isSafeInteger(auth.authGeneration)
    || !tracking.destinationStates?.entries?.[destinationId]) return null;
  if (Object.values(tracking.destinationStates.entries).some(state => !Array.isArray(state?.pendingWrites))) return null;
  if (Object.values(tracking.destinationStates.entries).some(state => state.pendingWrites.length))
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
