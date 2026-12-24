import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeAIDay, validateAISnapshot, projectAI, partitionAI } from '../src/domain/git-ai-records.js';
import { inRange, summarize, filterWork } from '../src/ui/task-work.js';

const paths = ['agents/2026-12/22.jsonl', 'agents/2026-12/23.jsonl'];
const files = Object.fromEntries(paths.map(path => [path, readFileSync(new URL('./fixtures/git-ai/' + path, import.meta.url), 'utf8')]));
const records = () => paths.flatMap(path => decodeAIDay(path, files[path]));
test('Git AI combines intervals across dates and retains a shared native session counter once', () => {
  const rows = projectAI(validateAISnapshot(records())).work;
  assert.equal(summarize(rows).duration, 45_000n);
  assert.equal(summarize(rows).elapsed, 35_000);
  assert.equal(summarize(rows).tokens, 100n);
  const midnight = Date.parse('2026-12-23');
  const before = summarize(inRange(rows, midnight - 86_400_000, midnight));
  assert.equal(before.duration, null);
  assert.ok(before.elapsed > 0);
  assert.equal(before.tokens, null);
  assert.equal(summarize(inRange(rows, midnight, midnight + 86_400_000)).tokens, 100n);
});

test('schema and snapshot validation reject unsupported files, duplicates and missing dependencies', () => {
  assert.throws(() => decodeAIDay(paths[0], files[paths[0]].replace('"schema_version":1', '"schema_version":2')), /version/);
  assert.throws(() => validateAISnapshot([...records(), records()[0]]), /Duplicate/);
  assert.throws(() => validateAISnapshot(records().slice(0, 1)), /Unknown request/);
  assert.equal(partitionAI(Date.parse('2026-12-23T01:00:00Z'), 'America/New_York'), '2026-12-22');
});

test('agent and exact model are distinct and mixed execution cannot become model time', () => {
  const source = records();
  const measured = source.flatMap(r => r.measurements);
  measured.find(m => m.kind === 'operation').model = 'mixed';
  measured.find(m => m.kind === 'session_usage').model = 'vendor/Model-01';
  const rows = projectAI(validateAISnapshot(source)).work;
  const selected = filterWork(rows, 'hermes', 'vendor/Model-01');
  assert.equal(summarize(selected).tokens, 100n);
  assert.equal(summarize(selected).duration, null);
  assert.equal(filterWork(rows, 'codex', 'vendor/Model-01').length, 0);
  assert.ok(filterWork(rows, 'hermes', '').some(row => row.mixed));
});
