// Only fixed values are copied. Never include GitHub messages, URLs, repository
// coordinates, identities, file contents, IDs, headers or credentials.
const explanations = new Map(Object.entries({
  private_required: 'private repository required',
  archived: 'repository is archived',
  disabled: 'repository is disabled',
  app_contents_write_required: 'Clockoli App needs Contents: Read and write',
  user_write_required: 'your GitHub account needs read and write access',
  initialized_default_branch_required: 'initialize a default branch first',
  admin_required: 'repository administrator must initialize Clockoli storage',
  administrator_required: 'repository administrator must initialize Clockoli storage',
  repository_access_required: 'GitHub could not find or grant access to the repository or its storage; check access and the default branch',
  permission: 'GitHub denied access; check the App grant, your repository permissions and organization policies',
  org_approval_required: 'a GitHub organization owner must approve Clockoli',
  authentication: 'GitHub sign-in failed; reconnect your GitHub account',
  auth_required: 'connect your GitHub account first',
  auth_superseded: 'GitHub authorization changed during the request; retry',
  authentication_failed: 'GitHub sign-in failed; reconnect your GitHub account',
  auth_expired: 'GitHub sign-in expired; reconnect your GitHub account',
  invalid_auth_response: 'GitHub returned an invalid sign-in response; reconnect and retry',
  rate_limit: 'GitHub rate limit reached; wait and retry',
  network_error: 'could not connect to GitHub; check your connection and retry',
  network_timeout: 'GitHub did not respond in time; retry',
  github_api_error: 'GitHub could not complete the request; retry',
  repository_identity_changed: 'repository identity changed; check the selected repository again',
  invalid_github_response: 'GitHub returned an unexpected response',
  repository_unavailable: 'repository verification failed',
  incompatible_storage_format: 'incompatible Clockoli storage',
  storage_layout_budget: 'Clockoli storage is too large to validate safely',
  personal_branch_unverified: 'could not verify your personal storage branch',
  restored_storage_unverified: 'could not verify the restored storage branch',
  conflict: 'GitHub reports a conflict; retry the check',
  validation: 'GitHub rejected the verification request',
  inline_content_unavailable: 'GitHub did not return the contents of a storage file',
  repository_discovery_budget: 'too many repositories to check safely',
  github_app_auth_required: 'authorize the Clockoli GitHub App first',
  migration_blocked: 'finish syncing and stop any running timer before changing authentication',
  migration_identity_mismatch: 'GitHub authorization belongs to another account',
  migration_identity_unverified: 'could not verify the GitHub account',
  onboarding_superseded: 'the GitHub connection changed during the check; retry',
  error: 'repository verification failed',
}));

const stages = new Set([
  'user_identity', 'app_grant', 'repository_metadata', 'repository_marker',
  'repository_tree', 'existing_storage', 'personal_storage', 'restored_storage',
  'discovery', 'repository_lookup', 'inspection_request',
]);
const states = new Set(['unavailable', 'incompatible', 'empty', 'uninitialized', 'initialized_member', 'initialized_joinable']);

export function repositoryFailureLabel(code) {
  return explanations.has(code) ? `Unavailable — ${explanations.get(code)}` : '';
}

function known(value, choices) { return choices.includes(value) ? value : 'unknown'; }
function bool(value) { return typeof value === 'boolean' ? String(value) : 'unknown'; }

export function formatRepositoryCheckDiagnostics(repository, version, failure = {}) {
  const reasons = Array.isArray(repository?.reasons) ? repository.reasons.filter(reason => explanations.has(reason)) : [];
  const code = failure.code || repository?.inspectionError || reasons[0] || 'error';
  const stage = failure.stage || repository?.inspectionStage;
  const status = failure.status ?? repository?.inspectionHttpStatus;
  return [
    `Clockoli version: ${typeof version === 'string' && /^\d+(?:\.\d+){1,3}$/.test(version) ? version : 'unknown'}`,
    `Owner type: ${known(repository?.ownerType, ['User', 'Organization'])}`,
    `Repository visibility: ${known(repository?.visibility, ['private', 'public', 'internal'])}`,
    `App contents permission: ${known(repository?.appPermissions?.contents, ['read', 'write', 'none'])}`,
    `Reported user push permission: ${bool(repository?.userPermissions?.push)}`,
    `Reported user admin permission: ${bool(repository?.userPermissions?.admin)}`,
    `Repository state: ${states.has(repository?.state) ? repository.state : 'unknown'}`,
    `Failed step: ${stages.has(stage) ? stage : 'unknown'}`,
    `HTTP status: ${Number.isInteger(status) && status >= 400 && status <= 599 ? status : 'unknown'}`,
    `Error code: ${explanations.has(code) ? code : 'unknown'}`,
    `Discovery reasons: ${reasons.join(', ') || 'none'}`,
  ].join('\n');
}
