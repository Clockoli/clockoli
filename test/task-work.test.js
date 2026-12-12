import test from 'node:test';
import assert from 'node:assert/strict';
import { taskWorkRequest } from '../src/background/message-policy.js';
import { readTaskWork } from '../src/background/personal-time-bridge.js';
import { summarize, inRange } from '../src/ui/task-work.js';

const origin = 'chrome-extension://example/';
const msg = { type: 'GET_TASK_WORK' };
test('only Activity and Top tasks can read projections, without selectors', () => {
  for (const path of ['times/times', 'tasks/tasks']) {
    const sender = { url: origin + 'src/' + path + '.html' };
    taskWorkRequest(msg, sender, origin);
    assert.throws(() => taskWorkRequest({ ...msg, path: '/' }, sender, origin));
  }
  for (const url of ['https://github.com/a/b/issues/1', origin + 'src/options/options.html'])
    assert.throws(() => taskWorkRequest(msg, { url }, origin));
});

const generated = Date.now() - 1000;
const config = { repoId: 1, branch: 'clockoli/users/7', storageLogin: 'dev' };
const store = {
  getConfigurationSnapshot: async () => ({ registry: { destinations: { d: config }, defaultDestinationId: 'd' },
    destinationId: 'd', generation: 1, config }),
  getAuthSnapshot: async () => ({ auth: {}, configurationGeneration: 1, authGeneration: 1 }),
  getTrackingSnapshot: async () => ({ dataVersion: 5, destinationStates: { entries: { d: { pendingWrites: [] } } }, activeTimer: null }),
};
const row = { agent: 'hermes', request: 1, tasks: [0], at: generated - 3000, end: generated - 1000,
  duration: 1000, input: 5, cached: 20, write: 0, output: 2, reasoning: 1, tokens: 27 };
const data = { version: 1, repo: 1, branch: config.branch, login: 'dev', from: generated - 5000, generated,
  tasks: [{ url: 'https://github.com/a/b/issues/1', title: 'Task', human: [] }], work: [row] };
function read(value) {
  const text = JSON.stringify(value);
  return readTaskWork({ store, getHandle: async () => ({
    name: 'bridge', kind: 'directory', queryPermission: async ({ mode }) => mode === 'read' ? 'granted' : 'denied',
    getFileHandle: async name => {
      assert.equal(name, 'task-work.v1.json');
      return { getFile: async () => ({ size: text.length, text: async () => text }) };
    },
  }) });
}
test('bridge fails closed across accounts, stale files, invalid counters and unknown tasks', async () => {
  const projection = await read(data);
  assert.deepEqual(projection.work, [row]);
  assert.equal('login' in projection, false);
  for (const change of [{ repo: 2 }, { login: 'other' }, { generated: 1 }, { work: [{ ...row, tasks: [] }] },
    { work: [{ ...row, tasks: [1] }] }, { work: [{ ...row, duration: -2 }] }, { work: [{ ...row, tokens: 28 }] },
    { tasks: [{ ...data.tasks[0], url: 'javascript:alert(1)' }] }, { work: [{ ...row, prompt: 'private' }] }])
    assert.equal(await read({ ...data, ...change }), null);
});
test('parallel work, shared operations, midnight splits and unknown duration', () => {
  const work = [{ ...row, tasks: [0, 1] }, { ...row, end: row.end + 500 }];
  const stats = summarize(work);
  assert.equal(stats.duration, 2000);
  assert.equal(stats.elapsed, 1500);
  assert.equal(stats.tokens, 54);
  assert.equal(stats.shared, 1);
  const before = summarize(inRange(work, row.at, row.end - 250));
  assert.equal(before.duration, 1000);
  assert.equal(before.tokens, null);
  const after = summarize(inRange(work, row.end - 250, generated));
  assert.equal(after.duration, 1000);
  assert.equal(after.tokens, 54);
  assert.equal(summarize([{ ...row, duration: null }]).duration, null);
  const partial = summarize([...work, { ...row, duration: null }]);
  assert.equal(partial.duration, 2000);
  assert.equal(partial.elapsed, 1500);
  assert.equal(partial.unknown, 1);
  assert.equal(partial.tokens, 81);
});
test('parent intervals are identified and cannot own child counters', async () => {
  const parent = { ...row, basis: 'derived-parent', input: null, cached: null, write: null, output: null, reasoning: null, tokens: null };
  assert.deepEqual((await read({ ...data, work: [parent] }))?.work, [parent]);
  assert.equal(await read({ ...data, work: [{ ...row, basis: 'derived-parent' }] }), null);
  assert.equal(await read({ ...data, work: [{ ...parent, basis: 'guessed' }] }), null);
  assert.equal(await read({ ...data, work: [{ ...parent, agent: 'codex' }] }), null);
});
