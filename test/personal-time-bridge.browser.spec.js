import { test, expect, chromium } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const extension = new URL('../', import.meta.url).pathname;

test('unsupported Settings context disables bridge selection without hiding onboarding card', async () => {
  const scratch = join(homedir(), '.hermes/cache/scratch');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-bridge-unsupported-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    await page.addInitScript(() => { window.showDirectoryPicker = undefined; });
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/options/options.html`);
    await expect(page.locator('#authorize')).toBeVisible();
    await expect(page.locator('#personal-time-bridge')).toBeVisible();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Unavailable');
    await expect(page.locator('#personal-time-bridge-select')).toBeDisabled();
    await expect(page.locator('#personal-time-bridge-feedback')).toContainText('unavailable');
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('bridge folder opt-in, denial, durable clone, restore and disconnect without message disclosure', async () => {
  const scratch = join(homedir(), '.hermes/cache/scratch');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-bridge-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    worker.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.addInitScript(() => {
      window.__bridgeRequests = [];
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (request, ...args) => {
        window.__bridgeRequests.push(request);
        return send(request, ...args);
      };
      window.__bridgePermission = 'denied';
      window.__bridgeSelection = 'wrong-private-name';
      window.showDirectoryPicker = async options => {
        window.__bridgePickerOptions = options;
        if (window.__bridgeSelection === 'cancel') throw new DOMException('cancelled', 'AbortError');
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle(window.__bridgeSelection, { create: true });
      };
      FileSystemHandle.prototype.queryPermission = async function () { return window.__bridgePermission; };
      FileSystemHandle.prototype.requestPermission = async function (options) {
        window.__bridgeRequestOptions = options;
        window.__bridgeRequestCount = (window.__bridgeRequestCount || 0) + 1;
        return window.__bridgePermission;
      };
    });
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/options/options.html`);
    await expect(page.locator('#personal-time-bridge')).toBeVisible();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Not connected');
    await page.locator('#personal-time-bridge-select').click();
    await expect(page.locator('#personal-time-bridge-feedback')).toContainText('Select the bridge folder');
    expect(await page.locator('body').innerText()).not.toContain('wrong-private-name');
    await page.evaluate(() => { window.__bridgeSelection = 'bridge'; });
    await page.locator('#personal-time-bridge-select').click();
    await expect(page.locator('#personal-time-bridge-feedback')).toContainText('Read and write access was not granted');
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Not connected');
    await page.evaluate(() => { window.__bridgePermission = 'granted'; });
    await page.locator('#personal-time-bridge-select').click();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Connected');
    expect(await page.evaluate(() => [window.__bridgePickerOptions, window.__bridgeRequestOptions])).toEqual([{ mode: 'readwrite' }, { mode: 'readwrite' }]);
    expect(await page.evaluate(() => window.__bridgeRequests.some(r => JSON.stringify(r).includes('bridge')))).toBe(false);
    await page.evaluate(() => { window.__bridgePermission = 'prompt'; });
    await page.reload();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Access needed');
    await expect(page.locator('#personal-time-bridge-restore')).toBeVisible();
    await page.evaluate(() => { window.__bridgePermission = 'granted'; });
    await page.locator('#personal-time-bridge-restore').click();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Connected');
    expect(await page.evaluate(() => window.__bridgeRequestCount)).toBe(1);
    await page.reload();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Access needed');
    await page.locator('#personal-time-bridge-disconnect').click();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Not connected');
    await page.reload();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Not connected');
    await page.evaluate(() => { window.__bridgeSelection = 'cancel'; });
    await page.locator('#personal-time-bridge-select').click();
    await expect(page.locator('#personal-time-bridge-status')).toHaveText('Not connected');
    await expect(page.locator('#personal-time-bridge-feedback')).toBeEmpty();
    expect(await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const wrong = await root.getDirectoryHandle('wrong-private-name');
      const store = await import('../storage/personal-time-bridge-store.js');
      try { await store.setPersonalTimeBridgeHandle(wrong); return false; } catch { return true; }
    })).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
