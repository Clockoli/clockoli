import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);

for (const viewMode of ['timeline', 'calendar']) {
  test(`${viewMode} visibly distinguishes non-billable blocks`, async ({ page }) => {
    await page.setContent('<div id="timeline" style="width:1000px"></div>');
    await page.addScriptTag({ path: new URL('../src/content/task-timeline-component.js', import.meta.url).pathname });
    await page.evaluate(mode => {
      const start = new Date(2026, 11, 21).getTime();
      const hour = 3600000;
      ClockoliTaskTimeline.createTimeline(document.querySelector('#timeline'), {
        viewMode: mode, view: { start, end: start + 24 * hour }, now: start + 20 * hour,
        items: [false, false, true, undefined].map((billable, i) => ({
          id: `record-${i}`, title: ['Vacation', 'Work', 'Paid', 'Default'][i], billable,
          startedAt: start + [1, 6, 8, 10][i] * hour, endedAt: start + [5, 7, 9, 11][i] * hour,
        })),
      });
    }, viewMode);
    const block = i => page.locator(`.${viewMode === 'calendar' ? 'calendar-task' : 'task'}[data-task-key="record-${i}"]`);
    for (const i of [0, 1]) {
      await expect(block(i)).toHaveAttribute('aria-label', /Non-billable/);
      const stripes = block(i).locator('.clockoli-unbilled-stripes');
      await expect(stripes).toHaveCSS('background-image', /repeating-linear-gradient/);
      await expect(stripes).toHaveCSS('mask-image', /linear-gradient\(.*rgba\(0, 0, 0, 0\) 30%.*rgb\(0, 0, 0\)/);
      await expect(block(i)).toHaveCSS('opacity', '1');
      const badge = block(i).locator('.clockoli-unbilled-badge');
      await expect(badge).toBeVisible();
      await expect(badge).toHaveAttribute('title', 'Non-billable');
      await expect(badge.getByText(viewMode === 'timeline' && i === 1 ? 'NB' : 'Non-billable', { exact: true })).toBeVisible();
      expect(await badge.evaluate(el => {
        const r = el.getBoundingClientRect(), block = el.parentElement.getBoundingClientRect();
        return r.left >= block.left && r.right <= block.right && r.top >= block.top && r.bottom <= block.bottom;
      })).toBe(true);
    }
    for (const i of [2, 3]) {
      await expect(block(i)).not.toHaveAttribute('aria-label', /Non-billable/);
      await expect(block(i)).toHaveCSS('background-image', 'none');
      await expect(block(i).locator('.clockoli-unbilled-stripes')).toHaveCount(0);
      await expect(block(i).locator('.clockoli-unbilled-badge')).toHaveCount(0);
    }
  });
}

test('a clean Chromium profile opens the extension Settings and Activity pages', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-public-smoke-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${root.pathname}`, `--load-extension=${root.pathname}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const errors = [];
    worker.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    worker.on('close', () => errors.push('Service worker closed during smoke test'));
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    await page.goto(`${origin}/src/options/options.html`);
    await expect(page.locator('#authorize')).toBeVisible();
    await page.goto(`${origin}/src/times/times.html`);
    await expect(page.locator('body')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
