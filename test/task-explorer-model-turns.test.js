import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceProfile } from '../src/domain/task-explorer.js';

const request = (id) => ({ kind: 'request', request: id, tasks: [0], agent: 'hermes' });
const operation = (request, key, model, duration) =>
  ({ kind: 'operation', request, key, tasks: [0], agent: 'hermes', basis: 'derived-parent', model, duration });
const countByModel = (profile) => Object.fromEntries(profile.models.map(model => [model.model, model.turns]));

test('confirmed models count human turns independently of time and token coverage', () => {
  const profile = resourceProfile([
    request('a'), request('b'), request('c'),
    operation('a', 'a1', 'model-a', '30'), operation('a', 'a2', 'model-a', '10'),
    { ...operation('b', 'b1', 'model-b', null), basis: 'derived-prefix' },
    operation('c', 'c1', 'model-a', '20'),
    { kind: 'session_usage', request: 'a', requests: ['a', 'b', 'c'], key: 'session', tasks: [0],
      agent: 'hermes', model: 'model-a', tokens: '100' },
  ], 0, null);
  assert.equal(profile.turns, 3);
  assert.deepEqual(countByModel(profile), { 'model-a': 2, 'model-b': 1 });
  assert.equal(profile.unknownTurns, 0);
  assert.equal(profile.partialTime, true);
  assert.equal(profile.partialTokens, true);
  assert.equal(profile.execution, 60n);
  assert.equal(profile.tokens, 100n);
});

test('mixed, shared-only and session-only evidence cannot identify a single model for a turn', () => {
  const profile = resourceProfile([
    request('mixed'), request('shared-a'), request('shared-b'), request('session-only'),
    operation('mixed', 'm1', 'model-a', '20'), operation('mixed', 'm2', 'model-b', '10'),
    { ...operation('shared-a', 's1', 'model-a', '40'), requests: ['shared-a', 'shared-b'] },
    { kind: 'session_usage', request: 'session-only', requests: ['session-only'], key: 'session', tasks: [0],
      agent: 'hermes', model: 'model-b', tokens: '100' },
  ], 0, null);
  assert.equal(profile.turns, 4);
  assert.deepEqual(countByModel(profile), { 'model-a': null, 'model-b': null });
  assert.equal(profile.unknownTurns, 4);
});
