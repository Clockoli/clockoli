import { GitHubClient, createGitHubRateLimitGate } from '../api/github-client.js';
import { CredentialBroker, DeviceFlowService } from '../auth/github-app-auth.js';
import {
  GITHUB_APP_CLIENT_ID, githubAppInstallationUrl,
  GITHUB_AUTHORIZATIONS_URL, GITHUB_NEW_REPOSITORY_URL, GITHUB_NEW_ORGANIZATION_REPOSITORY_URL,
} from '../config/github-app.js';
import { activeRecordPath } from '../domain/work-records.js';
import { localDateInTimezone } from '../domain/records.js';
import { classifyTimeOffRecords, isTimeOffTask, normalizeTimeOffConfig, normalizeTimeOffChange } from '../domain/time-off.js';
import { parseBulkTimeText } from '../domain/bulk-time.js';
import { createUlid } from '../domain/ulid.js';
import { isUrlTaskIdentity, normalizeTaskUrl, parseGitHubProjectPaneIssueUrl, taskUrlOf } from '../domain/values.js';
import { aggregateTaskParticipants, aggregateTrackedTasks } from '../domain/tasks.js';
import { ChromeStore } from '../storage/chrome-store.js';
import { getPersonalTimeBridgeHandle } from '../storage/personal-time-bridge-store.js';
import { readPersonalTimeSnapshot } from '../services/personal-time-snapshot.js';
import { writePersonalTimeTransport } from '../services/personal-time-transport.js';
import { servicePersonalTimeBridge } from './personal-time-bridge.js';
import { IndexedDbBackend } from '../storage/chrome-store.js';
import { classifySemantic } from '../agents/semantic-matching.js';
import { githubTask } from '../agents/task-matching.js';
import { getAgentHealth, getAgentRootState, resetAgentActivity } from '../storage/agent-activity-store.js';
import { AGENT_ALARM, controlAgentCollector, ensureAgentAlarm, getAgentCollectorStatus, getAgentMatchingDiagnostics, scanAgentActivity } from '../agents/collector.js';
import { setAddonEnabled } from '../addons/service.js';
import { normalizeClockifyDetailedReport } from '../addons/clockify/report-normalizer.js';
import { normalizeClockifyDetailedCsv } from '../addons/clockify/csv-normalizer.js';
import { createClockifyMigrationSessionService } from '../services/clockify-migration-session.js';
import { createClockifyMigrationJobService } from '../services/clockify-migration-job.js';
import { createClockifyCaptureArmService } from '../services/clockify-capture-arm.js';
import { createClockifyHistoryScanService } from '../services/clockify-history-scan.js';
import { clockifyDetailedReportYear } from '../services/clockify-report-route.js';
import { assertClockifyAnnualDataYear } from '../services/clockify-annual-data.js';
import { completeClockifyHistoryCapture } from '../services/clockify-history-capture-completion.js';
import '../addons/clockify/user-mapping.js';
import '../services/clockify-capture-profile.js';

import '../services/clockify-identity-mapping.js';
import '../services/clockify-import-cleanup.js';
import { importClockifyOrganization } from '../services/clockify-organization-import.js';
import '../services/clockify-record-import.js';
import { cancelledTimeOffCreationIds, independentCompletedWrite, TrackerService } from '../services/tracker.js';
import { ConfigurationService } from '../services/configuration.js';
import { annotateDestinationRecord, loadDestinationRecords, mergeDestinationRecords, mergeDestinationTaskSummaries, ReportService, withoutInternalMetadata } from '../services/reports.js';
import { ExchangeRateService } from '../services/exchange-rates.js';
import { readTimeOffSettings, saveTimeOffSettings } from '../services/time-off-settings.js';
import { assertOwnNotificationBranch, readTimeOffNotificationPreference, saveTimeOffNotificationPreference,
  createTimeOffNotificationScope, timeOffNotificationsDue, flushTimeOffNotifications } from '../services/time-off-notifications.js';
import { teamTimeOffCacheScope, readCachedTeamTimeOff, saveCachedTeamTimeOff,
  invalidateCachedTeamTimeOff, getTeamTimeOffCacheRevision } from '../services/time-off-year-cache.js';
import { TaskMetadataService } from '../services/task-metadata.js';
import { mergeTaskCatalogIndexes, taskCandidates } from '../services/task-catalog.js';
import { InstallationDiscoveryService, RepositoryInitializer } from '../services/github-app-onboarding.js';
import { readyRepositoryMemberIds } from '../services/repository-team-status.js';
import { OnboardingCoordinator } from '../services/onboarding-coordinator.js';
import { RepositoryInvitationService } from '../services/repository-invitations.js';
import { withRepositoryRecovery } from '../services/repository-operation-recovery.js';
import { discoverUserStorageBranches, verifyRestoredStorageBranch } from '../services/user-storage-branch.js';
import { analyticsRequest, taskWorkRequest, addTimeForSender, agentCollectorRequest, agentMatchingRequest, agentMatchingStatusRequest, agentSemanticRequest, agentWorkflowRequest, assertMessageAllowed, cachedViewRequest, dayRangeForSender, destinationIdForCompletedMutation, entryTaskSearchForSender, optionalBillable, requestedStartDestinationId, taskUrlForParticipantLoad, taskUrlForStart, taskUrlForTimelineSwitch, weekRangeForSender } from './message-policy.js';
import { activeDestinationId, requireConfiguredDestinationId, resolveStartDestinationId, selectReadDestinations, syncPendingAll } from './destination-runtime.js';
import { emitClockifyMigrationProgress, isClockifyProgressRequestId, registerClockifyMigrationProgressPort } from './clockify-migration-progress.js';
import { GitAIReader } from '../services/git-ai.js';
import { projectAI } from '../domain/git-ai-records.js';
import { SerialExecutor } from './serial-executor.js';
import { ClockifyGitHubRequestCounter } from './clockify-github-request-counter.js';
import { ConfigurationLoadCoordinator, finalizeTaskLoad, refreshTaskState } from './task-load.js';

const gitAI = new GitAIReader(new IndexedDbBackend(undefined, 'clockoli-git-ai-cache'));
const store = new ChromeStore(undefined, async () => {
  await resetAgentActivity();
  await ensureAgentAlarm();
  await gitAI.clear();
});
const executor = new SerialExecutor();
const acceptanceExecutor = new SerialExecutor();
const loadCoordinator = new ConfigurationLoadCoordinator(executor);
const reportLoads = new Map();
let directCompletedWrites = 0;
const destinationValidationCache = new Map();
const STATIC_ACTION_ICON = { 16: 'src/assets/clockoli-16.png', 32: 'src/assets/clockoli-32.png' };
const ACTION_ICON_FRAMES = 8;
const ACTION_CONTEXT_KEY = 'clockoli-toolbar-task-context';
const TOOLBAR_POPUP_PATH = 'src/popup/quick.html';
// Reuse Clockoli's privileged IndexedDB; do not expand extension permissions.
const actionContextBackend = new IndexedDbBackend();
const timeOffCacheBackend = new IndexedDbBackend();
const currentCredentialProvider = new CredentialBroker({ clientId: GITHUB_APP_CLIENT_ID, store });
const configuration = new ConfigurationService({
  store,
  credentialProvider: currentCredentialProvider,
  githubFactory: options => new GitHubClient(options),
});
const pendingCredentialStore = {
  getAuthSnapshot: () => store.getPendingAuthSnapshot(),
  rotateGitHubAppAuth: (...args) => store.rotatePendingGitHubAppAuth(...args),
};
const pendingCredentialProvider = new CredentialBroker({ clientId: GITHUB_APP_CLIENT_ID, store: pendingCredentialStore });
const clockifyMigrationProgressPorts = new Map();
const clockifyMigrationBackend = new IndexedDbBackend();
const clockifyMigrationStorage = Object.freeze({
  async get(key) { return (await clockifyMigrationBackend.getMany([key]))[key]; },
  async set(key, value) { await clockifyMigrationBackend.setMany({ [key]: value }); },
  async remove(key) { await clockifyMigrationBackend.deleteMany([key]); },
});
const CLOCKIFY_MIGRATION_OUTCOME_KEY = 'clockify-migration-import-outcome-v1';
const CLOCKIFY_MIGRATION_SUGGESTIONS_KEY = 'clockify-migration-suggestions-v1';
const clockifyMigrationSession = createClockifyMigrationSessionService({ storageSession: clockifyMigrationStorage });
const clockifyMigrationJobs = createClockifyMigrationJobService({ backend: clockifyMigrationBackend });
const clockifyGitHubRequests = new ClockifyGitHubRequestCounter({ storage: clockifyMigrationStorage });
function createMigrationConfiguration(rateLimitGate = null) {
  return new ConfigurationService({
    store,
    credentialProvider: currentCredentialProvider,
    githubFactory: options => new GitHubClient({ ...options, rateLimitGate, fetchImpl: clockifyGitHubRequests.wrapFetch(fetch) }),
  });
}
const migrationConfiguration = createMigrationConfiguration();
const clockifyCaptureArm = createClockifyCaptureArmService({ storageSession: clockifyMigrationStorage });
const clockifyHistoryScan = createClockifyHistoryScanService({ storageSession: clockifyMigrationStorage });

function isNotFound(error) { return error?.status === 404 || error?.code === 'not_found'; }

registerClockifyMigrationProgressPort(chrome.runtime, clockifyMigrationProgressPorts);

function githubForNotificationScope(snapshot) {
  const scope = createTimeOffNotificationScope({ snapshot, readAuth: () => store.getAuthSnapshot(),
    credentialProvider: currentCredentialProvider, isTransitioning: () => Boolean(globalThis.clockoliLocalDataTransitioning) });
  const github = githubForConfig(snapshot.config);
  github.credentialProvider = scope.credentialProvider;
  return { github, canSend: scope.canSend };
}

function githubForConfig(config, { measureMigration = false, rateLimitGate = null } = {}) {
  return new GitHubClient({
    credentialProvider: currentCredentialProvider,
    owner: config.owner, repo: config.repo, branch: config.branch || 'main',
    expectedRepositoryId: config.repoId || null,
    branchMode: config.branchMode || 'custom',
    validationCache: destinationValidationCache,
    rateLimitGate,
    ...(measureMigration ? { fetchImpl: clockifyGitHubRequests.wrapFetch(fetch) } : {}),
  });
}

async function verifyCrossAccountRestore(auth, destinations) {
  // The paused broker is reserved for this preflight. Renew the current
  // account's token if needed, without ever using credentials from the backup.
  const credentials = { credentialProvider: {
    getAccessToken: options => currentCredentialProvider.getAccessTokenForRestore(auth.githubUserId, options),
  } };
  const github = new GitHubClient(credentials);
  const identity = await github.getAuthenticatedIdentity();
  if (identity.id !== auth.githubUserId) throw new Error('The current GitHub sign-in could not be verified.');
  if (!destinations.length) return;
  const discovery = await new InstallationDiscoveryService({ github }).discover();
  for (const config of destinations) {
    const candidate = discovery.candidates.find(value => value.repoId === config.repoId
      && value.owner.toLowerCase() === config.owner.toLowerCase() && value.repo.toLowerCase() === config.repo.toLowerCase()
      && value.appPermissions?.contents === 'write' && value.userPermissions?.push === true);
    if (!candidate) throw new Error(`Your GitHub account does not have write access through Clockoli to ${config.owner}/${config.repo}. Nothing was restored.`);
    const branch = new GitHubClient({ ...credentials, owner: config.owner, repo: config.repo, branch: config.branch,
      branchMode: 'custom', expectedRepositoryId: config.repoId });
    await verifyRestoredStorageBranch(branch, config, config.restoredStorageUserId ?? auth.githubUserId);
    // An installation can change independently of the repository and branch.
    config.installationId = candidate.installationId;
  }
}

// Only verified default-branch settings define PTO. The local projection is an
// offline hint for routine tracking; future time and final reports use fresh GitHub reads.
// Read-start ordering, not completion ordering, decides which remote snapshot
// can update the local settings. A successful settings save also bumps revision.
function nextTimeOffSettingsRead() {
  const startedAt = Math.max(Date.now(), (nextTimeOffSettingsRead.last ?? 0) + 1);
  nextTimeOffSettingsRead.last = startedAt;
  return startedAt;
}

async function timeOffSettingsForDestination(destinationId, { fresh = false, signal } = {}) {
  const startedAt = nextTimeOffSettingsRead();
  const registry = await store.getDestinationRegistry();
  const configured = registry?.destinations?.[destinationId];
  if (!configured) throw new Error('Time repository is no longer configured.');
  const destination = { id: destinationId, ...configured };
  const key = `time-off-config:${destinationId}`;
  const matching = cached => cached?.repoId === destination.repoId && cached?.defaultBranch === destination.defaultBranch;
  const cachedResult = cached => {
    if (matching(cached)) {
      try { return { config: normalizeTimeOffConfig(cached.config), sha: cached.sha ?? null, cached: true }; }
      catch { /* Stale or malformed local cache must not be trusted. */ }
    }
    return { config: normalizeTimeOffConfig(), sha: null, cached: false };
  };
  const initial = await timeOffCacheBackend.getMany([key, 'configurationGeneration']);
  if (!fresh) return cachedResult(initial[key]);
  const revision = initial[key]?.revision ?? 0;
  const github = githubForConfig(destination).forBranch(destination.defaultBranch || destination.branch || 'main', 'default');
  const result = await readTimeOffSettings(github, { signal });
  signal?.throwIfAborted();
  return timeOffCacheBackend.mutateMany([key, 'configurationGeneration'], current => {
    signal?.throwIfAborted();
    if ((initial.configurationGeneration ?? 0) !== (current.configurationGeneration ?? 0)) {
      throw new DOMException('Time repository configuration changed.', 'AbortError');
    }
    const cached = current[key];
    if ((cached?.revision ?? 0) !== revision || (cached?.startedAt ?? 0) > startedAt) {
      const newer = cachedResult(cached);
      if (!newer.cached) throw new DOMException('Time off settings changed.', 'AbortError');
      return { result: newer };
    }
    return { set: { [key]: {
      repoId: destination.repoId, defaultBranch: destination.defaultBranch,
      config: result.config, sha: result.sha, revision, startedAt,
    } }, result };
  });
}

async function timeOffTaskForDestination(destinationId, taskUrl, { fresh = false } = {}) {
  const settings = await timeOffSettingsForDestination(destinationId, { fresh });
  return isTimeOffTask(taskUrl, settings.config);
}

async function remoteActiveProbe({ config, auth, state, credentialProvider = currentCredentialProvider }) {
  const user = config.storageLogin || state.user || auth.githubLogin;
  if (!user) return false;
  const github = new GitHubClient({
    credentialProvider,
    owner: config.owner, repo: config.repo, branch: config.branch || 'main',
    expectedRepositoryId: config.repoId || null,
    branchMode: config.branchMode || 'custom',
  });
  try { await github.getText(activeRecordPath(user)); return true; }
  catch (error) {
    if (!isNotFound(error)) throw error;
    await github.assertDestinationReachable();
    return false;
  }
}

const onboarding = new OnboardingCoordinator({
  store,
  currentCredentialProvider,
  pendingCredentialProvider,
  githubFactory: options => new GitHubClient(options),
  discoveryFactory: ({ credentialProvider }) => new InstallationDiscoveryService({
    github: new GitHubClient({ credentialProvider }),
  }),
  initializerFactory: ({ github }) => new RepositoryInitializer({ github }),
  activeProbe: remoteActiveProbe,
});

function serializeError(error, message) {
  return {
    message: error?.message || 'Unexpected error',
    code: error?.name === 'AbortError' ? 'aborted' : error?.code || 'error',
    status: error?.status || 0,
    ...(error?.authReason ? { authReason: error.authReason } : {}),
    ...(error?.retryAt ? { retryAt: error.retryAt } : {}),
    recovery: READ_RETRY_MESSAGES.has(message?.type) ? 'read-retry' : 'mutation-recovery',
  };
}

function authSummary(auth) {
  if (!auth) return null;
  return {
    mode: auth.mode,
    ...(auth.githubUserId ? { githubUserId: auth.githubUserId } : {}),
    ...(auth.githubLogin ? { githubLogin: auth.githubLogin } : {}),
    ...(auth.accessTokenExpiresAt ? { accessTokenExpiresAt: auth.accessTokenExpiresAt } : {}),
    ...(auth.refreshTokenExpiresAt ? { refreshTokenExpiresAt: auth.refreshTokenExpiresAt } : {}),
  };
}

function safeAttempt(attempt) {
  if (!attempt) return null;
  return {
    attemptId: attempt.id,
    userCode: attempt.userCode,
    verificationUri: attempt.verificationUri,
    expiresAt: attempt.expiresAt,
    status: attempt.status || 'pending',
    nextPollAt: attempt.nextPollAt,
  };
}

async function configuredSnapshot({ localOnly = false, destinationId = null, measureMigration = false, rateLimitGate = null } = {}) {
  await store.migrateLegacyPatAuth();
  await store.ensureDataVersion(5);
  if (!localOnly) {
    const service = measureMigration ? (rateLimitGate ? createMigrationConfiguration(rateLimitGate) : migrationConfiguration) : configuration;
    await service.ensureRepositoryIdentity();
    await service.ensurePersonalStorageBranch();
  }
  const [configurationSnapshot, authSnapshot] = await Promise.all([
    store.getConfigurationSnapshot(destinationId), store.getAuthSnapshot(),
  ]);
  return { ...configurationSnapshot, auth: authSnapshot.auth, authGeneration: authSnapshot.authGeneration };
}

async function completeClockifyCapture({ tabId, year, data }) {
  return completeClockifyHistoryCapture({
    tabId, year, data,
    appendHistory: (capturedYear, capturedData) => clockifyHistoryScan.append(capturedYear, capturedData),
    armCapture: capturedTabId => clockifyCaptureArm.arm(capturedTabId),
    disarmCapture: capturedTabId => clockifyCaptureArm.disarm(capturedTabId),
    measure: async () => {},
    configuredSnapshot: async () => {
      const snapshot = await configuredSnapshot();
      return { config: snapshot.config, auth: snapshot.auth };
    },
    createPreview: preview => clockifyMigrationJobs.createPreview(preview),
    peekPreview: () => clockifyMigrationSession.peek(),
    openPreview: () => chrome.tabs.create({ url: chrome.runtime.getURL('src/clockify-migration/preview.html') }),
    emitPhase: (capturedTabId, progress) => {
      for (const port of clockifyMigrationProgressPorts.values()) port.postMessage({ type: 'CLOCKIFY_MIGRATION_PROGRESS', tabId: capturedTabId, ...progress });
    },
    now: () => Date.now(),
  });
}

async function onboardingState() {
  await store.migrateLegacyPatAuth();
  await store.ensureDataVersion(5);
  const [configurationSnapshot, current, pending, attempt, tracking, verification] = await Promise.all([
    store.getConfigurationSnapshot(), store.getAuthSnapshot(), store.getPendingAuthSnapshot(),
    deviceFlow().resume(), store.getTrackingSnapshot(), store.getRepositoryVerificationMap(),
  ]);
  const registry = configurationSnapshot.registry ?? { version: 1, defaultDestinationId: null, destinations: {} };
  const destinations = Object.entries(registry.destinations ?? {}).map(([id, config]) => ({
    id, owner: config.owner, ownerType: config.ownerType || 'User', repo: config.repo,
    label: config.label || `${config.owner}/${config.repo}`,
    branch: config.branch || 'main', defaultBranch: config.defaultBranch || 'main',
    storageLogin: config.storageLogin || '', installationId: config.installationId || null,
    ...(config.restoredStorageUserId ? { restoredStorageUserId: config.restoredStorageUserId } : {}),
    repositoryFormatVersion: config.repositoryFormatVersion || null,
    default: registry.defaultDestinationId === id,
    active: tracking.activeTimer?.destinationId === id,
    pendingCount: tracking.destinationStates?.entries?.[id]?.pendingWrites?.length || 0,
    lastVerifiedAt: verification[id]?.lastVerifiedAt ?? null,
    verificationStatus: ['write_verified', 'access_checked'].includes(verification[id]?.status) ? verification[id].status : null,
    repositoryUrl: `https://github.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`,
  }));
  const ready = Boolean(registry.defaultDestinationId && current.auth);
  const defaultVerification = verification[registry.defaultDestinationId] ?? {};
  return {
    appConfigured: Boolean(GITHUB_APP_CLIENT_ID), ready,
    auth: authSummary(current.auth), candidateAuth: authSummary(pending.auth),
    deviceAttempt: safeAttempt(attempt), config: configurationSnapshot.config,
    destinationRegistry: { version: 1, defaultDestinationId: registry.defaultDestinationId }, destinations,
    trackingRepositoryUrl: configurationSnapshot.config ? `https://github.com/${encodeURIComponent(configurationSnapshot.config.owner)}/${encodeURIComponent(configurationSnapshot.config.repo)}` : '',
    lastVerifiedAt: defaultVerification.lastVerifiedAt ?? null,
    verificationStatus: ['write_verified', 'access_checked'].includes(defaultVerification.status) ? defaultVerification.status : null,
    active: Boolean(tracking.activeTimer),
    pendingCount: Object.values(tracking.destinationStates?.entries ?? {}).reduce((total, entry) => total + (entry.pendingWrites?.length || 0), 0),
    installationUrl: githubAppInstallationUrl(), authorizationSettingsUrl: GITHUB_AUTHORIZATIONS_URL,
    newRepositoryUrl: GITHUB_NEW_REPOSITORY_URL, newOrganizationRepositoryUrl: GITHUB_NEW_ORGANIZATION_REPOSITORY_URL,
  };
}

async function checkCurrentRepositoryAccess(destinationId = null) {
  let snapshot = await configuredSnapshot({ destinationId });
  if (!snapshot.config || !snapshot.auth) throw new Error('Connect GitHub before checking repository access.');
  const selectedId = snapshot.destinationId;
  if (!destinationId && snapshot.auth.mode === 'github_app' && snapshot.config.repoId) {
    await onboarding.recoverCurrentRepository();
    snapshot = await configuredSnapshot({ destinationId: selectedId });
  }
  const github = githubForConfig(snapshot.config);
  const repository = snapshot.config.restoredStorageUserId
    ? (await verifyRestoredStorageBranch(github, snapshot.config, snapshot.config.restoredStorageUserId)).repository
    : await github.assertDestinationReachable();
  const lastVerifiedAt = new Date().toISOString();
  await store.saveDestinationVerification(selectedId, 'access_checked', lastVerifiedAt);
  return {
    destinationId: selectedId, config: snapshot.config,
    repository: { id: repository.id, fullName: repository.full_name },
    lastVerifiedAt, verificationStatus: 'access_checked',
  };
}

async function repositoryInvitationService(destinationId, { measureMigration = false, localOnly = false } = {}) {
  const id = await requireConfiguredDestinationId(store, destinationId);
  const { config, auth } = await configuredSnapshot({ destinationId: id, measureMigration, localOnly });
  if (!config || auth?.mode !== 'github_app' || !Number.isSafeInteger(config.repoId)) {
    throw new Error('Invite teammates only from a connected GitHub App time repository.');
  }
  return new RepositoryInvitationService({ github: githubForConfig(config, { measureMigration }), installationId: config.installationId });
}

async function contextForDestination(destinationId, { localOnly = false, persistUser = true } = {}) {
  await requireConfiguredDestinationId(store, destinationId);
  const snapshot = await configuredSnapshot({ localOnly, destinationId });
  const { config, auth } = snapshot;
  if (!config || !auth) throw new Error('Connect GitHub and choose a private time-data repository in Settings.');
  const github = githubForConfig(config);
  const destinationStore = store.destinationStore(destinationId);
  const localState = await destinationStore.getState();
  let user = config.storageLogin || localState.user;
  if (!user) {
    user = auth.githubLogin || (localOnly ? null : await github.getAuthenticatedUser());
    if (!user) throw new Error('Refresh the GitHub connection to load your tracking identity.');
    if (persistUser) await destinationStore.patchState({ user });
  }
  const reports = new ReportService({ github, cache: store, cacheGeneration: snapshot.generation });
  // Work-record actor identity belongs to the storage user, not the GitHub
  // credential holder. GitHub itself authenticates the actual writer.
  const storageUserId = config.restoredStorageUserId ?? auth.githubUserId;
  const personalBranchOwner = /^clockoli\/users\/([1-9]\d*)$/.exec(config.branch || '');
  const notificationOwnerId = auth.githubUserId ?? (auth.mode === 'pat' && config.storageBranchVersion === 1
    && !config.restoredStorageUserId && personalBranchOwner ? Number(personalBranchOwner[1]) : null);
  return {
    config, destinationId,
    reports,
    tracker: new TrackerService({ github, store: destinationStore, reports, user, actorId: Number.isSafeInteger(storageUserId) ? `github:${storageUserId}` : `clockoli:${config.repoId}:${user}`, actorName: user, recentDays: config.recentDays || 7,
      timeOffSettings: options => timeOffSettingsForDestination(destinationId, options), notificationOwnerId }),
  };
}

async function context(options = {}) {
  const snapshot = await configuredSnapshot(options);
  if (!snapshot.destinationId) throw new Error('Choose a default time repository in Settings.');
  return contextForDestination(snapshot.destinationId, options);
}

async function trackerForDestination(destinationId, options = {}) {
  return (await contextForDestination(destinationId, options)).tracker;
}

async function destinationUser(destination, auth) {
  const state = await store.destinationStore(destination.id).getState();
  return destination.storageLogin || state.user || auth.githubLogin || '';
}

function emitReportProgress(requestId, progress) {
  if (!requestId) return;
  try { chrome.runtime.sendMessage({ type: 'REPORT_PROGRESS', requestId, ...progress }, () => void chrome.runtime.lastError); } catch {}
}

function pageSnapshotScope(snapshot, range, kind) {
  return { generation: snapshot.generation, authGeneration: snapshot.authGeneration,
    startDate: range.startDate, endDate: range.endDate,
    ...(kind === 'reports' ? { reportingUtc: range.reportingUtc === true } : {}) };
}

async function cachedPageView(message, sender, extensionOrigin) {
  const { kind, range } = cachedViewRequest(message, sender, extensionOrigin);
  const snapshot = await configuredSnapshot({ localOnly: true });
  if (!snapshot.auth || !Object.keys(snapshot.registry?.destinations ?? {}).length) return null;
  const view = await store.getPageSnapshot(kind, pageSnapshotScope(snapshot, range, kind), { allowDifferentRange: kind === 'reports' });
  if (!view) return null;
  if (kind === 'tasks') {
    const local = await globalTrackerState();
    return { ...view, active: local.active, pendingWrites: local.pendingWrites,
      tasks: view.tasks.map(task => ({ ...task, activeStartedAt: task.taskUrl === local.active?.taskUrl
        && (!task.destinationId || task.destinationId === local.active?.destinationId) ? local.active.startedAt : null })) };
  }
  const tracking = await store.getTrackingSnapshot();
  const pendingWrites = Object.entries(tracking.destinationStates?.entries ?? {}).flatMap(([destinationId, entry]) =>
    (entry.pendingWrites ?? []).map(({ operation, status, stage, conflictReason }) => ({
      destinationId, operation, status, stage, ...(conflictReason ? { conflictReason } : {}),
    })));
  return { ...view, pendingWrites, pendingCount: pendingWrites.length,
    partial: view.partial || pendingWrites.length > 0, billing: await store.getLocalPreferences() };
}

function broadcastLocalPreferencesChanged(revision) {
  try { chrome.runtime.sendMessage({ type: 'LOCAL_PREFERENCES_CHANGED', revision }, () => void chrome.runtime.lastError); }
  catch { /* no open extension surface */ }
  void chrome.tabs.query({}).then(tabs => Promise.allSettled(tabs
    .filter(tab => Number.isInteger(tab.id))
    .map(tab => chrome.tabs.sendMessage(tab.id, { type: 'LOCAL_PREFERENCES_CHANGED', revision })))).catch(() => {});
}

async function loadExchangeRates(message) {
  const payload = message.payload || {};
  const epoch = await loadCoordinator.beginLoad();
  const generation = await store.getConfigurationGeneration();
  loadCoordinator.assertCurrent(epoch);
  emitReportProgress(payload.requestId, { label: 'Loading exchange rates from Frankfurter…', value: 85 });
  const service = new ExchangeRateService({ cache: {
    getExchangeRateCache: () => store.getExchangeRateCache(),
    saveExchangeRateCache: async value => {
      loadCoordinator.assertCurrent(epoch);
      if (!await store.saveExchangeRateCache(value, generation)) {
        throw new DOMException('Exchange rate load was superseded by a local data change.', 'AbortError');
      }
    },
  } });
  const result = await service.ratesForDates(payload);
  loadCoordinator.assertCurrent(epoch);
  emitReportProgress(payload.requestId, { label: 'Applying exchange rates…', value: 95 });
  return result;
}

async function loadReport(message) {
  const startedAt = Date.now();
  const loadEpoch = await loadCoordinator.beginLoad();
  await store.ensureDataVersion(5);
  loadCoordinator.assertCurrent(loadEpoch);
  const snapshot = await configuredSnapshot({ localOnly: true });
  loadCoordinator.assertCurrent(loadEpoch);
  const { auth } = snapshot, destinations = selectReadDestinations(snapshot, message.payload || {});
  if (!auth || !destinations.length) return { configured: false, records: [] };
  const loadKey = 'all:reports', previous = reportLoads.get(loadKey);
  if (previous) {
    previous.controller.abort();
    await previous.promise.catch(() => {});
    loadCoordinator.assertCurrent(loadEpoch);
  }
  const controller = new AbortController();
  const promise = (async () => {
    const currentUsers = {}, timeOffConfigs = {}, timeOffSettingsUnavailable = [];
    const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
      loadCoordinator.assertCurrent(loadEpoch);
      currentUsers[destination.id] = await destinationUser(destination, auth);
      const branch = destination.branch || 'main';
      const reports = new ReportService({
        github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation,
        onProgress: progress => emitReportProgress(message.payload?.requestId, { ...progress, destinationId: destination.id }),
      });
      const [records, settings] = await Promise.all([
        reports.loadRepositoryRange(message.payload || {}, {
          defaultBranch: destination.defaultBranch || branch, signal, includeStorageMetadata: true,
        }),
        timeOffSettingsForDestination(destination.id, { fresh: true, signal }).catch(async error => {
          signal?.throwIfAborted();
          if (error?.name === 'AbortError') throw error;
          timeOffSettingsUnavailable.push(destination.id);
          return timeOffSettingsForDestination(destination.id).catch(() => ({ config: normalizeTimeOffConfig() }));
        }),
      ]);
      timeOffConfigs[destination.id] = settings.config;
      return records;
    }, { signal: controller.signal });
    loadCoordinator.assertCurrent(loadEpoch);
    const users = [...new Set(Object.values(currentUsers).filter(Boolean))];
    const tracking = await store.getTrackingSnapshot();
    loadCoordinator.assertCurrent(loadEpoch);
    const pendingWrites = destinations.flatMap(destination => (tracking.destinationStates?.entries?.[destination.id]?.pendingWrites ?? [])
      .map(({ operation, status, stage, conflictReason }) => ({
        destinationId: destination.id, operation, status, stage,
        ...(conflictReason ? { conflictReason } : {}),
      })));
    return {
      configured: true,
      sourceRepositories: destinations.map(destination => destination.label),
      currentUsers, currentUser: users[0] || '',
      ...loaded,
      pendingWrites, pendingCount: pendingWrites.length,
      timeOffSettingsUnavailable,
      partial: loaded.partial || pendingWrites.length > 0 || timeOffSettingsUnavailable.length > 0,
      records: classifyTimeOffRecords(loaded.records.map(withoutInternalMetadata), timeOffConfigs),
      billing: await store.getLocalPreferences(),
    };
  })();
  reportLoads.set(loadKey, { controller, promise });
  try {
    const result = await promise;
    if (result.configured && !message.payload?.destinationIds) await store.savePageSnapshot('reports', pageSnapshotScope(snapshot, message.payload || {}, 'reports'), result, startedAt)
      .catch(() => { /* caching is optional; never discard a completed read */ });
    return result;
  }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function loadTeamTimeOff(message, sender, extensionOrigin) {
  const startedAt = Math.max(Date.now(), (loadTeamTimeOff.lastStartedAt ?? 0) + 1);
  loadTeamTimeOff.lastStartedAt = startedAt;
  const keys = Object.keys(message).sort().join(',');
  if (sender?.url !== extensionOrigin + 'src/time-off/time-off.html'
      || !['endDate,startDate,type', 'endDate,refresh,startDate,type'].includes(keys)
      || (keys.includes('refresh') && message.refresh !== true)) {
    throw new Error('Only Time off can load the team calendar.');
  }
  const year = typeof message.startDate === 'string' ? message.startDate.slice(0, 4) : '';
  if (!/^[0-9]{4}$/.test(year) || Number(year) < 1
      || message.startDate !== year + '-01-01' || message.endDate !== year + '-12-31') {
    throw new Error('Select one calendar year for team time off.');
  }
  const range = { startDate: message.startDate, endDate: message.endDate };
  const loadEpoch = await loadCoordinator.beginLoad();
  const snapshot = await configuredSnapshot({ localOnly: true });
  loadCoordinator.assertCurrent(loadEpoch);
  const destinations = selectReadDestinations(snapshot);
  if (!snapshot.auth || !destinations.length) return { configured: false, entries: [] };
  const scope = teamTimeOffCacheScope(snapshot, destinations);
  const cacheRevision = await getTeamTimeOffCacheRevision(timeOffCacheBackend);
  loadCoordinator.assertCurrent(loadEpoch);
  if (message.refresh !== true) {
    const cached = await readCachedTeamTimeOff(timeOffCacheBackend, scope, year).catch(() => null);
    loadCoordinator.assertCurrent(loadEpoch);
    if (cached) return cached;
  }
  const configs = {};
  const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
    const settings = await timeOffSettingsForDestination(destination.id, { fresh: true, signal });
    configs[destination.id] = settings.config;
    if (!settings.config.taskUrls.length) return [];
    const reports = new ReportService({ github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation });
    // A year can cover many user branches. Refuse an incomplete scan rather
    // than silently suggesting a day has fewer people off than it really does.
    return reports.loadRepositoryRange(range, {
      defaultBranch: destination.defaultBranch || destination.branch || 'main',
      includeStorageMetadata: true, signal,
      budgets: { maxUsers: 500, maxTotalFiles: 6500, maxTotalBytes: 350 * 1024 * 1024,
        maxTotalRecords: 1_000_000 },
    });
  });
  const result = {
    configured: true, partial: loaded.partial, readStatus: loaded.readStatus,
    entries: classifyTimeOffRecords(loaded.records.map(withoutInternalMetadata), configs)
      .filter(entry => entry.isTimeOff),
  };
  loadCoordinator.assertCurrent(loadEpoch);
  await saveCachedTeamTimeOff(timeOffCacheBackend, scope, year, result, startedAt, {
    expectedRevision: cacheRevision, expectedGeneration: snapshot.generation,
  }).catch(() => {});
  loadCoordinator.assertCurrent(loadEpoch);
  return result;
}

async function loadMyTimeOff(message, sender, extensionOrigin) {
  if (sender?.url !== extensionOrigin + 'src/time-off/time-off.html'
      || !['type', 'refresh,type'].includes(Object.keys(message).sort().join(','))
      || (Object.hasOwn(message, 'refresh') && message.refresh !== true)) {
    throw new Error('Only Time off can load personal time off.');
  }
  // My time off must include complete groups, including dates years in the
  // past or future. Bound the file scan instead of silently clipping by date.
  const range = { startDate: '0001-01-01', endDate: '9999-12-31' };
  const loadEpoch = await loadCoordinator.beginLoad();
  const snapshot = await configuredSnapshot({ localOnly: true });
  const destinations = selectReadDestinations(snapshot);
  if (!snapshot.auth || !destinations.length) return { configured: false, entries: [], repositories: [] };
  const configs = {}, currentUsers = {}, cachedDestinations = new Set(), personalDestinations = new Set();
  const incompleteDestinations = new Set();
  loadCoordinator.assertCurrent(loadEpoch);
  const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
    const user = await destinationUser(destination, snapshot.auth);
    if (!user) throw new Error('Tracking identity is unavailable.');
    currentUsers[destination.id] = user;
    const tracker = await trackerForDestination(destination.id, { localOnly: true });
    const revision = await tracker.getTimeOffRevision();
    const cachedSettings = await timeOffSettingsForDestination(destination.id);
    if (message.refresh !== true && cachedSettings.cached) {
      const local = await tracker.getLocalTimeOffRecords(cachedSettings.config.taskUrls);
      if (local.complete) {
        configs[destination.id] = cachedSettings.config;
        cachedDestinations.add(destination.id);
        personalDestinations.add(destination.id);
        return local.records;
      }
    }
    let settings;
    try {
      settings = await timeOffSettingsForDestination(destination.id, { fresh: true, signal });
      configs[destination.id] = settings.config;
      const reports = new ReportService({ github: githubForConfig(destination), cache: store,
        cacheGeneration: snapshot.generation });
      const records = settings.config.taskUrls.length ? await reports.loadUserRange(range, user, {
        includeStorageMetadata: true, signal,
      }, { maxFiles: 240, maxBytes: 100 * 1024 * 1024, maxRecords: 500_000 }) : [];
      loadCoordinator.assertCurrent(loadEpoch);
      if (await tracker.rememberTimeOffOccupancy(records, {
        taskUrls: settings.config.taskUrls, expectedRevision: revision,
      })) {
        personalDestinations.add(destination.id);
        return (await tracker.getLocalTimeOffRecords(settings.config.taskUrls)).records;
      }
      // A newer remote commit or refresh superseded this read. Use the
      // newer local projection instead of resurrecting the old history.
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      loadCoordinator.assertCurrent(loadEpoch);
      settings ??= cachedSettings;
      configs[destination.id] = settings.config;
    }
    const local = await tracker.getLocalTimeOffRecords(settings.config.taskUrls);
    cachedDestinations.add(destination.id);
    incompleteDestinations.add(destination.id);
    if (local.complete) personalDestinations.add(destination.id);
    return local.records;
  });
  loadCoordinator.assertCurrent(loadEpoch);
  return {
    configured: true, partial: loaded.partial || incompleteDestinations.size > 0,
    readStatus: loaded.readStatus.map(item => cachedDestinations.has(item.destinationId)
      ? { ...item, status: 'cached' } : item),
    personalDestinations: [...personalDestinations], currentUsers,
    repositories: destinations.map(destination => ({
      id: destination.id, label: destination.label || (destination.owner + '/' + destination.repo),
      taskUrls: configs[destination.id]?.taskUrls ?? [],
    })),
    entries: classifyTimeOffRecords(loaded.records.map(({ _record, ...entry }) => entry), configs)
      .filter(entry => entry.isTimeOff),
  };
}

async function loadTaskParticipants(message, sender, extensionOrigin) {
  const loadEpoch = await loadCoordinator.beginLoad();
  await store.ensureDataVersion(5); loadCoordinator.assertCurrent(loadEpoch);
  const snapshot = await configuredSnapshot({ localOnly: true }); loadCoordinator.assertCurrent(loadEpoch);
  const taskUrl = taskUrlForParticipantLoad(message.taskUrl, sender, extensionOrigin);
  const { auth } = snapshot, destinations = selectReadDestinations(snapshot, message.payload || {});
  if (!auth || !destinations.length) return { configured: false, taskUrl, complete: false, participants: [] };
  const requestOwner = sender?.documentId ?? sender?.tab?.id ?? sender?.url ?? 'content';
  const loadKey = `all:participants:${requestOwner}`, previous = reportLoads.get(loadKey);
  if (previous) {
    previous.controller.abort();
    await previous.promise.catch(() => {});
    loadCoordinator.assertCurrent(loadEpoch);
  }
  const controller = new AbortController();
  const promise = (async () => {
    const timerStates = new Map(), currentUsers = {};
    const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
      loadCoordinator.assertCurrent(loadEpoch);
      const user = await destinationUser(destination, auth);
      if (!user) throw Object.assign(new Error('Tracking identity is unavailable.'), { code: 'identity_unavailable' });
      currentUsers[destination.id] = user;
      const tracker = await trackerForDestination(destination.id, { localOnly: true });
      await tracker.getState({ refresh: true, signal });
      signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
      const records = await new ReportService({ github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation })
        .loadRepositoryTask(taskUrl, { defaultBranch: destination.defaultBranch || destination.branch || 'main', signal });
      timerStates.set(destination.id, await tracker.getState());
      return records;
    }, { signal: controller.signal, merge: mergeDestinationTaskSummaries });
    loadCoordinator.assertCurrent(loadEpoch);
    const activeEntry = [...timerStates.entries()].find(([, state]) => state.active);
    const active = activeEntry ? annotateDestinationRecord(activeEntry[1].active, destinations.find(item => item.id === activeEntry[0])) : null;
    const pendingWrites = [...timerStates.entries()].flatMap(([destinationId, state]) => (state.pendingWrites || []).map(operation => ({ ...operation, destinationId })));
    return {
      configured: true, taskUrl, complete: !loaded.partial,
      participants: aggregateTaskParticipants(loaded.records, { taskUrl, active, pendingWrites }),
      currentUsers, readStatus: loaded.readStatus, partial: loaded.partial, conflicts: loaded.conflicts,
    };
  })();
  reportLoads.set(loadKey, { controller, promise });
  try { return await promise; }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function analyticsBranches(config, github, auth, team) {
  const owner = /^clockoli\/users\/([1-9]\d*)$/.exec(config.branch)?.[1];
  const expected = config.restoredStorageUserId ?? auth.githubUserId;
  const own = owner && (expected == null || owner === String(expected))
    ? [{ id: owner, branch: config.branch, github, login: await destinationUser(config, auth) }] : [];
  if (!team || auth.mode === 'pat') return own;
  const users = await discoverUserStorageBranches(
    github.forBranch(config.defaultBranch || config.branch, 'default'),
    { signal: AbortSignal.timeout(15000), cache: store, concurrency: 4 },
  );
  const indexed = new Map(own.map(user => [user.branch, user]));
  for (const user of users) indexed.set(user.branch, { ...user, id: String(user.id) });
  return [...indexed.values()];
}

function appendAnalyticsHuman(result, scopedHuman, projection, config, member, firstTask) {
  const indices = new Map(projection.tasks.flatMap((task, index) => task.url ? [[task.url, index + firstTask]] : []));
  for (const row of scopedHuman) {
    const url = row.taskUrl;
    if (!url) continue;
    if (!indices.has(url)) {
      indices.set(url, result.tasks.length);
      result.tasks.push({ kind: 'url', id: 'url:' + url, url, title: row.taskTitle || url, owner: member.id,
        destinationId: config.id, humanAvailable: true });
    }
    result.human.push({ task: indices.get(url), owner: member.id, start: Date.parse(row.startedAt), end: Date.parse(row.endedAt) });
  }
}

async function loadGitTaskWork(range, analytics = false) {
  const snapshot = await configuredSnapshot({ localOnly: true });
  const { auth } = snapshot;
  if (!auth) return null;
  const end = Date.now();
  range ??= { start: end - 30 * 86400000, end };
  const result = { source: 'git', from: range.start, to: range.end, generated: null, tasks: [], work: [],
    revisions: [], stale: false, unavailable: false };
  const configs = selectReadDestinations(snapshot);
  if (analytics) Object.assign(result, { human: [], people: [], storage: configs.map(({id,label}) => ({id,label})),
    incompleteOwners: [], configured: configs.length > 0, teamSupported: auth.mode !== 'pat' });
  const branches = new Set();
  for (const config of configs) {
    if (!config.repoId) continue;
    const github = githubForConfig(config);
    let members;
    try {
      members = await analyticsBranches(config, github, auth, analytics && range.team);
    } catch {
      result.unavailable = true;
      result.humanUnavailable = true;
      members = await analyticsBranches(config, github, auth, false);
    }
    if (members.length > 24) {
      // Preserve the personal result even where the full team exceeds the interactive read budget.
      result.unavailable = true;
      result.humanUnavailable = true;
      members = await analyticsBranches(config, github, auth, false);
    }
    for (const member of members) {
      const key = JSON.stringify([config.repoId, member.branch]);
      if (branches.has(key)) continue;
      branches.add(key);
      const authority = JSON.stringify([snapshot.authGeneration, snapshot.generation, config.id]);
      let ai;
      try {
        ai = await gitAI.load(member.github, key, authority);
      } catch {
        result.unavailable = true;
        // For an unreadable branch do not request or retain its human data either.
        if (analytics) result.humanUnavailable = true;
        continue;
      }
      result.revisions.push(ai.revision);
      result.stale ||= ai.stale;
      if (analytics && !result.people.some(person => person.id === member.id)) {
        result.people.push({ id: member.id, label: member.login || 'Connected user', own: config.branch === member.branch });
      }
      if (!ai.records.length && !analytics) continue;
      for (const r of ai.records) result.generated = Math.max(result.generated ?? 0, r.updated);
      const human = member.login ? await new ReportService({ github: member.github, cache: store, cacheGeneration: snapshot.generation })
        .loadUserRange({ startDate: '0001-01-01', endDate: new Date(Math.min(253402300799999, range.end + 86400000)).toISOString().slice(0, 10) },
          member.login, { signal: AbortSignal.timeout(10000) }, { maxFiles: 240, maxBytes: 100 * 1024 * 1024, maxRecords: 500000 }).catch(() => null) : null;
      if (analytics && human == null) result.incompleteOwners.push(member.id);
      const scoped = human?.filter(row => (!analytics || row.actor?.kind === 'human') &&
        Date.parse(row.endedAt) > range.start && Date.parse(row.startedAt) < range.end)
        .map(row => ({ ...row, startedAt: new Date(Math.max(range.start, Date.parse(row.startedAt))).toISOString(),
          endedAt: new Date(Math.min(range.end, Date.parse(row.endedAt))).toISOString() })) ?? [];
      const prefix = analytics ? key + ':' : config.id + ':';
      const projection = projectAI(ai.records, scoped, prefix, range);
      const firstTask = result.tasks.length;
      result.tasks.push(...projection.tasks.map(task => ({ ...task, destinationId: config.id, humanAvailable: human != null,
        ...(analytics && { owner: member.id }) })));
      for (const row of projection.work) result.work.push({ ...row, tasks: row.tasks.map(id => firstTask + id),
        ...(analytics && { owner: member.id }) });
      if (analytics) appendAnalyticsHuman(result, scoped, projection, config, member, firstTask);
    }
  }
  if (analytics && configs.length && !branches.size) {
    result.unavailable = true;
    result.humanUnavailable = true;
  }
  const current = await configuredSnapshot({ localOnly: true });
  if (!current.auth || current.authGeneration !== snapshot.authGeneration || current.generation !== snapshot.generation) return null;
  return result;
}

async function loadTimes(message, sender) {
  const requestedRange = message.payload || {};
  const start = typeof requestedRange.startDate === 'string' ? new Date(`${requestedRange.startDate}T00:00:00Z`) : null;
  const end = typeof requestedRange.endDate === 'string' ? new Date(`${requestedRange.endDate}T00:00:00Z`) : null;
  const weekly = start && end && Number.isFinite(start.getTime()) && Number.isFinite(end.getTime())
    && start.getUTCDay() === 1 && end.getTime() - start.getTime() === 6 * 86_400_000;
  // Monthly files are partitioned by start date, with no index on end date. A long record may begin before Sunday.
  const readRange = weekly ? { ...requestedRange, startDate: '0001-01-01' } : requestedRange;
  const weekStart = weekly ? new Date(`${requestedRange.startDate}T00:00:00`).getTime() : null;
  const loadEpoch = await loadCoordinator.beginLoad();
  await store.ensureDataVersion(5); loadCoordinator.assertCurrent(loadEpoch);
  const snapshot = await configuredSnapshot({ localOnly: true }); loadCoordinator.assertCurrent(loadEpoch);
  const { auth } = snapshot, destinations = selectReadDestinations(snapshot, message.payload || {});
  if (!auth || !destinations.length) return { configured: false, recent: [] };
  const requestOwner = sender?.documentId ?? sender?.tab?.id ?? sender?.url ?? 'extension';
  const loadKey = `all:times:${requestOwner}${message.agentMatching === true ? ':agent-matching' : message.search === true ? ':search' : ''}`, previous = reportLoads.get(loadKey);
  if (previous) {
    previous.controller.abort();
    await previous.promise.catch(() => {});
    loadCoordinator.assertCurrent(loadEpoch);
  }
  const controller = new AbortController();
  const promise = (async () => {
    const recoveries = new Map(), currentUsers = {}, timeOffConfigs = {}, timeOffSettingsUnavailable = [];
    const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
      signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
      const user = await destinationUser(destination, auth);
      if (!user) throw Object.assign(new Error('Tracking identity is unavailable.'), { code: 'identity_unavailable' });
      currentUsers[destination.id] = user;
      const reports = new ReportService({
        github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation,
        onProgress: progress => emitReportProgress(message.payload?.requestId, { ...progress, destinationId: destination.id }),
      });
      const recent = await reports.loadUserRange(readRange, user, { includeStorageMetadata: true, signal }, {
        maxFiles: weekly ? 240 : 120, maxBytes: 100 * 1024 * 1024, maxRecords: 500000,
      });
      const settings = await timeOffSettingsForDestination(destination.id, { fresh: true, signal }).catch(async error => {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        timeOffSettingsUnavailable.push(destination.id);
        return timeOffSettingsForDestination(destination.id).catch(() => ({ config: { version: 1, taskUrls: [] } }));
      });
      timeOffConfigs[destination.id] = settings.config;
      const tracker = await trackerForDestination(destination.id, { localOnly: true });
      // Apply pending edits before filtering: they may move intervals into or out of the week.
      const projected = await tracker.projectActivityRecords(recent, weekly ? {} : requestedRange);
      recoveries.set(destination.id, projected.recovery);
      return weekly ? projected.records.filter(entry => entry.entryDate <= requestedRange.endDate
        && (entry.entryDate >= requestedRange.startDate || new Date(entry.endedAt).getTime() > weekStart))
        : projected.records;
    }, { signal: controller.signal });
    loadCoordinator.assertCurrent(loadEpoch);
    // Recovery summaries omit operation payloads; use the current local queue.
    const local = await store.getTrackingSnapshot();
    loadCoordinator.assertCurrent(loadEpoch);
    const pendingWrites = [...recoveries.entries()].flatMap(([destinationId]) =>
      (local.destinationStates.entries[destinationId]?.pendingWrites ?? [])
        .map(operation => safePendingProjection(operation, destinationId, { includeDetails: true })));
    return {
      configured: true,
      recent: classifyTimeOffRecords(loaded.records.map(({ _record, ...record }) => record), timeOffConfigs)
        .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)),
      pendingWrites, pendingCount: pendingWrites.length,
      remoteWriteConfirmed: !loaded.partial && !(loaded.conflicts?.length)
        && [...recoveries.entries()].every(([destinationId, recovery]) => recovery.remoteWriteConfirmed === true
          || (!(recovery.pendingWrites?.length) && !loaded.records.some(record => record.destinationId === destinationId))),
      currentUsers, readStatus: loaded.readStatus, partial: loaded.partial, conflicts: loaded.conflicts, timeOffSettingsUnavailable,
    };
  })();
  reportLoads.set(loadKey, { controller, promise });
  try { return await promise; }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function loadMergeTasks(message, sender) {
  const payload = message.payload || {};
  const loadEpoch = await loadCoordinator.beginLoad();
  await store.ensureDataVersion(5);
  const snapshot = await configuredSnapshot({ localOnly: true });
  loadCoordinator.assertCurrent(loadEpoch);
  const { auth } = snapshot, destinations = selectReadDestinations(snapshot, payload);
  if (!auth || destinations.length !== 1) throw new Error('Choose one time repository before merging tasks.');
  const destination = destinations[0];
  if (payload.selectedUsers !== undefined && (!Array.isArray(payload.selectedUsers)
      || payload.selectedUsers.some(user => typeof user !== 'string'))) throw new Error('Invalid people selection.');
  const loadKey = `all:merge-tasks:${sender?.documentId ?? sender?.tab?.id ?? sender?.url ?? 'extension'}`;
  const previous = reportLoads.get(loadKey);
  previous?.controller.abort();
  const controller = new AbortController();
  const promise = (async () => {
    await previous?.promise.catch(() => {});
    controller.signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
    const currentUser = await destinationUser(destination, auth);
    const reports = new ReportService({ github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation,
      onProgress: progress => emitReportProgress(payload.requestId, { ...progress, destinationId: destination.id }) });
    const result = await reports.loadMergeTaskCatalog(payload, {
      defaultBranch: destination.defaultBranch || destination.branch || 'main',
      currentUser, selectedUsers: payload.selectedUsers, signal: controller.signal,
    });
    controller.signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
    const local = await store.destinationStore(destination.id).getState();
    controller.signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
    return { ...result, configured: true, currentUsers: { [destination.id]: currentUser },
      pendingCount: local.pendingWrites?.length || 0,
      tasks: result.tasks.map(task => ({ ...task, destinationIds: [destination.id] })) };
  })();
  reportLoads.set(loadKey, { controller, promise });
  try { return await promise; }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function loadTasks(message, sender) {
  if (message.payload?.mergePreview === true) return loadMergeTasks(message, sender);
  const startedAt = Date.now();
  const loadEpoch = await loadCoordinator.beginLoad();
  await store.ensureDataVersion(5);
  loadCoordinator.assertCurrent(loadEpoch);
  const snapshot = await configuredSnapshot({ localOnly: true });
  loadCoordinator.assertCurrent(loadEpoch);
  const { auth, generation } = snapshot, destinations = selectReadDestinations(snapshot, message.payload || {});
  if (!auth || !destinations.length) return { configured: false, tasks: [], active: null, pendingWrites: [] };
  const requestOwner = sender?.tab?.id ?? sender?.url ?? 'extension';
  const loadKey = `all:tasks:${requestOwner}`, previous = reportLoads.get(loadKey);
  if (previous) {
    previous.controller.abort();
    await previous.promise.catch(() => {});
    loadCoordinator.assertCurrent(loadEpoch);
  }
  const controller = new AbortController();
  const promise = (async () => {
    const timerStates = new Map(), metadata = new Map(), currentUsers = {}, timeOffConfigs = {}, timeOffSettingsUnavailable = [];
    const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
      loadCoordinator.assertCurrent(loadEpoch);
      const { tracker } = await contextForDestination(destination.id, { localOnly: true });
      const user = await destinationUser(destination, auth);
      if (!user) throw Object.assign(new Error('Tracking identity is unavailable.'), { code: 'identity_unavailable' });
      currentUsers[destination.id] = user;
      await tracker.getState({ refresh: true, signal });
      signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
      const reports = new ReportService({
        github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation,
        onProgress: progress => emitReportProgress(message.payload?.requestId, { ...progress, destinationId: destination.id }),
      });
      const [records, settings] = await Promise.all([
        message.payload?.includeAllUsers
          ? reports.loadRepositoryRange(message.payload || {}, { defaultBranch: destination.branch || 'main', signal, includeStorageMetadata: true })
          : reports.loadUserRange(message.payload || {}, user, { signal, includeStorageMetadata: true }),
        timeOffSettingsForDestination(destination.id, { fresh: true, signal }).catch(async error => {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        timeOffSettingsUnavailable.push(destination.id);
        return timeOffSettingsForDestination(destination.id).catch(() => ({ config: { version: 1, taskUrls: [] } }));
      }),
      ]);
      timeOffConfigs[destination.id] = settings.config;
      const state = await tracker.getState();
      timerStates.set(destination.id, state);
      const issueValues = records.flatMap(record => record.issue ? [record.issue] : []);
      if (state.active?.issue) issueValues.push(state.active.issue);
      const issues = [...new Map(issueValues.map(issue => [issue.url, issue])).values()];
      const repositoryKey = `${destination.owner}/${destination.repo}@${destination.branch || 'main'}`;
      const details = await new TaskMetadataService({
        github: githubForConfig(destination), cache: store, configurationGeneration: generation,
        scopeKey: `${repositoryKey}:${user}:g${generation}`,
      }).load(issues, { signal });
      for (const [url, value] of details) if (!metadata.has(url)) metadata.set(url, value);
      return records;
    }, { signal: controller.signal });
    loadCoordinator.assertCurrent(loadEpoch);
    const activeEntry = [...timerStates.entries()].find(([, state]) => state.active);
    const active = activeEntry ? annotateDestinationRecord(activeEntry[1].active, destinations.find(item => item.id === activeEntry[0])) : null;
    const pendingWrites = [...timerStates.entries()].flatMap(([destinationId, state]) => {
      const destination = destinations.find(item => item.id === destinationId);
      return (state.pendingWrites || []).map(operation => ({
        ...operation, destinationId, timeRepository: destination?.label || `${destination?.owner}/${destination?.repo}`,
        ...(operation.entry ? { entry: { ...operation.entry, destinationId, timeRepository: destination?.label || `${destination?.owner}/${destination?.repo}` } } : {}),
      }));
    });
    const availableUsers = [...new Set(loaded.records.map(record => String(record?.user || '').trim()).filter(Boolean))].sort((left, right) => left.localeCompare(right));
    const requestedUsers = Array.isArray(message.payload?.selectedUsers) ? message.payload.selectedUsers : Object.values(currentUsers);
    const selectedUsers = requestedUsers.filter(user => availableUsers.includes(user));
    return {
      configured: true,
      sourceRepositories: destinations.map(destination => destination.label),
      currentUsers,
      availableUsers,
      tasks: aggregateTrackedTasks(
        loaded.records.filter(record => !isTimeOffTask(record.taskUrl, timeOffConfigs[record.destinationId]))
          .map(withoutInternalMetadata), {
          currentUsers: selectedUsers, metadata,
          active: active && !isTimeOffTask(active.taskUrl, timeOffConfigs[active.destinationId]) ? active : null,
          pendingWrites: pendingWrites.map(operation => {
            const config = timeOffConfigs[operation.destinationId];
            if (operation.operation === 'bulkAddTimes') return {
              ...operation, entries: (operation.entries ?? []).filter(entry => !isTimeOffTask(entry.taskUrl, config)),
            };
            if (operation.entry && isTimeOffTask(operation.entry.taskUrl, config)) return { ...operation, entry: null };
            return operation;
          }),
          startDate: message.payload?.startDate, endDate: message.payload?.endDate,
        }),
      active, pendingWrites,
      readStatus: loaded.readStatus, partial: loaded.partial || timeOffSettingsUnavailable.length > 0, conflicts: loaded.conflicts, timeOffSettingsUnavailable,
    };
  })();
  reportLoads.set(loadKey, { controller, promise });
  try {
    const result = await promise;
    if (result.configured && !message.payload?.destinationIds && !message.payload?.includeAllUsers && !message.payload?.selectedUsers)
      await store.savePageSnapshot('tasks', pageSnapshotScope(snapshot, message.payload || {}, 'tasks'), result, startedAt)
        .catch(() => { /* caching is optional; never discard a completed read */ });
    return result;
  }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function searchTasks(sender, query = '', { refresh = false, includeImported = false, destinationId = null, waitForConfiguration = true } = {}) {
  const loadEpoch = await loadCoordinator.beginLoad({ wait: waitForConfiguration });
  await store.ensureDataVersion(5); loadCoordinator.assertCurrent(loadEpoch);
  const snapshot = await configuredSnapshot({ localOnly: true }); loadCoordinator.assertCurrent(loadEpoch);
  const { auth } = snapshot, destinations = selectReadDestinations(snapshot,
    destinationId ? { destinationIds: [destinationId] } : {});
  if (!auth || !destinations.length) return { configured: false, tasks: [] };
  const scope = { generation: snapshot.generation ?? 0, authGeneration: snapshot.authGeneration ?? 0,
    repositories: destinations.map(destination => `${destination.id}@${destination.owner}/${destination.repo}@${destination.defaultBranch || destination.branch || 'main'}`) };
  const searchText = query.trim().toLowerCase();
  const requestOwner = sender?.documentId ?? sender?.url ?? 'extension';
  const loadKey = `all:task-search:${requestOwner}`, previous = reportLoads.get(loadKey);
  if (previous) {
    previous.controller.abort();
    await previous.promise.catch(() => {});
    loadCoordinator.assertCurrent(loadEpoch);
  }
  const controller = new AbortController();
  const promise = (async () => {
    const requestedAt = Date.now();
    const budgets = { maxFiles: 120, maxBytes: 20 * 1024 * 1024, maxRecords: 50000,
      maxUsers: Math.max(1, Math.floor(100 / destinations.length)),
      maxTotalFiles: Math.max(1, Math.floor(500 / destinations.length)),
      maxTotalBytes: Math.max(1, Math.floor(60 * 1024 * 1024 / destinations.length)),
      maxTotalRecords: Math.max(1, Math.floor(100000 / destinations.length)) };
    const tracking = await store.getTrackingSnapshot();
    const cacheRevision = await store.getTaskSearchRevision();
    const cacheDirty = await store.isTaskSearchDirty();
    const hasPending = destinations.some(destination =>
      tracking.destinationStates?.entries?.[destination.id]?.pendingWrites?.length);
    const cached = searchText && !refresh ? await store.getTaskSearchCache?.(scope) : null;
    const cachedTasks = cached && taskCandidates(cached.indexTasks.map(task => ({ ...task, taskTitle: task.title })));
    // Preserve imported identities internally for the explicitly scoped historical
    // entry editor, but never return them in ordinary Add time / Top tasks search.
    const searchable = tasks => includeImported ? tasks : tasks.filter(task => isUrlTaskIdentity(task.taskUrl));
    const hit = cachedTasks && searchable(cachedTasks)
      .some(task => `${task.title} ${task.taskUrl}`.toLowerCase().includes(searchText));
    // A recent complete catalog also proves a miss: do not rescan every branch
    // after each keystroke. Pending local changes are projected below.
    const recent = cached && Number.isFinite(cached.refreshedAt)
      && requestedAt >= cached.refreshedAt && requestedAt - cached.refreshedAt < 60_000;
    const useCached = Boolean(hit || recent);
    const indexed = useCached ? { indexTasks: cached.indexTasks, records: cachedTasks,
      readStatus: cached.readStatus, partial: false, conflicts: [], fallback: false }
      : await loadDestinationRecords(destinations, async (destination, signal) => {
        signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
        const reports = new ReportService({ github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation, concurrency: 10 });
        const catalog = await reports.loadRepositoryTaskCatalog({
          defaultBranch: destination.defaultBranch || destination.branch || 'main', signal, budgets,
        });
        return [catalog];
      }, { signal: controller.signal, merge: mergeTaskCatalogIndexes });
    if (!indexed.fallback) {
      loadCoordinator.assertCurrent(loadEpoch);
      if (!useCached && !hasPending && !directCompletedWrites && (!cacheDirty || refresh)
          && !indexed.partial && !indexed.conflicts.length) {
        const saved = await store.saveTaskSearchCache?.({ version: 2, scope, refreshedAt: requestedAt, indexTasks: indexed.indexTasks,
          readStatus: indexed.readStatus }, scope, cacheRevision);
        if (saved === false) throw new DOMException('Task search configuration changed.', 'AbortError');
        loadCoordinator.assertCurrent(loadEpoch);
      }
      if (hasPending) {
        const projected = [], pendingFailures = [];
        for (const destination of destinations) {
          if (!tracking.destinationStates?.entries?.[destination.id]?.pendingWrites?.length) continue;
          try {
            const tracker = await trackerForDestination(destination.id, { localOnly: true });
            const { records, replacedRecordIds } = await tracker.projectActivityRecords([]);
            projected.push({ destination, records, replacedRecordIds });
          } catch (error) {
            if (error?.name === 'AbortError' || controller.signal.aborted) throw error;
            pendingFailures.push(destination.id);
          }
        }
        const pending = mergeDestinationRecords(projected, destinations.map(destination => destination.id));
        const replaced = new Map(projected.map(item => [item.destination.id, new Set(item.replacedRecordIds)]));
        const cached = indexed.indexTasks.filter(task => task.recordIds.some(id => !replaced.get(task.destinationId)?.has(id)))
          .map(task => ({ taskUrl: task.taskUrl,
            taskTitle: task.recordIds.some(id => replaced.get(task.destinationId)?.has(id))
              && (!task.titleSourceId || replaced.get(task.destinationId).has(task.titleSourceId)) ? '' : task.title,
            destinationId: task.destinationId, timeRepository: task.timeRepository }));
        return { configured: true, tasks: searchable(taskCandidates([...cached, ...pending.records])),
          readStatus: indexed.readStatus, partial: true, conflicts: [...indexed.conflicts, ...pending.conflicts],
          ...(pendingFailures.length ? { pendingProjectionUnavailable: true } : {}) };
      }
      if (useCached && await store.getTaskSearchRevision() !== cacheRevision) {
        throw new DOMException('Task search changed during the read.', 'AbortError');
      }
      return { configured: true, tasks: searchable(indexed.records), readStatus: indexed.readStatus,
        partial: indexed.partial, conflicts: indexed.conflicts };
    }
    const loaded = await loadDestinationRecords(destinations, async (destination, signal) => {
      signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
      const reports = new ReportService({ github: githubForConfig(destination), cache: store, cacheGeneration: snapshot.generation, concurrency: 2 });
      const records = await reports.loadRepositoryRange({ startDate: '0001-01-01', endDate: '9999-12-31' }, {
        defaultBranch: destination.defaultBranch || destination.branch || 'main', signal, includeStorageMetadata: true,
        budgets, preserveDuplicateIds: true,
      });
      const tracker = await trackerForDestination(destination.id, { localOnly: true });
      const projected = await tracker.projectActivityRecords(records);
      signal.throwIfAborted(); loadCoordinator.assertCurrent(loadEpoch);
      // The pending overlay coalesces IDs for Activity; retain every original
      // collision so the exact-search merge can reject divergent bodies.
      const seen = new Set();
      const duplicateBodies = records.filter(record => {
        if (seen.has(record.id)) return true;
        seen.add(record.id); return false;
      });
      return [...projected.records, ...duplicateBodies];
    }, { signal: controller.signal, merge: (results, order) => mergeDestinationRecords(results, order, {
      rejectSameDestinationDuplicates: true,
    }) });
    loadCoordinator.assertCurrent(loadEpoch);
    return { configured: true, tasks: searchable(taskCandidates(loaded.records)),
      readStatus: loaded.readStatus, partial: loaded.partial, conflicts: loaded.conflicts };
  })().catch(error => {
      if (error?.code === 'all_destinations_failed'
          && error.readStatus?.some(item => item.error?.code === 'task_scan_budget')) {
        const limited = new Error('Task search exceeds the safe history limit. Results are unavailable; contact your repository administrator.');
        limited.code = 'task_scan_budget';
        throw limited;
      }
      throw error;
  });
  reportLoads.set(loadKey, { controller, promise });
  try { return await promise; }
  finally { if (reportLoads.get(loadKey)?.promise === promise) reportLoads.delete(loadKey); }
}

async function cancelReports(channel = null) {
  const active = [...reportLoads.entries()]
    .filter(([key]) => !channel || key.endsWith(`:${channel}`))
    .map(([, value]) => value);
  for (const { controller } of active) controller.abort();
  await Promise.allSettled(active.map(({ promise }) => promise));
}

let activeDeviceFlow = null;
function deviceFlow() {
  activeDeviceFlow ||= new DeviceFlowService({ clientId: GITHUB_APP_CLIENT_ID, store });
  return activeDeviceFlow;
}

const DIRECT_DEVICE_FLOW_MESSAGES = new Set([
  'START_DEVICE_FLOW', 'OPEN_DEVICE_FLOW_PAGE', 'POLL_DEVICE_FLOW', 'CANCEL_DEVICE_FLOW', 'CANCEL_GITHUB_APP_SETUP',
]);

const READ_RETRY_MESSAGES = new Set([
  'LOAD_REPORT', 'LOAD_TASK_PARTICIPANTS', 'LOAD_TASKS', 'LOAD_TIMES', 'LOAD_RECENT', 'SEARCH_TASKS',
  'GET_STATE', 'GET_PAGE_STATE', 'GET_STOPPED_OVERLAP', 'GET_ACTIVE_START_CONFLICT',
  'GET_PENDING_COMPLETION_CONFLICT', 'GET_QUEUED_START_RECOVERY', 'GET_EXCHANGE_RATES', 'GET_ONBOARDING_STATE',
  'RESUME_DEVICE_FLOW', 'DISCOVER_REPOSITORIES',
]);

const RECOVERABLE_REPOSITORY_MESSAGES = new Set([
  'LOAD_REPORT', 'LOAD_TASK_PARTICIPANTS', 'LOAD_TASKS', 'LOAD_TIMES', 'SEARCH_TASKS', 'GET_STATE', 'GET_PAGE_STATE', 'START', 'SWITCH_TASK', 'STOP', 'DISCARD_ACTIVE', 'SYNC',
  'LOAD_RECENT', 'BULK_ADD_TIMES', 'ADD_TIME', 'ADD_DAY_RANGE', 'EDIT_ENTRIES', 'EDIT_ACTIVE_START', 'QUEUE_ENTRY_EDIT', 'QUEUE_ENTRIES_EDIT', 'QUEUE_ACTIVE_START_EDIT', 'DELETE_ENTRY', 'RESOLVE_PENDING',
  // Destination-scoped conflict actions must be explicitly rechecked rather
  // than replayed after recovery of the default repository.
]);

async function withCurrentRepositoryRecovery(message, operation) {
  if (!RECOVERABLE_REPOSITORY_MESSAGES.has(message?.type)) return operation();
  const baseline = await configuredSnapshot({ localOnly: true });
  if (baseline.auth?.mode !== 'github_app' || !baseline.config?.repoId) return operation();
  return withRepositoryRecovery(operation, {
    shouldRecover: async () => true,
    recover: async () => {
      let recovered = false;
      await loadCoordinator.save(() => cancelReports(), async () => {
        const latest = await configuredSnapshot({ localOnly: true });
        if (latest.auth?.mode === 'github_app' && latest.config?.repoId === baseline.config.repoId
            && latest.generation !== baseline.generation) {
          recovered = true;
          return;
        }
        const result = await onboarding.recoverCurrentRepository();
        recovered = result.recovered === true;
      });
      return recovered;
    },
  });
}

function diagnosticError(value) {
  return String(value || '')
    .replace(/(token|secret|authorization|password|credential)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted]')
    .slice(0, 300);
}

function safeActiveProjection(active, destinationId) {
  return active ? {
    id: active.id, taskUrl: active.taskUrl || active.issue?.url, taskTitle: active.taskTitle ?? active.issueTitle ?? '',
    ...(active.issue ? { issue: active.issue } : {}), startedAt: active.startedAt,
    entryDate: active.entryDate, timezone: active.timezone,
    description: active.description || '', issueTitle: active.taskTitle ?? active.issueTitle ?? '',
    destinationId, _pending: Boolean(active._pending),
  } : null;
}

function safeQueuedRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const result = {};
  if (typeof record.entryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record.entryDate)
      && !Number.isNaN(Date.parse(`${record.entryDate}T00:00:00Z`))) result.entryDate = record.entryDate;
  for (const field of ['startedAt', 'endedAt']) {
    if (typeof record[field] === 'string' && Number.isFinite(Date.parse(record[field]))) result[field] = record[field];
  }
  if (typeof record.taskTitle === 'string') result.taskTitle = record.taskTitle.slice(0, 160);
  if (typeof record.taskUrl === 'string') result.taskUrl = record.taskUrl.slice(0, 500);
  return Object.keys(result).length ? result : null;
}
function queuedSubjects(operation) {
  const type = operation.operation ?? operation.stage;
  if (type === 'completeTimerAndStart') {
    const original = safeQueuedRecord(operation.entry);
    const proposed = safeQueuedRecord(operation.nextActive);
    return original || proposed ? [{ ...(original ? { original } : {}),
      ...(proposed ? { proposed } : {}) }] : [];
  }
  if (type === 'startTimer') {
    const proposed = safeQueuedRecord(operation.nextActive);
    return proposed ? [{ proposed }] : [];
  }
  if (type === 'discardActive') {
    const original = safeQueuedRecord(operation.activeSnapshot);
    return original ? [{ original }] : [];
  }
  if (type === 'editActiveStart') {
    const original = safeQueuedRecord({ startedAt: operation.original?.startedAt });
    const proposed = safeQueuedRecord({ startedAt: operation.startedAt });
    return original || proposed ? [{ original, proposed }] : [];
  }
  const requests = ['editEntry', 'deleteEntry'].includes(type) ? [operation.request]
    : type === 'editEntries' ? operation.request?.entries : null;
  if (Array.isArray(requests)) return requests.slice(0, 50).flatMap(request => {
    const original = safeQueuedRecord(request?.original);
    if (!original) return [];
    const proposed = type === 'deleteEntry' ? null : safeQueuedRecord({ ...request.original, ...request.edits });
    const queuedMonth = /^times\/(\d{4}-\d{2})\/[^/]+\.jsonl$/.exec(request.path || '')?.[1];
    const descriptionChanged = typeof request?.edits?.description === 'string'
      && request.edits.description !== (request.original.description ?? '');
    return [{ original, ...(proposed ? { proposed } : {}), ...(queuedMonth ? { queuedMonth } : {}),
      ...(descriptionChanged ? { descriptionChanged: true } : {}) }];
  });
  if (type === 'timeOffChange') return [
    ...(operation.previous ?? []).map(item => ({ original: safeQueuedRecord({ ...item, entryDate: item.date,
      taskUrl: item.taskUrl ?? operation.taskUrl }) })),
    ...(operation.entries ?? []).map(item => ({ proposed: safeQueuedRecord(item) })),
  ].filter(item => item.original || item.proposed).slice(0, 200);
  const entries = type === 'bulkAddTimes' ? operation.entries : [operation.entry];
  return (Array.isArray(entries) ? entries : []).slice(0, 50).flatMap(entry => {
    const proposed = safeQueuedRecord(entry);
    return proposed ? [{ proposed }] : [];
  });
}
function safePendingProjection(operation, destinationId, { includeDetails = false } = {}) {
  const { id, status, stage, conflictReason, queuedAt, retryCount, lastError } = operation;
  const diagnostics = Array.isArray(operation.diagnostics) ? operation.diagnostics.slice(-60).flatMap(event => {
    const at = typeof event?.at === 'string' && !Number.isNaN(new Date(event.at).getTime()) ? event.at : null;
    const message = diagnosticError(event?.message);
    return at && message ? [{ at, message }] : [];
  }) : [];
  return {
    id, destinationId, status, stage, operation: operation.operation, queuedAt,
    retryCount: Math.max(0, Number(retryCount) || 0),
    ...(operation.operation === 'editActiveStart' && typeof operation.original?.id === 'string'
      ? { timerId: operation.original.id } : {}),
    ...(conflictReason ? { conflictReason } : {}),
    ...(lastError ? { lastError: diagnosticError(lastError) } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(includeDetails ? {
      subjects: queuedSubjects(operation),
      ...(safeQueuedRecord(operation.conflictWith) ? { conflictWith: safeQueuedRecord(operation.conflictWith) } : {}),
    } : {}),
  };
}

function destinationSaveConfirmed(state) {
  const pending = Math.max(state?.pendingWrites?.length || 0, Number(state?.pendingCount) || 0);
  const hasLocalRecord = Boolean(state?.active || state?.recent?.length);
  return state?.remoteWriteConfirmed === true || (!pending && !hasLocalRecord);
}

async function globalTrackerState({ refresh = false, includeSummary = false, includePendingDetails = false } = {}) {
  const snapshot = await configuredSnapshot({ localOnly: true });
  const destinationIds = Object.keys(snapshot.registry?.destinations ?? {});
  if (!snapshot.auth || !destinationIds.length) return { configured: false, active: null, recent: [], pendingWrites: [] };
  let summaryError;
  const states = new Map();
  for (const destinationId of destinationIds) {
    const tracker = await trackerForDestination(destinationId, { localOnly: true });
    let state = await tracker.getState({ refresh });
    if (includeSummary && refresh) {
      try { await tracker.loadMenuData(); }
      catch (error) { summaryError ||= serializeError(error, { type: 'GET_PAGE_STATE' }); }
    }
    if (includeSummary) state = await tracker.getState({ includeSummary: true });
    states.set(destinationId, state);
  }
  const tracking = await store.getTrackingSnapshot();
  const activeId = tracking.activeTimer?.destinationId ?? null;
  const active = activeId ? safeActiveProjection(states.get(activeId)?.active, activeId) : null;
  const recent = [...states].flatMap(([destinationId, state]) => (state.recent ?? [])
    .map(entry => ({ ...entry, destinationId })))
    .sort((left, right) => Number(Date.parse(left.startedAt) > Date.now()) - Number(Date.parse(right.startedAt) > Date.now())
      || new Date(right.startedAt) - new Date(left.startedAt)).slice(0, 50);
  const pendingWrites = [...states].flatMap(([destinationId, state]) => (state.pendingWrites ?? [])
    .map(operation => safePendingProjection(operation, destinationId, { includeDetails: includePendingDetails })));
  const result = { configured: true, active, recent, pendingWrites };
  if (includeSummary) {
    const summaries = [...states.values()];
    const complete = !summaryError && summaries.every(state => state.todayTrackedMs !== null && state.weekTrackedMs !== null);
    Object.assign(result, complete ? {
      todayTrackedMs: summaries.reduce((total, state) => total + state.todayTrackedMs, 0),
      weekTrackedMs: summaries.reduce((total, state) => total + state.weekTrackedMs, 0),
    } : { todayTrackedMs: null, weekTrackedMs: null, ...(summaryError ? { summaryError } : {}) });
    result.remoteWriteConfirmed = !summaryError && summaries.every(destinationSaveConfirmed);
  }
  return result;
}

async function loadRecentAcrossDestinations(message, sender, extensionOrigin) {
  const snapshot = await configuredSnapshot({ localOnly: true });
  const destinations = selectReadDestinations(snapshot, message || {});
  if (!snapshot.auth || !destinations.length) return message.menuData ? { configured: false, recent: [] } : [];
  const knownTitles = new Map();
  if ((message.taskUrl || message.issue) && (message.taskTitle || message.issueTitle)) {
    const taskUrl = taskUrlForStart(message.taskUrl ?? message.issue, sender, extensionOrigin);
    const title = String(message.taskTitle ?? message.issueTitle).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 300);
    if (title) knownTitles.set(taskUrl, title);
  }
  const states = new Map();
  const loaded = await loadDestinationRecords(destinations, async destination => {
    const tracker = await trackerForDestination(destination.id, { localOnly: true });
    if (!message.menuData) return tracker.loadRecent(50);
    const state = await tracker.loadMenuData(50, { knownTitles });
    states.set(destination.id, state);
    return state.recent || [];
  });
  const recent = loaded.records.sort((a, b) =>
    Number(Date.parse(a.startedAt) > Date.now()) - Number(Date.parse(b.startedAt) > Date.now())
      || new Date(b.startedAt) - new Date(a.startedAt)).slice(0, 50);
  if (!message.menuData) return recent;
  const tracking = await store.getTrackingSnapshot();
  const activeId = tracking.activeTimer?.destinationId;
  const activeState = activeId ? states.get(activeId) : null;
  const pendingWrites = [...states.entries()].flatMap(([destinationId, state]) => (state.pendingWrites || []).map(operation => safePendingProjection(operation, destinationId)));
  const completeSummary = states.size > 0 && [...states.values()].every(state => state.todayTrackedMs !== null && state.weekTrackedMs !== null);
  return {
    configured: true, recent,
    active: activeState?.active ? safeActiveProjection(activeState.active, activeId) : null,
    pendingWrites, pendingCount: pendingWrites.length,
    todayTrackedMs: completeSummary ? [...states.values()].reduce((sum, state) => sum + state.todayTrackedMs, 0) : null,
    weekTrackedMs: completeSummary ? [...states.values()].reduce((sum, state) => sum + state.weekTrackedMs, 0) : null,
    remoteWriteConfirmed: completeSummary && !loaded.partial && !(loaded.conflicts?.length)
      && [...states.values()].every(destinationSaveConfirmed),
    readStatus: loaded.readStatus, partial: loaded.partial, conflicts: loaded.conflicts,
  };
}

function migrationDestinationPin({ config, auth, destinationId, authGeneration }) {
  return {
    destinationId, repoId: config.repoId, owner: config.owner, repo: config.repo,
    branch: config.branch, defaultBranch: config.defaultBranch,
    actorId: auth.githubUserId, login: config.storageLogin || auth.githubLogin,
    authGeneration,
    ...(auth.mode === 'github_app' && auth.candidateId ? { authCandidateId: auth.candidateId } : {}),
  };
}

function sameMigrationDestination(snapshot, pin) {
  if (!snapshot?.config || !snapshot?.auth || snapshot.destinationId !== pin.destinationId) return false;
  const current = migrationDestinationPin(snapshot);
  return Object.keys(pin).every(key => key === 'login'
    ? current.login?.toLowerCase() === pin.login.toLowerCase()
    : key === 'authGeneration' && pin.authCandidateId ? true : current[key] === pin[key]);
}

let runningClockifyMigration = null;
let restoringClockifyMigration = false;
function resumeClockifyMigration(requestId = null) {
  if (restoringClockifyMigration) return Promise.resolve(null);
  if (runningClockifyMigration) return runningClockifyMigration;
  runningClockifyMigration = (async () => {
    const job = await clockifyMigrationJobs.load();
    if (!job) return null;
    if (job.blockedReason) return null;
    // Inspect local configuration before any operation capable of creating a
    // personal branch. A changed destination or actor must never be reused.
    const local = await configuredSnapshot({ localOnly: true });
    if (!sameMigrationDestination(local, job.pin)) return null;
    if (job.retryAt && Date.parse(job.retryAt) > Date.now()) {
      await scheduleSyncAlarm('clockify-migration-retry', { when: Date.parse(job.retryAt) });
      return null;
    }
    const publish = progress => {
      if (requestId) emitClockifyMigrationProgress(clockifyMigrationProgressPorts, requestId, progress);
    };
    let latestProgress = { stage: 'preparing_repository', completed: job.outcomes.length,
      total: job.mappings.filter(mapping => !mapping.skipped).length };
    const gate = createGitHubRateLimitGate({
      onReady: async () => {
        if (!sameMigrationDestination(await configuredSnapshot({ localOnly: true }), job.pin)) {
          throw Object.assign(new Error('Migration destination or GitHub identity changed; restore the original connection to resume.'), { code: 'migration_paused' });
        }
      },
      onWait: async retryAt => {
        await clockifyMigrationJobs.retry(job.id, retryAt);
        await scheduleSyncAlarm('clockify-migration-retry', { when: Date.parse(retryAt) });
        publish({ ...latestProgress, stage: 'waiting_for_github', retryAt });
      },
      onResume: async () => { await clockifyMigrationJobs.retry(job.id, null); publish(latestProgress); },
    });
    const verified = await configuredSnapshot({ measureMigration: true, rateLimitGate: gate });
    if (!sameMigrationDestination(verified, job.pin)) return null;
    let outcomes;
    try {
      outcomes = await importClockifyOrganization({
        sourceUsers: job.data.users, entries: job.data.entries, mappings: job.mappings,
        github: githubForConfig(verified.config, { measureMigration: true, rateLimitGate: gate }),
        sourceBranch: verified.config.defaultBranch,
        destinationUser: { id: verified.config.restoredStorageUserId ?? verified.auth.githubUserId, login: verified.config.storageLogin || verified.auth.githubLogin },
        completedOutcomes: job.outcomes,
        onOutcome: outcome => clockifyMigrationJobs.checkpoint(job.id, outcome),
        onProgress: progress => { latestProgress = progress; publish(progress); },
      });
    } catch (error) {
      if (error?.code !== 'mapping_unresolved') throw error;
      await clockifyMigrationJobs.block(job.id, 'mapping_unresolved');
      return null;
    }
    await clockifyMigrationJobs.finish(job.id);
    return { outcomes };
  })().finally(() => { runningClockifyMigration = null; });
  return runningClockifyMigration;
}

async function replaceFullLocalData(operation) {
  // A passive GitHub pull is not on the mutation executor. Finish any pull
  // before replacing storage. The transition ends when the transaction ends,
  // not when an extension page happens to restart this worker.
  globalThis.clockoliLocalDataTransitioning = true;
  globalThis.clockoliLocalDataEpoch = (globalThis.clockoliLocalDataEpoch ?? 0) + 1;
  const brokers = [currentCredentialProvider, pendingCredentialProvider];
  try {
    // Read-only GitHub requests can refresh credentials outside the mutation
    // executor. Freeze new refreshes and let active ones persist before restore.
    await Promise.all(brokers.map(broker => broker.pauseForLocalDataChange()));
    if (pendingPull) await pendingPull.catch(() => {});
    const result = await operation();
    destinationValidationCache.clear();
    // Restore the toolbar preference even when the browser keeps this worker.
    await store.getToolbarClickMode().then(applyToolbarClickMode).catch(() => {});
    return result;
  } finally {
    for (const broker of brokers) broker.resumeAfterLocalDataChange();
    globalThis.clockoliLocalDataTransitioning = false;
    requestPendingSync();
  }
}

function validConflictEntryEdits(edits) {
  const fields = Object.keys(edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {}).sort().join(',');
  return fields === 'billable,description,endedAt,startedAt,taskTitle,taskUrl'
    && typeof edits.taskUrl === 'string' && edits.taskUrl.length <= 500
    && typeof edits.taskTitle === 'string' && edits.taskTitle.length <= 500
    && typeof edits.description === 'string' && edits.description.length <= 2000
    && typeof edits.billable === 'boolean'
    && [edits.startedAt, edits.endedAt].every(value => typeof value === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
}

function validReviewedPrevious(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'id,sha'
    && typeof value.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value.id)
    && typeof value.sha === 'string' && /^[a-f0-9]{40}$/.test(value.sha);
}

async function handle(message, sender) {
  if (!message || typeof message.type !== 'string') throw new Error('Invalid extension message');
  const extensionOrigin = chrome.runtime.getURL('');
  assertMessageAllowed(message.type, sender, extensionOrigin);
  if (globalThis.clockoliLocalDataTransitioning) throw new Error('Clockoli is reloading after a local data change.');
  if (message.type === 'LOAD_AI_ANALYTICS') {
    return loadGitTaskWork(analyticsRequest(message, sender, extensionOrigin), true);
  }
  if (message.type === 'GET_TASK_WORK') {
    return loadGitTaskWork(taskWorkRequest(message, sender, extensionOrigin));
  }
  if (message.type === 'AGENT_MATCHING_STATUS') {
    agentMatchingStatusRequest(message, sender, extensionOrigin);
    const providers = Object.fromEntries(await Promise.all(['codex', 'claude'].map(async provider => {
      const root = await getAgentRootState(provider), health = await getAgentHealth(provider);
      return [provider, { connected: Boolean(root), paused: Boolean(root?.paused), permission: health?.permission || 'unknown' }];
    })));
    return { providers };
  }
  if (message.type === 'AGENT_SEMANTIC_CLASSIFY') {
    const request = agentSemanticRequest(message, sender, extensionOrigin);
    const root = await getAgentRootState('codex');
    if (!root || root.paused || root.rootId !== request.rootId ||
        await root.handle.queryPermission({mode:'read'}) !== 'granted') throw new Error('Agent source access changed; prepare again');
    return classifySemantic(request, { hasPermission: origin => chrome.permissions.contains({ origins: [origin] }) });
  }
  if (message.type === 'AGENT_MATCHING_DIAGNOSTICS' || message.type === 'AGENT_SEMANTIC_PREVIEW') {
    const { date } = agentMatchingRequest(message, sender, extensionOrigin);
    const day = new Date(date + 'T00:00:00');
    const next = new Date(day); next.setDate(next.getDate() + 1);
    const monday = new Date(date + 'T00:00:00Z');
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const sunday = new Date(monday); sunday.setUTCDate(sunday.getUTCDate() + 6);
    const loaded = await loadTimes({ agentMatching: true, payload: {
      startDate: monday.toISOString().slice(0, 10), endDate: sunday.toISOString().slice(0, 10),
    } }, sender);
    const state = await globalTrackerState();
    const records = [...(loaded.recent || [])];
    if (state.active) records.push({ ...state.active, endedAt: new Date().toISOString(), active: true });
    return getAgentMatchingDiagnostics(records, day.getTime(), next.getTime(), {
      partial: !loaded.configured || Boolean(loaded.partial || loaded.conflicts?.length),
      semantic: message.type === 'AGENT_SEMANTIC_PREVIEW',
      loadDescription: message.type === 'AGENT_SEMANTIC_PREVIEW' ? async url => {
        const task = githubTask(url);
        if (!task) return null;
        const client = new GitHubClient({credentialProvider:currentCredentialProvider, requestTimeoutMs:5000});
        const result = await client.request('/repos/'+task.repository+'/issues/'+task.number);
        return typeof result?.body === 'string' ? result.body : null;
      } : null,
    });
  }
  if (message.type === 'AGENT_WORKFLOW_SUMMARY') {
    return getAgentCollectorStatus(agentWorkflowRequest(message, sender, extensionOrigin));
  }
  if (message.type === 'AGENT_COLLECTOR_STATUS' || message.type === 'AGENT_COLLECTOR_CONTROL') {
    const request = agentCollectorRequest(message, sender, extensionOrigin);
    if (request.action === 'status') return getAgentCollectorStatus();
    return controlAgentCollector(request.provider, request.action);
  }
  if (message.type === 'CONSUME_TOOLBAR_TASK_CONTEXT') {
    if (sender?.url !== chrome.runtime.getURL('src/times/times.html')) {
      throw new Error('Only Activity can consume the toolbar task context');
    }
    return actionContextBackend.mutateMany([ACTION_CONTEXT_KEY], current => {
      const present = Object.hasOwn(current, ACTION_CONTEXT_KEY);
      return {
        delete: present ? [ACTION_CONTEXT_KEY] : [],
        result: { present, value: present ? current[ACTION_CONTEXT_KEY] : null },
      };
    });
  }
  if (message.type === 'SET_ACTION_ICON_FRAME') {
    if (!Number.isInteger(sender?.tab?.id)) throw new Error('Action icon updates require a browser tab');
    const frame = message.frame;
    if (frame !== null && (!Number.isInteger(frame) || frame < 0 || frame >= ACTION_ICON_FRAMES)) throw new Error('Invalid action icon frame');
    const path = frame === null ? STATIC_ACTION_ICON : {
      16: `src/assets/action-spin/clockoli-16-${frame}.png`,
      32: `src/assets/action-spin/clockoli-32-${frame}.png`,
    };
    await chrome.action.setIcon({ path, tabId: sender.tab.id });
    return { updated: true };
  }
  if (message.type === 'OPEN_OPTIONS') { await chrome.runtime.openOptionsPage(); return { ok: true }; }
  if (message.type === 'OPEN_REPORTS') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/reports/reports.html') }); return { ok: true };
  }
  if (message.type === 'OPEN_TIME_OFF') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/time-off/time-off.html') }); return { ok: true };
  }
  if (message.type === 'OPEN_TASKS') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/tasks/tasks.html') }); return { ok: true };
  }
  if (message.type === 'OPEN_TIMES') {
    // The GitHub-injected button and the browser toolbar have identical tab behavior.
    // Only use the browser-provided tab URL and title, never message-supplied task data.
    const githubPage = sender?.tab && /^https:\/\/github\.com(?:\/|$)/.test(sender.url || '')
      && /^https:\/\/github\.com(?:\/|$)/.test(sender.tab.url || '');
    if (githubPage) await openActivityFromTab(sender.tab);
    else await openTimesPage();
    return { ok: true };
  }
  if (message.type === 'OPEN_PREFERRED_SURFACE') {
    await openPreferredSurfaceFromGitHub(sender);
    return { ok: true };
  }
  if (message.type === 'GET_ONBOARDING_STATE') return onboardingState();
  if (message.type === 'START_DEVICE_FLOW') return deviceFlow().start();
  if (message.type === 'OPEN_DEVICE_FLOW_PAGE') {
    const attempt = await deviceFlow().resume();
    if (!attempt || attempt.attemptId !== String(message.attemptId || '')) throw new Error('The Device activation attempt is no longer available.');
    const url = new URL(attempt.verificationUri);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') throw new Error('GitHub returned an invalid Device activation URL.');
    await chrome.tabs.create({ url: url.href });
    return { opened: true };
  }
  if (message.type === 'RESUME_DEVICE_FLOW') return deviceFlow().resume();
  if (message.type === 'POLL_DEVICE_FLOW') return deviceFlow().poll(String(message.attemptId || ''));
  if (message.type === 'CANCEL_DEVICE_FLOW') return deviceFlow().cancel(String(message.attemptId || ''));
  if (message.type === 'CANCEL_GITHUB_APP_SETUP') {
    const attempt = await store.getDeviceAttempt();
    if (attempt?.id) await deviceFlow().cancel(attempt.id);
    await store.clearPendingGitHubAppAuth();
    return { cancelled: true };
  }
  if (message.type === 'DISCOVER_REPOSITORIES') {
    const discovery = await onboarding.listRepositories();
    return { ...discovery, onboardingState: await onboardingState() };
  }
  if (message.type === 'INSPECT_REPOSITORY') {
    const result = await onboarding.checkRepository(message.payload);
    return { ...result, onboardingState: await onboardingState() };
  }
  if (message.type === 'CHECK_REPOSITORY_ACCESS') return checkCurrentRepositoryAccess(message.destinationId || message.payload?.destinationId || null);
  if (message.type === 'GET_TIME_OFF_NOTIFICATION_PREFERENCE' || message.type === 'SAVE_TIME_OFF_NOTIFICATION_PREFERENCE') {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')) throw new Error('Notification preferences require Settings.');
    const saving = message.type === 'SAVE_TIME_OFF_NOTIFICATION_PREFERENCE';
    if (Object.keys(message).sort().join(',') !== (saving ? 'destinationId,enabled,expectedSha,type' : 'destinationId,type')
        || typeof message.destinationId !== 'string') throw new Error('Invalid notification preference request.');
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
    const snapshot = await configuredSnapshot({ destinationId, localOnly: true });
    if (!snapshot.config || !snapshot.auth) throw new Error('Time repository is unavailable.');
    const { github, canSend } = githubForNotificationScope(snapshot);
    const result = saving
      ? await saveTimeOffNotificationPreference(github, message.enabled, message.expectedSha)
      : await (async () => {
        await assertOwnNotificationBranch(github);
        return readTimeOffNotificationPreference(github);
      })();
    if (!(await canSend())) throw new Error('GitHub account or time repository changed. Reload Settings.');
    const local = await store.destinationStore(destinationId).getState();
    const failed = (local.timeOffNotifications ?? []).filter(item => item.status === 'failed');
    return { enabled: result.enabled, sha: result.sha,
      failedCount: failed.length, lastError: failed.at(-1)?.error || '' };
  }
  if (message.type === 'GET_TIME_OFF_SETTINGS' || message.type === 'SAVE_TIME_OFF_SETTINGS') {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')) throw new Error('Time off settings require Settings.');
    if (!message.destinationId || typeof message.destinationId !== 'string') throw new Error('Select a time repository.');
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
    const snapshot = await configuredSnapshot({ destinationId, localOnly: true });
    if (!snapshot.config || !snapshot.auth) throw new Error('Time repository is unavailable.');
    if (message.type === 'GET_TIME_OFF_SETTINGS') {
      if (Object.keys(message).sort().join(',') !== 'destinationId,type') throw new Error('Invalid time off settings request.');
      const current = await timeOffSettingsForDestination(destinationId, { fresh: true });
      const github = githubForConfig(snapshot.config);
      const repo = await github.validateRepository();
      return { ...current, canEdit: repo.permissions?.admin === true };
    }
    if (Object.keys(message).sort().join(',') !== 'destinationId,expectedSha,taskUrls,type') throw new Error('Invalid time off settings update.');
    const github = githubForConfig(snapshot.config).forBranch(snapshot.config.defaultBranch || snapshot.config.branch || 'main', 'default');
    const saved = await saveTimeOffSettings(github, { taskUrls: message.taskUrls, expectedSha: message.expectedSha });
    const key = `time-off-config:${destinationId}`;
    const startedAt = nextTimeOffSettingsRead();
    await timeOffCacheBackend.mutateMany([key], current => ({ set: { [key]: {
      repoId: snapshot.config.repoId, defaultBranch: snapshot.config.defaultBranch,
      config: saved.config, sha: saved.sha, startedAt, revision: (current[key]?.revision ?? 0) + 1,
    } }, result: true }));
    // Reclassification can affect every year, even years with no new entries.
    await invalidateCachedTeamTimeOff(timeOffCacheBackend);
    return saved;
  }
  if (message.type === 'CHECK_TIME_OFF_TASK') {
    if (!['src/times/times.html', 'src/tasks/tasks.html'].some(path => sender?.url === chrome.runtime.getURL(path))
        || Object.keys(message).sort().join(',') !== 'taskUrl,type') throw new Error('Invalid time off task check.');
    const taskUrl = normalizeTaskUrl(message.taskUrl);
    const destinationId = await resolveStartDestinationId(store, taskUrl);
    let settings;
    try { settings = await timeOffSettingsForDestination(destinationId, { fresh: true }); }
    catch (error) {
      const cached = await timeOffSettingsForDestination(destinationId);
      if (!cached.config.taskUrls.length) throw error;
      settings = cached;
    }
    return { destinationId, isTimeOff: isTimeOffTask(taskUrl, settings.config) };
  }
  if (message.type === 'LOAD_TEAM_TIME_OFF') return loadTeamTimeOff(message, sender, extensionOrigin);
  if (message.type === 'LOAD_MY_TIME_OFF') return loadMyTimeOff(message, sender, extensionOrigin);
  if (message.type === 'LOAD_REPOSITORY_COLLABORATORS') {
    if (Object.keys(message).length !== 2 || typeof message.destinationId !== 'string') throw new Error('Invalid collaborator request');
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
    const { config, auth } = await configuredSnapshot({ destinationId, localOnly: true });
    if (!config || !auth) throw new Error('Connect a time repository before viewing collaborators.');
    const github = githubForConfig(config);
    await github.assertDestinationReachable();
    const collaborators = await github.listRepositoryCollaborators();
    const readyUserIds = await readyRepositoryMemberIds(github, config.defaultBranch, collaborators.users);
    try {
      const pending = await github.listRepositoryPendingInvitations();
      return { ...collaborators, readyUserIds, pendingUsers: pending.users, pendingHasMore: pending.hasMore,
        ...(pending.moreUsers ? { pendingMoreUsers: pending.moreUsers } : {}),
        ...(pending.truncated ? { pendingTruncated: true } : {}),
        ...(pending.incomplete ? { pendingUnavailable: true } : {}) };
    } catch {
      return { ...collaborators, readyUserIds, pendingUnavailable: true };
    }
  }
  if (message.type === 'CHECK_REPOSITORY_INVITE_ACCESS') {
    if (Object.keys(message).length !== 2 || typeof message.destinationId !== 'string') throw new Error('Invalid invitation access check');
    const invitation = await repositoryInvitationService(message.destinationId, { localOnly: true });
    await invitation.assertAdminAccess();
    return { canInvite: true };
  }
  if (message.type === 'SEARCH_INVITEE_USERS' || message.type === 'INVITE_REPOSITORY_USER') {
    const payload = message.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).length !== (message.type === 'SEARCH_INVITEE_USERS' ? 2 : 3)
        || typeof payload.destinationId !== 'string'
        || typeof payload[message.type === 'SEARCH_INVITEE_USERS' ? 'query' : 'login'] !== 'string'
        || (message.type === 'INVITE_REPOSITORY_USER' && (!Number.isSafeInteger(payload.userId) || payload.userId <= 0))) {
      throw new Error('Invalid teammate request');
    }
    const invitation = await repositoryInvitationService(payload.destinationId, { localOnly: message.type === 'SEARCH_INVITEE_USERS' });
    return message.type === 'SEARCH_INVITEE_USERS'
      ? { users: await invitation.search(payload.query) } : invitation.invite(payload.login, payload.userId);
  }
  if (message.type === 'REMOVE_REPOSITORY_USER') {
    const payload = message.payload;
    if (Object.keys(message).length !== 2 || !payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).length !== 4 || typeof payload.destinationId !== 'string'
        || typeof payload.login !== 'string' || !Number.isSafeInteger(payload.userId) || payload.userId <= 0
        || !['collaborator', 'pending'].includes(payload.kind)) throw new Error('Invalid teammate removal request');
    const invitation = await repositoryInvitationService(payload.destinationId);
    return invitation.remove(payload.login, payload.userId, payload.kind);
  }
  if (message.type === 'SEARCH_CLOCKIFY_GITHUB_USERS') {
    const payload = message.payload;
    if (Object.keys(message).length !== 2 || sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')
        || !payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).length !== 2 || typeof payload.destinationId !== 'string'
        || typeof payload.query !== 'string') throw new Error('Invalid migration user search');
    const invitation = await repositoryInvitationService(payload.destinationId, { measureMigration: true });
    return { users: await invitation.search(payload.query, { profiles: false }) };
  }
  if (message.type === 'SELECT_REPOSITORY') return onboarding.selectRepository(message.payload);
  if (message.type === 'SET_DEFAULT_DESTINATION') {
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId || message.payload?.destinationId);
    const result = await store.setDefaultDestination(destinationId);
    broadcastLocalPreferencesChanged(result.revision);
    return result;
  }
  if (message.type === 'REMOVE_DESTINATION') {
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId || message.payload?.destinationId);
    const result = await store.removeDestination(destinationId);
    broadcastLocalPreferencesChanged(result.revision);
    return result;
  }
  if (message.type === 'DISCONNECT_GITHUB_APP') return onboarding.disconnect();
  if (message.type === 'CLEAR_LOCAL_CONFIGURATION') return onboarding.clearLocalConfiguration();
  if (message.type === 'SAVE_CONFIG') {
    await store.ensureDataVersion(5);
    return configuration.save(message.payload);
  }
  if (message.type === 'UPDATE_DISPLAY_PREFERENCES') {
    if (!Number.isSafeInteger(message.expectedRevision) || message.expectedRevision < 0) throw new Error('Settings revision is invalid');
    const result = await store.updateDisplayPreferences(message.payload || {}, message.expectedRevision);
    broadcastLocalPreferencesChanged(result.revision);
    return result;
  }
  if (message.type === 'SET_QUEUE_DIAGNOSTICS') {
    await store.setQueueDiagnostics(message.enabled === true);
    const preferences = await store.getLocalPreferences();
    broadcastLocalPreferencesChanged(preferences.revision);
    return { preferences };
  }
  if (message.type === 'SET_INTERFACE_WIDTH') {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')
        || Object.keys(message).sort().join(',') !== 'type,width'
        || !['contained', 'full'].includes(message.width)) throw new Error('Invalid interface width request');
    await store.setInterfaceWidth(message.width);
    const preferences = await store.getLocalPreferences();
    broadcastLocalPreferencesChanged(preferences.revision);
    return { preferences };
  }
  if (message.type === 'SET_TOOLBAR_CLICK_MODE') {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')
        || Object.keys(message).sort().join(',') !== 'mode,type'
        || !['tab', 'popup'].includes(message.mode)) throw new Error('Invalid toolbar click mode request');
    const mode = await store.setToolbarClickMode(message.mode);
    await applyToolbarClickMode(mode);
    return { preferences: await store.getLocalPreferences() };
  }
  if (message.type === 'GET_LOCAL_PREFERENCES') return store.getLocalPreferences();
  if (message.type === 'GET_ACTIVITY_VIEW_MODE' || message.type === 'SET_ACTIVITY_VIEW_MODE') {
    const extensionPage = ['src/times/times.html', 'src/popup/popup.html']
      .some(path => sender?.url === chrome.runtime.getURL(path));
    const pagePanel = Boolean(sender?.tab && sender?.url
      && ['http:', 'https:'].includes(new URL(sender.url).protocol));
    if (!extensionPage && !pagePanel) throw new Error('Activity view requires a Clockoli Activity surface');
    if (message.type === 'GET_ACTIVITY_VIEW_MODE') {
      if (Object.keys(message).sort().join(',') !== 'type') throw new Error('Invalid Activity view request');
      return { mode: await store.getActivityViewMode() };
    }
    if (Object.keys(message).sort().join(',') !== 'mode,type'
        || !['timeline', 'calendar', 'list'].includes(message.mode)) throw new Error('Invalid Activity view request');
    return { mode: await store.setActivityViewMode(message.mode) };
  }
  if (message.type === 'GET_ADDON_SETTINGS') return store.getAddonSettings();
  if (message.type === 'SET_ADDON_ENABLED') {
    if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)
        || Object.keys(message.payload).length !== 2 || typeof message.payload.id !== 'string'
        || typeof message.payload.enabled !== 'boolean') throw new Error('Invalid add-on enablement request');
    return setAddonEnabled({ store, permissions: chrome.permissions }, message.payload.id, message.payload.enabled);
  }
  if (message.type === 'GET_CLOCKIFY_MIGRATION_PREVIEW') {
    if (sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')) {
      throw new Error('Migration status requires the preview page.');
    }
    if (Object.keys(message).length !== (message.measureRequests === true ? 2 : 1)) {
      throw new Error('Migration request measurement requires the preview page and exact payload.');
    }
    const job = await clockifyMigrationJobs.load();
    if (job) {
      const local = await configuredSnapshot({ localOnly: true });
      return { pending: { id: job.id, users: job.data.users, outcomes: job.outcomes,
        completedUsers: job.outcomes.length, totalUsers: job.mappings.filter(mapping => !mapping.skipped).length,
        ...(job.retryAt ? { retryAt: job.retryAt } : {}),
        ...((job.blockedReason || !sameMigrationDestination(local, job.pin))
          ? { blockedReason: job.blockedReason || 'connection_changed' } : {}),
        blocked: Boolean(job.blockedReason) || !sameMigrationDestination(local, job.pin) } };
    }
    const preview = await clockifyMigrationSession.peek();
    if (!preview) {
      const outcome = await clockifyMigrationStorage.get(CLOCKIFY_MIGRATION_OUTCOME_KEY);
      if (outcome?.id && Array.isArray(outcome?.users) && Array.isArray(outcome?.outcomes)) return { outcome };
      throw new Error('The Clockify migration preview is unavailable or expired. Return to the Clockify report and capture it again.');
    }
    if (message.measureRequests === true) await clockifyGitHubRequests.start()
      .catch(() => console.warn('[Clockify mapping GitHub requests] measurement unavailable'));
    return { id: preview.id, users: preview.data.users, entries: preview.data.entries.length };
  }
  if (message.type === 'GET_CLOCKIFY_MIGRATION_SUGGESTIONS') {
    if (Object.keys(message).length !== 1 || sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')) throw new Error('Migration suggestions require the preview page.');
    const { config, auth, authGeneration, destinationId } = await configuredSnapshot({ measureMigration: true });
    if (!config || !auth || !destinationId) return { users: [], destinationId: null };
    try {
      const preview = await clockifyMigrationSession.peek().catch(() => null);
      const actorId = auth.githubUserId;
      const cacheable = preview?.id && actorId && config.repoId && Number.isSafeInteger(authGeneration);
      if (cacheable) {
        const cached = await clockifyMigrationStorage.get(CLOCKIFY_MIGRATION_SUGGESTIONS_KEY).catch(() => null);
        const age = Date.now() - cached?.savedAt;
        if (cached?.previewId === preview.id && cached.destinationId === destinationId
            && cached.actorId === actorId && cached.repoId === config.repoId && cached.authGeneration === authGeneration
            && age >= 0 && age < 5 * 60 * 1000 && Array.isArray(cached.users)) {
          return { users: cached.users, destinationId };
        }
      }
      const users = await githubForConfig(config, { measureMigration: true }).listRepositoryCollaboratorProfiles();
      if (cacheable) await clockifyMigrationStorage.set(CLOCKIFY_MIGRATION_SUGGESTIONS_KEY,
        { previewId: preview.id, destinationId, repoId: config.repoId, actorId, authGeneration, savedAt: Date.now(), users }).catch(() => {});
      return { users, destinationId };
    }
    catch { return { users: [], destinationId }; }
  }
  if (message.type === 'RESTORE_CLOCKIFY_MIGRATION_PREVIEW') {
    if (sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')
        || Object.keys(message).length !== 2 || typeof message.id !== 'string') {
      throw new Error('Mapping repair requires the migration preview page and its saved job ID.');
    }
    if (runningClockifyMigration || restoringClockifyMigration) throw new Error('Migration import is still running. Wait for the current request to settle before repairing the mapping.');
    restoringClockifyMigration = true;
    try {
      const job = await clockifyMigrationJobs.load();
      if (!job || job.id !== message.id) throw new Error('Migration mapping repair is unavailable');
      const local = await configuredSnapshot({ localOnly: true });
      return await clockifyMigrationJobs.restorePreview(message.id, { connectionChanged: !sameMigrationDestination(local, job.pin) });
    } finally { restoringClockifyMigration = false; }
  }
  if (message.type === 'CONFIRM_CLOCKIFY_MIGRATION') {
    const payload = message.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).length !== 3 || typeof payload.id !== 'string' || !Array.isArray(payload.mappings)
        || !isClockifyProgressRequestId(payload.requestId)) {
      throw new Error('Invalid Clockify migration confirmation');
    }
    if (sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')) {
      throw new Error('Migration confirmation requires the preview page.');
    }
    const { config, auth, destinationId, authGeneration } = await configuredSnapshot({ localOnly: true });
    if (!config || !auth || !destinationId) throw new Error('Connect a Clockoli GitHub repository before importing.');
    await clockifyMigrationJobs.claim(payload.id, payload.mappings, migrationDestinationPin({ config, auth, destinationId, authGeneration }));
    await scheduleSyncAlarm('clockify-migration-retry', { when: Date.now() + 60_000 });
    void resumeClockifyMigration(payload.requestId).catch(() => {});
    return { pending: true };
  }
  if (message.type === 'INVITE_MIGRATED_USER') {
    if (sender?.url !== chrome.runtime.getURL('src/clockify-migration/preview.html')) throw new Error('Migration invitations require the preview page.');
    const payload = message.payload;
    if (Object.keys(message).length !== 2 || !payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).length !== 2 || typeof payload.id !== 'string' || !payload.id
        || typeof payload.sourceUserId !== 'string' || !payload.sourceUserId) throw new Error('Invalid migration invitation request.');
    const saved = await clockifyMigrationStorage.get(CLOCKIFY_MIGRATION_OUTCOME_KEY);
    if (saved?.id !== payload.id || !/^github:[1-9]\d*$/.test(saved.destinationId || '') || !Array.isArray(saved.outcomes)) {
      throw new Error('A completed migration outcome is required before inviting.');
    }
    const outcome = saved.outcomes.find(value => value?.sourceUserId === payload.sourceUserId);
    if (!['imported', 'already_present'].includes(outcome?.status)
        || !Number.isSafeInteger(outcome?.githubUser?.id) || outcome.githubUser.id <= 0
        || typeof outcome.githubUser.login !== 'string'
        || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(outcome.githubUser.login)) {
      throw new Error('Only a successful mapped migration can be invited.');
    }
    const snapshot = await configuredSnapshot({ measureMigration: true });
    if (snapshot.destinationId !== saved.destinationId) throw new Error('The default time repository changed after migration. Review access before inviting.');
    const invitation = await repositoryInvitationService(saved.destinationId, { measureMigration: true });
    return invitation.invite(outcome.githubUser.login, outcome.githubUser.id);
  }
  if (message.type === 'CLOCKIFY_ARM_CAPTURE' || message.type === 'CLOCKIFY_ARM_CSV_CAPTURE') {
    if (!Number.isInteger(sender?.tab?.id)) throw new Error('Clockify capture requires a browser tab');
    await clockifyHistoryScan.reset();
    const discovery = await clockifyHistoryScan.start(message.type === 'CLOCKIFY_ARM_CSV_CAPTURE' ? 'csv' : 'report');
    await clockifyCaptureArm.arm(sender.tab.id);
    return { armed: true, discovery };
  }
  if (message.type === 'CLOCKIFY_IS_CAPTURE_ARMED') {
    const armed = await clockifyCaptureArm.isArmed(sender?.tab?.id);
    return { armed, history: armed ? await clockifyHistoryScan.status() : null };
  }
  if (message.type === 'CLOCKIFY_DISARM_CAPTURE') {
    await Promise.all([clockifyCaptureArm.disarm(sender?.tab?.id), clockifyHistoryScan.reset()]);
    return { disarmed: true };
  }
  if (message.type === 'CLOCKIFY_CSV_EMAIL_OFFER') {
    if (Object.keys(message).length !== 1 || !Number.isInteger(sender?.tab?.id)) throw new Error('Invalid Clockify CSV email offer payload');
    if (!await clockifyCaptureArm.isArmed(sender.tab.id)) throw new Error('Clockify CSV capture is not armed');
    const tab = await chrome.tabs.get(sender.tab.id);
    const year = clockifyDetailedReportYear(tab?.url || '');
    const attempts = await clockifyHistoryScan.recordCsvEmailOffer(year);
    if (attempts === 3) await Promise.all([clockifyCaptureArm.disarm(sender.tab.id), clockifyHistoryScan.reset()]);
    return { attempts, cancelled: attempts === 3 };
  }
  if (message.type === 'CLOCKIFY_YEAR_OBSERVED') {
    if (!Number.isSafeInteger(message.entryCount) || message.entryCount < 0 || !Number.isInteger(message.year) || !Number.isInteger(sender?.tab?.id)) {
      throw new Error('Invalid Clockify report-year observation');
    }
    const discovery = await clockifyHistoryScan.observeYear(message.year, message.entryCount);
    await clockifyCaptureArm.arm(sender.tab.id);
    return discovery.discovering ? { discovering: true, ...discovery } : { capturing: true, ...discovery };
  }
  if (message.type === 'CLOCKIFY_CAPTURED_CSV') {
    if (typeof message.text !== 'string' || !Number.isInteger(sender?.tab?.id)) throw new Error('Invalid Clockify CSV capture');
    const normalized = await normalizeClockifyDetailedCsv(message.text);
    const tab = await chrome.tabs.get(sender.tab.id);
    const year = clockifyDetailedReportYear(tab?.url || '');
    const scan = await clockifyHistoryScan.status();
    if (scan?.phase === 'discovering') {
      const discovery = await clockifyHistoryScan.observeYear(year, normalized.entries.length);
      await clockifyCaptureArm.arm(sender.tab.id);
      return discovery.discovering ? { discovering: true, ...discovery } : { capturing: true, ...discovery };
    }
    if (scan?.phase !== 'capturing') throw new Error('Clockify CSV history capture plan is unavailable');
    assertClockifyAnnualDataYear(normalized, year);
    return completeClockifyCapture({ tabId: sender.tab.id, year, data: normalized });
  }
  if (message.type === 'CLOCKIFY_CAPTURED_REPORT') {
    if (typeof message.text !== 'string' || !Number.isInteger(sender?.tab?.id)) throw new Error('Invalid Clockify report capture');
    const normalized = normalizeClockifyDetailedReport(message.text);
    const tab = await chrome.tabs.get(sender.tab.id);
    const year = clockifyDetailedReportYear(tab?.url || '');
    const scan = await clockifyHistoryScan.status();
    if (scan?.phase === 'discovering') {
      const source = JSON.parse(message.text);
      const entryCount = source?.totals?.[0]?.entriesCount;
      if (!Number.isSafeInteger(entryCount) || entryCount < 0) throw new Error('Invalid Clockify report total');
      const discovery = await clockifyHistoryScan.observeYear(year, entryCount);
      await clockifyCaptureArm.arm(sender.tab.id);
      return discovery.discovering ? { discovering: true, ...discovery } : { capturing: true, ...discovery };
    }
    if (scan?.phase !== 'capturing') throw new Error('Clockify history capture plan is unavailable');
    assertClockifyAnnualDataYear(normalized, year);
    const source = JSON.parse(message.text);
    const { skippedEntryCount = 0, ...normalizedPage } = normalized;
    let stage = 'received_report';
    const report = await clockifyCaptureArm.appendPage(sender.tab.id, normalizedPage, skippedEntryCount, source.timeentries.length < 200);
    if (!report.complete) return { nextPage: true };
    stage = 'collecting_history';
    console.info('[Clockoli Clockify capture background]', stage);
    return completeClockifyCapture({ tabId: sender.tab.id, year, data: report.data });
  }
  if (message.type === 'SAVE_BILLING_SETTINGS') {
    if (!Number.isSafeInteger(message.expectedRevision) || message.expectedRevision < 0) throw new Error('Settings revision is invalid');
    const result = await store.saveBillingSettings(message.payload || {}, message.projectLinks ?? null, message.expectedRevision);
    broadcastLocalPreferencesChanged(result.revision);
    return result;
  }
  if (message.type === 'RESERVE_INVOICE_NUMBER') return store.reserveInvoiceNumber();
  if (message.type === 'CLEAR_LOCAL_CACHE') {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')) throw new Error('Only Settings can clear the local cache.');
    if (Object.keys(message).length !== 1) throw new Error('Invalid cache clear request.');
    // The configuration load coordinator has already cancelled tracked reads,
    // and the two executors serialize this with local accepts and Git writes.
    // A passive pull runs outside the executor; let it finish before clearing.
    globalThis.clockoliLocalDataTransitioning = true;
    try {
      if (pendingPull) await pendingPull.catch(() => {});
      const result = await store.clearLocalCache();
      await gitAI.clear().catch(() => {});
      destinationValidationCache.clear();
      return result;
    } finally {
      globalThis.clockoliLocalDataTransitioning = false;
      requestPendingSync();
    }
  }
  if (['EXPORT_FULL_LOCAL_BACKUP', 'IMPORT_FULL_LOCAL_BACKUP', 'RESET_FULL_LOCAL_DATA'].includes(message.type)) {
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')) {
      throw new Error('Only Settings can manage full local backups.');
    }
    if (message.type === 'RESET_FULL_LOCAL_DATA') {
      if (Object.keys(message).length !== 1) throw new Error('Invalid local reset request.');
      return replaceFullLocalData(async () => {
        // The worker invalidates in-flight bridge captures before a full reset.
        await store.resetFullLocalData({ preserveTrackingRevision: false });
        return { reset: true };
      });
    }
    if (typeof message.password !== 'string' || message.password.length > 1024) {
      throw new Error('Invalid full backup password.');
    }
    if (message.type === 'EXPORT_FULL_LOCAL_BACKUP') {
      const localStorage = message.localStorage;
      if (Object.keys(message).length !== 3
          || !localStorage || typeof localStorage !== 'object' || Array.isArray(localStorage)
          || Object.entries(localStorage).some(([key, value]) => !key || typeof value !== 'string')) {
        throw new Error('Invalid local browser preferences.');
      }
      return { text: await store.exportFullLocalBackup(message.password, localStorage) };
    }
    if (Object.keys(message).length !== 3 || typeof message.text !== 'string'
        || message.text.length > 64 * 1024 * 1024) throw new Error('Invalid full backup file.');
    return replaceFullLocalData(() => store.importFullLocalBackup(message.text, message.password, {
      verifyCrossAccount: verifyCrossAccountRestore,
    }));
  }
  if (message.type === 'EXPORT_SETTINGS') return store.exportSettings();
  if (message.type === 'MARK_SETTINGS_EXPORTED') return { marked: await store.markSettingsExported(message.revision) };
  if (message.type === 'IMPORT_SETTINGS') {
    const text = String(message.text || '');
    if (new TextEncoder().encode(text).byteLength > 262_144) throw new Error('Settings file is too large.');
    const imported = await store.importSettings(text);
    broadcastLocalPreferencesChanged(imported.revision);
    return imported;
  }
  if (message.type === 'CANCEL_REPORT') { await cancelReports('reports'); return { cancelled: true }; }
  if (message.type === 'LOAD_REPORT') return loadReport(message);
  if (message.type === 'GET_CACHED_VIEW') return cachedPageView(message, sender, extensionOrigin);
  if (message.type === 'LOAD_TASK_PARTICIPANTS') return loadTaskParticipants(message, sender, extensionOrigin);
  if (message.type === 'GET_EXCHANGE_RATES') return loadExchangeRates(message);
  if (message.type === 'LOAD_TASKS') return loadTasks(message, sender);
  if (message.type === 'LOAD_TIMES') return loadTimes(message, sender);
  if (message.type === 'SEARCH_TASKS') {
    const keys = Object.keys(message).sort().join(',');
    if (!['query,type', 'destinationId,query,type'].includes(keys)
        || typeof message.query !== 'string' || message.query.length > 300) {
      throw new Error('Invalid task search query');
    }
    if (message.destinationId === undefined) return searchTasks(sender, message.query);
    if (sender?.url !== chrome.runtime.getURL('src/options/options.html')) {
      throw new Error('Repository-scoped task search requires Settings.');
    }
    const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
    return searchTasks(sender, message.query, { destinationId });
  }
  if (message.type === 'SEARCH_ENTRY_TASKS') {
    const request = entryTaskSearchForSender(message, sender, extensionOrigin);
    const destinationId = await requireConfiguredDestinationId(store, request.destinationId);
    const tracker = await trackerForDestination(destinationId, { localOnly: true });
    const monthly = await tracker.readMonthly(request.path);
    if (!monthly.entries.some(entry => entry.id === request.recordId)) {
      throw new Error('Completed entry is unavailable for task search');
    }
    const result = await searchTasks(sender, request.query, { includeImported: true });
    const query = request.query.trim().toLowerCase();
    const matches = result.tasks.filter(task => task.destinationId === destinationId
      && typeof task.taskUrl === 'string' && !/^https?:\/\//i.test(task.taskUrl)
      && (`${task.title} ${task.taskUrl}`).toLowerCase().includes(query));
    return { configured: result.configured, tasks: matches.slice(0, 25).map(task => ({
      taskUrl: task.taskUrl, title: task.title, destinationId,
    })), partial: Boolean(result.partial || result.conflicts?.length || matches.length > 25) };
  }
  if (message.type === 'SEARCH_ACTIVITY') {
    if (message.payload !== undefined) throw new Error('Activity search does not accept a range');
    return loadTimes({ payload: { startDate: '0001-01-01', endDate: '9999-12-31' }, search: true }, sender);
  }
  if (message.type === 'LOAD_WEEK') {
    const payload = weekRangeForSender(message.payload, sender, extensionOrigin);
    const { configured, recent, partial } = await loadTimes({ payload }, sender);
    return { configured, recent, partial };
  }
  if (message.type === 'GET_STATE' || message.type === 'GET_PAGE_STATE') {
    const pageState = message.type === 'GET_PAGE_STATE';
    const state = await globalTrackerState({ refresh: Boolean(message.refresh), includeSummary: pageState,
      includePendingDetails: !pageState || sender?.url === chrome.runtime.getURL('src/times/times.html') });
    if (!pageState) return state;
    const preferences = await store.getActivityDisplayPreferences();
    if (!state.configured) return {
      ...state, pendingCount: 0, interfaceWidth: preferences.interfaceWidth,
    };
    return {
      ...state,
      projects: preferences.projects,
      otherProjectName: preferences.otherProjectName,
      showQueueDiagnostics: preferences.showQueueDiagnostics,
      interfaceWidth: preferences.interfaceWidth,
      pendingCount: state.pendingWrites.length,
    };
  }
  const completedWrite = async write => {
    directCompletedWrites++;
    try {
      await chrome.alarms.create('task-search-refresh', { delayInMinutes: 1 });
      await store.invalidateTaskSearchCache();
      return await write();
    } finally {
      directCompletedWrites--;
      await refreshTaskSearchAfterSync();
    }
  };
  switch (message.type) {
    case 'SAVE_TIME_OFF': {
      const keys = Object.keys(message).sort().join(',');
      if (sender?.url !== chrome.runtime.getURL('src/time-off/time-off.html')
          || !['days,description,destinationId,groupId,previous,taskTitle,taskUrl,timezone,type',
            'billable,days,description,destinationId,groupId,previous,taskTitle,taskUrl,timezone,type',
            'days,description,destinationId,groupId,previous,singleDayDeletion,taskTitle,taskUrl,timezone,type',
            'bulkDayDeletion,days,description,destinationId,groupId,previous,taskTitle,taskUrl,timezone,type'].includes(keys)) {
        throw new Error('Invalid time off request.');
      }
      const input = normalizeTimeOffChange(message);
      const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
      const urls = input.bulkDayDeletion
        ? [...new Set(input.previous.map(item => item.taskUrl))] : [input.taskUrl];
      for (const url of urls) {
        if (!(await timeOffTaskForDestination(destinationId, url))) {
          throw new Error('Select a time off task configured for this repository in Settings.');
        }
      }
      const settings = await timeOffSettingsForDestination(destinationId);
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      // All local accepts share acceptanceExecutor, including requests
      // from different tabs. Check the latest projection, not a page snapshot.
      if (!input.previous.length && input.days.length) {
        const dates = new Set(input.days.map(day => day.date));
        const snapshot = await configuredSnapshot({ localOnly: true });
        for (const destination of selectReadDestinations(snapshot)) {
          if (destination.id === destinationId) continue;
          const otherSettings = await timeOffSettingsForDestination(destination.id);
          if (!otherSettings.config.taskUrls.length) continue;
          const other = await trackerForDestination(destination.id, { localOnly: true });
          const local = await other.getLocalTimeOffRecords(otherSettings.config.taskUrls);
          if (local.records.some(entry => dates.has(entry.entryDate))) {
            throw new Error('You already have time off on a selected day.');
          }
        }
      }
      const result = await tracker.queueTimeOffChange(input, { taskUrls: settings.config.taskUrls });
      if (result.pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'ADD_DAY_RANGE': {
      const { type, ...fields } = message;
      const payload = dayRangeForSender(fields, sender, extensionOrigin);
      const destinationId = payload.destinationId
        ? await requireConfiguredDestinationId(store, payload.destinationId)
        : await resolveStartDestinationId(store, payload.taskUrl);
      const currentDestinationId = await activeDestinationId(store);
      if (currentDestinationId && currentDestinationId !== destinationId) {
        throw new Error('A timer is running in another time repository. Stop it before adding time.');
      }
      const isTimeOff = await timeOffTaskForDestination(destinationId, payload.taskUrl);
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      const { destinationId: _requestedDestination, ...range } = payload;
      const result = await tracker.addDayRange({ ...range, allowFuture: isTimeOff });
      if (result.pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'ADD_TIME': {
      const { type, ...fields } = message;
      const payload = addTimeForSender(fields, sender, extensionOrigin);
      const destinationId = payload.destinationId
        ? await requireConfiguredDestinationId(store, payload.destinationId)
        : await resolveStartDestinationId(store, payload.taskUrl);
      const currentDestinationId = await activeDestinationId(store);
      if (currentDestinationId && currentDestinationId !== destinationId) {
        throw new Error('A timer is running in another time repository. Stop it before adding time.');
      }
      const future = Date.parse(payload.startedAt) > Date.now() || (payload.endedAt && Date.parse(payload.endedAt) > Date.now());
      const isTimeOff = await timeOffTaskForDestination(destinationId, payload.taskUrl);
      if (future && !isTimeOff) throw new Error('Only time off tasks may be scheduled in the future.');
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      const { destinationId: _requestedDestination, ...entry } = payload;
      const result = await tracker.addTime(entry, { background: true, allowFuture: isTimeOff });
      if (result.pending || result.active?._pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'START': {
      const taskUrl = taskUrlForStart(message.taskUrl ?? message.issue, sender, extensionOrigin);
      const selectedDestinationId = requestedStartDestinationId(taskUrl, message.destinationId, sender, extensionOrigin);
      const destinationId = selectedDestinationId ? await requireConfiguredDestinationId(store, selectedDestinationId)
        : await resolveStartDestinationId(store, taskUrl);
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      const result = await tracker.start(taskUrl, message.taskTitle ?? message.issueTitle ?? '', message.description || '', { background: true, billable: optionalBillable(message.billable) });
      if (result._pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'SWITCH_TASK': {
      let billable = optionalBillable(message.billable);
      const timelineTask = message.timelineTask === true;
      const requestedTask = message.taskUrl ?? message.issue;
      let storedRecords = [];
      if (timelineTask && assertMessageAllowed('SWITCH_TASK', sender, extensionOrigin) === 'content') {
        let pageTask = false;
        try { normalizeTaskUrl(requestedTask); pageTask = true; } catch { /* imported identity requires record proof */ }
        if (!pageTask) {
          const source = message.sourceEntry;
          if (!source || typeof source.id !== 'string' || source.id.length > 100
              || !/^github:[1-9]\d*$/.test(source.destinationId)
              || typeof source.entryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(source.entryDate)
              || new Date(`${source.entryDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== source.entryDate) {
            throw new Error('Imported task requires a valid source record');
          }
          const loaded = await loadTimes({ payload: { startDate: source.entryDate, endDate: source.entryDate } }, sender);
          if (!loaded.configured || loaded.partial) throw new Error('Imported task source record is unavailable');
          storedRecords = loaded.recent;
        }
      }
      const taskUrl = timelineTask ? taskUrlForTimelineSwitch(requestedTask, sender, extensionOrigin, message.sourceEntry, storedRecords)
        : taskUrlForStart(requestedTask, sender, extensionOrigin);
      const selectedDestinationId = requestedStartDestinationId(taskUrl, message.destinationId, sender, extensionOrigin, 'SWITCH_TASK');
      const targetDestinationId = selectedDestinationId ? await requireConfiguredDestinationId(store, selectedDestinationId)
        : await resolveStartDestinationId(store, taskUrl);
      const sourceDestinationId = await activeDestinationId(store);
      if (!sourceDestinationId || sourceDestinationId === targetDestinationId) {
        const tracker = await trackerForDestination(targetDestinationId, { localOnly: true });
        const result = await tracker.switchTask(taskUrl, message.taskTitle ?? message.issueTitle ?? '', message.description, {
          background: true, billable,
        });
        if (result.pending) requestPendingSync();
        return { ...result, destinationId: targetDestinationId };
      }
      const sourceTracker = await trackerForDestination(sourceDestinationId, { localOnly: true });
      const targetTracker = await trackerForDestination(targetDestinationId, { localOnly: true });
      const sourceState = await sourceTracker.getState();
      const current = sourceState.active;
      if (!current) throw new Error('The active timer changed before this switch was accepted. Retry the action.');
      if (taskUrlOf(current) === taskUrl && !selectedDestinationId) return { stopped: null, active: { ...current, destinationId: sourceDestinationId }, pending: false, destinationId: sourceDestinationId };
      const changedAt = new Date();
      const source = sourceTracker.prepareQueuedStop(current, message.description, { endedAt: changedAt, billable });
      let nextId = createUlid(changedAt.getTime());
      if (nextId === current.id) nextId = createUlid(changedAt.getTime() + 1);
      const target = targetTracker.prepareQueuedStart(taskUrl, message.taskTitle ?? message.issueTitle ?? '', '', {
        startedAt: changedAt, id: nextId,
        blockedBy: { destinationId: sourceDestinationId, operationId: source.operation.id, operation: 'completeTimer' },
      });
      const accepted = await store.acceptCrossDestinationSwitch({
        expectedActive: { destinationId: sourceDestinationId, recordId: current.id },
        source: { destinationId: sourceDestinationId, ...source },
        target: { destinationId: targetDestinationId, ...target },
      });
      if (!accepted) throw new Error('The active timer changed before this switch was accepted. Retry the action.');
      requestPendingSync();
      return {
        stopped: { entry: { ...source.entry, destinationId: sourceDestinationId },
          localEntry: { ...source.pendingEntry, destinationId: sourceDestinationId }, pending: true },
        active: { ...target.pendingActive, destinationId: targetDestinationId }, pending: true,
        destinationId: targetDestinationId,
      };
    }
    case 'STOP': {
      const destinationId = await activeDestinationId(store, { required: true });
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      const result = await tracker.stop(message.description, { background: true, billable: optionalBillable(message.billable) });
      if (result.pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'DISCARD_ACTIVE': {
      const destinationId = await activeDestinationId(store, { required: true });
      const tracker = await trackerForDestination(destinationId, { localOnly: true });
      const result = await tracker.discardActive({ background: true });
      if (result.pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'LOAD_RECENT': return loadRecentAcrossDestinations(message, sender, extensionOrigin);
    case 'EDIT_ENTRIES': {
      const destinationId = await requireConfiguredDestinationId(store,
        destinationIdForCompletedMutation(message.type, message.payload, sender, extensionOrigin));
      const { destinationId: _destinationId, ...payload } = message.payload;
      return completedWrite(async () => (await trackerForDestination(destinationId)).editEntries(payload));
    }
    case 'EDIT_ACTIVE_START': {
      const destinationId = await activeDestinationId(store, { required: true });
      return (await trackerForDestination(destinationId)).editActiveStart(message.payload);
    }
    case 'QUEUE_ENTRY_EDIT': {
      const destinationId = await requireConfiguredDestinationId(store,
        destinationIdForCompletedMutation(message.type, message.payload, sender, extensionOrigin));
      const { destinationId: _destinationId, ...payload } = message.payload;
      const result = await (await trackerForDestination(destinationId, { localOnly: true })).queueEntryEdit(payload);
      requestPendingSync();
      return { ...result, destinationId };
    }
    case 'QUEUE_ENTRY_DELETE': {
      const destinationId = await requireConfiguredDestinationId(store,
        destinationIdForCompletedMutation(message.type, message.payload, sender, extensionOrigin));
      const { destinationId: _destinationId, ...payload } = message.payload;
      const result = await (await trackerForDestination(destinationId, { localOnly: true })).queueEntryDelete(payload);
      requestPendingSync();
      return { ...result, destinationId };
    }
    case 'QUEUE_ENTRIES_EDIT': {
      const destinationId = await requireConfiguredDestinationId(store,
        destinationIdForCompletedMutation(message.type, message.payload, sender, extensionOrigin));
      const { destinationId: _destinationId, ...payload } = message.payload;
      const result = await (await trackerForDestination(destinationId, { localOnly: true })).queueEntriesEdit(payload);
      requestPendingSync();
      return { ...result, destinationId };
    }
    case 'QUEUE_ACTIVE_START_EDIT': {
      const destinationId = await activeDestinationId(store, { required: true });
      const result = await (await trackerForDestination(destinationId, { localOnly: true })).queueActiveStartEdit(message.payload);
      requestPendingSync();
      return { ...result, destinationId };
    }
    case 'BULK_ADD_TIMES': {
      const text = String(message.text || '');
      const billable = optionalBillable(message.billable);
      if (new TextEncoder().encode(text).byteLength > 262_144) throw new Error('Bulk input is too large.');
      const { tracker, destinationId } = await context({ localOnly: true });
      const requested = parseBulkTimeText(text, { billable });
      const settings = await timeOffSettingsForDestination(destinationId);
      const rows = requested.map(entry => {
        const allowFuture = isTimeOffTask(entry.taskUrl, settings.config);
        return { ...entry, allowFuture, billable: allowFuture ? false : entry.billable };
      });
      const today = localDateInTimezone(new Date(), tracker.timezone);
      if (rows.some(entry => entry.date > today && !entry.allowFuture)) {
        throw new Error('Only time off tasks may be scheduled in the future.');
      }
      const result = await tracker.bulkAddTimes('', { background: true, requested: rows });
      if (result.pending) requestPendingSync();
      return { ...result, destinationId };
    }
    case 'MERGE_TASKS': {
      const snapshot = await configuredSnapshot({ localOnly: true });
      const requestedDestinationIds = Array.isArray(message.destinationIds) ? message.destinationIds : [];
      if (requestedDestinationIds.length !== 1) throw new Error('Choose exactly one time repository before merging tasks.');
      const destinations = selectReadDestinations(snapshot, { destinationIds: requestedDestinationIds });
      if (destinations.length !== 1) throw new Error('Choose exactly one time repository before merging tasks.');
      const request = { pairs: message.pairs, startDate: message.startDate, endDate: message.endDate };
      const selectedUsers = [...new Set((Array.isArray(message.selectedUsers) ? message.selectedUsers : [])
        .map(user => String(user || '').trim()).filter(Boolean))];
      if (!selectedUsers.length) throw new Error('Choose at least one person before merging tasks.');
      return completedWrite(async () => {
        let mergedEntries = 0, mergedActive = false, completedDestinations = 0;
        const failures = [];
        for (const destination of destinations) {
          try {
            const currentUser = await destinationUser(destination, snapshot.auth);
            const localTracker = await trackerForDestination(destination.id);
            const state = await localTracker.getState();
            if (state.pendingWrites?.length) throw new Error('Sync pending changes before merging tasks.');
            const branches = await discoverUserStorageBranches(githubForConfig(destination));
            const byLogin = new Map(branches.map(branch => [branch.login.toLowerCase(), branch]));
            const targets = selectedUsers.map(user => {
              if (user.toLowerCase() === currentUser.toLowerCase()) return { user: currentUser, tracker: localTracker };
              const branch = byLogin.get(user.toLowerCase());
              if (!branch) throw new Error(`Clockoli storage for ${user} is no longer available. Reload Settings.`);
              const detachedStore = { getState: async () => ({ pendingWrites: [], recentCache: [] }), patchState: async () => {} };
              return { user: branch.login, tracker: new TrackerService({ github: branch.github, store: detachedStore, reports: new ReportService({ github: branch.github, cache: store, cacheGeneration: snapshot.generation }), user: branch.login, actorId: `github:${branch.id}`, actorName: branch.login, recentDays: destination.recentDays || 7 }) };
            });
            for (const { tracker } of targets) {
              const result = await tracker.mergeTasks(request);
              mergedEntries += result.mergedEntries; mergedActive ||= result.mergedActive;
            }
            completedDestinations += 1;
          } catch (error) { failures.push({ destination, error }); }
        }
        if (failures.length) {
          const labels = failures.map(({ destination }) => destination.label || `${destination.owner}/${destination.repo}`).join(', ');
          const completedLabel = `${completedDestinations} time ${completedDestinations === 1 ? 'repository' : 'repositories'}`;
          const error = new Error(completedDestinations
            ? `The merge finished in ${completedLabel} but could not finish in ${labels}. Retry to finish the remaining entries.`
            : `Could not merge tasks in ${labels}. ${failures[0].error.message}`);
          error.code = completedDestinations ? 'partial_task_merge' : failures[0].error.code;
          throw error;
        }
        return { mergedEntries, mergedActive, destinationCount: completedDestinations };
      });
    }
    case 'DELETE_ENTRY': {
      const destinationId = await requireConfiguredDestinationId(store,
        destinationIdForCompletedMutation(message.type, message.payload, sender, extensionOrigin));
      const { destinationId: _destinationId, ...payload } = message.payload;
      return completedWrite(async () => (await trackerForDestination(destinationId)).deleteEntry(payload));
    }
    case 'RESOLVE_PENDING': {
      const snapshot = await store.getTrackingSnapshot();
      const destinationIds = Object.entries(snapshot.destinationStates?.entries ?? {})
        .filter(([, state]) => (state.pendingWrites ?? []).some(operation => operation.id === message.id))
        .map(([destinationId]) => destinationId);
      if (destinationIds.length !== 1) throw new Error('The pending operation could not be uniquely located. Reload and try again.');
      const result = await (await trackerForDestination(destinationIds[0])).resolvePendingConflict(message.id, message.action || '');
      requestPendingSync();
      return { ...result, destinationId: destinationIds[0] };
    }
    case 'GET_QUEUED_START_RECOVERY':
    case 'SAVE_QUEUED_START_AS_TIME':
    case 'CONFIRM_SAVED_QUEUED_START': {
      if (sender?.url !== chrome.runtime.getURL('src/times/times.html')) {
        throw new Error('Only Activity can recover queued Start time.');
      }
      const expected = message.type === 'SAVE_QUEUED_START_AS_TIME'
        ? 'destinationId,edits,id,type' : message.type === 'CONFIRM_SAVED_QUEUED_START'
          ? (Object.hasOwn(message, 'reviewedStop') ? 'destinationId,id,reviewedStop,savedSha,type' : 'destinationId,id,savedSha,type')
          : 'destinationId,id,type';
      if (Object.keys(message).sort().join(',') !== expected
          || typeof message.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.id)
          || (message.type === 'SAVE_QUEUED_START_AS_TIME' && !validConflictEntryEdits(message.edits))
          || (message.type === 'CONFIRM_SAVED_QUEUED_START'
            && (typeof message.savedSha !== 'string' || !/^[a-f0-9]{40}$/.test(message.savedSha)
              || (Object.hasOwn(message, 'reviewedStop') && (typeof message.reviewedStop !== 'string'
                || message.reviewedStop.length > 50000))))) {
        throw new Error('Invalid queued Start recovery request.');
      }
      const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
      const tracker = await trackerForDestination(destinationId,
        message.type === 'GET_QUEUED_START_RECOVERY' ? { localOnly: true, persistUser: false } : {});
      if (message.type === 'GET_QUEUED_START_RECOVERY') {
        return tracker.getQueuedStartRecoveryContext(message.id);
      }
      const result = message.type === 'CONFIRM_SAVED_QUEUED_START'
        ? await tracker.confirmSavedQueuedStart(message.id, message.savedSha,
          ...(Object.hasOwn(message, 'reviewedStop') ? [message.reviewedStop] : []))
        : await tracker.saveQueuedStartAsCompletedTime(message.id, message.edits);
      requestPendingSync();
      return result;
    }
    case 'GET_PENDING_COMPLETION_CONFLICT':
    case 'EDIT_PENDING_COMPLETION_CONFLICT':
    case 'DELETE_PENDING_COMPLETION_CONFLICT':
    case 'RETRY_PENDING_COMPLETION_CONFLICT':
    case 'CONFIRM_SAVED_COMPLETION_CONFLICT': {
      if (sender?.url !== chrome.runtime.getURL('src/times/times.html')) {
        throw new Error('Only Activity can resolve a stopped-time conflict.');
      }
      const keys = Object.keys(message).sort().join(',');
      const expected = message.type === 'EDIT_PENDING_COMPLETION_CONFLICT'
        ? 'destinationId,edits,id,type' : message.type === 'RETRY_PENDING_COMPLETION_CONFLICT'
          ? 'activeSha,destinationId,id,type' : 'destinationId,id,type';
      if (keys !== expected || typeof message.id !== 'string'
          || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.id)
          || (message.type === 'RETRY_PENDING_COMPLETION_CONFLICT'
            && (typeof message.activeSha !== 'string' || !/^[a-f0-9]{40}$/.test(message.activeSha)))
          || (message.type === 'EDIT_PENDING_COMPLETION_CONFLICT' && !validConflictEntryEdits(message.edits))) {
        throw new Error('Invalid stopped-time conflict request.');
      }
      const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
      const tracker = await trackerForDestination(destinationId,
        message.type === 'GET_PENDING_COMPLETION_CONFLICT' ? { localOnly: true, persistUser: false } : {});
      if (message.type === 'GET_PENDING_COMPLETION_CONFLICT') {
        return tracker.getPendingCompletionConflictContext(message.id);
      }
      if (message.type === 'EDIT_PENDING_COMPLETION_CONFLICT') {
        const result = await tracker.editPendingCompletionConflict(message.id, message.edits);
        requestPendingSync();
        return result;
      }
      if (message.type === 'RETRY_PENDING_COMPLETION_CONFLICT') {
        const result = await tracker.retryPendingCompletionConflict(message.id, message.activeSha);
        requestPendingSync();
        return result;
      }
      if (message.type === 'CONFIRM_SAVED_COMPLETION_CONFLICT') {
        const result = await tracker.confirmSavedCompletionConflict(message.id);
        requestPendingSync();
        return result;
      }
      const result = await tracker.deletePendingCompletionConflict(message.id);
      requestPendingSync();
      return result;
    }
    case 'GET_ACTIVE_START_CONFLICT':
    case 'RESOLVE_ACTIVE_START_CONFLICT':
    case 'EDIT_ACTIVE_START_CONFLICT':
    case 'DELETE_ACTIVE_START_CONFLICT': {
      if (sender?.url !== chrome.runtime.getURL('src/times/times.html')) {
        throw new Error('Only Activity can resolve a start-time conflict.');
      }
      const keys = Object.keys(message).sort().join(',');
      const expected = message.type === 'GET_ACTIVE_START_CONFLICT' || message.type === 'DELETE_ACTIVE_START_CONFLICT'
        ? 'destinationId,id,type'
        : message.type === 'EDIT_ACTIVE_START_CONFLICT' ? 'destinationId,edits,id,type'
          : ['manual', 'after'].includes(message.choice)
            ? 'choice,destinationId,id,startedAt,type' : 'choice,destinationId,id,type';
      if (keys !== expected || typeof message.id !== 'string'
          || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.id)) {
        throw new Error('Invalid start-time conflict request.');
      }
      if (message.type === 'EDIT_ACTIVE_START_CONFLICT' && !validConflictEntryEdits(message.edits)) {
        throw new Error('Invalid edited timer details.');
      }
      const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
      const tracker = await trackerForDestination(destinationId,
        message.type === 'GET_ACTIVE_START_CONFLICT' ? { localOnly: true, persistUser: false } : {});
      if (message.type === 'GET_ACTIVE_START_CONFLICT') return tracker.getActiveStartConflictContext(message.id);
      if (message.type === 'EDIT_ACTIVE_START_CONFLICT') {
        const result = await tracker.editStoppedActiveConflict(message.id, message.edits);
        requestPendingSync();
        return result;
      }
      if (message.type === 'DELETE_ACTIVE_START_CONFLICT') {
        const result = await tracker.deleteStoppedActiveConflict(message.id);
        requestPendingSync();
        return result;
      }
      if (!['undo', 'after', 'manual'].includes(message.choice)
          || (['manual', 'after'].includes(message.choice) && (typeof message.startedAt !== 'string'
            || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(message.startedAt)
            || !Number.isFinite(Date.parse(message.startedAt))
            || new Date(message.startedAt).toISOString() !== message.startedAt))) {
        throw new Error('Invalid start-time conflict resolution.');
      }
      const result = await tracker.resolveActiveStartConflict(message.id,
        { choice: message.choice, ...(['manual', 'after'].includes(message.choice) ? { startedAt: message.startedAt } : {}) });
      requestPendingSync();
      return result;
    }
    case 'GET_STOPPED_OVERLAP':
    case 'RESOLVE_STOPPED_OVERLAP':
    case 'EDIT_STOPPED_OVERLAP':
    case 'DELETE_STOPPED_OVERLAP': {
      if (sender?.url !== chrome.runtime.getURL('src/times/times.html')) throw new Error('Only Activity can review this overlap.');
      const keys = Object.keys(message).sort().join(',');
      const read = message.type === 'GET_STOPPED_OVERLAP';
      const needsReview = message.type === 'RESOLVE_STOPPED_OVERLAP' || (!read && message.side === 'previous');
      const expected = ['destinationId', 'id', 'type', ...(!read ? ['side'] : []),
        ...(needsReview ? ['reviewedPrevious'] : []),
        ...(message.type === 'EDIT_STOPPED_OVERLAP' ? ['edits']
          : message.type === 'RESOLVE_STOPPED_OVERLAP' ? ['startedAt', 'endedAt'] : [])].sort().join(',');
      if (keys !== expected || typeof message.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.id)
          || (needsReview && !validReviewedPrevious(message.reviewedPrevious))) {
        throw new Error('Invalid overlap request.');
      }
      const reviewed = needsReview ? { reviewedPrevious: message.reviewedPrevious } : {};
      if (message.type === 'EDIT_STOPPED_OVERLAP'
          && (!['previous', 'local'].includes(message.side) || !validConflictEntryEdits(message.edits))) {
        throw new Error('Invalid edited overlap details.');
      }
      const destinationId = await requireConfiguredDestinationId(store, message.destinationId);
      const tracker = await trackerForDestination(destinationId,
        message.type === 'GET_STOPPED_OVERLAP' ? { localOnly: true, persistUser: false } : {});
      if (message.type === 'GET_STOPPED_OVERLAP') return tracker.getStoppedOverlapContext(message.id);
      if (message.type === 'EDIT_STOPPED_OVERLAP') {
        const result = await tracker.editStoppedOverlap(message.id, { side: message.side, edits: message.edits, ...reviewed });
        requestPendingSync();
        return result;
      }
      if (message.type === 'DELETE_STOPPED_OVERLAP') {
        if (!['previous', 'local'].includes(message.side)) throw new Error('Invalid overlap delete.');
        const result = await tracker.deleteStoppedOverlap(message.id, { side: message.side, ...reviewed });
        requestPendingSync();
        return result;
      }
      const validOverlapTimestamp = value => typeof value === 'string'
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        && Number.isFinite(Date.parse(value));
      if (!['previous', 'local'].includes(message.side)
          || !validOverlapTimestamp(message.startedAt) || !validOverlapTimestamp(message.endedAt)) {
        throw new Error('Invalid overlap edit.');
      }
      const result = await tracker.resolveStoppedOverlap(message.id,
        { side: message.side, startedAt: message.startedAt, endedAt: message.endedAt, ...reviewed });
      requestPendingSync();
      return result;
    }
    default: throw new Error('Unknown extension message');
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'LOCAL_PREFERENCES_CHANGED' || message?.type === 'TOOLBAR_CONTEXT_UPDATED') return undefined;
  // Do not enqueue stale commands behind a backup replacement. They would
  // otherwise execute against the newly restored account's local state.
  if (globalThis.clockoliLocalDataTransitioning) {
    sendResponse({ ok: false, error: serializeError(new Error('Clockoli is reloading after a local data change.'), message) });
    return false;
  }
  const reportReadOnly = ['LOAD_REPORT', 'LOAD_MY_TIME_OFF', 'LOAD_TEAM_TIME_OFF', 'LOAD_TASK_PARTICIPANTS', 'CANCEL_REPORT', 'GET_EXCHANGE_RATES'].includes(message?.type);
  const localStateRead = ['GET_STATE', 'GET_PAGE_STATE'].includes(message?.type) && !message?.refresh;
  const readOnly = reportReadOnly || localStateRead || ['GET_TASK_WORK', 'LOAD_AI_ANALYTICS', 'AGENT_MATCHING_DIAGNOSTICS', 'AGENT_MATCHING_STATUS', 'AGENT_SEMANTIC_PREVIEW', 'AGENT_SEMANTIC_CLASSIFY', 'GET_CACHED_VIEW', 'LOAD_TASKS', 'LOAD_TIMES', 'GET_STOPPED_OVERLAP', 'GET_ACTIVE_START_CONFLICT', 'GET_PENDING_COMPLETION_CONFLICT', 'GET_QUEUED_START_RECOVERY', 'SEARCH_TASKS', 'SEARCH_ENTRY_TASKS', 'GET_ONBOARDING_STATE', 'RESUME_DEVICE_FLOW', 'DISCOVER_REPOSITORIES', 'GET_ADDON_SETTINGS', 'GET_CLOCKIFY_MIGRATION_PREVIEW', 'SEARCH_INVITEE_USERS', 'SEARCH_CLOCKIFY_GITHUB_USERS', 'LOAD_REPOSITORY_COLLABORATORS', 'GET_TIME_OFF_SETTINGS', 'GET_TIME_OFF_NOTIFICATION_PREFERENCE', 'CHECK_TIME_OFF_TASK'].includes(message?.type);
  const changesConfiguration = ['SAVE_CONFIG', 'UPDATE_DISPLAY_PREFERENCES', 'IMPORT_SETTINGS', 'EXPORT_FULL_LOCAL_BACKUP', 'IMPORT_FULL_LOCAL_BACKUP', 'RESET_FULL_LOCAL_DATA', 'CLEAR_LOCAL_CACHE', 'CHECK_REPOSITORY_ACCESS', 'SELECT_REPOSITORY', 'SET_DEFAULT_DESTINATION', 'REMOVE_DESTINATION', 'DISCONNECT_GITHUB_APP', 'CLEAR_LOCAL_CONFIGURATION', 'INVITE_REPOSITORY_USER', 'SAVE_TIME_OFF_SETTINGS', 'SAVE_TIME_OFF_NOTIFICATION_PREFERENCE'].includes(message?.type);
  let operation;
  if (changesConfiguration) {
    try {
      assertMessageAllowed(message.type, sender, chrome.runtime.getURL(''));
      if (message.type === 'CLEAR_LOCAL_CACHE' && Object.keys(message).length !== 1) throw new Error('Invalid cache clear request.');
      operation = acceptanceExecutor.run(() => loadCoordinator.save(() => cancelReports(), () => handle(message, sender)));
    } catch (error) { operation = Promise.reject(error); }
  } else {
    const direct = readOnly || DIRECT_DEVICE_FLOW_MESSAGES.has(message?.type) || message?.type === 'CONFIRM_CLOCKIFY_MIGRATION'
      || ['OPEN_OPTIONS', 'OPEN_REPORTS', 'OPEN_TASKS', 'OPEN_TIMES', 'OPEN_TIME_OFF', 'OPEN_PREFERRED_SURFACE', 'CONSUME_TOOLBAR_TASK_CONTEXT'].includes(message?.type)
      || ['CLOCKIFY_ARM_CAPTURE', 'CLOCKIFY_ARM_CSV_CAPTURE', 'CLOCKIFY_IS_CAPTURE_ARMED', 'CLOCKIFY_DISARM_CAPTURE', 'CLOCKIFY_YEAR_OBSERVED', 'CLOCKIFY_CAPTURED_CSV', 'CLOCKIFY_CAPTURED_REPORT', 'CLOCKIFY_CSV_EMAIL_OFFER'].includes(message?.type);
    const acceptsLocally = [
      'START', 'STOP', 'SWITCH_TASK', 'DISCARD_ACTIVE', 'ADD_TIME', 'ADD_DAY_RANGE', 'BULK_ADD_TIMES', 'SAVE_TIME_OFF',
      'QUEUE_ENTRY_EDIT', 'QUEUE_ENTRY_DELETE', 'QUEUE_ENTRIES_EDIT', 'QUEUE_ACTIVE_START_EDIT',
    ].includes(message?.type);
    const taskMerge = message?.type === 'MERGE_TASKS';
    const attempt = () => direct ? handle(message, sender)
      : taskMerge ? acceptanceExecutor.run(() => executor.run(() => handle(message, sender)))
        : acceptsLocally ? acceptanceExecutor.run(() => handle(message, sender))
          : executor.run(() => handle(message, sender));
    operation = withCurrentRepositoryRecovery(message, attempt);
  }
  operation.then(data => sendResponse({ ok: true, data })).catch(error => sendResponse({ ok: false, error: serializeError(error, message) }));
  return true;
});

let pendingSync = null;
let pendingTimeOffNotifications = null;
let pendingSyncFollowupRequested = false;
let pendingPull = null;
let pendingSyncWakeTimer = null;
let pendingSyncWakeRevision = 0;
const PENDING_SYNC_IDLE_MS = 15_000;
const PENDING_SYNC_ALARM_FLOOR_MS = 30_000;

function pendingSyncQuietUntil(snapshot) {
  let latest = null;
  for (const state of Object.values(snapshot?.destinationStates?.entries ?? {})) {
    for (const operation of state?.pendingWrites ?? []) {
      const timestamp = Date.parse(operation.lastLocalEditAt || operation.queuedAt);
      if (Number.isFinite(timestamp)) latest = Math.max(latest ?? timestamp, timestamp);
    }
  }
  return latest === null ? null : latest + PENDING_SYNC_IDLE_MS;
}

function armPendingSyncWake(when) {
  const revision = ++pendingSyncWakeRevision;
  if (pendingSyncWakeTimer !== null) clearTimeout(pendingSyncWakeTimer);
  const delay = Math.max(0, when - Date.now());
  // The 15-second timer covers the usual active MV3 service-worker lifetime.
  // chrome.alarms survives worker termination, but installed Chrome extensions
  // clamp its earliest firing to 30 seconds. The persisted deadline is checked
  // again before any GitHub write.
  pendingSyncWakeTimer = setTimeout(() => {
    if (revision !== pendingSyncWakeRevision) return;
    pendingSyncWakeTimer = null;
    void syncPendingNow().catch(() => {});
  }, delay);
  pendingSyncWakeTimer?.unref?.();
  void scheduleSyncAlarm('sync-pending-idle-fallback', {
    when: Date.now() + Math.max(PENDING_SYNC_ALARM_FLOOR_MS, delay),
  });
}

async function schedulePendingSyncFromStore() {
  const revision = ++pendingSyncWakeRevision;
  const snapshot = await store.getTrackingSnapshot();
  if (revision !== pendingSyncWakeRevision) return;
  const deadline = pendingSyncQuietUntil(snapshot);
  if (deadline === null) {
    if (pendingSyncWakeTimer !== null) clearTimeout(pendingSyncWakeTimer);
    pendingSyncWakeTimer = null;
    return;
  }
  armPendingSyncWake(deadline);
}
function pullRemoteNow() {
  if (globalThis.clockoliLocalDataTransitioning) return Promise.resolve();
  if (pendingPull) return pendingPull;
  // No UI messages, spinners or mutation executor: this only updates the
  // extension-local cache after a complete, conflict-safe GitHub snapshot.
  pendingPull = (async () => {
    const snapshot = await configuredSnapshot({ localOnly: true });
    if (!snapshot.auth) return;
    for (const destinationId of Object.keys(snapshot.registry?.destinations ?? {})) {
      try {
        const tracker = await trackerForDestination(destinationId, { localOnly: true });
        await tracker.pullRemoteSilently();
      } catch { /* Passive refresh must never interrupt tracking or surface an error. */ }
    }
  })().finally(() => { pendingPull = null; });
  return pendingPull;
}
function scheduleSyncAlarm(name, options) {
  return Promise.resolve(chrome.alarms.create(name, options))
    .catch(error => { if (error?.message !== 'No SW') console.warn('Could not schedule pending sync alarm.'); });
}
function hasRunnablePending(queue) {
  const first = queue?.[0];
  if (!first) return false;
  if (first.stage === 'awaitSourceCompletion') return true;
  if (first.status !== 'conflict') return true;
  if (queue.some((_, index) => cancelledTimeOffCreationIds(queue, index).length)) return true;
  const operation = first.operation ?? first.stage;
  const retryableConflict = !String(first.conflictReason || '').startsWith('queued_write_');
  if (retryableConflict && ((first.stage === 'startNext' && first.nextActive)
    || (['editEntry', 'editEntries', 'deleteEntry'].includes(operation) && first.conflictReason !== 'queued_entry_missing'))) return true;
  if (!retryableConflict) return false;
  const blocked = [first];
  for (const candidate of queue.slice(1)) {
    if (candidate.stage === 'awaitSourceCompletion') return false;
    if (candidate.status !== 'conflict' && independentCompletedWrite(candidate, blocked)) return true;
    blocked.push(candidate);
  }
  return false;
}
async function shouldContinuePendingSync() {
  const destinationIds = await store.getPendingDestinationIds();
  if (!destinationIds.length) return false;
  const snapshot = await store.getTrackingSnapshot();
  const entries = snapshot.destinationStates?.entries ?? {};
  return destinationIds.some(destinationId => hasRunnablePending(entries[destinationId]?.pendingWrites));
}
async function refreshTaskSearchAfterSync({ retry = false } = {}) {
  try {
    const revision = await store.getTaskSearchRevision?.();
    const before = await store.getTrackingSnapshot();
    const completed = new Set(['completeTimer', 'completeTimerAndStart', 'addTime', 'bulkAddTimes', 'editEntry', 'editEntries', 'deleteEntry', 'timeOffChange']);
    const hasCompletedPending = snapshot => Object.values(snapshot.destinationStates?.entries ?? {})
      .some(entry => (entry.pendingWrites ?? []).some(write => completed.has(write.operation)));
    if (retry && (hasCompletedPending(before) || directCompletedWrites)) {
      await scheduleSyncAlarm('task-search-refresh', { delayInMinutes: 1 });
      return;
    }
    // The alarm is one-shot. A successful foreground rebuild already made the
    // cache clean; do not re-read GitHub when its scheduled wakeup arrives.
    if (retry && await store.isTaskSearchDirty?.() === false) return;
    // A direct completed write may hold the mutation executor. Its durable
    // refresh alarm can retry if a cache/configuration transaction is queued.
    const result = await searchTasks(null, '', { refresh: true, waitForConfiguration: false });
    const pending = await store.getTrackingSnapshot();
    const complete = result.configured && !result.partial && !result.conflicts?.length
      && !hasCompletedPending(pending) && !directCompletedWrites
      && revision === await store.getTaskSearchRevision?.() && !(await store.isTaskSearchDirty?.());
    // Never clear here: another write may arm a newer alarm after these checks.
    if (retry && !complete) await scheduleSyncAlarm('task-search-refresh', { delayInMinutes: 1 });
  } catch {
    if (retry) await scheduleSyncAlarm('task-search-refresh', { delayInMinutes: 1 });
    // A subsequent alarm or search miss can retry without blocking Git sync.
  }
}
function flushTimeOffNotificationsNow() {
  if (globalThis.clockoliLocalDataTransitioning) return Promise.resolve();
  if (pendingTimeOffNotifications) return pendingTimeOffNotifications;
  pendingTimeOffNotifications = (async () => {
    const tracking = await store.getTrackingSnapshot();
    for (const [destinationId, entry] of Object.entries(tracking.destinationStates?.entries ?? {})) {
      if (!timeOffNotificationsDue(entry.timeOffNotifications)) continue;
      try {
        const snapshot = await configuredSnapshot({ destinationId, localOnly: true });
        if (!snapshot.auth || !snapshot.config) continue;
        const { github, canSend } = githubForNotificationScope(snapshot);
        await flushTimeOffNotifications({ github, store: store.destinationStore(destinationId), canSend });
      } catch { /* Notification delivery must never block or roll back time off. */ }
    }
  })().finally(() => { pendingTimeOffNotifications = null; });
  return pendingTimeOffNotifications;
}

function syncPendingNow() {
  if (globalThis.clockoliLocalDataTransitioning) return Promise.resolve();
  if (pendingSync) return pendingSync;
  pendingSyncFollowupRequested = false;
  pendingSync = withCurrentRepositoryRecovery({ type: 'SYNC' }, () => executor.run(async () => {
    if (!(await store.getPendingDestinationIds()).length) return;
    const deadline = pendingSyncQuietUntil(await store.getTrackingSnapshot());
    if (deadline !== null && Date.now() < deadline) {
      // A newer local acceptance moved the deadline. This check also protects
      // against early alarms after the service worker has been restarted.
      requestPendingSync();
      return;
    }
    const before = await store.getTrackingSnapshot();
    const pendingIds = snapshot => Object.entries(snapshot.destinationStates?.entries ?? {})
      .flatMap(([id, entry]) => (entry.pendingWrites ?? []).map((write, index) => `${id}:${write.id ?? index}`));
    const completedWrites = new Set(['completeTimer', 'completeTimerAndStart', 'addTime', 'bulkAddTimes', 'editEntry', 'editEntries', 'deleteEntry', 'timeOffChange']);
    const beforeCompletedIds = Object.entries(before.destinationStates?.entries ?? {})
      .flatMap(([id, entry]) => (entry.pendingWrites ?? [])
        .map((write, index) => completedWrites.has(write.operation) ? `${id}:${write.id ?? index}` : null).filter(Boolean));
    if (beforeCompletedIds.length) {
      // Do not allow a completed operation to leave its queue without a durable wakeup.
      await chrome.alarms.create('task-search-refresh', { delayInMinutes: 1 });
      await store.invalidateTaskSearchCache();
    }
    let syncError = null;
    try {
      await syncPendingAll({ store, trackerForDestination, canSync: async () => {
        const quietUntil = pendingSyncQuietUntil(await store.getTrackingSnapshot());
        return quietUntil === null || Date.now() >= quietUntil;
      } });
    } catch (error) { syncError = error; }
    const after = await store.getTrackingSnapshot();
    const remaining = new Set(pendingIds(after));
    return { changed: beforeCompletedIds.some(id => !remaining.has(id)), syncError };
  })).then(async ({ changed, syncError } = {}) => {
    if (changed) await refreshTaskSearchAfterSync();
    if (syncError) throw syncError;
  }).finally(() => {
    pendingSync = null;
    void flushTimeOffNotificationsNow().catch(() => {});
    // A 15-second wakeup may have fired while a previous GitHub write was
    // still running. Do not drop the new local edit until the minute alarm.
    if (pendingSyncFollowupRequested) {
      pendingSyncFollowupRequested = false;
      requestPendingSync();
    }
  });
  return pendingSync;
}

function requestPendingSync() {
  if (globalThis.clockoliLocalDataTransitioning) return;
  // Every local mutation was committed to IndexedDB before this is called.
  // Preserve a follow-up wakeup if an earlier GitHub flush is still in flight.
  if (pendingSync) pendingSyncFollowupRequested = true;
  // Older asynchronous scheduling requests must not re-arm a stale deadline.
  void schedulePendingSyncFromStore().catch(() => {});
}

function scheduleSync() {
  const alarm = scheduleSyncAlarm('sync-pending', { periodInMinutes: 1 });
  void scheduleSyncAlarm('clockify-migration-resume', { periodInMinutes: 1 });
  void store.migrateLegacyPatAuth().then(() => {
    requestPendingSync();
    void flushTimeOffNotificationsNow().catch(() => {});
  }).catch(() => {});
  void pullRemoteNow().catch(() => {});
  void resumeClockifyMigration().catch(() => {});
  return alarm;
}

let openingTimesPage = null;
async function openTimesPage() {
  if (await shouldOpenOnboarding()) return chrome.runtime.openOptionsPage();
  if (openingTimesPage) return openingTimesPage;
  const open = async () => {
    const url = chrome.runtime.getURL('src/times/times.html');
    const loaded = (await chrome.tabs.query({ url }))
      .find(tab => !tab.pendingUrl || tab.pendingUrl === url);
    const existing = loaded ?? (await chrome.tabs.query({})).find(tab => tab.pendingUrl === url);
    if (Number.isInteger(existing?.id)) {
      try {
        const activated = await chrome.tabs.update(existing.id, { active: true });
        if (activated.pendingUrl ? activated.pendingUrl !== url : activated.url && activated.url !== url) {
          await chrome.tabs.create({ url });
          return;
        }
        await chrome.windows.update(activated.windowId, { focused: true });
        return;
      } catch (error) {
        // A closed tab cannot be activated. Keep other API failures visible.
        let stillOpen = false;
        try { await chrome.tabs.get(existing.id); stillOpen = true; } catch {}
        if (stillOpen) throw error;
      }
    }
    await chrome.tabs.create({ url });
  };
  openingTimesPage = open();
  try { await openingTimesPage; } finally { openingTimesPage = null; }
}

async function shouldOpenOnboarding() {
  // Match onboardingState.ready without remote requests; the worker can restart
  // between toolbar clicks, so always check the current durable configuration.
  try {
    const { auth, registry } = await configuredSnapshot({ localOnly: true });
    return !auth || !registry?.defaultDestinationId;
  } catch {
    // If local setup cannot be read, Settings is the recovery surface.
    return true;
  }
}

function toolbarTaskContext(tab) {
  try {
    const url = new URL(tab?.url || '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    // A Projects issue pane points to an issue, not a generic project-view task.
    const taskUrl = normalizeTaskUrl(parseGitHubProjectPaneIssueUrl(url.href) || url.href);
    return { taskUrl, taskTitle: String(tab.title || '').trim().slice(0, 300), openedAt: Date.now() };
  } catch {
    return null;
  }
}

async function openActivityFromTab(tab) {
  if (await shouldOpenOnboarding()) return chrome.runtime.openOptionsPage();
  // A page click carries the same one-use validated context as a toolbar click.
  await actionContextBackend.setMany({ [ACTION_CONTEXT_KEY]: toolbarTaskContext(tab) });
  await openTimesPage();
  await chrome.runtime.sendMessage({ type: 'TOOLBAR_CONTEXT_UPDATED' }).catch(() => {});
}

async function toggleActionSurface(tab) {
  return openActivityFromTab(tab);
}

async function openPreferredSurfaceFromGitHub(sender) {
  // Never trust request-supplied task URLs. Both sender URLs are browser-provided.
  const tab = sender?.tab;
  if (!tab || !/^https:\/\/github\.com(?:\/|$)/.test(sender.url || '')
      || !/^https:\/\/github\.com(?:\/|$)/.test(tab.url || '')) {
    throw new Error('The toolbar shortcut requires a GitHub page');
  }
  const mode = await store.getToolbarClickMode();
  if (mode === 'popup') {
    if (await shouldOpenOnboarding()) return chrome.runtime.openOptionsPage();
    try {
      // Chrome 127+ supports opening the action popup; older browsers use Activity.
      await applyToolbarClickMode('popup');
      if (typeof chrome.action.openPopup !== 'function') throw new Error('Action popup API unavailable');
      await chrome.action.openPopup(Number.isInteger(tab.windowId) ? { windowId: tab.windowId } : {});
      return;
    } catch (error) {
      console.warn('Could not open Clockoli quick popup; opening Activity instead.', error);
    }
  }
  return openActivityFromTab(tab);
}

async function applyToolbarClickMode(mode) {
  await chrome.action.setPopup({ popup: mode === 'popup' ? TOOLBAR_POPUP_PATH : '' });
}

// The extension has no default popup. Restore the saved choice on worker startup.
void store.getToolbarClickMode().then(applyToolbarClickMode).catch(() => console.warn('Could not configure toolbar click behavior.'));
const PERSONAL_TIME_BRIDGE_ALARM = 'personal-time-bridge';
let personalTimeBridgeAlarmRegistration = null;
function ensurePersonalTimeBridgeAlarm() {
  if (!personalTimeBridgeAlarmRegistration) {
    personalTimeBridgeAlarmRegistration = (async () => {
      let operation = 'get';
      try {
        const existing = await chrome.alarms.get(PERSONAL_TIME_BRIDGE_ALARM);
        if (existing?.periodInMinutes === 1) return;
        operation = 'create';
        await chrome.alarms.create(PERSONAL_TIME_BRIDGE_ALARM, { periodInMinutes: 1 });
      } catch {
        // Keep the diagnostic free of browser error text and local data.
        console.warn(`Clockoli personal-time-bridge alarm registration failed (${operation})`);
      }
    })().finally(() => { personalTimeBridgeAlarmRegistration = null; });
  }
  return personalTimeBridgeAlarmRegistration;
}
let personalTimeBridgeRun = null;
function servicePersonalTimeBridgeAlarm() {
  if (globalThis.clockoliLocalDataTransitioning) return Promise.resolve();
  if (!personalTimeBridgeRun) {
    const epoch = globalThis.clockoliLocalDataEpoch;
    personalTimeBridgeRun = servicePersonalTimeBridge({
      getHandle: getPersonalTimeBridgeHandle, store, githubForConfig,
      readSnapshot: readPersonalTimeSnapshot, writeTransport: writePersonalTimeTransport,
      commitMarker: publish => acceptanceExecutor.run(() => executor.run(() => {
        if (epoch !== globalThis.clockoliLocalDataEpoch || globalThis.clockoliLocalDataTransitioning) {
          throw new Error('Clockoli local data changed during bridge capture');
        }
        return publish();
      })),
    }).finally(() => { personalTimeBridgeRun = null; });
  }
  return personalTimeBridgeRun;
}
chrome.runtime.onInstalled.addListener(details => {
  scheduleSync();
  void ensureAgentAlarm().catch(() => {});
  void ensurePersonalTimeBridgeAlarm();
  if (details.reason === 'install') void chrome.runtime.openOptionsPage();
});
chrome.action.onClicked.addListener(tab => {
  void toggleActionSurface(tab).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => { scheduleSync(); void ensureAgentAlarm().catch(() => {}); void ensurePersonalTimeBridgeAlarm(); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === PERSONAL_TIME_BRIDGE_ALARM) void servicePersonalTimeBridgeAlarm();
  if (alarm.name === AGENT_ALARM) void scanAgentActivity('alarm').catch(() => {});
  if (alarm.name === 'sync-pending') {
    void ensurePersonalTimeBridgeAlarm();
    void syncPendingNow().catch(() => {}).finally(() => pullRemoteNow().catch(() => {}));
  }
  if (alarm.name === 'sync-pending-idle-fallback') void syncPendingNow().catch(() => {});
  if (alarm.name === 'task-search-refresh') void refreshTaskSearchAfterSync({ retry: true });
  if (alarm.name === 'clockify-migration-resume' || alarm.name === 'clockify-migration-retry') void resumeClockifyMigration().catch(() => {});
});

scheduleSync();
void ensureAgentAlarm().catch(() => {});
void ensurePersonalTimeBridgeAlarm();
