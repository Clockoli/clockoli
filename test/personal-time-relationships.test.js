import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireVerifiedRelationships } from '../src/services/personal-time-relationships.js';

const issue = 'https://github.com/acme/foo/issues/123';
const pr = 'https://github.com/acme/foo/pull/124';
const records = [
  { work_item: { kind: 'github_issue', url: issue }, description: `Fixes ${pr}` },
  { work_item: { kind: 'github_pr', url: pr }, description: `Closes ${issue}` },
];
const result = { data: { r0: { pullRequest: { url: pr, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [{ url: issue }] } } } } };
const github = response => ({ request: async (path, options) => {
  assert.equal(path, '/graphql');
  assert.equal(options.method, 'POST');
  const query = JSON.parse(options.body).query;
  assert.match(query, /closingIssuesReferences\(first: 100\)/);
  assert.doesNotMatch(query, /Closes|Fixes|description|body/);
  return response;
} });

test('only an authoritative closingIssuesReferences response yields a verified directed edge', async () => {
  const graph = await acquireVerifiedRelationships({ github: github(result), records, retrievedAt: '2026-08-27T00:00:00.000Z' });
  assert.deepEqual(graph, { version: 1, nodes: [], edges: [{ from: pr, to: issue, kind: 'references', first_known_at: '2026-08-27T00:00:00.000Z', source: 'github', verified: true }] });
});

test('descriptions and untrusted metadata never create edges, and unavailable API fails closed', async () => {
  for (const response of [undefined, { errors: [{ message: 'forbidden' }], ...result },
    { data: { r0: { pullRequest: { url: pr, closingIssuesReferences: { pageInfo: { hasNextPage: true }, nodes: [{ url: issue }] } } } } },
    { data: { r0: { pullRequest: { url: pr, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [{ url: `${issue}/comments` }] } } } } },
    { data: { r0: { pullRequest: { url: `${pr}/files`, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [{ url: issue }] } } } } }]) {
    assert.deepEqual((await acquireVerifiedRelationships({ github: github(response), records })).edges, []);
  }
  assert.deepEqual((await acquireVerifiedRelationships({ github: { request: async () => { throw new Error('denied'); } }, records })).edges, []);
  assert.deepEqual((await acquireVerifiedRelationships({ github: github(result), records: [records[0]] })).edges, []);
});

test('too many verified references produces an empty bounded graph, not a failed time snapshot', async () => {
  const prs = Array.from({ length: 16 }, (_, n) => `https://github.com/acme/foo/pull/${n + 1}`);
  const issues = Array.from({ length: 17 }, (_, n) => `https://github.com/acme/foo/issues/${n + 1}`);
  const tracked = [...prs.map(url => ({ work_item: { kind: 'github_pr', url } })),
    ...issues.map(url => ({ work_item: { kind: 'github_issue', url } }))];
  let calls = 0;
  const source = { request: async (_, { body }) => {
    calls++;
    const numbers = [...JSON.parse(body).query.matchAll(/pullRequest\(number: (\d+)\)/g)];
    return { data: Object.fromEntries(numbers.map((match, index) => [`r${index}`, { pullRequest: {
      url: prs[Number(match[1]) - 1], closingIssuesReferences: {
        pageInfo: { hasNextPage: false }, nodes: issues.map(url => ({ url })),
      },
    } }])) };
  } };
  assert.deepEqual(await acquireVerifiedRelationships({ github: source, records: tracked }),
    { version: 1, nodes: [], edges: [] });
  assert.equal(calls, 4);
});

test('bounded candidate-only query, no page-data or arbitrary URL promotion', async () => {
  let calls = 0;
  const g = { request: async () => { calls++; return result; } };
  const many = Array.from({ length: 17 }, (_, i) => ({ work_item: { kind: 'github_pr', url: `https://github.com/acme/foo/pull/${i + 1}` } }));
  assert.deepEqual((await acquireVerifiedRelationships({ github: g, records: many })).edges, []);
  assert.equal(calls, 0);
  assert.deepEqual((await acquireVerifiedRelationships({ github: g, records: [{ ...records[1], work_item: { kind: 'url', url: pr } }, records[0]] })).edges, []);
  assert.equal(calls, 0);
});
