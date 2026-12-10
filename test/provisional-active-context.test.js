import test from 'node:test';
import assert from 'node:assert/strict';
import { buildActiveTimer, buildEntry } from '../src/domain/records.js';
import { serializeActiveRecord, serializeMonthlyRecords } from '../src/domain/work-records.js';
import { encodeProvisionalActiveContext, PROVISIONAL_ACTIVE_CONTEXT_PATH } from '../src/services/provisional-active-context.js';

const scope = { destinationId: 'dest-1', storageLogin: 'alice' };
const base = { user: 'alice', actor: { kind: 'human', id: 'github:42', name: 'alice' },
  producer: { kind: 'browser_extension', name: 'clockoli-chrome', version: '1' },
  taskUrl: 'https://github.com/acme/repo/issues/12', taskTitle: 'Task',
  startedAt: '2026-08-18T15:00:00.000Z', entryDate: '2026-08-18', timezone: 'UTC' };
const local = { ...buildActiveTimer({ ...base, id: '01K2ABCDEF0123456789ABCDEF' }), destinationId: scope.destinationId };
const remote = JSON.parse(serializeActiveRecord(buildActiveTimer({ ...base, id: '01K2ABCDEF0123456789ABCDE0', taskUrl: 'https://example.com/other' })));
const encode = (changes = {}) => encodeProvisionalActiveContext({ scope, localActive: local, remoteActive: remote, completedRecords: [], ...changes });

test('local and committed remote running context remain labeled and never become completed time', () => {
  assert.equal(PROVISIONAL_ACTIVE_CONTEXT_PATH, '.clockoli/provisional-active-context.json');
  const text = encode();
  assert.ok(text.endsWith('\n'));
  const result = JSON.parse(text);
  assert.deepEqual(Object.keys(result).sort(), ['local', 'remote', 'version']);
  assert.equal(result.version, 1);
  for (const item of [result.local, result.remote]) {
    assert.equal(item.activity.state, 'running');
    assert.equal(item.activity.ended_at, null);
    assert.equal(item.record_type, 'work');
  }
  assert.equal(result.local.id, local.id);
  assert.equal(result.remote.id, remote.id);
  assert.notEqual(result.local.id, result.remote.id);
  assert.equal(result.local.work_item.url, base.taskUrl);
  assert.equal(result.remote.work_item.url, 'https://example.com/other');
  assert.equal(encode({ localActive: null, remoteActive: null }), null);
  assert.equal(JSON.parse(encode({ remoteActive: null })).remote, null);
  assert.equal(JSON.parse(encode({ localActive: null })).local, null);
});

test('same durable timer ID may appear locally and remotely, but remains two distinct contexts', () => {
  const record = JSON.parse(encode({ remoteActive: JSON.parse(serializeActiveRecord(local)) }));
  assert.equal(record.local.id, record.remote.id);
  assert.notStrictEqual(record.local, record.remote);
});

test('rejects pending queues, foreign destination, malformed timers, completed collisions and changed revision', () => {
  const completed = JSON.parse(serializeMonthlyRecords([buildEntry({ active: local, endedAt: '2026-08-18T16:00:00.000Z' })]).trim());
  for (const changes of [
    { pendingWrites: [{}] }, { scope: { ...scope, storageLogin: 'bob' } },
    { localActive: { ...local, destinationId: 'dest-2' } },
    { localActive: { ...local, startedAt: 'not-a-date' } },
    { remoteActive: { ...remote, activity: { ...remote.activity, ended_at: '2026-08-18T16:00:00.000Z' } } },
    { completedRecords: [completed] }, { expectedRevision: 3, trackingRevision: 4 },
  ]) assert.throws(() => encode(changes), /provisional active context unavailable/i);
});

test('errors never reproduce private timer data and no snapshot inputs are mutated', () => {
  const bad = { ...local, description: 'PRIVATE-CANARY', metadata: { invalid: 'PRIVATE-CANARY' }, startedAt: 'PRIVATE-CANARY' };
  const original = structuredClone(bad);
  assert.throws(() => encode({ localActive: bad }), error => {
    assert.doesNotMatch(error.message, /PRIVATE-CANARY|alice|github|dest-1/);
    return true;
  });
  assert.deepEqual(bad, original);
});
