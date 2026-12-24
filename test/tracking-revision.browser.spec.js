import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);

test('IndexedDB tracking revisions survive page recreation and concurrent accepted/drained writes', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'clockoli-tracking-revision-'));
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
    await page.goto(`${origin}/src/options/options.html`);
    const initial = await page.evaluate(async () => {
      const { ChromeStore, IndexedDbBackend } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      const backend = new IndexedDbBackend(indexedDB, 'clockoli-revision-isolated-test');
      await backend.setMany({
        dataVersion: 5, activeTimer: null,
        destinationRegistry: { version: 1, defaultDestinationId: 'github:1', destinations: {
          'github:1': { id: 'github:1' }, 'github:2': { id: 'github:2' },
        } },
        destinationStates: { version: 1, entries: { 'github:1': { pendingWrites: [] }, 'github:2': { pendingWrites: [] } } },
      });
      return new ChromeStore(backend).getTrackingSnapshot();
    });
    expect(initial.trackingRevision).toBe(0);
    const secondPage = await context.newPage();
    secondPage.on('pageerror', error => errors.push(error.message));
    await secondPage.goto(`${origin}/src/options/options.html`);
    await Promise.all([page, secondPage].map((entry, index) => entry.evaluate(async id => {
      const { ChromeStore, IndexedDbBackend } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      const store = new ChromeStore(new IndexedDbBackend(indexedDB, 'clockoli-revision-isolated-test'));
      await store.destinationStore(id).patchState({ pendingWrites: [{ id: `op-${id}` }] });
    }, `github:${index + 1}`)));
    await Promise.all([page, secondPage].map((entry, index) => entry.evaluate(async id => {
      const { ChromeStore, IndexedDbBackend } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      const store = new ChromeStore(new IndexedDbBackend(indexedDB, 'clockoli-revision-isolated-test'));
      await store.destinationStore(id).patchState({ pendingWrites: [] });
    }, `github:${index + 1}`)));
    await page.reload();
    const after = await page.evaluate(async () => {
      const { ChromeStore, IndexedDbBackend } = await import(chrome.runtime.getURL('src/storage/chrome-store.js'));
      return new ChromeStore(new IndexedDbBackend(indexedDB, 'clockoli-revision-isolated-test')).getTrackingSnapshot();
    });
    expect(after.trackingRevision).toBe(4);
    expect(after.destinationStates.entries['github:1'].pendingWrites).toEqual([]);
    expect(after.destinationStates.entries['github:2'].pendingWrites).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
