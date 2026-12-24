// A bridge-only, read-only projection of GitHub's closing-issue relationship API.
// Never infer an edge from bodies, descriptions, URLs in prose, or stored metadata.
const ISSUE = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)$/;
const PR = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/;
const empty = () => ({ version: 1, nodes: [], edges: [] });

/** Candidate-only: at most four GraphQL reads, sixteen PRs and 128 tracked tasks. */
export async function acquireVerifiedRelationships({ github, records, retrievedAt = new Date().toISOString() } = {}) {
  const graph = empty();
  try {
    if (!Array.isArray(records) || records.length > 50000 || typeof github?.request !== 'function'
      || !Number.isFinite(Date.parse(retrievedAt))) return graph;
    const candidates = new Map();
    for (const record of records) {
      const { kind, url } = record?.work_item ?? {};
      if (kind === 'github_issue' && typeof url === 'string' && ISSUE.test(url)) candidates.set(url, kind);
      if (kind === 'github_pr' && typeof url === 'string' && PR.test(url)) candidates.set(url, kind);
      if (candidates.size > 128) return graph;
    }
    const prs = [...candidates].filter(([, kind]) => kind === 'github_pr').map(([url]) => url).sort();
    if (prs.length > 16) return graph;
    const edges = [];
    for (let start = 0; start < prs.length; start += 4) {
      const batch = prs.slice(start, start + 4);
      const fields = batch.map((url, index) => {
        const [, owner, repo, number] = PR.exec(url);
        return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { pullRequest(number: ${number}) { url closingIssuesReferences(first: 100) { pageInfo { hasNextPage } nodes { url } } } }`;
      }).join('\n');
      const response = await github.request('/graphql', { method: 'POST', body: JSON.stringify({ query: `query ClockoliBridgeRelationships { ${fields} }` }) });
      if (!response?.data || response.errors?.length) return empty();
      for (let index = 0; index < batch.length; index++) {
        const pr = response.data[`r${index}`]?.pullRequest;
        const connection = pr?.closingIssuesReferences;
        if (pr?.url !== batch[index] || !Array.isArray(connection?.nodes)
          || connection.nodes.length > 100 || connection.pageInfo?.hasNextPage !== false) return empty();
        for (const node of connection.nodes) {
          if (typeof node?.url !== 'string' || !ISSUE.test(node.url)) return empty();
          if (candidates.get(node.url) === 'github_issue') {
            edges.push({ from: batch[index], to: node.url, kind: 'references',
              first_known_at: retrievedAt, source: 'github', verified: true });
            if (edges.length > 256) return empty();
          }
        }
      }
    }
    graph.edges = edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    return graph;
  } catch {
    // An incomplete/unauthorized relationship response is not evidence.
    return empty();
  }
}
