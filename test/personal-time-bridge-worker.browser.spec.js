import { test, expect, chromium } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const extension = new URL('../', import.meta.url).pathname;

test('real worker arms the bridge alarm without a connection or repository access', async () => {
  const scratch = join(tmpdir(), 'clockoli-browser-tests');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-worker-bridge-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const errors = [];
    const warnings = [];
    worker.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
      if (message.type() === 'warning') warnings.push(message.text());
    });
    worker.on('pageerror', error => errors.push(error.message));
    await expect.poll(() => worker.evaluate(async () => {
      const alarm = await chrome.alarms.get('personal-time-bridge');
      return alarm?.periodInMinutes;
    })).toBe(1);
    const scheduled = await worker.evaluate(async () => {
      const bridge = await chrome.alarms.get('personal-time-bridge');
      await chrome.alarms.create('sync-pending', { when: Date.now() + 500 });
      return bridge.scheduledTime;
    });
    await expect.poll(() => worker.evaluate(async () => Boolean(await chrome.alarms.get('sync-pending')))).toBe(false);
    expect(await worker.evaluate(async () => (await chrome.alarms.get('personal-time-bridge')).scheduledTime)).toBe(scheduled);

    await worker.evaluate(async () => {
      await chrome.alarms.clear('personal-time-bridge');
      const original = chrome.alarms.get;
      chrome.alarms.get = function (name, ...args) {
        if (name !== 'personal-time-bridge') return original.call(this, name, ...args);
        chrome.alarms.get = original;
        return Promise.reject(new Error('fixture private error detail'));
      };
      await chrome.alarms.create('sync-pending', { when: Date.now() + 500 });
    });
    await expect.poll(() => warnings).toContain('Clockoli personal-time-bridge alarm registration failed (get)');
    expect(warnings.join('\n')).not.toContain('fixture private error detail');
    await worker.evaluate(() => chrome.alarms.create('sync-pending', { when: Date.now() + 500 }));
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.alarms.get('personal-time-bridge'))?.periodInMinutes), { timeout: 5000 }).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('fresh worker restores bridge polling and keeps a persisted active timer', async () => {
  const scratch = join(tmpdir(), 'clockoli-browser-tests');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'clockoli-worker-bridge-restart-'));
  const fixture = await mkdtemp(join(scratch, 'clockoli-worker-bridge-extension-'));
  let context;
  const errors = [];
  const githubRequests = [];
  const watchContext = browser => {
    browser.on('request', request => {
      if (['github.com', 'api.github.com'].includes(new URL(request.url()).hostname)) githubRequests.push(new URL(request.url()).hostname);
    });
    const watchWorker = worker => {
      worker.on('console', message => { if (message.type() === 'error') errors.push(`worker: ${message.text()}`); });
      worker.on('pageerror', error => errors.push(`worker: ${error.message}`));
    };
    browser.on('serviceworker', watchWorker);
    browser.serviceWorkers().forEach(watchWorker);
  };
  try {
    // ServiceWorkerGlobalScope disallows dynamic import(). A test-only entrypoint
    // statically imports the unmodified production worker and its real IDB store.
    await cp(join(extension, 'src'), join(fixture, 'src'), { recursive: true });
    const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    manifest.background.service_worker = 'bridge-test-worker.js';
    await writeFile(join(fixture, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(join(fixture, 'bridge-test-worker.js'), `
import './src/background/service-worker.js';
import { getPersonalTimeBridgeHandle } from './src/storage/personal-time-bridge-store.js';
globalThis.__readBridgeFixture = async () => {
  const handle = await getPersonalTimeBridgeHandle();
  if (!handle) return { kind: null, name: null, permission: null, fileSize: null, contents: null };
  const permission = await handle.queryPermission({ mode: 'readwrite' });
  const file = await (await handle.getFileHandle('restart-fixture.txt')).getFile();
  return { kind: handle.kind, name: handle.name, permission, fileSize: file.size,
    contents: await file.slice(0, 128).text() };
};
`);
    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${fixture}`, `--load-extension=${fixture}`] });
    watchContext(context);
    const initialWorker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const workerUrl = initialWorker.url();
    const page = await context.newPage();
    page.on('console', message => { if (message.type() === 'error') errors.push(`page: ${message.text()}`); });
    page.on('pageerror', error => errors.push(`page: ${error.message}`));
    await page.goto(`chrome-extension://${new URL(workerUrl).host}/src/options/options.html`);
    await expect(page.locator('#personal-time-bridge')).toBeVisible();
    await page.evaluate(async () => {
      const store = await import(chrome.runtime.getURL('src/storage/personal-time-bridge-store.js'));
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('bridge', { create: true });
      const file = await folder.getFileHandle('restart-fixture.txt', { create: true });
      const writer = await file.createWritable();
      await writer.write('bridge-restart-fixture');
      await writer.close();
      await store.setPersonalTimeBridgeHandle(folder);
    });
    const timer = await page.evaluate(async () => {
      const { ChromeStore, IndexedDbBackend } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      const { buildActiveTimer } = await import(chrome.runtime.getURL('src/domain/records.js'));
      const backend = new IndexedDbBackend();
      const startedAt = new Date().toISOString();
      const record = buildActiveTimer({ user: 'alice', id: '01K2ABCDEF0123456789ABCDE0',
        actor: { kind: 'human', id: 'github:42', name: 'alice' },
        producer: { kind: 'browser_extension', name: 'clockoli-chrome', version: '1' },
        taskUrl: 'https://example.com/task', taskTitle: 'Fixture task', startedAt,
        entryDate: startedAt.slice(0, 10), timezone: 'UTC' });
      await backend.setMany({ activeTimer: { destinationId: 'github:12', record } });
      return (await new ChromeStore(backend).getTrackingSnapshot()).activeTimer;
    });
    expect(timer.record.id).toBe('01K2ABCDEF0123456789ABCDE0');
    await initialWorker.evaluate(() => chrome.alarms.clear('personal-time-bridge'));
    await context.close();
    context = undefined;

    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${fixture}`, `--load-extension=${fixture}`] });
    watchContext(context);
    const freshWorker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    expect(freshWorker.url()).toBe(workerUrl);
    await expect.poll(() => freshWorker.evaluate(async () =>
      (await chrome.alarms.get('personal-time-bridge'))?.periodInMinutes)).toBe(1);
    const recovered = await freshWorker.evaluate(() => globalThis.__readBridgeFixture());
    expect(recovered).toEqual({ kind: 'directory', name: 'bridge', permission: 'granted',
      fileSize: 22, contents: 'bridge-restart-fixture' });
    // Exercise the production alarm listener with an isolated OPFS request.
    // No authenticated destination exists, so it must publish only a retryable
    // state and must not attempt a GitHub read or a completion marker.
    const nonce = 'a'.repeat(32);
    const requestText = `${JSON.stringify({ version: 1, nonce })}\n`;
    const freshPage = await context.newPage();
    freshPage.on('pageerror', error => errors.push(`page: ${error.message}`));
    await freshPage.goto(`chrome-extension://${new URL(workerUrl).host}/src/options/options.html`);
    await freshPage.evaluate(async text => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('bridge');
      const writer = await (await folder.getFileHandle('request.json', { create: true })).createWritable();
      await writer.write(text);
      await writer.close();
    }, requestText);
    await freshWorker.evaluate(() => chrome.alarms.create('personal-time-bridge', { when: Date.now() + 1000 }));
    await expect.poll(async () => freshPage.evaluate(async name => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('bridge');
      try { return JSON.parse(await (await folder.getFileHandle(name)).getFile().then(file => file.text())); }
      catch (error) { if (error?.name === 'NotFoundError') return null; throw error; }
    }, `${nonce}.retryable.json`), { timeout: 15000 }).toEqual({ version: 1, nonce,
      status: 'retryable', reason: 'state_unavailable' });
    const outcome = await freshPage.evaluate(async nonce => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('bridge');
      let complete = false;
      try { await folder.getFileHandle(`${nonce}.complete.json`); complete = true; }
      catch (error) { if (error?.name !== 'NotFoundError') throw error; }
      return { complete, request: await (await folder.getFileHandle('request.json')).getFile().then(file => file.text()) };
    }, nonce);
    expect(outcome).toEqual({ complete: false, request: requestText });
    const activeAfter = await freshPage.evaluate(async () => {
      const { ChromeStore } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      return (await new ChromeStore().getTrackingSnapshot()).activeTimer;
    });
    expect(activeAfter).toEqual(timer);
    expect(githubRequests).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context?.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
