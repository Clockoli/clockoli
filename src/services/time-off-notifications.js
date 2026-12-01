import { parseUserBranchMetadata, USER_METADATA_PATH, userStorageBranch } from './user-storage-branch.js';

export const TIME_OFF_PREFERENCES_PATH = '.clockoli/preferences.json';
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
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
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
      || !value.notifications || typeof value.notifications !== 'object' || Array.isArray(value.notifications)
      || typeof value.notifications.timeOffChanges !== 'boolean') {
    throw new Error('Invalid Clockoli notification preferences.');
  }
  return value;
}
export async function readTimeOffNotificationPreference(github, ref) {
  try {
    const file = await github.getText(TIME_OFF_PREFERENCES_PATH, ref ? { ref } : {});
    return { enabled: parsePreferences(file.text).notifications.timeOffChanges, sha: file.sha,
      preferences: parsePreferences(file.text) };
  } catch (error) {
    if (!missing(error)) throw error;
    return { enabled: true, sha: null, preferences: { version: 1, notifications: { timeOffChanges: true } } };
  }
}
// Storage identity is stable across renames. Never change a restored branch
// owned by a different account, even if the current token has write access.
export async function assertOwnNotificationBranch(github) {
  await github.assertDestinationReachable();
  const identity = await github.getAuthenticatedIdentity();
  if (github.branch !== userStorageBranch(identity.id)) throw new Error('Connect your own Clockoli personal branch to manage notifications.');
  const metadata = parseUserBranchMetadata((await github.getText(USER_METADATA_PATH)).text);
  if (metadata.id !== identity.id) throw new Error('Clockoli notification branch ownership could not be verified.');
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
  return Array.isArray(rows) && rows.length <= 200 && rows.every(row => DAY.test(row.date || '')
    && Number.isFinite(Date.parse(row.date + 'T12:00:00Z'))
    && Number.isFinite(Date.parse(row.startedAt)) && Number.isFinite(Date.parse(row.endedAt))
    && Date.parse(row.endedAt) > Date.parse(row.startedAt)
    && Date.parse(row.endedAt) - Date.parse(row.startedAt) <= 86400000);
}
export function makeTimeOffNotification(operation, originals, proposed, now, ownerId) {
  if (!validId(ownerId) || !ID.test(operation.id || '')) return null;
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
  const description = action === 'planned' ? "I've planned time off.\n\n**" + details(after) + '**'
    : action === 'cancelled' ? "I've cancelled my planned time off for these dates.\n\n**" + details(before) + '**'
      : "I've changed my time off plans.\n\nPrevious: ~~" + details(before) + "~~\n\n**Updated: " + details(after) + '**';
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
      let metadata;
      try { metadata = parseUserBranchMetadata((await client.getText(USER_METADATA_PATH, { ref: headSha })).text); }
      catch (error) { if (missing(error) || !error?.status) return null; throw error; }
      if (metadata.id !== id) return null;
      let preference;
      try { preference = await readTimeOffNotificationPreference(client, headSha); }
      catch (error) {
        // Invalid preferences fail closed rather than silently opting the user in.
        if (!error?.status) return null;
        throw error;
      }
      if (!preference.enabled) return null;
      let user;
      try { user = await github.request('/user/' + id); }
      catch (error) { if (missing(error)) return null; throw error; }
      if (user?.id !== id || !LOGIN.test(user.login || '')) return null;
      return user.login.toLowerCase();
    }));
    recipients.push(...batch.filter(Boolean));
  }
  return [...new Set(recipients)].sort();
}

async function publishedNotificationCommit(github, notice) {
  if (!SHA.test(notice.commitSha || '')) return false;
  const prefix = base(github);
  const commit = await github.request(prefix + '/git/commits/' + notice.commitSha);
  if (commit?.sha !== notice.commitSha || !String(commit.message || '').split('\n').includes(trailer(notice.id))) return false;
  const ref = await github.request(prefix + '/git/ref/heads/' + encodeURIComponent(github.branch));
  const head = ref?.object?.sha;
  if (!SHA.test(head || '')) throw new Error('Missing notification branch head.');
  if (head === notice.commitSha) return true;
  const compare = await github.request(prefix + '/compare/' + notice.commitSha + '...' + head + '?per_page=1');
  return compare?.status === 'ahead' && compare?.merge_base_commit?.sha === notice.commitSha;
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

export async function flushTimeOffNotifications({ github, store, now = Date.now, canSend = async () => true }) {
  const snapshot = await store.getState();
  const queue = (snapshot.timeOffNotifications ?? []).filter(item =>
    item.status !== 'failed' && (item.nextAttemptAt ?? 0) <= now()).slice(0, 10);
  if (!queue.length || !(await canSend())) return;
  const identity = await assertOwnNotificationBranch(github);
  for (const notice of queue) {
    if (!(await canSend())) return;
    if (notice.ownerId !== identity.id) {
      await updateNotice(store, notice.id, item => ({ ...item, status: 'failed', error: 'Notification belongs to another GitHub account.' }));
      continue;
    }
    const finish = () => updateNotice(store, notice.id, () => null);
    const fail = message => updateNotice(store, notice.id, item => ({ ...item, status: 'failed', error: message }));
    const retry = error => updateNotice(store, notice.id, item => {
      const attempts = (item.attempts ?? 0) + 1;
      return { ...item, attempts, nextAttemptAt: retryAt(error, attempts, now()) };
    });
    try {
      if (!Number.isFinite(notice.expiresAt) || notice.expiresAt <= now()) { await finish(); continue; }
      timeOffNotificationContent(notice);
      if (!(await publishedNotificationCommit(github, notice))) {
        await fail('The time off commit is not published on your personal branch.');
        continue;
      }
      if (await alreadyCommented(github, notice)) { await finish(); continue; }
      // A lost response cannot be distinguished from an accepted POST. Do not
      // automatically POST again, even if the comment is not visible yet.
      if (notice.status === 'posting') {
        if ((notice.attempts ?? 0) >= 5) await fail('GitHub did not confirm the notification. It was not sent again to avoid duplicates.');
        else await retry();
        continue;
      }
      if (notice.status !== 'ready') { await fail('Invalid notification state.'); continue; }
      const recipients = await timeOffNotificationRecipients(github, notice.ownerId);
      if (!recipients.length) { await finish(); continue; }
      if (!(await canSend())) return;
      const body = timeOffNotificationContent(notice, recipients).body;
      // Atomic local claim, persisted before POST, survives worker restart.
      const claimed = await updateNotice(store, notice.id, item => item.status === 'ready'
        ? { ...item, status: 'posting', attempts: 0, nextAttemptAt: now() } : undefined);
      if (!claimed) continue;
      try {
        await github.request(base(github) + '/commits/' + notice.commitSha + '/comments',
          { method: 'POST', body: JSON.stringify({ body }) });
      } catch (error) {
        if (error?.code === 'rate_limit' || error?.status === 429 || error?.status === 401) {
          // A definite HTTP rejection did not create a comment.
          await updateNotice(store, notice.id, item => ({ ...item, status: 'ready',
            attempts: (item.attempts ?? 0) + 1, nextAttemptAt: retryAt(error, 0, now()) }));
        } else if ([403, 404, 422].includes(error?.status)) {
          await fail('GitHub rejected the time off comment. Commit comments may be disabled or inaccessible.');
        } else await retry(error);
        continue;
      }
      await finish();
    } catch (error) {
      await retry(error);
    }
  }
}
