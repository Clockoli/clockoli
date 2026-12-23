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
    await expect(dialog.locator('dt').filter({hasText:'Est. API cost'})).toBeVisible();
    await dialog.locator('summary').click();
    await expect(dialog.getByText('provider/Exact-01',{exact:true})).toHaveCount(1);
    await expect(dialog.getByText('Multiple models · unallocated',{exact:true})).toBeVisible();
    await expect(dialog.getByText('Unknown model',{exact:true})).toBeVisible();
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
