import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromeStore } from '../src/storage/chrome-store.js';

// Serializes transactions like IndexedDB's readwrite object-store lock. Each
// callback observes the last committed values, not a stale preflight read.
class TransactionalBackend {
  constructor(initial = {}) { this.values = new Map(Object.entries(structuredClone(initial))); this.tail = Promise.resolve(); }
  async getMany(keys) {
    return Object.fromEntries(keys.filter(key => this.values.has(key)).map(key => [key, structuredClone(this.values.get(key))]));
  }
  async getAllEntries() { return structuredClone([...this.values]); }
  async mutateMany(keys, mutate) {
    const previous = this.tail;
    let release;
    this.tail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const mutation = mutate(await this.getMany(keys));
      if (!mutation) return false;
      const next = new Map(this.values);
      for (const key of mutation.delete || []) next.delete(key);
      for (const [key, value] of Object.entries(mutation.set || {})) next.set(key, structuredClone(value));
      this.values = next;
      return mutation.result ?? true;
    } finally { release(); }
  }
  async replaceAllEntries(entries, { readKeys = [], prepare } = {}) {
    const previous = this.tail;
    let release;
    this.tail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const current = await this.getMany(readKeys);
      this.values = new Map(structuredClone(prepare ? prepare(entries, current) : entries));
    } finally { release(); }
  }
}

function initial() {
  return {
    dataVersion: 5,
    destinationRegistry: { version: 1, defaultDestinationId: 'github:1', destinations: {
      'github:1': { id: 'github:1' }, 'github:2': { id: 'github:2' },
    } },
    destinationStates: { version: 1, entries: {
      'github:1': { pendingWrites: [] }, 'github:2': { pendingWrites: [] },
    } },
    activeTimer: null,
  };
}

test('accepted then drained queue remains observable after restart, with atomic concurrent increments', async () => {
  const backend = new TransactionalBackend(initial());
  const before = await new ChromeStore(backend).getTrackingSnapshot();
  assert.equal(before.trackingRevision, 0);
  const first = new ChromeStore(backend), second = new ChromeStore(backend);
  await Promise.all([
    first.destinationStore('github:1').mutateState(state => ({ pendingWrites: [...state.pendingWrites, { id: 'op-1' }] })),
    second.destinationStore('github:2').mutateState(state => ({ pendingWrites: [...state.pendingWrites, { id: 'op-2' }] })),
  ]);
  assert.equal((await new ChromeStore(backend).getTrackingSnapshot()).trackingRevision, 2);
  await first.destinationStore('github:1').patchState({ pendingWrites: [] });
  await second.destinationStore('github:2').patchState({ pendingWrites: [] });
  const after = await new ChromeStore(backend).getTrackingSnapshot();
  assert.deepEqual(after.destinationStates.entries['github:1'].pendingWrites, []);
  assert.deepEqual(after.destinationStates.entries['github:2'].pendingWrites, []);
  assert.equal(after.trackingRevision, 4);
  assert.notEqual(after.trackingRevision, before.trackingRevision);
  assert.equal(backend.values.get('trackingRevision'), 4);
});

test('failed or rejected mutations do not advance revision; cross-destination acceptance advances once', async () => {
  const backend = new TransactionalBackend({ ...initial(), activeTimer: { destinationId: 'github:1', record: { id: 'running' } } });
  const store = new ChromeStore(backend);
  assert.deepEqual((await store.destinationStore('github:1').mutateState(() => null)).pendingWrites, []);
  await assert.rejects(store.destinationStore('github:2').patchState({ activeCache: { id: 'other' } }), /already active/);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 0);
  const source = { destinationId: 'github:1', operation: { id: 'complete', operation: 'completeTimer', nextActive: null }, pendingEntry: { id: 'running' } };
  const target = { destinationId: 'github:2', operation: { id: 'start', operation: 'startTimer', stage: 'awaitSourceCompletion', blockedBy: { destinationId: 'github:1', operationId: 'complete', operation: 'completeTimer' }, nextActive: { id: 'next' } }, pendingActive: { id: 'next' } };
  const plan = { expectedActive: { destinationId: 'github:1', recordId: 'running' }, source, target };
  assert.equal(await store.acceptCrossDestinationSwitch(plan), true);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 1);
  assert.equal(await store.acceptCrossDestinationSwitch(plan), false);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 1);
  assert.equal(await store.unblockCrossDestinationStart('github:2', 'start'), false);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 1);
  await store.destinationStore('github:1').patchState({ pendingWrites: [] });
  assert.equal(await store.unblockCrossDestinationStart('github:2', 'start'), true);
  assert.equal((await new ChromeStore(backend).getTrackingSnapshot()).trackingRevision, 3);
});

test('invalid or exhausted durable revision rejects mutations without changing tracking state', async () => {
  for (const revision of ['bad', -1, Number.MAX_SAFE_INTEGER]) {
    const backend = new TransactionalBackend({ ...initial(), trackingRevision: revision });
    const before = structuredClone(Object.fromEntries(backend.values));
    const store = new ChromeStore(backend);
    await assert.rejects(store.destinationStore('github:1').patchState({ pendingWrites: [{ id: 'op' }] }),
      error => error.code === 'incompatible_storage_format');
    assert.deepEqual(Object.fromEntries(backend.values), before);
    if (revision !== Number.MAX_SAFE_INTEGER) {
      await assert.rejects(store.getTrackingSnapshot(), error => error.code === 'incompatible_storage_format');
    }
  }
});

test('migration initializes revision and idempotent ensure does not change it', async () => {
  const backend = new TransactionalBackend({ dataVersion: 4, config: { owner: 'acme', repo: 'time', repoId: 1 }, activeCache: null });
  const store = new ChromeStore(backend);
  await store.ensureDataVersion(5);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 1);
  await new ChromeStore(backend).ensureDataVersion(5);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 1);
});

test('configuration clear and full reset preserve the revision across new v5 initialization', async () => {
  const backend = new TransactionalBackend({ ...initial(), trackingRevision: 7 });
  const store = new ChromeStore(backend);
  await store.clearConfig();
  assert.equal((await new ChromeStore(backend).getTrackingSnapshot()).trackingRevision, 8);
  await store.ensureDataVersion(5);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 9);
  await store.resetFullLocalData();
  assert.deepEqual(Object.fromEntries(backend.values), { trackingRevision: 10 });
  await new ChromeStore(backend).ensureDataVersion(5);
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 11);
});

test('full backup restore never rolls revision backward and fails closed on malformed saved counter', async () => {
  const backend = new TransactionalBackend({ ...initial(), trackingRevision: 5 });
  const store = new ChromeStore(backend);
  const backup = await store.exportFullLocalBackup('tracking-password');
  for (let i = 0; i < 3; i++) await store.destinationStore('github:1').patchState({ pendingWrites: [] });
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 8);
  await new ChromeStore(backend).importFullLocalBackup(backup, 'tracking-password');
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 9);
  const malformed = new TransactionalBackend({ ...initial(), trackingRevision: -1 });
  const before = Object.fromEntries(malformed.values);
  await assert.rejects(new ChromeStore(malformed).importFullLocalBackup(backup, 'tracking-password'),
    error => error.code === 'incompatible_storage_format');
  assert.deepEqual(Object.fromEntries(malformed.values), before);
});

test('unrelated settings changes do not increment tracking revision', async () => {
  const backend = new TransactionalBackend({ ...initial(), trackingRevision: 3 });
  const store = new ChromeStore(backend);
  await store.setQueueDiagnostics(true);
  await store.saveDestinationVerification('github:1', 'access_checked', '2026-12-10T00:00:00.000Z');
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 3);
  await store.setDefaultDestination('github:2');
  assert.equal((await store.getTrackingSnapshot()).trackingRevision, 4);
});
