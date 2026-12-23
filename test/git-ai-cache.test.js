import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GitAIReader } from '../src/services/git-ai.js';

const paths = ['agents/2026-12/22.jsonl', 'agents/2026-12/23.jsonl'];
const texts = paths.map(path => readFileSync(new URL('./fixtures/git-ai/' + path, import.meta.url), 'utf8'));

test('Git refresh reuses immutable files, handles corrections and removals, and isolates authorization scopes', async () => {
  let state = {}, networkCalls = 0, blobs = 0, listingError, version = 1;
  const cache = {
    getMany: async () => structuredClone(state), setMany: async values => Object.assign(state, structuredClone(values)),
    replaceAllEntries: async () => { state = {}; },
  };
  const corrected = texts[0].replace('"value":"100"', '"value":"101"');
  const github = {
    async assertPrivateRepositoryIdentity() {},
    async listTextFilesSnapshot(prefix, { etag, includeMode }) {
      networkCalls++;
      assert.equal(prefix, 'agents/');
      assert.equal(includeMode, true);
      if (listingError) throw listingError;
      if (etag === String(version)) return { notModified: true };
      const files = version === 3 ? [] : paths.map((path, i) => ({
        path, sha: String(i === 0 && version === 2 ? 4 : i + 1).repeat(40), mode: '100644',
        size: Buffer.byteLength(i === 0 && version === 2 ? corrected : texts[i]),
      }));
      return { headSha: String(version).repeat(40), etag: String(version), files };
    },
    async getBlobText(path, sha) {
      blobs++;
      return { text: sha.startsWith('4') ? corrected : texts[paths.indexOf(path)] };
    },
  };
  const load = (key = 'repo:branch-7', generation = 'authorized-1') => new GitAIReader(cache).load(github, key, generation);
  assert.equal((await load()).records.length, 2);
  assert.equal(blobs, 2);
  assert.equal((await load()).records.length, 2);
  assert.equal(blobs, 2);
  version++;
  const updated = await load();
  assert.equal(blobs, 3);
  assert.equal(updated.records[0].measurements.find(m => m.kind === 'session_usage').metrics.tokens, '101');
  listingError = Object.assign(new Error('Offline'), { code: 'network_error' });
  assert.equal((await load()).stale, true);
  await assert.rejects(load('repo:branch-8'), /Offline/);
  await assert.rejects(load('repo:branch-7', 'authorized-2'), /Offline/);
  listingError = Object.assign(new Error('Forbidden'), { status: 403 });
  await assert.rejects(load(), /Forbidden/);
  listingError = null;
  version++;
  assert.deepEqual((await load()).records, []);
  assert.equal(blobs, 3);
  assert.equal(networkCalls, 8);
});
