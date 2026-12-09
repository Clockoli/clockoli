import test from 'node:test';
import assert from 'node:assert/strict';
import { servicePersonalTimeBridge } from '../src/background/personal-time-bridge.js';

const nonce = 'a'.repeat(32);
const config = { repoId: 12, owner: 'o', repo: 'r', branch: 'clockoli/users/42', storageLogin: 'alice' };
function fixture({ request = `${JSON.stringify({ version: 1, nonce })}\n`, permission = 'granted', destinations = { d: config }, pending = false } = {}) {
  const events = [], entries = new Map([['request.json', request]]);
  const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' });
  const root = {
    kind: 'directory', name: 'bridge',
    async queryPermission({ mode }) { events.push('permission'); assert.equal(mode, 'readwrite'); return permission; },
    async getFileHandle(name) { events.push(`file:${name}`); if (!entries.has(name)) throw missing(); return {
      async getFile() { const text = entries.get(name); return { size: new TextEncoder().encode(text).length, text: async () => text }; },
    }; },
    async getDirectoryHandle(name) { events.push(`dir:${name}`); if (!entries.has(name)) throw missing(); return entries.get(name); },
    async removeEntry(name, options) { events.push(`remove:${name}`); assert.deepEqual(options, undefined); entries.delete(name); },
  };
  const store = {
    async getConfigurationSnapshot() { events.push('configuration'); return { registry: { defaultDestinationId: 'd', destinations }, config, destinationId: 'd', generation: 2 }; },
    async getAuthSnapshot() { return { auth: {}, authGeneration: 3, configurationGeneration: 2 }; },
    async getTrackingSnapshot() { events.push('tracking'); return { dataVersion: 5, activeTimer: null, destinationStates: { entries: { d: { pendingWrites: pending ? [{}] : [] } } } }; },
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
