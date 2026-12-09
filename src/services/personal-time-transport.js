import { activeRecordPath, parseActiveRecord, parseMonthlyRecords, parseMonthlyRecordsPath } from '../domain/work-records.js';
import { parseTaskIndex, serializeTaskIndex, TASK_INDEX_PATH } from '../domain/task-index.js';
import { validatePathSegment } from '../domain/values.js';

const NONCE = /^[0-9a-f]{32}$/;
const SHA = /^[0-9a-f]{40}$/i;
const BRANCH = /^clockoli\/users\/[1-9]\d*$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 50000;
const MAX_LINE = 1024 * 1024;
const MAX_FILES = 2000;
const MAX_MANIFEST = 256 * 1024;
const encoder = new TextEncoder();

function valid(condition) { if (!condition) throw new Error('invalid'); }
function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function absent(root, name) {
  for (const method of ['getDirectoryHandle', 'getFileHandle']) {
    try { await root[method](name); return false; }
    catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  }
  return true;
}
async function put(root, path, text) {
  const parts = path.split('/');
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const file = await dir.getFileHandle(parts.at(-1), { create: true });
  const writable = await file.createWritable();
  try { await writable.write(text); await writable.close(); }
  catch (error) { try { await writable.abort?.(); } catch { /* Preserve the first failure. */ } throw error; }
}
function prepare(snapshot, scope, request) {
  valid(exact(request, ['version', 'nonce']) && request.version === 1 && NONCE.test(request.nonce));
  valid(exact(scope, ['repoId', 'branch', 'storageLogin'])
    && Number.isSafeInteger(scope.repoId) && scope.repoId > 0
    && BRANCH.test(scope.branch) && validatePathSegment(scope.storageLogin, 'login') === scope.storageLogin);
  valid(exact(snapshot, ['headSha', 'records', 'active', 'taskIndex']) && SHA.test(snapshot.headSha)
    && Array.isArray(snapshot.records)
    && snapshot.records.length + (snapshot.active === null ? 0 : 1) <= MAX_RECORDS);
  const login = scope.storageLogin;
  const indexText = serializeTaskIndex(snapshot.taskIndex);
  const index = parseTaskIndex(indexText, { user: login });
  valid(encoder.encode(indexText).length <= MAX_BYTES);
  const groups = new Map(), identities = new Map(), recordIds = new Set(), summaries = new Map();
  const indexedIds = new Map();
  for (const [url, summary] of Object.entries(index.tasks)) {
    for (const id of summary.recordIds) indexedIds.set(id, url);
  }
  for (const record of snapshot.records) {
    valid(record && typeof record === 'object' && !Array.isArray(record)
      && typeof record.activity?.local_date === 'string');
    const path = `times/${record.activity.local_date.slice(0, 7)}/${login}.jsonl`;
    parseMonthlyRecordsPath(path);
    const line = JSON.stringify(record);
    valid(typeof line === 'string' && encoder.encode(line).length <= MAX_LINE);
    const parsed = parseMonthlyRecords(`${line}\n`, { path, user: login })[0];
    valid(!recordIds.has(parsed.id));
    recordIds.add(parsed.id);
    valid(indexedIds.get(parsed.id) === parsed.taskUrl);
    const group = summaries.get(parsed.taskUrl) ?? { count: 0, seconds: 0, records: new Map() };
    group.count++;
    group.seconds += parsed.durationSeconds;
    valid(Number.isSafeInteger(group.seconds));
    group.records.set(parsed.id, record);
    summaries.set(parsed.taskUrl, group);
    if (!groups.has(path)) groups.set(path, []);
    groups.get(path).push(line);
    const actor = record.actor;
    identities.set(JSON.stringify([actor.kind, actor.id, actor.name]),
      { kind: actor.kind, id: actor.id, name: actor.name });
  }
  valid(Object.values(index.tasks).reduce((count, summary) => count + summary.sessionCount, 0) === recordIds.size);
  for (const [url, summary] of Object.entries(index.tasks)) {
    const group = summaries.get(url);
    valid(group && group.count === summary.sessionCount && group.seconds === summary.totalSeconds);
    if (summary.titleSourceId) {
      const source = group.records.get(summary.titleSourceId);
      valid(source && source.work_item.title === summary.title
        && (!summary.titleStartedAt || source.activity.started_at === summary.titleStartedAt));
    }
  }
  const files = new Map([[TASK_INDEX_PATH, indexText]]);
  for (const [path, lines] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const text = `${lines.join('\n')}\n`;
    valid(encoder.encode(text).length <= MAX_BYTES);
    files.set(path, text);
  }
  if (snapshot.active !== null) {
    const path = activeRecordPath(login);
    const text = `${JSON.stringify(snapshot.active, null, 2)}\n`;
    const parsed = parseActiveRecord(text, { path, user: login });
    valid(!recordIds.has(parsed.id) && encoder.encode(text).length <= MAX_LINE + 1);
    files.set(path, text);
    const actor = snapshot.active.actor;
    identities.set(JSON.stringify([actor.kind, actor.id, actor.name]),
      { kind: actor.kind, id: actor.id, name: actor.name });
  }
  valid(files.size <= MAX_FILES);
  valid([...files].filter(([path]) => path !== TASK_INDEX_PATH).reduce((sum, [, text]) => sum + encoder.encode(text).length, 0) <= MAX_BYTES);
  return { files, actors: [...identities.values()].sort((a, b) =>
    JSON.stringify([a.kind, a.id, a.name]).localeCompare(JSON.stringify([b.kind, b.id, b.name]))) };
}

/** Pure FSA writer. Caller supplies a privileged validated snapshot and selected root; no GitHub, storage, or messaging access. */
export async function writePersonalTimeTransport({ root, request, snapshot, scope } = {}) {
  try {
    const { files, actors } = prepare(snapshot, scope, request);
    valid(root && typeof root.getDirectoryHandle === 'function' && typeof root.getFileHandle === 'function');
    if (root.queryPermission) valid(await root.queryPermission({ mode: 'readwrite' }) === 'granted');
    const name = request.nonce;
    valid(await absent(root, name) && await absent(root, `${name}.manifest.json`)
      && await absent(root, `${name}.complete.json`));
    const hashes = {};
    for (const [path, text] of files) hashes[path] = await digest(text);
    const manifest = `${JSON.stringify({ version: 1, nonce: name,
      repository: { id: scope.repoId, branch: scope.branch, headSha: snapshot.headSha, storageLogin: scope.storageLogin },
      actors, files: hashes })}\n`;
    valid(encoder.encode(manifest).length <= MAX_MANIFEST);
    // The generation itself is the exact root accepted by clockolitime.LoadDirectory.
    const generation = await root.getDirectoryHandle(name, { create: true });
    await generation.getDirectoryHandle('times', { create: true });
    for (const [path, text] of files) await put(generation, path, text);
    await put(root, `${name}.manifest.json`, manifest);
    await put(root, `${name}.complete.json`, `${JSON.stringify({ version: 1, nonce: name, manifestSha256: await digest(manifest) })}\n`);
  } catch {
    // FSA/codec errors can carry private paths, file content, or platform details.
    throw new Error('Clockoli time transport unavailable.');
  }
}
