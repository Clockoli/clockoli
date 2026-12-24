import { activeRecordPath, parseActiveRecord, parseMonthlyRecords, parseMonthlyRecordsPath } from '../domain/work-records.js';
import { parseTaskIndex, TASK_INDEX_PATH } from '../domain/task-index.js';
import { parseUserBranchMetadata, USER_METADATA_PATH, userStorageBranch } from './user-storage-branch.js';
import { acquireVerifiedRelationships } from './personal-time-relationships.js';

const SHA = /^[0-9a-f]{40}$/i;
const LIMITS = Object.freeze({ maxFiles: 2000, maxBytes: 32 * 1024 * 1024, maxRecords: 100000 });

class TimeSnapshotError extends Error {}
function fail(code) { const error = new TimeSnapshotError(`Clockoli time snapshot ${code}.`); error.code = `time_snapshot_${code}`; return error; }
function requireValid(condition, code = 'invalid') { if (!condition) throw fail(code); }
function limitsFor(budgets) {
  requireValid(budgets && typeof budgets === 'object' && !Array.isArray(budgets));
  return Object.fromEntries(Object.entries(LIMITS).map(([key, ceiling]) => {
    const value = budgets[key] ?? ceiling;
    requireValid(Number.isSafeInteger(value) && value >= 0 && value <= ceiling, 'budget_exceeded');
    return [key, value];
  }));
}
function acceptedState(snapshot, destinationId) {
  requireValid(snapshot?.dataVersion === 5 && snapshot.destinationStates?.entries
    && typeof snapshot.destinationStates.entries === 'object', 'local_state_unavailable');
  const state = snapshot.destinationStates.entries[destinationId];
  requireValid(state && Array.isArray(state.pendingWrites), 'local_state_unavailable');
  // A running timer is provisional context, not a completed repository write.
  // Pending operations (including a locally accepted Stop) remain unsafe to omit.
  requireValid(!state.pendingWrites.length, 'local_work_pending');
  const revision = snapshot.trackingRevision ?? 0;
  requireValid(Number.isSafeInteger(revision) && revision >= 0, 'local_state_unavailable');
  return revision;
}
function validConfig(config, github) {
  const userId = Number(config?.branch?.split('/').at(-1));
  requireValid(config && Number.isSafeInteger(config.repoId) && config.repoId > 0
    && Number.isSafeInteger(userId) && userId > 0
    && config.storageBranchVersion === 1 && config.branchMode === 'custom'
    && config.branch === userStorageBranch(userId)
    && typeof config.storageLogin === 'string'
    && config.owner === github.owner && config.repo === github.repo
    && config.repoId === github.expectedRepositoryId && config.branch === github.branch
    && github.branchMode === 'custom', 'configuration_changed');
  return { repoId: config.repoId, owner: config.owner, repo: config.repo, branch: config.branch,
    storageLogin: config.storageLogin, storageUserId: userId };
}

async function readScope(store, destinationId, github) {
  const configuration = await store.getConfigurationSnapshot(destinationId);
  const auth = await store.getAuthSnapshot();
  requireValid(configuration?.destinationId === destinationId
    && Number.isSafeInteger(configuration.generation) && configuration.generation >= 0
    && Number.isSafeInteger(auth?.authGeneration) && auth.authGeneration >= 0
    && auth.configurationGeneration === configuration.generation && auth.auth, 'configuration_changed');
  return { config: validConfig(configuration.config, github),
    configurationGeneration: configuration.generation, authGeneration: auth.authGeneration };
}

async function assertRepositoryIdentity(github, repositoryId) {
  const repository = await github.assertDestinationReachable();
  requireValid(repository?.id === repositoryId, 'configuration_changed');
}

// A cache can supply bytes only. The authorized, freshly pinned Git tree
// always supplies the allowed paths, sizes and object identities.
async function monthlyReader(store, github, config) {
  const key = github.repositoryKey;
  if (!key || key !== config.owner + '/' + config.repo + '@' + config.branch) return () => null;
  let cache;
  try { cache = await store.getReportCache?.(key); } catch { return () => null; }
  if (cache?.repositoryKey !== key || !Array.isArray(cache.files) || !cache.blobs) return () => null;
  return async file => {
    try {
      const { path, sha, size } = file;
      if (!cache.files.some(item => item?.path === path && item.sha === sha)) return null;
      const text = cache.blobs[sha];
      if (typeof text !== 'string' || text.length > size) return null;
      const bytes = new TextEncoder().encode('blob ' + size + '\0' + text);
      const digest = await crypto.subtle.digest('SHA-1', bytes);
      const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      return hex === sha ? { path, sha, text } : null;
    } catch { return null; }
  };
}

/** Read-only and bounded. The caller must keep this result inside a privileged context. */
export async function readPersonalTimeSnapshot({ github, store, destinationId, budgets = {} } = {}) {
  try {
    requireValid(typeof destinationId === 'string' && destinationId.length > 0
      && typeof store?.getConfigurationSnapshot === 'function'
      && typeof store?.getAuthSnapshot === 'function'
      && typeof store?.getTrackingSnapshot === 'function'
      && typeof github?.assertDestinationReachable === 'function'
      && typeof github?.listTextFilesSnapshot === 'function'
      && typeof github?.getBlobText === 'function' && typeof github?.request === 'function');
    const limits = limitsFor(budgets);
    const scope = await readScope(store, destinationId, github);
    const config = scope.config;
    const trackingRevision = acceptedState(await store.getTrackingSnapshot(), destinationId);
    await assertRepositoryIdentity(github, config.repoId);
    const activePath = activeRecordPath(config.storageLogin);
    // No ETag, range, or local blob cache: a fresh ref read pins the entire tree.
    const snapshot = await github.listTextFilesSnapshot('times/', {
      includeActive: TASK_INDEX_PATH, includePaths: [USER_METADATA_PATH, activePath],
    });
    requireValid(snapshot && snapshot.notModified === false && SHA.test(snapshot.headSha)
      && !snapshot.truncated && Array.isArray(snapshot.files), 'incomplete');
    // The client's text-file projection intentionally omits non-JSONL paths.
    // Inspect the same pinned tree to reject malformed/hidden storage paths.
    const base = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
    const commit = await github.request(`${base}/git/commits/${snapshot.headSha}`);
    requireValid(SHA.test(commit?.tree?.sha), 'incomplete');
    const tree = await github.request(`${base}/git/trees/${commit.tree.sha}?recursive=1`);
    requireValid(tree && tree.truncated === false && Array.isArray(tree.tree)
      && tree.tree.length <= limits.maxFiles * 4 + 32, 'incomplete');
    const treeFiles = tree.tree.filter(item => item?.type === 'blob');
    for (const item of tree.tree) {
      requireValid(typeof item?.path === 'string' && ['blob', 'tree'].includes(item.type), 'incomplete');
      if (item.path.startsWith('times/') || item.path.startsWith('active/')) {
        requireValid(item.type === 'tree' || item.path === 'times/.gitkeep' || item.path === 'active/.gitkeep'
          || item.path === activePath || (item.path.startsWith('times/')
            && parseMonthlyRecordsPath(item.path).user === config.storageLogin), 'invalid');
      }
    }
    const relevant = treeFiles.filter(item => item.path === USER_METADATA_PATH || item.path === TASK_INDEX_PATH
      || item.path === activePath || item.path.startsWith('times/') && item.path !== 'times/.gitkeep');
    requireValid(relevant.every(item => item.mode === '100644' || item.mode === '100755'), 'invalid');
    const files = snapshot.files;
    requireValid(relevant.length === files.length && relevant.every(item => files.some(file =>
      file.path === item.path && file.sha === item.sha && file.size === item.size)), 'incomplete');
    requireValid(files.length <= limits.maxFiles, 'budget_exceeded');
    const byPath = new Map();
    let declaredBytes = 0;
    for (const file of files) {
      requireValid(typeof file?.path === 'string' && SHA.test(file.sha)
        && Number.isSafeInteger(file.size) && file.size >= 0 && !byPath.has(file.path), 'incomplete');
      requireValid(file.path === USER_METADATA_PATH || file.path === TASK_INDEX_PATH || file.path === activePath
        || (file.path.startsWith('times/') && parseMonthlyRecordsPath(file.path).user === config.storageLogin), 'invalid');
      declaredBytes += file.size;
      requireValid(Number.isSafeInteger(declaredBytes) && declaredBytes <= limits.maxBytes, 'budget_exceeded');
      byPath.set(file.path, file);
    }
    requireValid(byPath.has(USER_METADATA_PATH) && byPath.has(TASK_INDEX_PATH), 'incomplete');
    const monthly = await monthlyReader(store, github, config);
    let actualBytes = 0;
    const read = async path => {
      const file = byPath.get(path);
      const cached = path.startsWith('times/') ? await monthly(file) : null;
      const result = cached ?? await github.getBlobText(path, file.sha);
      requireValid(result?.path === path && result.sha === file.sha && typeof result.text === 'string', 'incomplete');
      const bytes = new TextEncoder().encode(result.text).length;
      actualBytes += bytes;
      requireValid(actualBytes <= limits.maxBytes, 'budget_exceeded');
      requireValid(bytes === file.size, 'incomplete');
      return result.text;
    };
    const metadata = parseUserBranchMetadata(await read(USER_METADATA_PATH));
    requireValid(metadata.id === config.storageUserId && metadata.login === config.storageLogin, 'invalid');
    const index = parseTaskIndex(await read(TASK_INDEX_PATH), { user: config.storageLogin });
    requireValid(Object.values(index.tasks).reduce((sum, item) => sum + item.sessionCount, 0) <= limits.maxRecords,
      'budget_exceeded');
    const records = [], ids = new Set();
    // Bound network concurrency and finish each page before reporting a
    // failure. Parse in path order, with the same aggregate byte/record caps.
    const months = [...byPath.keys()].filter(path => path.startsWith('times/')).sort();
    for (let i = 0; i < months.length; i += 4) {
      const paths = months.slice(i, i + 4);
      const page = await Promise.allSettled(paths.map(read));
      for (const [index, path] of paths.entries()) {
        const result = page[index];
        if (result.status === 'rejected') throw result.reason;
        const parsed = parseMonthlyRecordsPath(path);
        const entries = parseMonthlyRecords(result.value, { user: config.storageLogin, month: parsed.month, path });
        requireValid(records.length + entries.length <= limits.maxRecords, 'budget_exceeded');
        for (const entry of entries) {
          requireValid(!ids.has(entry.id), 'invalid');
          ids.add(entry.id);
          records.push(entry);
        }
      }
    }
    const active = byPath.has(activePath) ? parseActiveRecord(await read(activePath), { user: config.storageLogin, path: activePath }) : null;
    const indexed = new Map();
    for (const [taskUrl, summary] of Object.entries(index.tasks)) {
      for (const id of summary.recordIds) indexed.set(id, taskUrl);
      const matching = records.filter(record => record.taskUrl === taskUrl);
      requireValid(matching.length === summary.sessionCount
        && matching.reduce((sum, record) => sum + record.durationSeconds, 0) === summary.totalSeconds, 'invalid');
      if (summary.titleSourceId) {
        const source = matching.find(record => record.id === summary.titleSourceId);
        requireValid(source && source.taskTitle === summary.title
          && (!summary.titleStartedAt || source.startedAt === summary.titleStartedAt), 'invalid');
      }
    }
    requireValid(records.every(record => indexed.get(record.id) === record.taskUrl), 'invalid');
    const relationships = await acquireVerifiedRelationships({ github, records: records.map(record => record._record) });
    await assertRepositoryIdentity(github, config.repoId);
    requireValid(acceptedState(await store.getTrackingSnapshot(), destinationId) === trackingRevision,
      'local_work_pending');
    const currentScope = await readScope(store, destinationId, github);
    requireValid(currentScope.configurationGeneration === scope.configurationGeneration
      && currentScope.authGeneration === scope.authGeneration
      && JSON.stringify(currentScope.config) === JSON.stringify(config), 'configuration_changed');
    return { headSha: snapshot.headSha, records: records.map(record => record._record),
      taskIndex: index, active: active?._record ?? null, relationships };
  } catch (error) {
    // Neither GitHub/codec exceptions nor their causes are safe for transport.
    if (error instanceof TimeSnapshotError) throw error;
    throw fail('unavailable');
  }
}
