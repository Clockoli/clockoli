import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);
const fixture = path => readFile(new URL('./fixtures/git-ai/' + path, import.meta.url), 'utf8');

test('task details preserve exact models and keep mixed execution unallocated', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-git-ai-browser-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${root.pathname}`, `--load-extension=${root.pathname}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    const page = await context.newPage();
    await page.goto(origin + '/src/tasks/tasks.html');
    expect(await page.evaluate(()=>chrome.runtime.sendMessage({type:'GET_AI_PRICING'})))
      .toMatchObject({ok:true,data:{status:'disabled'}});
    expect(await page.evaluate(()=>chrome.runtime.sendMessage({type:'GET_AI_PRICING',model:'private'})))
      .toMatchObject({ok:false});

    const paths = ['agents/2026-12/22.jsonl', 'agents/2026-12/23.jsonl'];
    const files = await Promise.all(paths.map(fixture));
    await page.evaluate(async ({ paths, files }) => {
      const { decodeAIDay, validateAISnapshot, projectAI } = await import('/src/domain/git-ai-records.js');
      const { taskWorkButton } = await import('/src/ui/task-work.js');
      const records = paths.flatMap((path, i) => decodeAIDay(path, files[i]));
      const projected = projectAI(validateAISnapshot(records));
      const operation = projected.work.find(row => row.kind === 'operation');
      operation.mixed = true;
      const shared = projected.work.find(row => row.kind === 'session_usage');
      shared.model = 'provider/Exact-01';
      projected.work.push({ ...shared, agent: 'codex', kind: 'usage', tokens: '20' });
      const button = taskWorkButton({ ...projected, source: 'git', from: Date.parse('2026-12-22'),
        to: Date.parse('2026-12-24') }, projected.tasks[0].url);
      button.id = 'ai-fixture-details';
      document.body.append(button);
    }, { paths, files });
    await page.locator('#ai-fixture-details').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Human turns',{exact:true})).toBeVisible();
    await expect(dialog.locator('.profile-metrics dt').filter({hasText:'Est. API cost'})).toBeVisible();
    await dialog.locator('.model-breakdown > summary').click();
    await expect(dialog.getByText('provider/Exact-01',{exact:true})).toHaveCount(1);
    await expect(dialog.getByText('Multiple models · unallocated',{exact:true})).toBeVisible();
    await expect(dialog.getByText('Unknown model',{exact:true})).toBeVisible();
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('Activity restores AI badges when a running timer redraws calendar cards', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-ai-running-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${root.pathname}`, `--load-extension=${root.pathname}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await expect.poll(() => context.pages().some(page => page.url().endsWith('/src/options/options.html'))).toBe(true);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/times/times.html`);
    const badges = await page.evaluate(async () => {
      const { calendarWork } = await import('/src/ui/task-work.js');
      const host = document.createElement('div');
      host.style.cssText = 'width:1100px;height:650px;position:fixed;inset:20px auto auto 20px;z-index:1000';
      document.body.append(host);
      const day = new Date(2026, 11, 22).getTime(), hour = 3600000;
      const url = 'https://github.com/example/project/issues/1';
      const now = day + 16 * hour;
      const api = globalThis.ClockoliTaskTimeline.createTimeline(host, {
        items: [
          { id: 'previous', url, title: 'Example', startedAt: day + 10 * hour, endedAt: day + 11 * hour },
          { id: 'running', url, title: 'Example', startedAt: day + 12 * hour, isRunning: true },
        ],
        now, domainStart: day - hour, viewMode: 'calendar', weeklyCalendar: true, activityPage: true,
      });
      api.setCalendarDate(day);
      api.setTaskWork(calendarWork({
        source: 'git', from: day, to: day + 86400000, generated: now, tasks: [{ url, human: [] }],
        work: [10, 13].map(hourOfDay => {
          const start = day + hourOfDay * hour, end = start + hour / 2;
          return { kind: 'operation', key: String(start), tasks: [0], duration: String(hour / 2), end, interval: [start, end] };
        }),
      }));
      const root = api.__timeline.shadow;
      const labels = () => [...root.querySelectorAll('.work-entry')].map(badge => badge.textContent);
      const before = labels();
      api.__timeline._updateRunningTaskIncremental(now + 1000);
      await Promise.resolve();
      const after = labels();
      const start = day + 13 * hour, end = start + hour / 2;
      api.setTaskWork(calendarWork({
        source: 'git', from: day, to: day + 86400000, generated: now,
        tasks: Array.from({length:8}, (_,i) => ({url:i===0 ? url : url+(i+1),title:'Concurrent '+i,human:[]})),
        work: Array.from({length:8}, (_,i) => ({
          kind:'operation',key:String(i),agent:i%2 ? 'hermes' : 'codex',tasks:[i],duration:String(end-start),end,interval:[start,end],
        })),
      }));
      const viewport = api.__timeline.calendarViewport;
      if (viewport) viewport.scrollTop = 500;
      return { before, after };
    });
    expect(badges).toEqual({
      before:['Human 1:00 · AI 0:30','Human 4:00 · AI 0:30'],
      after:['Human 1:00 · AI 0:30','Human 4:00 · AI 0:30'],
    });
    const rail = page.locator('.work-rail').filter({has:page.locator('.work-overlap')});
    const segment = rail.getByRole('button',{name:/8 simultaneous AI intervals/});
    const tooltip = rail.getByRole('tooltip');
    await expect(rail.locator('.work-mark')).toHaveCount(1);
    await expect(rail).toHaveCSS('width','6px');
    await expect(page.locator('.work-day').filter({hasText:'AI 4:00'})).toHaveCount(1);
    await segment.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('13:00:00 – 13:30:00');
    await expect(tooltip).toContainText('8 simultaneous AI intervals');
    await expect(tooltip).toContainText('Concurrent 0');
    await expect(tooltip).toContainText('Codex · 30m');
    await expect(tooltip).toContainText('Hermes · 30m');
    await expect(tooltip).toContainText('+2 more');
    await page.mouse.move(8,8);
    await expect(tooltip).toBeHidden();
    await segment.focus();
    await expect(tooltip).toBeVisible();
    await segment.press('Escape');
    await expect(tooltip).toBeHidden();
    await segment.press('Enter');
    const choices = page.getByRole('dialog',{name:'Overlapping AI intervals'}).locator('.work-open');
    await expect(choices).toHaveCount(8);
    await choices.last().click();
    await expect(page.getByRole('dialog').getByRole('heading',{name:'Concurrent 7'})).toBeVisible();
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
