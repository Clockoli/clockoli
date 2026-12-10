import { activeRecordPath, parseActiveRecord, parseMonthlyRecords, parseMonthlyRecordsPath } from '../domain/work-records.js';
import { parseTaskIndex, serializeTaskIndex, TASK_INDEX_PATH } from '../domain/task-index.js';
import { validatePathSegment } from '../domain/values.js';
import { encodeProvisionalActiveContext, PROVISIONAL_ACTIVE_CONTEXT_PATH } from './provisional-active-context.js';

const NONCE = /^[0-9a-f]{32}$/;
const SHA = /^[0-9a-f]{40}$/i;
const BRANCH = /^clockoli\/users\/[1-9]\d*$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 50000;
const MAX_LINE = 1024 * 1024;
const MAX_FILES = 2000;
const MAX_MANIFEST = 256 * 1024;
const RELATIONSHIP_PATH = '.clockoli/attribution-relationships.json';
const ISSUE = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*$/;
const PR = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/;
const UTC_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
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
function prepare(snapshot, scope, request, provisionalActive) {
  let section = 'header';
  try {
    let validationStep = 0;
    const check = condition => {
      validationStep++;
      if (!condition) throw Object.assign(new Error('invalid'), { bridgeValidationStep: validationStep });
    };
    check(exact(request, ['version', 'nonce']) && request.version === 1 && NONCE.test(request.nonce));
    check(exact(scope, ['repoId', 'branch', 'storageLogin'])
      && Number.isSafeInteger(scope.repoId) && scope.repoId > 0
      && BRANCH.test(scope.branch) && validatePathSegment(scope.storageLogin, 'login') === scope.storageLogin);
    check((exact(snapshot, ['headSha', 'records', 'active', 'taskIndex'])
        || exact(snapshot, ['headSha', 'records', 'active', 'taskIndex', 'relationships'])) && SHA.test(snapshot.headSha)
      && Array.isArray(snapshot.records)
      && snapshot.records.length + (snapshot.active === null ? 0 : 1) <= MAX_RECORDS);
    section = 'index';
    const login = scope.storageLogin;
    const indexText = serializeTaskIndex(snapshot.taskIndex);
    const index = parseTaskIndex(indexText, { user: login });
    check(encoder.encode(indexText).length <= MAX_BYTES);
    const groups = new Map(), identities = new Map(), recordIds = new Set(), summaries = new Map();
    const indexedIds = new Map();
    for (const [url, summary] of Object.entries(index.tasks)) {
      for (const id of summary.recordIds) indexedIds.set(id, url);
    }
    section = 'records';
    for (const record of snapshot.records) {
      check(record && typeof record === 'object' && !Array.isArray(record)
        && typeof record.activity?.local_date === 'string');
      const path = `times/${record.activity.local_date.slice(0, 7)}/${login}.jsonl`;
      parseMonthlyRecordsPath(path);
      const line = JSON.stringify(record);
      check(typeof line === 'string' && encoder.encode(line).length <= MAX_LINE);
      const parsed = parseMonthlyRecords(`${line}\n`, { path, user: login })[0];
      check(!recordIds.has(parsed.id));
      recordIds.add(parsed.id);
      check(indexedIds.get(parsed.id) === parsed.taskUrl);
      const group = summaries.get(parsed.taskUrl) ?? { count: 0, seconds: 0, records: new Map() };
      group.count++;
      group.seconds += parsed.durationSeconds;
      check(Number.isSafeInteger(group.seconds));
      group.records.set(parsed.id, record);
      summaries.set(parsed.taskUrl, group);
      if (!groups.has(path)) groups.set(path, []);
      groups.get(path).push(line);
      const actor = record.actor;
      identities.set(JSON.stringify([actor.kind, actor.id, actor.name]),
        { kind: actor.kind, id: actor.id, name: actor.name });
    }
    check(Object.values(index.tasks).reduce((count, summary) => count + summary.sessionCount, 0) === recordIds.size);
    section = 'summary';
    for (const [url, summary] of Object.entries(index.tasks)) {
      const group = summaries.get(url);
      check(group && group.count === summary.sessionCount && group.seconds === summary.totalSeconds);
      if (summary.titleSourceId) {
        const source = group.records.get(summary.titleSourceId);
        check(source && source.work_item.title === summary.title
          && (!summary.titleStartedAt || source.activity.started_at === summary.titleStartedAt));
      }
    }
    const files = new Map([[TASK_INDEX_PATH, indexText]]);
    section = 'relationships';
    const graph = snapshot.relationships ?? { version: 1, nodes: [], edges: [] };
    check(exact(graph, ['version', 'nodes', 'edges']) && graph.version === 1
      && Array.isArray(graph.nodes) && Array.isArray(graph.edges)
      && graph.nodes.length <= 128 && graph.edges.length <= 256);
    const candidates = new Map();
    for (const record of snapshot.records) {
      const { kind, url } = record.work_item;
      if (kind === 'github_issue' && ISSUE.test(url)) candidates.set(url, kind);
      if (kind === 'github_pr' && PR.test(url)) candidates.set(url, kind);
    }
    const seenNodes = new Set(), seenEdges = new Set();
    for (const node of graph.nodes) {
      check(exact(node, ['url', 'body_excerpt', 'metadata_retrieved_at_utc'])
        && candidates.has(node.url) && !seenNodes.has(node.url)
        && typeof node.body_excerpt === 'string' && node.body_excerpt.length <= 2400
        && typeof node.metadata_retrieved_at_utc === 'string' && UTC_STAMP.test(node.metadata_retrieved_at_utc)
        && Number.isFinite(Date.parse(node.metadata_retrieved_at_utc)));
      seenNodes.add(node.url);
    }
    for (const edge of graph.edges) {
      check(exact(edge, ['from', 'to', 'kind', 'first_known_at', 'source', 'verified'])
        && candidates.get(edge.from) === 'github_pr' && candidates.get(edge.to) === 'github_issue'
        && edge.kind === 'references' && edge.source === 'github' && edge.verified === true
        && typeof edge.first_known_at === 'string' && UTC_STAMP.test(edge.first_known_at)
        && Number.isFinite(Date.parse(edge.first_known_at)));
      const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
      check(!seenEdges.has(key));
      seenEdges.add(key);
    }
    const relationshipText = `${JSON.stringify(graph)}\n`;
    check(encoder.encode(relationshipText).length <= MAX_MANIFEST);
    files.set(RELATIONSHIP_PATH, relationshipText);
    for (const [path, lines] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const text = `${lines.join('\n')}\n`;
      check(encoder.encode(text).length <= MAX_BYTES);
      files.set(path, text);
    }
    section = 'remote-active';
    if (snapshot.active !== null) {
      const path = activeRecordPath(login);
      const text = `${JSON.stringify(snapshot.active, null, 2)}\n`;
      const parsed = parseActiveRecord(text, { path, user: login });
      check(!recordIds.has(parsed.id) && encoder.encode(text).length <= MAX_LINE + 1);
      files.set(path, text);
      const actor = snapshot.active.actor;
      identities.set(JSON.stringify([actor.kind, actor.id, actor.name]),
        { kind: actor.kind, id: actor.id, name: actor.name });
    }
    section = 'provisional-active';
    if (provisionalActive !== undefined) {
      check(exact(provisionalActive, ['destinationId', 'timer', 'trackingRevision']));
      const context = encodeProvisionalActiveContext({
        scope: { ...scope, destinationId: provisionalActive.destinationId },
        localActive: provisionalActive.timer, remoteActive: snapshot.active,
        completedRecords: snapshot.records,
        expectedRevision: provisionalActive.trackingRevision,
        trackingRevision: provisionalActive.trackingRevision,
      });
      if (context !== null) {
        files.set(PROVISIONAL_ACTIVE_CONTEXT_PATH, context);
        const localActor = JSON.parse(context).local?.actor;
        if (localActor) identities.set(JSON.stringify([localActor.kind, localActor.id, localActor.name]),
          { kind: localActor.kind, id: localActor.id, name: localActor.name });
      }
    }
    section = 'budget';
    check(files.size <= MAX_FILES);
    check([...files].filter(([path]) => path !== TASK_INDEX_PATH).reduce((sum, [, text]) => sum + encoder.encode(text).length, 0) <= MAX_BYTES);
    return { files, actors: [...identities.values()].sort((a, b) =>
      JSON.stringify([a.kind, a.id, a.name]).localeCompare(JSON.stringify([b.kind, b.id, b.name]))) };
  } catch (error) {
    error.bridgeSection = section;
    throw error;
  }
}

/** Pure FSA writer. Caller supplies a privileged validated snapshot and selected root; no GitHub, storage, or messaging access. */
export async function writePersonalTimeTransport({ root, request, snapshot, scope, provisionalActive, beforeComplete, commitMarker } = {}) {
  let stage = 'prepare';
  try {
    const { files, actors } = prepare(snapshot, scope, request, provisionalActive);
    stage = 'write';
    valid(beforeComplete === undefined || typeof beforeComplete === 'function');
    valid(commitMarker === undefined || typeof commitMarker === 'function');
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
    // The orchestrator rechecks the nonce, permissions, configuration and local
    // pending queue after expensive file writes, immediately before publication.
    const marker = `${JSON.stringify({ version: 1, nonce: name, manifestSha256: await digest(manifest) })}\n`;
    stage = 'completion';
    let published = false;
    const publish = async () => {
      valid(!published);
      if (beforeComplete) valid(await beforeComplete() === true);
      await put(root, `${name}.complete.json`, marker);
      published = true;
    };
    if (commitMarker) await commitMarker(publish);
    else await publish();
    valid(published);
  } catch (error) {
    // FSA/codec errors can carry private paths, file content, or platform details.
    console.warn('Clockoli bridge transport stage:', stage);
    if (stage === 'prepare' && ['header', 'index', 'records', 'summary', 'relationships', 'remote-active', 'provisional-active', 'budget'].includes(error?.bridgeSection))
      console.warn('Clockoli bridge preparation section:', error.bridgeSection);
    if (stage === 'prepare' && Number.isSafeInteger(error?.bridgeValidationStep)
      && error.bridgeValidationStep > 0 && error.bridgeValidationStep < 100000)
      console.warn('Clockoli bridge validation step:', error.bridgeValidationStep);
    throw new Error('Clockoli time transport unavailable.');
  }
}
