import test from 'node:test';
import assert from 'node:assert/strict';
import { servicePersonalTimeBridge } from '../src/background/personal-time-bridge.js';
import { buildActiveTimer } from '../src/domain/records.js';
import { encodeProvisionalActiveContext } from '../src/services/provisional-active-context.js';

const nonce = 'a'.repeat(32);
const config = { repoId: 12, owner: 'o', repo: 'r', branch: 'clockoli/users/42', storageLogin: 'alice' };
const activeEnvelope = id => ({ destinationId: 'd', record: { user: 'alice', id } });
function fixture({ request = `${JSON.stringify({ version: 1, nonce })}\n`, permission = 'granted', destinations = { d: config }, pending = false, active = null } = {}) {
  const events = [], entries = new Map([['request.json', request]]);
  const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' });
  const root = {
    kind: 'directory', name: 'bridge',
    async queryPermission({ mode }) { events.push('permission'); assert.equal(mode, 'readwrite'); return permission; },
    async getFileHandle(name, options) { events.push(`file:${name}`); if (!entries.has(name) && !options?.create) throw missing(); return {
      async getFile() { const text = entries.get(name); return { size: new TextEncoder().encode(text).length, text: async () => text }; },
      async createWritable() { return { async write(text) { entries.set(name, text); }, async close() {} }; },
    }; },
    async getDirectoryHandle(name) { events.push(`dir:${name}`); if (!entries.has(name)) throw missing(); return entries.get(name); },
    async removeEntry(name, options) { events.push(`remove:${name}`); assert.deepEqual(options, undefined); entries.delete(name); },
  };
  const store = {
    async getConfigurationSnapshot() { events.push('configuration'); return { registry: { defaultDestinationId: 'd', destinations }, config, destinationId: 'd', generation: 2 }; },
    async getAuthSnapshot() { return { auth: {}, authGeneration: 3, configurationGeneration: 2 }; },
    async getTrackingSnapshot() { events.push('tracking'); return { dataVersion: 5, activeTimer: active, destinationStates: { entries: { d: { pendingWrites: pending ? [{}] : [] } } } }; },
  };
  const githubForConfig = () => { events.push('github'); return {}; };
  const readSnapshot = async () => { events.push('snapshot'); return { headSha: 'b'.repeat(40) }; };
  const writeTransport = async () => { events.push('writer'); entries.set(`${nonce}.complete.json`, '{}'); };
  return { root, store, events, entries, getHandle: async () => root, githubForConfig, readSnapshot, writeTransport };
}
const run = f => servicePersonalTimeBridge(f);

test('rejects malformed and oversized requests without GitHub or writes', async () => {
  for (const request of ['{}', '{"version":1,"nonce":"../bad"}', '{"version":1,"nonce":"'+nonce+'","extra":1}',
    '{"version":1,"version":1,"nonce":"'+nonce+'"}', 'x'.repeat(4096)]) {
    const f = fixture({ request }); await run(f);
    assert.ok(!f.events.includes('github')); assert.ok(!f.events.includes('writer'));
  }
});
test('permission denial, multiple destinations and pending accepted writes fail closed', async () => {
  for (const options of [{ permission: 'prompt' }, { destinations: { d: config, e: config } }, { pending: true }]) {
    const f = fixture(options); await run(f);
    assert.ok(!f.events.includes('github')); assert.ok(!f.events.includes('writer'));
  }
});
test('replays and worker restart skip completed nonce without another GitHub read', async () => {
  const f = fixture(); await run(f); await run(f);
  assert.equal(f.events.filter(x => x === 'github').length, 1);
  assert.equal(f.events.filter(x => x === 'writer').length, 1);
});
test('running and idle reads complete once without changing the local timer or request nonce', async () => {
  for (const active of [null, activeEnvelope('running')]) {
    const f = fixture({ active });
    const before = await f.store.getTrackingSnapshot();
    assert.deepEqual(await run(f), { status: 'complete' });
    assert.deepEqual(await run(f), { status: 'complete' });
    assert.deepEqual(await f.store.getTrackingSnapshot(), before);
    assert.equal(f.entries.get('request.json'), `${JSON.stringify({ version: 1, nonce })}\n`);
    assert.equal(f.events.filter(x => x === 'writer').length, 1);
  }
});
test('real v5 timer envelope is projected into provisional record without mutating it', async () => {
  const record = buildActiveTimer({ user: 'alice', id: '01K2ABCDEF0123456789ABCDE0',
    actor: { kind: 'human', id: 'github:42', name: 'alice' },
    producer: { kind: 'browser_extension', name: 'clockoli-chrome', version: '1' },
    taskUrl: 'https://example.com/task', taskTitle: 'Task', startedAt: '2026-08-18T15:00:00.000Z',
    entryDate: '2026-08-18', timezone: 'UTC' });
  const active = { destinationId: 'd', record };
  const f = fixture({ active });
  let observed;
  f.writeTransport = async ({ provisionalActive, scope }) => {
    observed = provisionalActive.timer;
    const context = encodeProvisionalActiveContext({ scope: { ...scope, destinationId: 'd' },
      localActive: observed, completedRecords: [], expectedRevision: 0, trackingRevision: 0 });
    assert.equal(JSON.parse(context).local.id, record.id);
    f.entries.set(`${nonce}.complete.json`, '{}');
  };
  assert.deepEqual(await run(f), { status: 'complete' });
  assert.deepEqual(observed, { ...record, destinationId: 'd' });
  assert.deepEqual((await f.store.getTrackingSnapshot()).activeTimer, active);
});
test('malformed v5 timer envelope is deferred before any privileged read', async () => {
  const f = fixture({ active: { destinationId: 'd', id: 'running' } });
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'state_unavailable' });
  assert.equal(f.events.includes('snapshot'), false);
});
test('pending writes and a mid-read timer transition are explicitly retryable without producing output', async () => {
  const pending = fixture({ pending: true, active: activeEnvelope('running') });
  assert.deepEqual(await run(pending), { status: 'retryable', reason: 'local_work_pending' });
  assert.ok(!pending.events.includes('snapshot'));
  assert.ok(!pending.events.includes('writer'));
  const changed = fixture({ active: activeEnvelope('original') });
  changed.readSnapshot = async () => {
    changed.store.getTrackingSnapshot = async () => ({ dataVersion: 5,
      activeTimer: activeEnvelope('replacement'),
      destinationStates: { entries: { d: { pendingWrites: [] } } } });
    return { headSha: 'b'.repeat(40) };
  };
  assert.deepEqual(await run(changed), { status: 'retryable', reason: 'local_state_changed' });
  assert.ok(!changed.events.includes('writer'));
  assert.equal(changed.entries.has(`${nonce}.complete.json`), false);
});

test('retryable result is published for the exact pending nonce, then cleared on success', async () => {
  const f = fixture({ pending: true });
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'local_work_pending' });
  assert.deepEqual(JSON.parse(f.entries.get(`${nonce}.retryable.json`)),
    { version: 1, nonce, status: 'retryable', reason: 'local_work_pending' });
  f.store.getTrackingSnapshot = async () => ({ dataVersion: 5, activeTimer: activeEnvelope('running'),
    destinationStates: { entries: { d: { pendingWrites: [] } } } });
  assert.deepEqual(await run(f), { status: 'complete' });
  assert.equal(f.entries.has(`${nonce}.retryable.json`), false);
  assert.equal(f.entries.has(`${nonce}.complete.json`), true);
});

test('a completed marker takes precedence when retryable cleanup fails after publication', async () => {
  const f = fixture();
  f.entries.set(`${nonce}.retryable.json`, '{}');
  const original = f.root.removeEntry;
  let removals = 0;
  f.root.removeEntry = async (...args) => {
    if (++removals === 2) throw new Error('private cleanup failure');
    return original(...args);
  };
  f.writeTransport = async () => {
    f.events.push('writer');
    f.entries.set(`${nonce}.retryable.json`, '{}');
    f.entries.set(`${nonce}.complete.json`, '{}');
  };
  assert.deepEqual(await run(f), { status: 'complete' });
  assert.equal(f.entries.has(`${nonce}.complete.json`), true);
});

test('same nonce retries after pending writes clear and snapshot read failure does not publish partial output', async () => {
  const f = fixture({ pending: true });
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'local_work_pending' });
  f.store.getTrackingSnapshot = async () => ({ dataVersion: 5, activeTimer: activeEnvelope('running'),
    destinationStates: { entries: { d: { pendingWrites: [] } } } });
  f.readSnapshot = async () => { throw Object.assign(new Error('private detail'), { code: 'time_snapshot_unavailable' }); };
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'snapshot_unavailable' });
  assert.ok(!f.events.includes('writer'));
  f.readSnapshot = async () => ({ headSha: 'b'.repeat(40) });
  assert.deepEqual(await run(f), { status: 'complete' });
  assert.equal(f.events.filter(x => x === 'writer').length, 1);
  assert.equal(f.entries.get('request.json'), `${JSON.stringify({ version: 1, nonce })}\n`);
});

test('queued write drained during snapshot is detected by durable tracking revision', async () => {
  const f = fixture({ active: activeEnvelope('running') });
  let read = 0;
  f.store.getTrackingSnapshot = async () => ({ dataVersion: 5, trackingRevision: ++read === 1 ? 3 : 5,
    activeTimer: activeEnvelope('running'),
    destinationStates: { entries: { d: { pendingWrites: [] } } } });
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'local_state_changed' });
  assert.equal(f.entries.has(`${nonce}.complete.json`), false);
  assert.equal(f.entries.has(`${nonce}.retryable.json`), true);
});

test('accepted Stop while writing prevents completion marker and keeps the nonce retryable', async () => {
  const f = fixture({ active: activeEnvelope('running') });
  let checked = false;
  f.writeTransport = async ({ beforeComplete }) => {
    assert.equal(typeof beforeComplete, 'function');
    f.store.getTrackingSnapshot = async () => ({ dataVersion: 5, activeTimer: null,
      destinationStates: { entries: { d: { pendingWrites: [{ operation: 'completeTimer' }] } } } });
    checked = true;
    if (await beforeComplete()) f.entries.set(`${nonce}.complete.json`, '{}');
    else throw Error('retryable');
  };
  assert.deepEqual(await run(f), { status: 'retryable', reason: 'unavailable' });
  assert.equal(checked, true);
  assert.equal(f.entries.has(`${nonce}.complete.json`), false);
  assert.equal(f.entries.has(`${nonce}.retryable.json`), true);
  assert.equal(f.entries.has('request.json'), true);
});

test('overlapping alarms share one read and one transport, then a later completed nonce is replay-safe', async () => {
  const f = fixture({ active: activeEnvelope('running') });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.readSnapshot = async () => { f.events.push('snapshot'); await gate; return { headSha: 'b'.repeat(40) }; };
  const first = run(f), second = run(f);
  release();
  assert.deepEqual(await Promise.all([first, second]), [{ status: 'complete' }, { status: 'complete' }]);
  assert.deepEqual(await run(f), { status: 'complete' });
  assert.equal(f.events.filter(x => x === 'snapshot').length, 1);
  assert.equal(f.events.filter(x => x === 'writer').length, 1);
});

test('rechecks request, destination and local writes immediately before writer', async () => {
  for (const change of ['request', 'destination', 'pending']) {
    const f = fixture();
    f.readSnapshot = async () => {
      if (change === 'request') f.entries.set('request.json', `${JSON.stringify({ version: 1, nonce: 'b'.repeat(32) })}\n`);
      if (change === 'destination') f.store.getConfigurationSnapshot = async () => ({ registry: { defaultDestinationId: 'e', destinations: { d: config, e: config } }, config, destinationId: 'e', generation: 3 });
      if (change === 'pending') f.store.getTrackingSnapshot = async () => ({ dataVersion: 5, activeTimer: null, destinationStates: { entries: { d: { pendingWrites: [{}] } } } });
      return { headSha: 'b'.repeat(40) };
    };
    await run(f); assert.ok(!f.events.includes('writer'));
  }
});

test('partial failure retries only after scoped cleanup; unknown content is preserved', async () => {
  const f = fixture();
  const directory = entries => ({ kind: 'directory', entries,
    async *values() { for (const [name, value] of this.entries) yield { name, kind: value.kind }; },
    async getDirectoryHandle(name) { return this.entries.get(name); },
    async removeEntry(name) { this.entries.delete(name); },
  });
  const dir = directory(new Map([['times', directory(new Map([['2026-08', directory(new Map([['alice.jsonl', { kind: 'file' }]]))]]))]]));
  f.entries.set(nonce, dir);
  f.entries.set(`${nonce}.manifest.json`, '{partial}');
  let attempts = 0;
  f.writeTransport = async () => { f.events.push('writer'); if (!attempts++) { f.entries.set(nonce, dir); throw Error('secret path'); } f.entries.set(`${nonce}.complete.json`, '{}'); };
  await run(f);
  assert.equal(f.events.filter(x => x === 'writer').length, 1);
  assert.equal(f.entries.has(`${nonce}.manifest.json`), false);
  assert.equal(f.entries.has(nonce), true);
  dir.entries.set('user-notes', { kind: 'file' });
  await run(f);
  assert.equal(f.events.filter(x => x === 'writer').length, 1);
  assert.equal(dir.entries.has('user-notes'), true);
  dir.entries.delete('user-notes');
  await run(f);
  assert.equal(f.events.filter(x => x === 'writer').length, 2);
  await run(f);
  assert.equal(f.events.filter(x => x === 'github').length, 3);
});
