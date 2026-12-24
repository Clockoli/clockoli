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

test('Activity preserves timer badges and shows task-colored AI density with grouped inspection', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-ai-running-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, viewport: { width: 1440, height: 1000 },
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
          { id: 'earlier', url: url + '2', title: 'Another task', startedAt: day + 11 * hour, endedAt: day + 12 * hour },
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
        tasks: [url, url + '2'].map((url, i) => ({ url, title:'Concurrent ' + i, human:[] })),
        work: [4, 3, 2, 1, 0, 0, 0, 0].map((minutes, i) => {
          const from = start - minutes * 60000;
          return { kind:'operation', key:String(i), agent:i%2 ? 'hermes' : 'codex',
            tasks:[i < 5 ? 0 : 1], duration:String(end-from), end, interval:[from,end] };
        }).concat({
          kind:'operation', key:'outside', agent:'hermes', tasks:[1], duration:'1200000',
          end:day + 12*hour + 10*60000, interval:[day + 12*hour - 10*60000, day + 12*hour + 10*60000],
        }),
      }));
      const viewport = api.__timeline.calendarViewport;
      if (viewport) viewport.scrollTop = 500;
      return { before, after };
    });
    expect(badges).toEqual({
      before:['Human 1:00 · AI 0:30','Human 4:00 · AI 0:30'],
      after:['Human 1:00 · AI 0:30','Human 4:00 · AI 0:30'],
    });
    const rail = page.locator('.work-rail').filter({has:page.getByRole('button',{name:/8 execution intervals active/})});
    const segment = rail.getByRole('button',{name:/8 execution intervals active/});
    const tooltip = rail.getByRole('tooltip');
    await expect(rail.locator('.work-mark')).toHaveCount(7);
    await expect(rail).toHaveCSS('width','6px');
    await expect(page.locator('.work-day').filter({hasText:'AI 4:30'})).toHaveCount(1);
    const shades = await rail.locator('.work-mark').evaluateAll(marks => marks.slice(-5).map(mark => ({
      fill: getComputedStyle(mark).backgroundColor, base: mark.style.getPropertyValue('--work-color'),
      left: mark.offsetLeft, width: mark.offsetWidth,
    })));
    expect(new Set(shades.map(s => s.fill)).size).toBe(4);
    expect(new Set(shades.map(s => s.base)).size).toBe(1);
    expect(shades.every(s => s.left === 0 && s.width === 6)).toBe(true);
    const card = page.locator('.calendar-task.running');
    expect(shades[0].base).toBe(await card.evaluate(el => el.style.getPropertyValue('--clockoli-task-color')));
    const spanning = await rail.locator('.work-mark').evaluateAll(marks =>
      marks.slice(0, 2).map(mark => mark.style.getPropertyValue('--work-color')));
    expect(spanning[0]).not.toBe(spanning[1]);
    const prior = page.getByRole('button', {name:/Switch to (dark|light) theme/}).first();
    await prior.click();
    await expect(segment).toHaveCSS('background-color', shades[4].fill);
    await prior.click();
    await segment.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('13:00:00 – 13:30:00');
    await expect(tooltip).toContainText('30m segment · 8 execution intervals active');
    await expect(tooltip.locator('li')).toHaveCount(2);
    await expect(tooltip.locator('li').first()).toContainText('5 execution intervals · Codex, Hermes');
    await expect(tooltip.locator('li').last()).toContainText('3 execution intervals · Codex, Hermes');
    await page.mouse.move(8,8);
    await expect(tooltip).toBeHidden();
    await segment.focus();
    await expect(tooltip).toBeVisible();
    await segment.press('Escape');
    await expect(tooltip).toBeHidden();
    await segment.press('Enter');
    const intervals = page.getByRole('dialog',{name:'Overlapping AI intervals'});
    await expect(intervals.getByRole('heading',{name:'Concurrent 0',exact:true})).toHaveCount(1);
    await expect(intervals.getByRole('heading',{name:'Concurrent 1',exact:true})).toHaveCount(1);
    await expect(intervals.locator('.work-interval-group').first().getByRole('button')).toHaveCount(5);
    await expect(intervals.locator('.work-interval-group').last().getByRole('button')).toHaveCount(3);
    const choices = intervals.locator('.work-open');
    await expect(choices).toHaveCount(8);
    await expect(choices.first()).toHaveAccessibleName(/34m full interval/);
    await expect(choices.first()).toContainText('12:56:00 – 13:30:00');
    await expect(choices.first()).not.toContainText('Concurrent 0');
    await choices.last().click();
    await expect(page.getByRole('dialog').getByRole('heading',{name:'Concurrent 1'})).toBeVisible();
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
