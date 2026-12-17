import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);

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

test('organization repository Check exposes a safe diagnostic when GitHub denies metadata', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-repository-check-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${root.pathname}`, `--load-extension=${root.pathname}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const errors = [];
    worker.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    // Discovery succeeds; the subsequent metadata request is denied. No live
    // GitHub credentials or network calls are needed for this regression.
    await worker.evaluate(() => {
      const owner = { id: 100, login: 'diagnostic-test-org', type: 'Organization' };
      const repo = { id: 200, name: 'clockoli-data', full_name: 'diagnostic-test-org/clockoli-data',
        owner, private: true, visibility: 'private', default_branch: 'main', permissions: { push: true, admin: true } };
      globalThis.fetch = async (url, options = {}) => {
        if ((options.method || 'GET') !== 'GET') throw new Error('Unexpected write during repository check');
        const path = new URL(url).pathname;
        const routes = {
          '/user': [200, { id: 300, login: 'test-user' }],
          '/user/installations': [200, { installations: [{ id: 400, account: owner, permissions: { contents: 'write' } }] }],
          '/user/installations/400/repositories': [200, { repositories: [repo] }],
          '/repos/diagnostic-test-org/clockoli-data': [403, { message: 'Resource not accessible by integration; private details' }],
        };
        const [status, body] = routes[path] || [404, {}];
        return new Response(JSON.stringify(body), { status });
      };
    });
    await page.goto(`${origin}/src/options/options.html`);
    await expect(page.locator('#authorize')).toBeVisible();
    await page.evaluate(async () => {
      const { ChromeStore } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      const store = new ChromeStore();
      await store.ensureDataVersion(5);
      await store.backend.setMany({
        auth: { mode: 'github_app', githubUserId: 300, githubLogin: 'test-user',
          accessToken: 'fixture-only', accessTokenExpiresAt: Date.now() + 3600000, generation: 1 },
        authGeneration: 1,
      });
    });
    await page.reload();
    await page.locator('#choose-join-team').click();
    await page.locator('#repository-target').fill('diagnostic-test-org/clockoli-data');
    await page.locator('#check-repository-target').click();
    await expect(page.locator('#repository-target-status')).toContainText('GitHub denied access');
    await expect(page.locator('#connect-checked-repository')).toBeHidden();
    await expect(page.locator('#copy-repository-check-diagnostics')).toBeVisible();
    // Force clipboard denial to exercise the usable fallback and inspect the text.
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: async () => { throw new Error('Clipboard denied'); },
      });
    });
    await page.locator('#copy-repository-check-diagnostics').click();
    const diagnostic = page.locator('#repository-check-diagnostics-text');
    await expect(diagnostic).toBeVisible();
    const copied = await diagnostic.inputValue();
    expect(copied).toContain('Failed step: repository_metadata');
    expect(copied).toContain('HTTP status: 403');
    expect(copied).toContain('Error code: permission');
    expect(copied).not.toMatch(/diagnostic-test-org|clockoli-data|test-user|fixture-only|private details/);
    // A later check must not expose a previous repository's diagnostics.
    await page.locator('#repository-target').fill('other-org/other-repo');
    await expect(page.locator('#copy-repository-check-diagnostics')).toBeHidden();
    await expect(diagnostic).toHaveValue('');
    expect(errors).toEqual([]);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
