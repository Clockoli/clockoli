import test from 'node:test';
import assert from 'node:assert/strict';
import { buildActiveTimer, buildEntry } from '../src/domain/records.js';
import { serializeActiveRecord, serializeMonthlyRecords } from '../src/domain/work-records.js';
import { serializeTaskIndex } from '../src/domain/task-index.js';
import { userBranchMetadataText } from '../src/services/user-storage-branch.js';
import { readPersonalTimeSnapshot } from '../src/services/personal-time-snapshot.js';

const SHA = 'a'.repeat(40), BLOB = 'b'.repeat(40);
const config = { owner: 'example', repo: 'private-time', repoId: 12, branch: 'clockoli/users/42', branchMode: 'custom', storageBranchVersion: 1, storageLogin: 'alice' };
const destinationId = 'github:12';
const timer = buildActiveTimer({ user: 'alice', id: '01K2ABCDEF0123456789ABCDEF', actor: { kind: 'human', id: 'github:42', name: 'alice' }, producer: { kind: 'browser_extension', name: 'clockoli-chrome', version: '1' }, taskUrl: 'https://example.com/task', taskTitle: 'Task', startedAt: '2026-08-18T15:00:00.000Z', entryDate: '2026-08-18', timezone: 'UTC' });
const entry = buildEntry({ active: timer, endedAt: '2026-08-18T16:00:00.000Z' });
const paths = { metadata: '.clockoli/user.json', index: '.clockoli/tasks.json', monthly: 'times/2026-08/alice.jsonl', active: 'active/alice.json' };
const initial = { [paths.metadata]: userBranchMetadataText({ id: 42, login: 'alice' }), [paths.index]: serializeTaskIndex({ version: 1, storageLogin: 'alice', tasks: { 'https://example.com/task': { totalSeconds: 3600, sessionCount: 1, recordIds: [entry.id], title: 'Task', titleSourceId: entry.id, titleStartedAt: entry.startedAt } } }), [paths.monthly]: serializeMonthlyRecords([entry]), [paths.active]: serializeActiveRecord(timer) };

function fixture(changes = {}, options = {}) {
  const texts = { ...initial, ...changes }, calls = [];
  const files = Object.entries(texts).filter(([, text]) => text !== undefined).map(([path, text]) => ({ path, sha: BLOB, size: new TextEncoder().encode(text).length }));
  const snapshot = { notModified: false, headSha: SHA, files, ...options.snapshot };
  let reads = 0;
  let configurationReads = 0, authReads = 0;
  const store = { getConfigurationSnapshot: async () => options.configuration?.(++configurationReads) ?? { config, destinationId, generation: 2 },
    getAuthSnapshot: async () => options.auth?.(++authReads) ?? { auth: { mode: 'github_app' }, authGeneration: 3, configurationGeneration: 2 },
    getTrackingSnapshot: async () => {
    reads++;
    return options.local?.(reads) ?? { dataVersion: 5, activeTimer: null, destinationStates: { entries: { [destinationId]: { pendingWrites: [] } } } };
  } };
  let identityReads = 0;
  const github = { owner: config.owner, repo: config.repo, branch: config.branch, branchMode: 'custom', expectedRepositoryId: config.repoId,
    async assertDestinationReachable() { calls.push(['identity']); return { id: options.identity?.(++identityReads) ?? config.repoId }; },
    async listTextFilesSnapshot(prefix, args) { calls.push(['list', prefix, args]); return snapshot; },
    async request(path) { calls.push(['request', path]); return path.includes('/git/commits/')
      ? { tree: { sha: BLOB } } : { truncated: options.treeTruncated ?? false,
        tree: options.tree ?? files.map(file => ({ ...file, type: 'blob', mode: '100644' })) }; },
    async getBlobText(path, sha) { calls.push(['blob', path, sha]); if (options.blobError) throw new Error('secret /private/path'); return { path, sha, text: texts[path] }; },
  };
  return { store, github, calls, destinationId };
}

const read = fixture => readPersonalTimeSnapshot(fixture);
const rejected = async fixture => assert.rejects(read(fixture), error => {
  assert.match(error.message, /^Clockoli time snapshot /);
  assert.doesNotMatch(error.message, /private|secret|alice|times\//);
  return true;
});

test('reads complete monthly, index and active blobs at one pinned head without cache or range', async () => {
  const f = fixture();
  const value = await read(f);
  assert.equal(value.headSha, SHA);
  assert.equal(value.records.length, 1);
  assert.equal(value.records[0].id, entry.id);
  assert.equal(value.active.id, timer.id);
  assert.deepEqual(value.relationships, { version: 1, nodes: [], edges: [] });
  assert.equal(value.taskIndex.tasks['https://example.com/task'].totalSeconds, 3600);
  assert.deepEqual(f.calls.find(call => call[0] === 'list'), ['list', 'times/', { includeActive: paths.index, includePaths: [paths.metadata, paths.active] }]);
  assert.deepEqual(f.calls.filter(call => call[0] === 'blob').map(call => call.slice(1)),
    [paths.metadata, paths.index, paths.monthly, paths.active].map(path => [path, BLOB]));
  assert.match(f.calls.find(call => call[0] === 'request')[1], new RegExp(`/git/commits/${SHA}$`));
  assert.equal(f.calls.filter(call => call[0] === 'identity').length, 2);
});

test('rejects a reassigned repository identity before or during the pinned read', async () => {
  await rejected(fixture({}, { identity: () => 99 }));
  await rejected(fixture({}, { identity: read => read === 1 ? config.repoId : 99 }));
});

test('rejects incomplete inventory, missing mandatory blobs, invalid data, and blob failures without partial output', async () => {
  for (const snapshot of [{ notModified: true }, { headSha: '' }, { truncated: true }, { files: [] }, { files: [{ path: paths.monthly, sha: 'bad' }] }]) await rejected(fixture({}, { snapshot }));
  for (const path of [paths.metadata, paths.index]) await rejected(fixture({ [path]: undefined }));
  for (const changes of [
    { [paths.metadata]: '{}' }, { [paths.index]: '{}' }, { [paths.monthly]: 'invalid\n' },
    { [paths.active]: '{}' }, { [paths.monthly]: `${serializeMonthlyRecords([entry]).repeat(2)}` },
    { [paths.index]: serializeTaskIndex({ version: 1, storageLogin: 'alice', tasks: {} }) },
    { [paths.monthly]: serializeMonthlyRecords([{ ...entry, entryDate: '2026-09-18' }]) },
  ]) await rejected(fixture(changes));
  await rejected(fixture({}, { blobError: true }));
  await rejected(fixture({}, { treeTruncated: true }));
  await rejected(fixture({}, { snapshot: { files: Object.entries(initial).filter(([path]) => path !== paths.monthly)
    .map(([path, text]) => ({ path, sha: BLOB, size: new TextEncoder().encode(text).length })) } }));
  await rejected(fixture({}, { tree: [...Object.entries(initial).map(([path, text]) => ({ path, sha: BLOB, size: new TextEncoder().encode(text).length, type: 'blob', mode: '100644' })), { path: 'times/2026-08/alice.txt', type: 'blob', sha: BLOB, size: 0 }] }));
  await rejected(fixture({}, { tree: Object.entries(initial).map(([path, text]) => ({ path, sha: BLOB, size: new TextEncoder().encode(text).length, type: 'blob', mode: path === paths.monthly ? '120000' : '100644' })) }));
});

test('rejects budgets before and after reads, duplicate records across months and foreign paths', async () => {
  const f = fixture();
  await rejected({ ...f, budgets: { maxFiles: 2 } });
  await rejected({ ...fixture(), budgets: { maxBytes: 10 } });
  await rejected({ ...fixture(), budgets: { maxRecords: 0 } });
  await rejected(fixture({}, { snapshot: { files: [...Object.entries(initial).map(([path, text]) => ({ path, sha: BLOB, size: text.length })), { path: 'times/2026-09/bob.jsonl', sha: BLOB }] } }));
});

test('reads only committed records while a local timer runs, retaining remote active context', async () => {
  const local = () => ({ dataVersion: 5, activeTimer: { destinationId, id: 'local-unsynced' },
    destinationStates: { entries: { [destinationId]: { pendingWrites: [] } } } });
  const value = await read(fixture({}, { local }));
  assert.deepEqual(value.records.map(record => record.id), [entry.id]);
  assert.equal(value.active.id, timer.id);
  assert.equal(value.records.some(record => record.id === 'local-unsynced'), false);
});

test('integrates authoritative GitHub closing references into a committed candidate-only snapshot', async () => {
  const issue = 'https://github.com/acme/foo/issues/123';
  const pr = 'https://github.com/acme/foo/pull/124';
  const make = (url, id) => buildActiveTimer({ user: 'alice', id, actor: timer.actor, producer: timer.producer,
    taskUrl: url, taskTitle: 'Task', startedAt: timer.startedAt, entryDate: '2026-08-18', timezone: 'UTC' });
  const entries = [buildEntry({ active: make(issue, '01K2ABCDEF0123456789ABCDE1'), endedAt: '2026-08-18T16:00:00.000Z' }),
    buildEntry({ active: make(pr, '01K2ABCDEF0123456789ABCDE2'), endedAt: '2026-08-18T16:00:00.000Z' })];
  const index = { version: 1, storageLogin: 'alice', tasks: Object.fromEntries(entries.map(item =>
    [item.taskUrl, { totalSeconds: 3600, sessionCount: 1, recordIds: [item.id] }])) };
  const f = fixture({ [paths.monthly]: serializeMonthlyRecords(entries), [paths.index]: serializeTaskIndex(index) });
  const original = f.github.request;
  f.github.request = async (path, options) => path === '/graphql'
    ? { data: { r0: { pullRequest: { url: pr, closingIssuesReferences: {
      pageInfo: { hasNextPage: false }, nodes: [{ url: issue }] } } } } }
    : original(path, options);
  const result = await read(f);
  assert.deepEqual(result.relationships.edges.map(({ from, to, kind, verified }) => ({ from, to, kind, verified })),
    [{ from: pr, to: issue, kind: 'references', verified: true }]);
});

test('rejects pending state at both boundaries, including a pending stop while locally idle', async () => {
  for (const local of [
    () => ({ dataVersion: 5, activeTimer: null, destinationStates: { entries: { [destinationId]: { pendingWrites: [{}] } } } }),
    reads => ({ dataVersion: 5, activeTimer: { destinationId }, destinationStates: { entries: { [destinationId]: { pendingWrites: reads === 2 ? [{}] : [] } } } })]) await rejected(fixture({}, { local }));
});

test('rejects accepted-and-drained local writes between read boundaries', async () => {
  const local = read => ({ dataVersion: 5, activeTimer: null, trackingRevision: read === 1 ? 7 : 9,
    destinationStates: { entries: { [destinationId]: { pendingWrites: [] } } } });
  await rejected(fixture({}, { local }));
});

test('empty completed history and absent active are complete only with an empty validated index', async () => {
  const value = await read(fixture({ [paths.monthly]: undefined, [paths.active]: undefined,
    [paths.index]: serializeTaskIndex({ version: 1, storageLogin: 'alice', tasks: {} }) }));
  assert.deepEqual(value.records, []);
  assert.equal(value.active, null);
});

test('allows empty directory scaffolds without treating them as time records', async () => {
  const f = fixture({ [paths.monthly]: undefined, [paths.active]: undefined,
    [paths.index]: serializeTaskIndex({ version: 1, storageLogin: 'alice', tasks: {} }) });
  const original = f.github.request;
  f.github.request = async path => {
    const result = await original(path);
    if (path.includes('/git/trees/')) result.tree.push(
      { path: 'times/.gitkeep', type: 'blob', mode: '100644', sha: BLOB, size: 0 },
      { path: 'active/.gitkeep', type: 'blob', mode: '100644', sha: BLOB, size: 0 });
    return result;
  };
  assert.deepEqual((await read(f)).records, []);
});

test('rejects changed configuration and incorrect blob response without exposing identifiers', async () => {
  const f = fixture();
  let reads = 0;
  f.store.getConfigurationSnapshot = async () => ({ config: ++reads === 1 ? config : { ...config, storageLogin: 'bob' }, destinationId, generation: 2 });
  await rejected(f);
  const wrong = fixture();
  wrong.github.getBlobText = async () => ({ path: paths.monthly, sha: BLOB, text: initial[paths.metadata] });
  await rejected(wrong);
});

test('does not trust a snapshot-shaped error code returned by storage or GitHub', async () => {
  for (const boundary of ['storage', 'github']) {
    const f = fixture();
    const injected = new Error('secret /private/path');
    injected.code = 'time_snapshot_forged';
    if (boundary === 'storage') f.store.getAuthSnapshot = async () => { throw injected; };
    else f.github.getBlobText = async () => { throw injected; };
    await assert.rejects(read(f), error => {
      assert.equal(error.code, 'time_snapshot_unavailable');
      assert.equal(error.message, 'Clockoli time snapshot unavailable.');
      return true;
    });
  }
});

test('rejects auth replacement and configuration ABA changes during pinned retrieval', async () => {
  await rejected(fixture({}, { auth: read => ({ auth: { mode: 'github_app' }, authGeneration: read === 1 ? 3 : 4, configurationGeneration: 2 }) }));
  await rejected(fixture({}, { configuration: read => ({ config, destinationId, generation: read === 1 ? 2 : 4 }) }));
  await rejected(fixture({}, { auth: () => ({ auth: { mode: 'github_app' }, authGeneration: 3, configurationGeneration: 4 }) }));
  await rejected(fixture({}, { auth: () => ({ auth: null, authGeneration: 3, configurationGeneration: 2 }) }));
});

test('a monthly cache hit requires a fresh scoped tree and verified Git blob bytes', async () => {
  const { createHash } = await import('node:crypto');
  const content = initial[paths.monthly];
  const sha = createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0' + content).digest('hex');
  const repositoryKey = config.owner + '/' + config.repo + '@' + config.branch;
  for (const mode of ['valid', 'corrupt', 'wrong branch', 'wrong path', 'missing']) {
    const f = fixture();
    const listing = await f.github.listTextFilesSnapshot();
    listing.files.find(file => file.path === paths.monthly).sha = sha;
    f.github.repositoryKey = repositoryKey;
    f.store.getReportCache = async key => {
      assert.equal(key, repositoryKey);
      if (mode === 'missing') throw new Error('no cached data');
      return { repositoryKey: mode === 'wrong branch' ? 'different' : key,
        files: [{ path: mode === 'wrong path' ? 'other' : paths.monthly, sha }],
        blobs: { [sha]: mode === 'corrupt' ? content.replace('Task', 'Edit') : content } };
    };
    const value = await read(f);
    assert.equal(value.records[0].id, entry.id);
    assert.equal(f.calls.filter(([op]) => op === 'identity').length, 2);
    assert.equal(f.calls.filter(([op, path]) => op === 'blob' && path === paths.monthly).length, mode === 'valid' ? 0 : 1, mode);
  }
});

test('a failed monthly page waits for at most four readers and starts no further reads', async () => {
  const additional = Object.fromEntries(Array.from({ length: 6 }, (_, i) =>
    ['times/2026-0' + (i + 1) + '/alice.jsonl', '']));
  const f = fixture(additional);
  const readBlob = f.github.getBlobText;
  let active = 0, peak = 0, calls = 0;
  f.github.getBlobText = async (path, sha) => {
    if (!path.startsWith('times/')) return readBlob(path, sha);
    calls++;
    peak = Math.max(peak, ++active);
    try {
      if (calls === 1) throw new Error('failed');
      await new Promise(resolve => setTimeout(resolve, 5));
      return await readBlob(path, sha);
    } finally { active--; }
  };
  await rejected(f);
  assert.equal(active, 0);
  assert.equal(calls, 4);
  assert.ok(peak >= 2 && peak <= 4);
});
