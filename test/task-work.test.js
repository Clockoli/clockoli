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
test('bridge fails closed across accounts, invalid dates, invalid counters and unknown tasks', async () => {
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

test('a delayed export stays scoped and readable, including after a worker restart', async () => {
  const age = 48 * 3600000;
  const old = { ...data, generated: generated - age, from: data.from - age,
    work: [{ ...row, at: row.at - age, end: row.end - age }] };
  for (let i = 0; i < 2; i++) assert.deepEqual((await read(old))?.work, old.work);
  for (const invalid of [{ branch: 'wrong' }, { login: 'wrong' }, { repo: 2 }, { from: 0 }])
    assert.equal(await read({ ...old, ...invalid }), null);
  assert.equal(await read({ ...data, generated: Date.now() + 30000 }), null);
  assert.deepEqual((await read({ ...data, tasks: [], work: [] }))?.work, []);
});

test('sync health cannot cross accounts or bypass a revoked folder', async () => {
  const health = {version: 1, repo: 1, branch: config.branch, login: 'dev',
    phase: 'partial', partial: true, collection: generated, matching: generated, publication: generated};
  let permission = 'granted';
  const folder = {name: 'bridge', kind: 'directory', queryPermission: async () => permission,
    getFileHandle: async name => ({ getFile: async () => {
      const body = JSON.stringify(name === 'task-work.v1.json' ? data : health);
      return {size: body.length, text: async () => body};
    } })};
  const request = () => readTaskWork({store, getHandle: async () => folder});
  assert.equal((await request()).health?.collection, generated);
  health.repo = 2;
  assert.equal((await request()).health, undefined);
  health.repo = 1;
  health.diagnostics = 'unexpected field';
  assert.equal((await request()).health, undefined);
  folder.queryPermission = async () => { const first = permission; permission = 'denied'; return first; };
  assert.equal(await request(), null);
  assert.equal(await request(), null);
});

test('native resource rows require verified counters and instruction boundaries', async () => {
  const parent = { ...row, basis: 'derived-owned-parent' };
  assert.deepEqual((await read({ ...data, work: [parent] }))?.work, [parent]);
  for (const agent of ['claude', 'opencode']) {
    const turn = { ...row, agent, duration: row.end - row.at, basis: 'event-turn', write: 4, tokens: agent === 'opencode' ? 31 : 27 };
    assert.deepEqual((await read({ ...data, work: [turn] }))?.work, [turn]);
    for (const change of [{ duration: 1 }, { basis: 'native-turn' }, { tokens: 35 }])
      assert.equal(await read({ ...data, work: [{ ...turn, ...change }] }), null);
  }
  assert.equal(await read({ ...data, work: [{ ...parent, tokens: null }] }), null);
  assert.equal(await read({ ...data, work: [{ ...parent, agent: 'codex' }] }), null);
});

test('Codex shared turns and interrupted turns retain verified resources in the projection', async () => {
  const shared = { ...row, agent: 'codex', basis: 'shared-turn' };
  const interrupted = { ...shared, request: 2, basis: 'event-turn', duration: null };
  const work = [shared, interrupted];
  const projection = await read({ ...data, work });
  assert.deepEqual(projection?.work, work);
  assert.deepEqual([summarize(projection.work).duration, summarize(projection.work).tokens],
    [shared.duration, shared.tokens + interrupted.tokens]);
  for (const change of [{ agent: 'claude' }, { basis: 'unknown-turn' }, { duration: -1 },
    { tokens: 28 }, { request: 0 }, { tasks: [1] }]) {
    assert.equal(await read({ ...data, work: [shared, { ...interrupted, ...change }] }), null);
  }
  assert.equal(await read({ ...data, work: [{ ...shared, agent: 'hermes' }] }), null);
});

test('Hermes session usage belongs to one task at close with no request or duration', async () => {
  const bill = { ...row, basis: 'hermes-session', request: 0, duration: null, at: row.end };
  const value = await read({ ...data, work: [row, bill] });
  assert.ok(value);
  const combined = summarize(value.work);
  assert.deepEqual([combined.requests, combined.duration, combined.elapsed, combined.unknown, combined.tokens],
    [1, 1000, 1000, 0, 54]);
  assert.equal(inRange([bill], data.from, bill.end).length, 0);
  const only = summarize(inRange([bill], bill.end, generated));
  assert.deepEqual([only.requests, only.duration, only.elapsed, only.unknown, only.tokens], [0, null, null, 0, 27]);
  for (const change of [{ agent: 'codex' }, { at: bill.end - 1 }, { duration: 0 }, { request: 1 },
    { tasks: [0, 1] }, { tokens: null }, { reasoning: null }, { tokens: 28 }, { session: 'private' }])
    assert.equal(await read({ ...data, tasks: [...data.tasks, { ...data.tasks[0], url: 'https://github.com/a/b/issues/2' }],
      work: [{ ...row, tasks: [1] }, { ...bill, ...change }] }), null);
});

test('activity and tasks have no sync banner', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const page of ['times', 'tasks']) {
    const html = await readFile(new URL('../src/' + page + '/' + page + '.html', import.meta.url), 'utf8');
    assert.equal(html.includes('task-work-status'), false);
  }
});

test('visible, restored and foreground pages refresh without an old response winning', async t => {
  const { observeTaskWork } = await import('../src/ui/task-work.js');
  const win = new EventTarget(), doc = new EventTarget();
  doc.querySelector = doc.getElementById = () => null;
  const waiting = [], seen = [];
  let tick;
  for (const [key, value] of Object.entries({
    window: win, document: doc, chrome: { runtime: {
      sendMessage: request => {
        assert.deepEqual(request, msg);
        return new Promise(resolve => waiting.push(resolve));
      }
    } }
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
  }
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; });
  observeTaskWork(data => seen.push(data?.generated));
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  tick();
  assert.equal(waiting.length, 1);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(waiting.length, 2);
  waiting.pop()({ ok: true, data: { generated: 2, tasks: [], work: [] } });
  waiting.pop()({ ok: true, data: { generated: 1, tasks: [], work: [] } });
  await Promise.resolve();
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  waiting.pop()({ ok: true, data: { generated: 3, tasks: [], work: [] } });
  await Promise.resolve();
  tick();
  waiting.pop()({ ok: true, data: {} });
  await Promise.resolve();
  assert.deepEqual(seen, [2, 3, undefined]);
});

test('AI calendar partitions overlaps on exact boundaries without closing gaps', async () => {
  const { calendarRailSegments } = await import('../src/ui/task-work.js');
  const segments = input => calendarRailSegments(input.map(([start,end],id)=>({start,end,id})))
    .map(({start,end,marks})=>[start,end,marks.map(mark=>mark.id)]);
  assert.deepEqual(segments([]), []);
  assert.deepEqual(segments([[1,9],[10,11]]), [[1,9,[0]],[10,11,[1]]]);
  assert.deepEqual(segments([[1,8],[3,10],[8,13]]),
    [[1,3,[0]],[3,8,[0,1]],[8,10,[1,2]],[10,13,[2]]]);
  assert.deepEqual(segments([[1,10],[1,10],[10,10]]), [[1,10,[0,1]]]);
  assert.deepEqual(segments(Array.from({length:64},()=>[3,4])),
    [[3,4,Array.from({length:64},(_,i)=>i)]]);
});

test('AI density keeps its task color until an existing card or an earlier operation ends', async () => {
  const { calendarRailSegments } = await import('../src/ui/task-work.js');
  const blue = { key:'blue', start:0, end:12, color:'blue' };
  const teal = { key:'teal', start:2, end:14, color:'teal' };
  const shared = { key:'shared', start:3, end:5, color:'red' };
  const marks = [teal, blue, shared, { ...shared }];
  const cards = [{ start:4, end:5, color:'yellow' }, { start:5, end:10, color:'purple' }];
  const segments = calendarRailSegments(marks, cards)
    .map(({start,end,color,marks})=>[start,end,color,marks.length]);
  assert.deepEqual(segments, [[0,2,'blue',1],[2,3,'blue',2],[3,4,'blue',3],
    [4,5,'yellow',3],[5,10,'purple',2],[10,12,'blue',2],[12,14,'teal',1]]);
  assert.deepEqual(calendarRailSegments([...marks].reverse(), cards), calendarRailSegments(marks, cards));
  assert.deepEqual(calendarRailSegments([blue], [{start:2,end:4,color:'blue'}]),
    [{start:0,end:12,color:'blue',marks:[blue]}]);
});
