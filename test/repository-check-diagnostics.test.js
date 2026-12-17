import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../src/api/github-client.js';
import { formatRepositoryCheckDiagnostics, repositoryFailureLabel } from '../src/options/repository-check-diagnostics.js';
import { InstallationDiscoveryService, RepositoryInspectionService } from '../src/services/github-app-onboarding.js';

const repo = {
  id: 42, name: 'clockoli-test', full_name: 'test-org/clockoli-test',
  owner: { id: 10, login: 'test-org', type: 'Organization' },
  private: true, visibility: 'private', archived: false, disabled: false,
  default_branch: 'main', permissions: { push: true, admin: true },
};
const installation = { id: 123, account: repo.owner, permissions: { contents: 'write' } };
const base = '/repos/test-org/clockoli-test';
const tree = ['.clockoli', 'active', 'times'].flatMap(path => [
  { path, type: 'tree', mode: '040000' },
  { path: path + '/.gitkeep', type: 'blob', mode: '100644' },
]);

async function check(overrides = {}, { discovered = repo, grant = installation } = {}) {
  const requests = [];
  const defaults = {
    '/user/installations': [200, { installations: [grant] }],
    '/user/installations/123/repositories': [200, { repositories: [discovered] }],
    [base]: [200, repo],
    [base + '/contents/.clockoli/config.json']: [404, {}],
    [base + '/git/ref/heads/main']: [200, { object: { sha: 'commit' } }],
    [base + '/git/commits/commit']: [200, { tree: { sha: 'tree' } }],
    [base + '/git/trees/tree']: [200, { tree }],
  };
  const github = new GitHubClient({
    token: 'fixture-only', owner: 'test-org', repo: 'clockoli-test',
    fetchImpl: async (url, options) => {
      assert.equal(options.method || 'GET', 'GET', 'Check must be read-only');
      const path = new URL(url).pathname;
      requests.push(path);
      const response = overrides[path] ?? defaults[path];
      assert.ok(response, 'Unexpected request: ' + path);
      if (response instanceof Error) throw response;
      return new Response(JSON.stringify(response[1]), { status: response[0] });
    },
  });
  const discoveredResult = await new InstallationDiscoveryService({ github }).discover();
  assert.equal(discoveredResult.repositories.length, 1);
  const result = await new RepositoryInspectionService({ github }).inspect(
    { id: 55, login: 'example-user' }, discoveredResult.repositories[0],
  );
  return { result, requests };
}

test('fresh private organization template can be initialized by admin, not a writer', async () => {
  const { result } = await check();
  assert.equal(result.state, 'uninitialized');
  assert.equal(result.canInitialize, true);
  assert.equal(result.inspectionError, undefined);
  const writer = { ...repo, permissions: { push: true, admin: false } };
  const nonAdmin = await check({ [base]: [200, writer] }, { discovered: writer });
  assert.equal(nonAdmin.result.state, 'uninitialized');
  assert.equal(nonAdmin.result.canInitialize, false);
  assert.equal(nonAdmin.result.eligible, false);
});

test('a discovered organization repository denied on metadata retains stage and HTTP status', async () => {
  const { result, requests } = await check({ [base]: [403, { message: 'Resource not accessible by integration' }] });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.eligible, false);
  assert.equal(result.inspectionError, 'permission');
  assert.equal(result.inspectionStage, 'repository_metadata');
  assert.equal(result.inspectionHttpStatus, 403);
  assert.equal(requests.at(-1), base);
});

test('marker and tree errors are distinguishable; absent marker is allowed', async () => {
  const marker = await check({ [base + '/contents/.clockoli/config.json']: [403, {}] });
  assert.equal(marker.result.inspectionStage, 'repository_marker');
  assert.equal(marker.result.inspectionHttpStatus, 403);
  const ref = await check({ [base + '/git/ref/heads/main']: [404, {}] });
  assert.equal(ref.result.inspectionStage, 'repository_tree');
  assert.equal(ref.result.inspectionError, 'repository_access_required');
  assert.equal(ref.result.inspectionHttpStatus, 404);
});

test('fresh user permission denial is specific and still blocks initialization', async () => {
  const { result } = await check({ [base]: [200, { ...repo, permissions: { push: false, admin: false } }] });
  assert.equal(result.inspectionError, 'user_write_required');
  assert.equal(result.inspectionStage, 'repository_metadata');
  assert.equal(result.eligible, false);
  assert.equal(result.canInitialize, false);
});

test('network and GitHub server failures are not collapsed into repository_unavailable', async () => {
  const network = await check({ [base]: new TypeError('network failed') });
  assert.equal(network.result.inspectionError, 'network_error');
  assert.equal(network.result.inspectionStage, 'repository_metadata');
  const unavailable = await check({ [base]: [503, {}] });
  assert.equal(unavailable.result.inspectionError, 'github_api_error');
  assert.equal(unavailable.result.inspectionHttpStatus, 503);
});

test('insufficient app grant denies before repository reads', async () => {
  const { result, requests } = await check({}, { grant: { ...installation, permissions: { contents: 'read' } } });
  assert.equal(result.inspectionError, 'app_contents_write_required');
  assert.equal(result.inspectionStage, 'app_grant');
  assert.equal(result.eligible, false);
  assert.equal(requests.length, 2);
});

test('an invalid repository marker remains incompatible', async () => {
  const { result } = await check({ [base + '/contents/.clockoli/config.json']: [200, {
    type: 'file', encoding: 'base64', content: Buffer.from('invalid marker').toString('base64'),
  }] });
  assert.equal(result.state, 'incompatible');
  assert.equal(result.inspectionError, 'incompatible_storage_format');
  assert.equal(result.inspectionStage, 'repository_marker');
  assert.equal(result.eligible, false);
});

test('diagnostics distinguish unknown fields from negative permissions and never include raw data', () => {
  const confidential = 'DO-NOT-COPY';
  const result = {
    ownerType: 'Organization', visibility: 'private', appPermissions: { contents: 'write' },
    userPermissions: { push: false, admin: undefined },
    inspectionError: 'permission', inspectionStage: 'repository_metadata', inspectionHttpStatus: 403, state: 'unavailable',
    fullName: confidential, owner: confidential, repo: confidential, repoId: 42,
    reasons: [confidential], message: confidential, auth: { accessToken: confidential },
  };
  const text = formatRepositoryCheckDiagnostics(result, '1.1.0');
  assert.match(text, /Owner type: Organization/);
  assert.match(text, /Reported user push permission: false/);
  assert.match(text, /Reported user admin permission: unknown/);
  assert.match(text, /Failed step: repository_metadata/);
  assert.match(text, /HTTP status: 403/);
  assert.match(text, /Error code: permission/);
  assert.ok(!text.includes(confidential));
  assert.doesNotMatch(formatRepositoryCheckDiagnostics({
    ...result, ownerType: confidential, visibility: confidential, appPermissions: { contents: confidential },
    userPermissions: { push: confidential }, inspectionError: confidential, inspectionStage: confidential,
    inspectionHttpStatus: confidential, state: confidential,
  }, confidential, { code: confidential, stage: confidential, status: confidential }), /DO-NOT-COPY/);
  assert.match(repositoryFailureLabel('permission'), /GitHub denied access/);
  assert.match(repositoryFailureLabel('user_write_required'), /read and write access/);
  assert.match(repositoryFailureLabel('org_approval_required'), /organization owner/);
  assert.match(repositoryFailureLabel('network_timeout'), /did not respond in time/);
  assert.equal(repositoryFailureLabel(confidential), '');
  assert.equal(repositoryFailureLabel('toString'), '');
});
