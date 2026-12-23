import { decodeAIDay, validAIPath, validateAISnapshot } from '../domain/git-ai-records.js';

const sha = /^[a-f0-9]{40}$/i;
const maxBlob = 16 * 1024 * 1024;
const maxSnapshot = 128 * 1024 * 1024;
const temporary = error => ['network_error', 'network_timeout', 'rate_limit'].includes(error?.code)
  || error?.name === 'TimeoutError' || [408, 429, 500, 502, 503, 504].includes(error?.status);

export class GitAIReader {
  constructor(cache) {
    this.cache = cache;
    this.pending = new Map();
    this.generation = 0;
  }

  async clear() {
    this.generation++;
    await Promise.allSettled(this.pending.values());
    await this.cache.replaceAllEntries([]);
  }

  load(github, key, authority = key) {
    const pendingKey = JSON.stringify([key, authority, this.generation]);
    if (!this.pending.has(pendingKey)) {
      this.pending.set(pendingKey, this.read(github, key, authority, this.generation).finally(() => this.pending.delete(pendingKey)));
    }
    return this.pending.get(pendingKey);
  }

  async read(github, key, authority, generation) {
    const scope = 'git-ai-v1:' + key;
    const previous = (await this.cache.getMany([scope]))[scope];
    const cached = previous?.authority === authority ? previous : null;
    const signal = AbortSignal.timeout(45000);
    let snapshot;
    try {
      snapshot = await github.listTextFilesSnapshot('agents/', { etag: cached?.etag, signal, includeMode: true });
    } catch (error) {
      if (cached && temporary(error)) return this.result(cached, true);
      throw error;
    }
    if (snapshot.notModified && cached) return this.result(cached, false);
    try {
      await github.assertPrivateRepositoryIdentity({ signal });
    } catch (error) {
      if (cached && temporary(error)) return this.result(cached, true);
      throw error;
    }
    if (!Array.isArray(snapshot.files) || !sha.test(snapshot.headSha) || snapshot.files.length > 2400) {
      throw new Error('Invalid AI repository snapshot');
    }
    let bytes = 0;
    const files = Object.create(null);
    for (const f of snapshot.files) {
      if (!validAIPath(f.path) || !sha.test(f.sha) || f.mode !== '100644'
          || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > maxBlob || files[f.path]) {
        throw new Error('Invalid AI repository file');
      }
      bytes += f.size;
      files[f.path] = { sha: f.sha, size: f.size };
    }
    if (bytes > maxSnapshot) throw new Error('AI repository snapshot exceeds read limit');

    const entries = Object.entries(files), fetches = [];
    for (const [path, file] of entries) {
      const prior = cached?.files[path];
      if (prior?.sha === file.sha && prior.size === file.size) file.records = prior.records;
      else fetches.push([path, file]);
    }
    // The v1 manifest has no operation bounds or reverse dependency index.
    // A cold load must inspect every blob for cross-day operations and shared
    // counters. Subsequent reads fetch only changed immutable blobs.
    let cursor = 0, failure;
    await Promise.all(Array.from({ length: Math.min(fetches.length, 4) }, async () => {
      while (cursor < fetches.length && !failure) {
        const [path, file] = fetches[cursor++];
        try {
          const result = await github.getBlobText(path, file.sha, { signal });
          if (new TextEncoder().encode(result.text).byteLength !== file.size) throw new Error('AI Git blob size mismatch');
          file.records = decodeAIDay(path, result.text);
        } catch (error) { failure ??= error; }
      }
    }));
    if (failure) {
      if (cached && temporary(failure)) return this.result(cached, true);
      throw failure;
    }
    const next = { authority, head: snapshot.headSha, etag: snapshot.etag, files };
    const result = this.result(next, false);
    if (this.generation === generation && (!cached || cached.head !== next.head || cached.etag !== next.etag)) {
      await this.cache.setMany({ [scope]: next });
    }
    return result;
  }

  result(snapshot, stale) {
    return {
      records: validateAISnapshot(Object.values(snapshot.files).flatMap(file => file.records)),
      revision: snapshot.head, stale,
    };
  }
}
