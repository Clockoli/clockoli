import { test, expect, chromium } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const extension = new URL('../', import.meta.url).pathname;
const scratch = join(homedir(), '.hermes/cache/scratch');
async function open(profile) {
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/options/options.html`);
  return { context, page, worker };
}
test('MV3 collector imports, replays, appends, replaces, archives missing sources, and survives browser restart', async () => {
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-agent-collector-'));
  let browser;
  try {
    browser = await open(profile);
    const first = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture', { create: true });
      const fileHandle = await folder.getFileHandle('sample.jsonl', { create: true });
      const writer = await fileHandle.createWritable();
      await writer.write([
        { timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta', payload: { id: 'synthetic-session' } },
        { timestamp: '2026-01-01T00:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'synthetic-turn', private: 'MUST_NOT_PERSIST' } },
        { timestamp: '2026-01-01T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'synthetic-turn' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      await writer.close();
      await store.setAgentRoot('codex', folder);
      const scan = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      return { scan, status: await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_STATUS' }) };
    });
    expect(first.scan.ok).toBe(true);
    expect(first.scan.data.providers.codex.connected).toBe(true);
    expect(first.status.data.coverage.codex.turns.discovered).toBe(1);
    expect(first.status.data.coverage.codex.turns.measured).toBe(1);
    const repeat = await browser.page.evaluate(async () => chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' }));
    expect(repeat.data.coverage.codex.turns.discovered).toBe(1);
    await browser.page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture');
      const file = await folder.getFileHandle('sample.jsonl');
      const writable = await file.createWritable({ keepExistingData: true });
      const original = await file.getFile();
      await writable.seek(original.size);
      await writable.write([
        { timestamp: '2026-01-01T00:00:04.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'second-turn' } },
        { timestamp: '2026-01-01T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'second-turn' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      await writable.close();
    });
    const appended = await browser.page.evaluate(async () => chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' }));
    expect(appended.data.coverage.codex.turns.discovered).toBe(2);
    await browser.context.close();
    browser = await open(profile);
    const recovered = await browser.page.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      return chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_STATUS' });
    });
    expect(recovered.data.coverage.codex.turns.discovered).toBe(2);
    expect(recovered.data.coverage.codex.turns.measured).toBe(2);
    const containsPrivateText = await browser.page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('clockoli-agent-activity-v1');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const store = db.transaction(['files', 'projections'], 'readonly');
      const files = await new Promise(resolve => { const r = store.objectStore('files').getAll(); r.onsuccess = () => resolve(r.result); });
      const projection = await new Promise(resolve => { const r = store.objectStore('projections').getAll(); r.onsuccess = () => resolve(r.result); });
      db.close();
      return JSON.stringify({ files, projection }).includes('MUST_NOT_PERSIST');
    });
    expect(containsPrivateText).toBe(false);
    const replaced = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const previousKeys = (await store.getAgentProjection('codex', 1)).turns.map(turn => turn.key);
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture');
      const file = await folder.getFileHandle('sample.jsonl');
      const writable = await file.createWritable();
      await writable.write([
        { timestamp: '2026-01-02T00:00:00.000Z', type: 'session_meta', payload: { id: 'replacement-session' } },
        { timestamp: '2026-01-02T00:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'replacement-turn' } },
        { timestamp: '2026-01-02T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'replacement-turn' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      await writable.close();
      const scan = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      const projection = await store.getAgentProjection('codex', 1);
      return { scan, previousKeys, replacementKeys: projection.turns.map(turn => turn.key),
        fileCount: (await store.listAgentFiles('codex', 1)).length };
    });
    expect(replaced.scan.data.coverage.codex.turns.discovered).toBe(1);
    expect(replaced.scan.data.coverage.codex.time.agentMs).toBe(5000);
    expect(replaced.fileCount).toBe(1);
    expect(replaced.replacementKeys).toHaveLength(1);
    expect(replaced.previousKeys).not.toContain(replaced.replacementKeys[0]);
    const removed = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture');
      await folder.removeEntry('sample.jsonl');
      const scan = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      return { scan, files: (await store.listAgentFiles('codex', 1)).length,
        turns: (await store.getAgentProjection('codex', 1)).turns.length,
        archived: (await store.listAgentFiles('codex', 1))[0].sourceMissing };
    });
    expect(removed.scan.data.coverage.codex.turns.discovered).toBe(1);
    expect(removed.scan.data.coverage.codex.time.agentMs).toBe(5000);
    expect(removed.scan.data.coverage.codex.scan.archivedFiles).toBe(1);
    expect(removed.files).toBe(1);
    expect(removed.turns).toBe(1);
    expect(removed.archived).toBe(true);
    const returned = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture');
      const file = await folder.getFileHandle('sample.jsonl', { create: true });
      const writable = await file.createWritable();
      await writable.write([
        { timestamp: '2026-01-02T00:00:00.000Z', type: 'session_meta', payload: { id: 'replacement-session' } },
        { timestamp: '2026-01-02T00:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'replacement-turn' } },
        { timestamp: '2026-01-02T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'replacement-turn' } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      await writable.close();
      const scan = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      return { scan, keys: (await store.getAgentProjection('codex', 1)).turns.map(turn => turn.key) };
    });
    expect(returned.scan.data.coverage.codex.scan.archivedFiles).toBe(0);
    expect(returned.scan.data.coverage.codex.time.agentMs).toBe(5000);
    expect(returned.keys).toEqual(replaced.replacementKeys);
    const forgotten = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture');
      await folder.removeEntry('sample.jsonl');
      await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      const response = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'forget' });
      return { response, files: await store.listAgentFiles('codex', 1),
        projection: await store.getAgentProjection('codex', 1) };
    });
    expect(forgotten.response.ok).toBe(true);
    expect(forgotten.files).toEqual([]);
    expect(forgotten.projection).toBeNull();
  } finally {
    await browser?.context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('malformed source quarantines its cursor, preserves other files, and recovers after repair', async () => {
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-agent-quarantine-'));
  let browser;
  try {
    browser = await open(profile);
    const outcome = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('fixture', { create: true });
      const write = async (name, text) => {
        const file = await folder.getFileHandle(name, { create: true });
        const writer = await file.createWritable();
        await writer.write(text);
        await writer.close();
      };
      const row = (type, turnId, second) => JSON.stringify({
        type: 'event_msg', timestamp: `2026-01-01T00:00:${String(second).padStart(2, '0')}Z`,
        payload: { type, turn_id: turnId },
      }) + '\n';
      const good = row('task_started', 'good', 1) + row('task_complete', 'good', 2);
      const start = row('task_started', 'blocked', 3);
      await write('good.jsonl', good);
      await write('blocked.jsonl', start + '{bad}\n' + row('task_complete', 'blocked', 5));
      await store.setAgentRoot('codex', folder);
      const scan = () => chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      const first = await scan();
      const blocked = (await store.listAgentFiles('codex', 1)).find(file => file.cursor.safeErrorCode);
      const repeat = await scan();
      const repeated = (await store.listAgentFiles('codex', 1)).find(file => file.fileKey === blocked.fileKey);
      await write('blocked.jsonl', start + row('task_complete', 'blocked', 5));
      const repaired = await scan();
      const repairedFile = (await store.listAgentFiles('codex', 1)).find(file => file.fileKey === blocked.fileKey);
      return { first, repeat, repaired, firstOffset: blocked.cursor.offset,
        repeatedOffset: repeated.cursor.offset, firstError: blocked.cursor.safeErrorCode,
        repairedOffset: repairedFile.cursor.offset, repairedSize: repairedFile.cursor.size,
        repairedError: repairedFile.cursor.safeErrorCode };
    });
    expect(outcome.first.data.providers.codex.blockedFiles).toBe(1);
    expect(outcome.first.data.providers.codex.complete).toBe(false);
    expect(outcome.first.data.coverage.codex.turns.discovered).toBe(2);
    expect(outcome.first.data.coverage.codex.turns.measured).toBe(1);
    expect(outcome.firstError).toBe('invalid_jsonl');
    expect(outcome.firstOffset).toBeGreaterThan(0);
    expect(outcome.repeat.data.providers.codex.blockedFiles).toBe(1);
    expect(outcome.repeatedOffset).toBe(outcome.firstOffset);
    expect(outcome.repaired.data.providers.codex.complete).toBe(true);
    expect(outcome.repaired.data.coverage.codex.turns.measured).toBe(2);
    expect(outcome.repairedOffset).toBe(outcome.repairedSize);
    expect(outcome.repairedError).toBeNull();
  } finally {
    await browser?.context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('Activity has no matching console; local aggregate remains private', async () => {
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-agent-workflow-'));
  let browser;
  try {
    browser = await open(profile);
    const setup = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('workflow-fixture', { create: true });
      const file = await folder.getFileHandle('synthetic.jsonl', { create: true });
      const writer = await file.createWritable();
      const start = Date.parse('2026-01-01T00:00:00Z');
      const rows = [];
      for (const [index, minutes] of [3, 10, 45, 120].entries()) {
        const turnId = 'private-turn-' + index;
        const base = start + index * 180 * 60000;
        rows.push({ timestamp: new Date(base).toISOString(), type: 'event_msg',
          payload: { type: 'task_started', turn_id: turnId, private: 'PRIVATE_PAYLOAD' } },
        { timestamp: new Date(base + minutes * 60000).toISOString(), type: 'event_msg',
          payload: { type: 'task_complete', turn_id: turnId } });
      }
      rows.push({ timestamp: new Date(start + 12 * 3600000).toISOString(), type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'open-turn' } });
      await writer.write(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      await writer.close();
      await store.setAgentRoot('codex', folder);
      return chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
    });
    expect(setup.ok).toBe(true);
    const errors = [];
    browser.page.on('pageerror', error => errors.push(error.message));
    await browser.page.goto(`chrome-extension://${new URL(browser.worker.url()).host}/src/times/times.html`);
    await expect(browser.page.locator('#agent-matching, #agent-show-unmatched, #semantic-matching-controls')).toHaveCount(0);
    await expect(browser.page.locator('#agent-workflow')).toHaveCount(0);
    await expect(browser.page.locator('#agent-matching-threshold')).toHaveCount(0);
    const data = await browser.page.evaluate(() => chrome.runtime.sendMessage({
      type: 'AGENT_WORKFLOW_SUMMARY', period: 'all', provider: 'codex', thresholdMinutes: 15,
    }));
    expect(data.ok).toBe(true);
    expect(data.data.workflow).toMatchObject({ totalTurns: 5, eligibleTurns: 3,
      eligibleMs: 3480000, shortMs: 780000, longMs: 2700000,
      unknownTurns: 1, extendedTurns: 1, extendedMs: 7200000 });
    expect(JSON.stringify(data)).not.toContain('private-turn-');
    expect(JSON.stringify(data)).not.toContain('PRIVATE_PAYLOAD');
    expect(JSON.stringify(data)).not.toContain('fileKey');
    expect(errors).toEqual([]);
  } finally {
    await browser?.context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('daily matching re-reads only observed journals and exposes per-task decisions without raw source text', async () => {
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-agent-matching-'));
  let browser;
  try {
    browser = await open(profile);
    const outcome = await browser.page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/agent-activity-store.js'));
      const collector = await import(chrome.runtime.getURL('src/agents/collector.js'));
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('matching-fixture', { create: true });
      const start = Date.parse('2026-11-25T12:00:00Z');
      const taskUrl = 'https://github.com/example/buddy/issues/679';
      for (let i = 0; i < 4; i++) {
        const writer = await (await folder.getFileHandle('journal-' + i + '.jsonl', { create: true })).createWritable();
        const turnId = 'realistic-turn-' + i;
        const base = i===3 ? start+3*3600000 : start+i*60000;
        const rows = [
          { timestamp: new Date(base).toISOString(), type: 'session_meta',
            payload: { id: 'session-' + i, cwd: '/PRIVATE_CWD',
              originator: i === 0 ? 'codex_exec' : 'air-plugin:phpstorm',
              git: i === 0 ? null : { repository_url: 'git@github.com:example/buddy.git', branch: 'feat/679-hybrid-chat-search' } } },
          { timestamp: new Date(base).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
          { timestamp: new Date(base).toISOString(), type: 'turn_context', payload: { turn_id: turnId, cwd: '/PRIVATE_CWD' } },
          { timestamp: new Date(base).toISOString(), type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId,
            item: { type: 'UserMessage', content: [{ type: 'text', text: i === 0 ? 'Reply with OK' : 'PRIVATE_PROMPT' }] } } },
          { timestamp: new Date(base + 3000).toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } },
        ];
        await writer.write(rows.map(JSON.stringify).join('\n') + '\n');
        await writer.close();
      }
      await store.setAgentRoot('codex', folder);
      const scan = await chrome.runtime.sendMessage({ type: 'AGENT_COLLECTOR_CONTROL', provider: 'codex', action: 'scan' });
      const before = await store.getAgentProjection('codex', 1);
      const result = await collector.getAgentMatchingDiagnostics([
        { taskUrl, taskTitle: 'Hybrid search', startedAt: '2026-11-25T11:00:00Z', endedAt: '2026-11-25T13:00:00Z' },
      ], start - 3600000, start + 4 * 3600000);
      const preview = await collector.getAgentMatchingDiagnostics([
        { taskUrl, taskTitle: 'Hybrid search', startedAt: '2026-11-25T11:00:00Z', endedAt: '2026-11-25T13:00:00Z' },
      ], start - 3600000, start + 4 * 3600000, {semantic:true,loadDescription:async()=> 'Hybrid retrieval'});
      const after = await store.getAgentProjection('codex', 1);
      return { scanOk: scan.ok, result, preview, beforeRevision: before.revision, afterRevision: after.revision };
    });
    expect(outcome.scanOk).toBe(true);
    expect(outcome.result.totalTurns).toBe(3);
    expect(outcome.result.outsideTurns).toBe(1);
    expect(outcome.result.rows).toHaveLength(3);
    expect(outcome.result.rows.map(row => row.reason)).toEqual([
      'time_only', 'repository_branch_and_containment', 'repository_branch_and_containment',
    ]);
    expect(outcome.result.tasks[0].timeline).toMatchObject({ matchedTurns: 2, observedTurnMs: 6000, coveredMs: 6000, trackedMs: 7200000 });
    expect(outcome.result.tasks[0].timeline.windows[0].segments).toHaveLength(2);
    expect(outcome.result.tasks[0].observedTimeline).toMatchObject({ observedTurns: 3, matchedTurns: 2, coveredMs: 9000, matchedCoveredMs: 6000, unresolvedTurns: 1 });
    expect(outcome.result.tasks[0].observedTimeline.windows[0].segments.map(t=>t.attribution)).toEqual(['unassigned','matched','matched']);
    expect(outcome.preview.preview.batches).toHaveLength(3);
    expect(outcome.preview.preview.batches.flatMap(b=>b.payload.turns).every(t=>t.messages.length===1)).toBe(true);
    expect(outcome.preview.preview.batches[0].payload.tasks[0].description).toBe('Hybrid retrieval');
    expect(JSON.stringify(outcome.preview.preview.batches)).not.toContain('PRIVATE_CWD');
    expect(JSON.stringify(outcome.preview.preview.batches)).not.toContain('realistic-turn-');
    expect(outcome.beforeRevision).toBe(outcome.afterRevision);
    expect(JSON.stringify(outcome.result)).not.toContain('PRIVATE_CWD');
    expect(JSON.stringify(outcome.result)).not.toContain('PRIVATE_PROMPT');
    expect(JSON.stringify(outcome.result)).not.toContain('realistic-turn-');
    await browser.page.goto(`chrome-extension://${new URL(browser.worker.url()).host}/src/times/times.html`);
    await expect(browser.page.locator('#agent-matching, #agent-show-unmatched, #semantic-matching-controls')).toHaveCount(0);
  } finally {
    await browser?.context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('weekly task work keeps the human grid, shows independent runs and opens details', async () => {
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-task-work-'));
  let browser;
  try {
    browser = await open(profile);
    const { page, worker } = browser;
    const errors = [];
    worker.on('console', message => { if (message.type() === 'error') errors.push(message.type()); });
    page.on('pageerror', error => errors.push(error.message));
    const denied = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_TASK_WORK' }));
    expect(denied.ok).toBe(false);
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/times/times.html`);
    const result = await page.evaluate(async () => {
      const { calendarWork } = await import(chrome.runtime.getURL('src/ui/task-work.js'));
      const host = document.createElement('div');
      host.style.cssText = 'width:1100px;height:650px;position:relative';
      document.body.append(host);
      const day = new Date(2026, 10, 25).getTime(), hour = 3600000;
      const url = 'https://github.com/example/project/issues/1';
      const api = globalThis.ClockoliTaskTimeline.createTimeline(host, {
        items: [
          { id: 'early', url, title: 'Example', startedAt: day + 7 * hour, endedAt: day + 8 * hour },
          { id: 'entry', url, title: 'Example', startedAt: day + 12 * hour, endedAt: day + 16 * hour },
        ],
        now: day + 22 * hour, domainStart: day - 2 * 86400000, viewMode: 'calendar', weeklyCalendar: true, activityPage: true,
      });
      api.setCalendarDate(day);
      const root = api.__timeline.shadow;
      const grid = () => [...root.querySelectorAll('.calendar-day-header')].map(el => [el.style.left, el.style.width]);
      const before = grid();
      const row = { tasks: [0], request: 1, agent: 'hermes', duration: hour, end: day + 14 * hour,
        input: 4, cached: 5, output: 3, reasoning: 2, write: 0, tokens: 12 };
      const data = { from: day, generated: day + 2 * 86400000, tasks: [{ title: 'Example', url,
        human: [[day + 7 * hour, day + 8 * hour], [day + 12 * hour, day + 16 * hour]] }],
        work: [row, { ...row, end: day + 8.5 * hour }, { ...row, request: 2, end: day + 32 * hour },
          { ...row, request: 3, duration: null, end: day + 33 * hour, tokens: null }] };
      api.setTaskWork(calendarWork(data));
      const marks = root.querySelectorAll('.work-mark');
      const mark = root.querySelector('.work-rail[data-day="' + day + '"] .work-mark:last-child');
      const card = root.querySelector('.calendar-task[data-segment-start="' + (day + 12 * hour) + '"]');
      const early = root.querySelector('.calendar-task[data-segment-start="' + (day + 7 * hour) + '"]');
      const result = { before, after: grid(), count: marks.length,
        taskColor: mark.style.getPropertyValue('--work-color'),
        cardColor: card.style.getPropertyValue('--clockoli-task-color'),
        singleRail: [...marks].every(segment => segment.offsetLeft === 0 && segment.offsetWidth === 6),
        independentMarks: root.querySelectorAll('.work-rail[data-day="' + (day + 24 * hour) + '"] .work-mark').length,
        entry: card.querySelector('.work-entry')?.textContent,
        early: early.querySelector('.work-entry')?.textContent, earlyHint: early.querySelector('.work-entry')?.title,
        hint: card.querySelector('.work-entry')?.getAttribute('aria-label'),
        visible: [early, card].every(el => el.querySelector('.work-entry')?.getBoundingClientRect().width > 0) };
      card.querySelector('.work-entry')?.click();
      result.period = document.querySelector('dialog[open] .work-period')?.textContent;
      result.selection = document.querySelector('dialog[open] .work-selection')?.textContent;
      result.coverage = document.querySelector('dialog[open]').textContent;
      document.querySelector('dialog[open]')?.close();
      // A simultaneous run on a different task counts only in the header.
      api.setTaskWork(calendarWork({ ...data, tasks: [...data.tasks, { title: 'Other', url: url + '0', human: [] }],
        work: [...data.work, { ...row, request: 4, tasks: [1] }] }));
      result.other = card.querySelector('.work-entry')?.textContent;
      result.day = root.querySelector('.calendar-day-header[data-start="' + day + '"] .work-day span:last-child').textContent;
      // The only run starts before midnight and ends before either human entry.
      api.setTaskWork(calendarWork({ ...data, from: day - hour, work: [{ ...row, end: day + hour / 2 }] }));
      result.outside = root.querySelectorAll('.work-entry').length;
      result.outsideDay = root.querySelector('.calendar-day-header[data-start="' + day + '"] .work-day span:last-child').textContent;
      api.setTaskWork(calendarWork(data));
      const header = root.querySelector('.calendar-day-header[data-start="' + day + '"] .work-day');
      result.clickable = getComputedStyle(header).pointerEvents === 'auto';
      header.click();
      api.setTaskWork(calendarWork(null));
      result.cleared = root.querySelectorAll('.work-mark,.work-day,.work-entry,.work-rail').length;
      api.destroy();
      host.remove();
      return result;
    });
    expect(result.before).toHaveLength(7);
    expect(result.after).toEqual(result.before);
    expect(result).toMatchObject({ count: 3, singleRail: true, independentMarks: 1,
      entry: 'Human 4:00 · AI 1:00', early: 'Human 1:00 · AI 0:30', visible: true,
      other: 'Human 4:00 · AI 1:00', day: 'AI 3:00', outside: 0, outsideDay: 'AI 0:30',
      clickable: true, cleared: 0 });
    expect(result.taskColor).toBeTruthy();
    expect(result.taskColor).toBe(result.cardColor);
    expect(result.coverage).toContain('1 record with unknown execution time');
    expect(result.hint).toContain('AI during this entry · 1h');
    expect(result.earlyHint).toContain('AI during this entry · 30m');
    expect(result.period).toMatch(/Task totals.*Nov 25, 2026.*Nov 27, 2026.*local/);
    expect(result.selection).toContain('AI during this entry · 1h');
    const dialog = page.locator('dialog.task-work[open]');
    await expect(dialog).toContainText('Outside this task’s tracked time');
    await expect(dialog.locator('.work-event')).toHaveCount(1);
    await dialog.locator('.work-runs summary').click();
    await expect(dialog.locator('.work-runs button')).toHaveCount(2);
    await dialog.locator('.work-open').first().click();
    await expect(dialog).toContainText('3h');
    await expect(dialog).toContainText('AI elapsed outside tracked time1h 30m');
    await expect(dialog).toContainText('36');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await browser?.context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
