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
async function stateFor(store) {
  const [configuration, auth, tracking] = await Promise.all([
    store.getConfigurationSnapshot(), store.getAuthSnapshot(), store.getTrackingSnapshot(),
  ]);
  const scope = scopeFrom(configuration);
  const destinationId = configuration?.destinationId;
  if (!scope || tracking?.dataVersion !== 5 || !auth?.auth
    || auth.configurationGeneration !== configuration.generation || !Number.isSafeInteger(auth.authGeneration)
    || tracking.activeTimer || !tracking.destinationStates?.entries?.[destinationId]
    || Object.values(tracking.destinationStates.entries).some(state => !Array.isArray(state?.pendingWrites) || state.pendingWrites.length)) return null;
  return { destinationId, config: configuration.config, generation: configuration.generation,
    authGeneration: auth.authGeneration, scope };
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

export async function servicePersonalTimeBridge({ getHandle, store, githubForConfig, readSnapshot, writeTransport }) {
  try {
    const root = await getHandle();
    if (root?.kind !== 'directory' || root.name !== 'bridge'
      || typeof root.queryPermission !== 'function'
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted') return;
    const request = await requestFrom(root);
    if (!request || await fileIfPresent(root, `${request.nonce}.complete.json`)) return;
    const initial = await stateFor(store);
    if (!initial) return;
    const github = githubForConfig(initial.config);
    const snapshot = await readSnapshot({ github, store, destinationId: initial.destinationId });
    const current = await stateFor(store);
    if (!current || current.destinationId !== initial.destinationId
      || current.generation !== initial.generation || current.authGeneration !== initial.authGeneration
      || JSON.stringify(current.config) !== JSON.stringify(initial.config)
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted'
      || (await requestFrom(root))?.nonce !== request.nonce
      || await fileIfPresent(root, `${request.nonce}.complete.json`)) return;
    if (!await cleanPartial(root, request.nonce, current.scope.storageLogin)) return;
    // Re-read after cleanup as it performs asynchronous FSA operations.
    const final = await stateFor(store);
    if (!final || final.destinationId !== initial.destinationId
      || final.generation !== initial.generation || final.authGeneration !== initial.authGeneration
      || JSON.stringify(final.config) !== JSON.stringify(initial.config)
      || await root.queryPermission({ mode: 'readwrite' }) !== 'granted'
      || (await requestFrom(root))?.nonce !== request.nonce
      || await fileIfPresent(root, `${request.nonce}.complete.json`)) return;
    await writeTransport({ root, request, snapshot, scope: final.scope });
  } catch {
    // Do not log native paths, record bodies, or credentials; the next alarm retries.
  }
}
