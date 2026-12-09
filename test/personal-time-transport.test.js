import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildActiveTimer, buildEntry } from '../src/domain/records.js';
import { serializeActiveRecord, serializeMonthlyRecords } from '../src/domain/work-records.js';
import { writePersonalTimeTransport } from '../src/services/personal-time-transport.js';

const nonce = 'a'.repeat(32), sha = 'b'.repeat(40);
const scope = { repoId: 12, branch: 'clockoli/users/42', storageLogin: 'alice' };
const timer = buildActiveTimer({ user: 'alice', id: '01K2ABCDEF0123456789ABCDEF', actor: { kind: 'human', id: 'github:42', name: 'alice' }, producer: { kind: 'browser_extension', name: 'clockoli-chrome', version: '1' }, taskUrl: 'https://example.com/task', taskTitle: 'Task', startedAt: '2026-08-18T15:00:00.000Z', entryDate: '2026-08-18', timezone: 'UTC' });
const entry = buildEntry({ active: timer, endedAt: '2026-08-18T16:00:00.000Z' });
const running = buildActiveTimer({ user: 'alice', id: '01K2ABCDEF0123456789ABCDE0', actor: timer.actor, producer: timer.producer,
  taskUrl: 'https://example.com/other', taskTitle: 'Other', startedAt: '2026-08-18T17:00:00.000Z', entryDate: '2026-08-18', timezone: 'UTC' });
const storedEntry = JSON.parse(serializeMonthlyRecords([entry]).trim());
const snapshot = { headSha: sha, records: [storedEntry], active: JSON.parse(serializeActiveRecord(running)),
  taskIndex: { version: 1, storageLogin: 'alice', tasks: { 'https://example.com/task': { totalSeconds: 3600, sessionCount: 1, recordIds: [entry.id] } } } };

class Directory {
  constructor(events, failure) { this.events = events; this.failure = failure; this.entries = new Map(); }
  async getDirectoryHandle(name, { create = false } = {}) {
    this.events.push(['directory', name, create]);
    if (this.failure?.(name, 'directory')) throw new Error('secret /private/path');
    if (!this.entries.has(name)) {
      if (!create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      this.entries.set(name, new Directory(this.events, this.failure));
    }
    const dir = this.entries.get(name);
    if (!(dir instanceof Directory)) throw new Error('type conflict');
    return dir;
  }
  async getFileHandle(name, { create = false } = {}) {
    this.events.push(['file', name, create]);
    if (this.failure?.(name, 'file')) throw new Error('secret /private/path');
    if (!this.entries.has(name)) {
      if (!create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      this.entries.set(name, { text: '', async createWritable() {
        return { async write(value) { if (this.failure?.(name, 'write')) throw new Error('secret write'); this.pending = value; },
          async close() { if (this.failure?.(name, 'close')) throw new Error('secret close'); this.target.text = this.pending; },
          async abort() {}, target: this, failure: this.failure };
      }, failure: this.failure });
    }
    return this.entries.get(name);
  }
  at(path) { return path.split('/').reduce((node, part) => node?.entries?.get(part), this); }
}
function fixture(failure) { const events = []; return { root: new Directory(events, failure), events }; }
const digest = text => createHash('sha256').update(text).digest('hex');
const write = (root, options = {}) => writePersonalTimeTransport({ root, request: { version: 1, nonce }, snapshot, scope, ...options });

 test('writes a complete isolated generation and external bounded manifest with exact content hashes, marker last', async () => {
  const { root, events } = fixture();
  await write(root);
  const data = root.at(nonce);
  assert.deepEqual([...data.entries.keys()].sort(), ['.clockoli', 'active', 'times']);
  const files = ['times/2026-08/alice.jsonl', 'active/alice.json', '.clockoli/tasks.json'];
  const manifestText = root.at(`${nonce}.manifest.json`).text;
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.nonce, nonce);
  assert.deepEqual(manifest.repository, { id: 12, branch: scope.branch, headSha: sha, storageLogin: 'alice' });
  assert.deepEqual(manifest.actors, [{ kind: 'human', id: 'github:42', name: 'alice' }]);
  assert.deepEqual(Object.keys(manifest.files).sort(), files.sort());
  for (const path of files) assert.equal(manifest.files[path], digest(data.at(path).text));
  assert.ok(data.at('times/2026-08/alice.jsonl').text.endsWith('\n'));
  assert.deepEqual(JSON.parse(root.at(`${nonce}.complete.json`).text), { version: 1, nonce, manifestSha256: digest(manifestText) });
  assert.equal(events.at(-1)[1], `${nonce}.complete.json`);
  assert.ok(new TextEncoder().encode(manifestText).length < 256 * 1024);
});

test('empty history still creates times directory and index, without active or month', async () => {
  const { root } = fixture();
  await write(root, { snapshot: { headSha: sha, records: [], active: null, taskIndex: { version: 1, storageLogin: 'alice', tasks: {} } } });
  assert.deepEqual([...root.at(nonce).entries.keys()].sort(), ['.clockoli', 'times']);
  assert.equal(root.at(nonce).at('times').entries.size, 0);
});

test('completed records plus active timer cannot exceed the CLI complete-snapshot limit', async () => {
  const ids = Array.from({ length: 50000 }, (_, index) =>
    `${storedEntry.id.slice(0, 20)}${String(index).padStart(6, '0')}`);
  const records = ids.map(id => ({ ...storedEntry, id }));
  const full = { ...snapshot, records, taskIndex: { version: 1, storageLogin: 'alice',
    tasks: { 'https://example.com/task': { totalSeconds: 3600 * ids.length,
      sessionCount: ids.length, recordIds: ids } } } };
  const { root } = fixture();
  await assert.rejects(write(root, { snapshot: full }), /transport unavailable/);
  assert.equal(root.at(`${nonce}.complete.json`), undefined);
});

test('rejects invalid request, scope, and snapshot before creating a generation', async () => {
  for (const options of [
    { request: { version: 1, nonce: '../bad' } }, { request: { version: 2, nonce } },
    { request: { version: 1, nonce, extra: true } }, { scope: { ...scope, storageLogin: '../bob' } },
    { snapshot: { ...snapshot, headSha: 'wrong' } },
    { snapshot: { ...snapshot, records: [{ ...storedEntry, schema_version: 2 }] } },
    { snapshot: { ...snapshot, taskIndex: { ...snapshot.taskIndex, storageLogin: 'bob' } } },
    { snapshot: { ...snapshot, records: [storedEntry, storedEntry] } },
  ]) {
    const { root } = fixture();
    await assert.rejects(write(root, options));
    assert.equal(root.entries.size, 0);
  }
});

test('denied read-write permission never creates a generation', async () => {
  const { root } = fixture();
  root.queryPermission = async () => 'denied';
  await assert.rejects(write(root), /transport unavailable/);
  assert.equal(root.entries.size, 0);
});

test('existing generation or marker never gets overwritten', async () => {
  for (const name of [nonce, `${nonce}.manifest.json`, `${nonce}.complete.json`]) {
    const { root } = fixture();
    root.entries.set(name, name === nonce ? new Directory(root.events) : { text: 'keep' });
    await assert.rejects(write(root));
    assert.equal(root.entries.get(name).text, name === nonce ? undefined : 'keep');
    assert.equal(root.at(`${nonce}.complete.json`)?.text, name === `${nonce}.complete.json` ? 'keep' : undefined);
  }
});

test('permission denial and interrupted write fail closed without a completion marker or leaking data', async () => {
  for (const failed of ['directory', 'write', 'close', 'manifest']) {
    const { root } = fixture((name, op) => failed === 'directory' ? name === nonce && op === 'directory'
      : failed === 'manifest' ? name.endsWith('.manifest.json') && op === 'file'
        : name === 'alice.jsonl' && op === failed);
    await assert.rejects(write(root), error => {
      assert.doesNotMatch(error.message, /secret|private|alice|task|nonce|\/private/);
      return true;
    });
    assert.equal(root.at(`${nonce}.complete.json`), undefined);
  }
});
