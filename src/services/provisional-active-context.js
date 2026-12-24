import { parseActiveRecord, serializeActiveRecord, activeRecordPath } from '../domain/work-records.js';
import { validatePathSegment } from '../domain/values.js';

// Optional, manifest-hashed generation file. Never a times/ JSONL entry or a task-index input.
export const PROVISIONAL_ACTIVE_CONTEXT_PATH = '.clockoli/provisional-active-context.json';
const MAX_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

/**
 * Encode two independent, provisional observations. `localActive` is the
 * extension's durable local timer, not proof of a Git commit. `remoteActive`
 * comes only from the pinned, validated active/<login>.json Git tree.
 * Call only after checking all destinations' pending queues and the bridge's
 * configuration/nonce/revision before publication; pass the revision here as
 * an additional guard against accidental mismatching inputs.
 * Returns null when neither exists. No writes or storage reads occur here.
 */
export function encodeProvisionalActiveContext({ scope, localActive = null, remoteActive = null,
  completedRecords = [], pendingWrites = [], expectedRevision, trackingRevision } = {}) {
  try {
    if (!scope || typeof scope.destinationId !== 'string' || !scope.destinationId
      || validatePathSegment(scope.storageLogin, 'user') !== scope.storageLogin
      || !Array.isArray(pendingWrites) || pendingWrites.length
      || !Array.isArray(completedRecords)
      || (expectedRevision !== undefined || trackingRevision !== undefined)
        && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0
          || trackingRevision !== expectedRevision)) throw new Error('invalid');
    const path = activeRecordPath(scope.storageLogin);
    const local = localActive === null ? null : (() => {
      if (localActive?.destinationId !== scope.destinationId || localActive.user !== scope.storageLogin)
        throw new Error('invalid');
      return parseActiveRecord(serializeActiveRecord(localActive), { path, user: scope.storageLogin })._record;
    })();
    const remote = remoteActive === null ? null : (() => {
      const raw = `${JSON.stringify(remoteActive)}\n`;
      return parseActiveRecord(raw, { path, user: scope.storageLogin })._record;
    })();
    const completedIds = new Set();
    for (const record of completedRecords) {
      if (typeof record?.id !== 'string' || completedIds.has(record.id)) throw new Error('invalid');
      completedIds.add(record.id);
    }
    if (local && completedIds.has(local.id) || remote && completedIds.has(remote.id)) throw new Error('invalid');
    if (!local && !remote) return null;
    const text = `${JSON.stringify({ version: 1, local, remote })}\n`;
    if (encoder.encode(text).length > MAX_BYTES) throw new Error('invalid');
    return text;
  } catch {
    // Codec exceptions may contain private task URLs or descriptions.
    throw new Error('Clockoli provisional active context unavailable.');
  }
}
