import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Settings must describe the actual read-only bridge eligibility.
test('bridge guidance permits a running timer and defers pending writes', async () => {
  const html = await readFile(new URL('../src/options/options.html', import.meta.url), 'utf8');
  const guidance = html.match(/<p class="help">Select Clockoli CLI's local[\s\S]*?<\/p>/)?.[0] ?? '';
  assert.match(guidance, /while a timer is running/i);
  assert.match(guidance, /pending writes/i);
  assert.doesNotMatch(guidance, /no running timer/i);
});
