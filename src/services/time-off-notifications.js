import { parseUserBranchMetadata, USER_METADATA_PATH, userStorageBranch } from './user-storage-branch.js';

export const TIME_OFF_PREFERENCES_PATH = '.clockoli/preferences.json';
const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SHA = /^[0-9a-f]{40}$/i;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const missing = error => error?.status === 404 || error?.code === 'not_found';
const base = github => '/repos/' + encodeURIComponent(github.owner) + '/' + encodeURIComponent(github.repo);
const validId = id => Number.isSafeInteger(id) && id > 0;
const marker = id => '<!-- clockoli:time-off-notification:' + id + ' -->';
const trailer = id => 'Clockoli-Time-Off-Operation: ' + id;
const iso = value => new Date(value).toISOString();

function parsePreferences(text) {
  let value;
  try { value = JSON.parse(text); } catch { /* Treat malformed JSON as invalid, not as opt-in. */ }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
      || !value.notifications || typeof value.notifications !== 'object' || Array.isArray(value.notifications)
      || typeof value.notifications.timeOffChanges !== 'boolean') {
    throw Object.assign(new Error('Invalid Clockoli notification preferences.'), { code: 'invalid_notification_preferences' });
  }
  return value;
}
export async function readTimeOffNotificationPreference(github, ref) {
  try {
    const file = await github.getText(TIME_OFF_PREFERENCES_PATH, ref ? { ref } : {});
    const preferences = parsePreferences(file.text);
    return { enabled: preferences.notifications.timeOffChanges, sha: file.sha, preferences };
  } catch (error) {
    if (!missing(error)) throw error;
    return { enabled: true, sha: null, preferences: { version: 1, notifications: { timeOffChanges: true } } };
  }
}
// Storage identity is stable across renames. Never change a restored branch
// owned by a different account, even if the current token has write access.
// Pin preferences and comment delivery to the same account and destination,
// while allowing normal GitHub App token rotation. Reading the auth snapshot
// also reads the configuration generation in one IndexedDB transaction.
export function createTimeOffNotificationScope({ snapshot, readAuth, credentialProvider, isTransitioning = () => false }) {
  const accountId = snapshot.auth.githubUserId;
  const sameScope = current => current?.configurationGeneration === snapshot.generation
    && current.auth?.mode === snapshot.auth.mode
    && (validId(accountId) ? current.auth.githubUserId === accountId
      : current.auth.accessToken === snapshot.auth.accessToken);
  const scopeChanged = () => Object.assign(new Error('GitHub account or time repository changed.'),
    { code: 'notification_scope_changed' });
  const canSend = async () => !isTransitioning() && sameScope(await readAuth()) && !isTransitioning();
  return { canSend, credentialProvider: {
    getAccessToken: async options => {
      if (!(await canSend())) throw scopeChanged();
      let token;
      try { token = await credentialProvider.getAccessToken(options); }
      catch (error) {
        // GitHubClient obtains credentials before fetch (or after a definite
        // 401). The comment request cannot have succeeded in either case.
        throw Object.assign(new Error('GitHub credentials are temporarily unavailable.'), {
          code: 'notification_credentials_unavailable',
          ...(Number.isFinite(error?.retryAt) ? { retryAt: error.retryAt } : {}),
        });
      }
      const current = await readAuth();
      if (isTransitioning() || !sameScope(current) || current.auth?.accessToken !== token) throw scopeChanged();
      return token;
    },
  } };
}

export async function assertOwnNotificationBranch(github) {
  await github.assertDestinationReachable();
  const identity = await github.getAuthenticatedIdentity();
  if (github.branch !== userStorageBranch(identity.id)) {
    throw Object.assign(new Error('Connect your own Clockoli personal branch to manage notifications.'), { code: 'foreign_notification_branch' });
  }
  const metadata = parseUserBranchMetadata((await github.getText(USER_METADATA_PATH)).text);
  if (metadata.id !== identity.id) throw Object.assign(new Error('Clockoli notification branch ownership could not be verified.'),
    { code: 'foreign_notification_branch' });
  return identity;
}
export async function saveTimeOffNotificationPreference(github, enabled, expectedSha) {
  if (typeof enabled !== 'boolean' || (expectedSha !== null && !SHA.test(expectedSha || ''))) {
    throw new Error('Invalid notification preference.');
  }
  await assertOwnNotificationBranch(github);
  const old = await readTimeOffNotificationPreference(github);
  if (old.sha !== expectedSha) throw new Error('Notification preferences changed on GitHub. Reload before saving.');
  if (old.enabled === enabled) return old;
  const preferences = { ...old.preferences, notifications: { ...old.preferences.notifications, timeOffChanges: enabled } };
  const saved = await github.putText(TIME_OFF_PREFERENCES_PATH, JSON.stringify(preferences, null, 2) + '\n',
    'Update Clockoli time off notification preference', old.sha);
  return { enabled, sha: saved.sha };
}

function futureRows(entries, now) {
  return entries.filter(entry => Date.parse(entry.endedAt) > now).map(entry => ({
    date: entry.entryDate ?? entry.date,
    startedAt: iso(entry.startedAt), endedAt: iso(entry.endedAt),
  })).sort((a, b) => a.date.localeCompare(b.date) || a.startedAt.localeCompare(b.startedAt) || a.endedAt.localeCompare(b.endedAt));
}
function validRows(rows) {
  return Array.isArray(rows) && rows.length <= 500 && rows.every(row => row && DAY.test(row.date || '')
    && Number.isFinite(Date.parse(row.date + 'T12:00:00Z'))
    && Number.isFinite(Date.parse(row.startedAt)) && Number.isFinite(Date.parse(row.endedAt))
    && Date.parse(row.endedAt) > Date.parse(row.startedAt)
    && Date.parse(row.endedAt) - Date.parse(row.startedAt) <= 86400000);
}
export function makeTimeOffNotification(operation, originals, proposed, now, ownerId) {
  if (!validId(ownerId) || !ID.test(operation.id || '')) return null;
  if (!Number.isFinite(Number(now))) return null;
  const before = futureRows(originals, Number(now)), after = futureRows(proposed, Number(now));
  if (!validRows(before) || !validRows(after) || (!before.length && !after.length)) return null;
  // A description-only edit does not change availability. Never copy private
  // descriptions, task URLs or arbitrary user-provided text into comments.
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  return { id: operation.id, ownerId, before, after, status: 'ready',
    expiresAt: Math.max(...[...before, ...after].map(row => Date.parse(row.endedAt))) };
}
function dateRanges(rows) {
  const dates = [...new Set(rows.map(row => row.date))].sort(), runs = [];
  for (const date of dates) {
    const last = runs.at(-1);
    if (last && Date.parse(date) - Date.parse(last.end) === 86400000) last.end = date;
    else runs.push({ start: date, end: date });
  }
  const short = (date, year = false) => new Date(date + 'T12:00:00Z').toLocaleDateString('en-US',
    { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  return runs.map(({ start, end }) => {
    if (start === end) return short(start, true);
    if (start.slice(0, 4) !== end.slice(0, 4)) return short(start, true) + ' – ' + short(end, true);
    if (start.slice(0, 7) === end.slice(0, 7)) return short(start) + '–' + Number(end.slice(-2)) + ', ' + end.slice(0, 4);
    return short(start) + ' – ' + short(end, true);
  }).join('; ');
}
function details(rows) {
  const days = new Set(rows.map(row => row.date)).size;
  const minutes = Math.round(rows.reduce((n, row) => n + (Date.parse(row.endedAt) - Date.parse(row.startedAt)), 0) / 60000);
  const duration = [Math.floor(minutes / 60) ? Math.floor(minutes / 60) + 'h' : '', minutes % 60 ? minutes % 60 + 'm' : ''].filter(Boolean).join(' ') || '0m';
  return dateRanges(rows) + ' · ' + days + (days === 1 ? ' day · ' : ' days · ') + duration;
}
export function timeOffNotificationContent(notice, recipients = []) {
  if (!notice || !ID.test(notice.id || '') || !validId(notice.ownerId)
      || !validRows(notice.before) || !validRows(notice.after) || (!notice.before.length && !notice.after.length)) {
    throw new Error('Invalid time off notification.');
  }
  const { before, after } = notice;
  const action = !before.length ? 'planned' : !after.length ? 'cancelled' : 'changed';
  const date = dateRanges(after.length ? after : before);
  const title = (action === 'planned' ? 'Time off: ' : 'Time off ' + action + ': ') + date;
  const subject = title.length > 180 ? title.slice(0, 177) + '...' : title;
  const windows = rows => rows.map(row => {
    const start = new Date(row.startedAt).toISOString(), end = new Date(row.endedAt).toISOString();
    return start.slice(0, 10) + ' ' + start.slice(11, 16) + ' – '
      + (end.slice(0, 10) === start.slice(0, 10) ? '' : end.slice(0, 10) + ' ') + end.slice(11, 16);
  }).join('; ') + ' UTC';
  const sameSummary = action === 'changed' && details(before) === details(after);
  const oldDetails = details(before) + (sameSummary ? ' (' + windows(before) + ')' : '');
  const newDetails = details(after) + (sameSummary ? ' (' + windows(after) + ')' : '');
  const description = action === 'planned' ? "I've planned time off.\n\n**" + newDetails + '**'
    : action === 'cancelled' ? "I've cancelled my planned time off for these dates.\n\n**" + oldDetails + '**'
      : "I've changed my time off plans.\n\nPrevious: ~~" + oldDetails + "~~\n\n**Updated: " + newDetails + '**';
  const mentions = [...new Set(recipients.filter(login => LOGIN.test(login)).map(login => login.toLowerCase()))].map(login => '@' + login).join(' ');
  return { message: subject + '\n\n' + trailer(notice.id),
    body: description + (mentions ? '\n\n' + mentions : '') + '\n\n[Sent via Clockoli](https://clockoli.com)\n\n' + marker(notice.id) };
}

export async function timeOffNotificationRecipients(github, ownerId) {
  const heads = await github.listBranchesWithSha('clockoli/users/');
  const recipients = [];
  for (let offset = 0; offset < heads.length; offset += 6) {
    const batch = await Promise.all(heads.slice(offset, offset + 6).map(async ({ branch, headSha }) => {
      const match = /^clockoli\/users\/([1-9]\d*)$/.exec(branch);
      const id = match && Number(match[1]);
      if (!validId(id) || id === ownerId || !SHA.test(headSha || '')) return null;
      const client = github.forBranch(branch, 'custom');
      let file, metadata;
      try { file = await client.getText(USER_METADATA_PATH, { ref: headSha }); }
      catch (error) { if (missing(error)) return null; throw error; }
      try { metadata = parseUserBranchMetadata(file.text); } catch { return null; }
      if (metadata.id !== id) return null;
      let preference;
      try { preference = await readTimeOffNotificationPreference(client, headSha); }
      catch (error) {
        // Invalid preferences fail closed rather than silently opting the user in.
        if (error?.code === 'invalid_notification_preferences') return null;
        throw error;
      }
      if (!preference.enabled) return null;
      let user;
      try { user = await github.request('/user/' + id); }
      catch (error) { if (missing(error)) return null; throw error; }
      if (user?.id !== id || !LOGIN.test(user.login || '')) return null;
      // Removing access does not delete the user's storage branch. Only
      // mention current collaborators, and verify that the resolved login
      // still belongs to the numeric account whose preference we read.
      let access;
      try {
        access = await github.request(base(github) + '/collaborators/' + encodeURIComponent(user.login) + '/permission');
      } catch (error) { if (missing(error)) return null; throw error; }
      if (access?.user?.id !== id || access.user.login?.toLowerCase() !== user.login.toLowerCase()
          || !['admin', 'maintain', 'write', 'triage', 'read'].includes(access.permission)) return null;
      // A preference could have changed since the branch-head snapshot,
      // e.g. while processing other members or resolving a renamed login.
      // Re-read against the current branch immediately before returning it.
      try {
        const current = await readTimeOffNotificationPreference(client);
        if (!current.enabled) return null;
        if (current.sha === null) {
          let currentMetadata;
          try { currentMetadata = await client.getText(USER_METADATA_PATH); }
          catch (error) { if (missing(error)) return null; throw error; }
          try { if (parseUserBranchMetadata(currentMetadata.text).id !== id) return null; }
          catch { return null; }
        }
      } catch (error) {
        if (error?.code === 'invalid_notification_preferences') return null;
        throw error;
      }
      return user.login.toLowerCase();
    }));
    recipients.push(...batch.filter(Boolean));
  }
  return [...new Set(recipients)].sort();
}

async function notificationPublicationState(github, notice) {
  if (!SHA.test(notice.commitSha || '')) return 'invalid';
  const prefix = base(github);
  let commit;
  try { commit = await github.request(prefix + '/git/commits/' + notice.commitSha); }
  catch (error) { if (missing(error)) return 'unconfirmed'; throw error; }
  if (commit?.sha !== notice.commitSha || !String(commit.message || '').split('\n').includes(trailer(notice.id))) return 'invalid';
  const ref = await github.request(prefix + '/git/ref/heads/' + encodeURIComponent(github.branch));
  const head = ref?.object?.sha;
  if (!SHA.test(head || '')) throw new Error('Missing notification branch head.');
  if (head === notice.commitSha) return 'published';
  const compare = await github.request(prefix + '/compare/' + notice.commitSha + '...' + head + '?per_page=1');
  if (compare?.status === 'ahead' && compare?.merge_base_commit?.sha === notice.commitSha) return 'published';
  // Clockoli only publishes fast-forward ref updates. If a different
  // commit has won the race, the detached candidate cannot subsequently
  // be published by the original write, even if its HTTP reply was lost.
  if (compare?.status === 'diverged' && SHA.test(compare.merge_base_commit?.sha || '')
      && ![notice.commitSha, head].includes(compare.merge_base_commit.sha)) return 'abandoned';
  return 'unconfirmed';
}
async function alreadyCommented(github, notice) {
  for (let page = 1; page <= 20; page++) {
    const comments = await github.request(base(github) + '/commits/' + notice.commitSha + '/comments?per_page=100&page=' + page);
    if (!Array.isArray(comments)) throw new Error('Invalid GitHub comments response.');
    if (comments.some(comment => comment?.user?.id === notice.ownerId
        && String(comment.body || '').includes(marker(notice.id)))) return true;
    if (comments.length < 100) return false;
  }
  throw new Error('Too many commit comments to safely check for duplicates.');
}
const retryAt = (error, attempts, now) => Math.max(now + Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts, 6)),
  Number.isFinite(error?.retryAt) ? error.retryAt : 0);
const liveNotice = item => item && ['awaitCommit', 'ready', 'posting'].includes(item.status);
// Never deliver an older plan after a later correction or cancellation from
// the same local queue. A deferred head blocks only this repository's notices,
// not time writes or notifications in other repositories.
export function timeOffNotificationsDue(notices, now = Date.now()) {
  const first = (notices ?? []).find(liveNotice);
  return Boolean(first && (!Number.isFinite(first.expiresAt) || first.expiresAt <= now
    || (first.nextAttemptAt ?? 0) <= now));
}

async function updateNotice(store, id, update) {
  let changed = false;
  await store.mutateState(state => {
    const notices = state.timeOffNotifications ?? [];
    const index = notices.findIndex(item => item.id === id);
    if (index < 0) return null;
    const next = update(notices[index]);
    if (next === undefined) return null;
    changed = true;
    const updated = [...notices];
    if (next === null) updated.splice(index, 1);
    else updated[index] = next;
    return { timeOffNotifications: updated };
  });
  return changed;
}

// Persist a candidate SHA before PATCHing its ref. This also covers the
// direct Activity write paths, and recovery when the response to PATCH is lost.
// The worker verifies reachability before mentioning anyone.
export async function registerTimeOffNotification(github, store, notice, commitSha) {
  if (!SHA.test(commitSha || '')) throw new Error('Invalid notification commit SHA.');
  const old = (await store.getState()).timeOffNotifications?.find(item => item.id === notice.id);
  if (old && (old.status !== 'awaitCommit' || old.commitSha === commitSha)) return false;
  if (old && await notificationPublicationState(github, old) === 'published') return false;
  let registered = false;
  await store.mutateState(state => {
    const queue = state.timeOffNotifications ?? [];
    const current = queue.find(item => item.id === notice.id);
    if (current && (!old || current.commitSha !== old.commitSha || current.status !== 'awaitCommit')) return null;
    const retained = queue.filter(item => item.id !== notice.id);
    const terminal = retained.filter(item => ['sent', 'failed'].includes(item.status)).slice(-99);
    registered = true;
    return { timeOffNotifications: [...terminal, ...retained.filter(item => !['sent', 'failed'].includes(item.status)),
      { ...notice, commitSha, status: 'awaitCommit' }] };
  });
  return registered;
}
export async function confirmTimeOffNotification(store, id, commitSha) {
  return updateNotice(store, id, item => item.commitSha === commitSha && item.status === 'awaitCommit'
    ? { ...item, status: 'ready', attempts: 0, nextAttemptAt: 0 } : undefined);
}

// A definite rejection of the data ref update is not a failed notification:
// there is no published time off change to announce. Keep ambiguous
// outcomes for ancestry verification, never drop a confirmed publication.
export async function discardRejectedTimeOffNotification(store, id, commitSha, error) {
  if (![400, 401, 403, 404, 409, 422, 429].includes(error?.status)) return false;
  return updateNotice(store, id, item => item.commitSha === commitSha && item.status === 'awaitCommit'
    ? null : undefined);
}

export async function flushTimeOffNotifications({ github, store, now = Date.now, canSend = async () => true }) {
  const snapshot = await store.getState();
  const queue = (snapshot.timeOffNotifications ?? []).filter(liveNotice).slice(0, 10);
  if (!timeOffNotificationsDue(queue, now()) || !(await canSend())) return;
  for (const notice of queue) {
    if (!Number.isFinite(notice.expiresAt) || notice.expiresAt <= now()) {
      await updateNotice(store, notice.id, item => item.commitSha === notice.commitSha ? null : undefined);
    }
  }
  const live = queue.filter(notice => Number.isFinite(notice.expiresAt) && notice.expiresAt > now());
  if (!timeOffNotificationsDue(live, now())) return;
  let identity;
  try { identity = await assertOwnNotificationBranch(github); }
  catch (error) {
    // Access/auth outages previously triggered a full preflight every minute.
    // Back off without blocking other destinations or overwriting a newer SHA.
    const foreign = error?.code === 'foreign_notification_branch';
    for (const notice of foreign ? live : live.slice(0, 1)) await updateNotice(store, notice.id, item => {
      if (item.commitSha !== notice.commitSha || !['ready', 'awaitCommit', 'posting'].includes(item.status)) return undefined;
      if (foreign) return { ...item, status: 'failed', error: error.message };
      const attempts = (item.attempts ?? 0) + 1;
      return { ...item, attempts, nextAttemptAt: retryAt(error, attempts, now()),
        error: 'Could not verify access to the time repository.' };
    });
    return;
  }
  for (const queued of live) {
    if (!(await canSend())) return;
    // Other code may have replaced an unpublished candidate after we took
    // this snapshot. Re-read the actual head and its latest state before
    // advancing; never skip a notice that is back in its retry window.
    const notice = (await store.getState()).timeOffNotifications?.find(liveNotice);
    if (!notice || notice.id !== queued.id || notice.commitSha !== queued.commitSha) return;
    if ((notice.nextAttemptAt ?? 0) > now() && notice.expiresAt > now()) return;
    if (notice.ownerId !== identity.id) {
      await updateNotice(store, notice.id, item => item.commitSha === notice.commitSha
        ? { ...item, status: 'failed', error: 'Notification belongs to another GitHub account.' } : undefined);
      continue;
    }
    // Match the exact candidate SHA: a retried data write can replace an
    // unpublished candidate while this worker is checking its old snapshot.
    const transition = update => updateNotice(store, notice.id,
      item => item.commitSha === notice.commitSha && !['sent', 'failed'].includes(item.status) ? update(item) : undefined);
    const finish = (sent = false) => transition(item => sent ? { id: item.id, ownerId: item.ownerId,
      commitSha: item.commitSha, expiresAt: item.expiresAt, status: 'sent' } : null);
    const fail = message => transition(item => ({ ...item, status: 'failed', error: message }));
    const retry = error => transition(item => {
      const attempts = (item.attempts ?? 0) + 1;
      return { ...item, attempts, nextAttemptAt: retryAt(error, attempts, now()) };
    });
    try {
      if (!Number.isFinite(notice.expiresAt) || notice.expiresAt <= now()) { await finish(); continue; }
      try { timeOffNotificationContent(notice); }
      catch { await fail('Invalid time off notification data.'); continue; }
      const publication = await notificationPublicationState(github, notice);
      if (publication !== 'published') {
        if (notice.status === 'awaitCommit') {
          if (publication === 'abandoned' || publication === 'invalid' || (notice.attempts ?? 0) >= 5) await finish();
          else { await retry(); return; }
        } else await fail('The time off commit is not published on your personal branch.');
        continue;
      }
      if (await alreadyCommented(github, notice)) { await finish(true); continue; }
      // A lost response cannot be distinguished from an accepted POST. Do not
      // automatically POST again, even if the comment is not visible yet.
      if (notice.status === 'posting') {
        if ((notice.attempts ?? 0) >= 5) await fail('GitHub did not confirm the notification. It was not sent again to avoid duplicates.');
        else { await retry(); return; }
        continue;
      }
      if (!['ready', 'awaitCommit'].includes(notice.status)) { await fail('Invalid notification state.'); continue; }
      const recipients = await timeOffNotificationRecipients(github, notice.ownerId);
      if (!recipients.length || notice.expiresAt <= now()) { await finish(); continue; }
      if (!(await canSend())) return;
      const body = timeOffNotificationContent(notice, recipients).body;
      // Revalidate the private destination after potentially long recipient
      // discovery: repository access or visibility may have changed.
      await github.assertDestinationReachable();
      if (!(await canSend())) return;
      // Atomic local claim, persisted before POST, survives worker restart.
      const claimed = await transition(item => ['ready', 'awaitCommit'].includes(item.status)
        ? { ...item, status: 'posting', attempts: 0, nextAttemptAt: now() } : undefined);
      if (!claimed) return;
      // Recheck the account/configuration after the durable claim. No POST
      // has taken place yet, so restoring ready is safe when it changed.
      if (!(await canSend())) {
        await transition(item => ({ ...item, status: 'ready' }));
        return;
      }
      try {
        const response = await github.request(base(github) + '/commits/' + notice.commitSha + '/comments',
          { method: 'POST', body: JSON.stringify({ body }) });
        // An empty or malformed success body is ambiguous too. Reconcile
        // through the existing comment marker rather than issuing another POST.
        if (!validId(response?.id) || response.user?.id !== notice.ownerId
            || response.commit_id !== notice.commitSha || !String(response.body || '').includes(marker(notice.id))) {
          await retry();
          return;
        }
      } catch (error) {
        if (['notification_scope_changed', 'notification_credentials_unavailable', 'rate_limit'].includes(error?.code)
            || error?.status === 429 || error?.status === 401) {
          // A definite HTTP rejection or a credential failure before POST
          // did not create a comment; it is safe to try again later.
          await transition(item => ({ ...item, status: 'ready',
            attempts: (notice.attempts ?? 0) + 1, nextAttemptAt: retryAt(error, (notice.attempts ?? 0) + 1, now()) }));
          return;
        }
        if ([400, 403, 404, 422].includes(error?.status)) {
          await fail('GitHub rejected the time off comment. Commit comments may be disabled or inaccessible.');
          continue;
        }
        await retry(error);
        return;
      }
      await finish(true);
    } catch (error) {
      await retry(error);
      return;
    }
  }
}
