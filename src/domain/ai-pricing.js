export const pricingURL = 'https://openrouter.ai/api/v1/models';
export const pricingOrigin = 'https://openrouter.ai/*';
const fields = ['prompt', 'completion', 'input_cache_read', 'input_cache_write'];
const slug = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;
const catalogTTL = 7 * 86400000;
const retryDelay = 60 * 60000;

function tokenRates(pricing) {
  return Object.fromEntries(fields.flatMap(key => {
    const value = pricing?.[key];
    const number = Number(value);
    return value != null && String(value).trim() && Number.isFinite(number) && number >= 0 ? [[key, number]] : [];
  }));
}

export function parsePriceCatalog(payload) {
  if (!Array.isArray(payload?.data) || payload.data.length > 20000) throw new Error('Invalid OpenRouter model catalog');
  const catalog = [];
  for (const { id, canonical_slug, pricing } of payload.data.filter(row => row && typeof row === 'object')) {
    if (!slug.test(id) || id.length > 160) continue;
    const rates = tokenRates(pricing);
    if (rates.prompt == null || rates.completion == null) continue;
    const overrides = Array.isArray(pricing.overrides) ? pricing.overrides : [];
    const tiers = overrides.filter(value => Number.isSafeInteger(value?.min_prompt_tokens) && value.min_prompt_tokens > 0
      && Object.keys(value).every(key => key === 'min_prompt_tokens' || fields.includes(key)))
      .map(value => ({ from: value.min_prompt_tokens, rates: tokenRates(value) })).sort((a,b) => a.from-b.from);
    catalog.push({ id: id.toLowerCase(), canonical: typeof canonical_slug === 'string' && slug.test(canonical_slug)
      ? canonical_slug.toLowerCase() : null, rates, tiers,
    specialized: tiers.length !== overrides.length || Number(pricing.request) > 0 || Number(pricing.internal_reasoning) > 0
      || Number(pricing.input_cache_write_1h) > 0 });
  }
  if (!catalog.length) throw new Error('OpenRouter catalog contains no usable rates');
  return catalog;
}

const indexes = new WeakMap();
export function modelPrice(catalog, model) {
  if (!catalog || !model) return null;
  if (!indexes.has(catalog)) {
    const exact = new Map(), aliases = new Map();
    const add = (index, key, row) => index.set(key, index.has(key) && index.get(key) !== row ? null : row);
    for (const row of catalog) {
      add(exact, row.id, row);
      if (row.id.split('/')[1].includes(':')) continue;
      for (const name of [row.id, row.canonical].filter(Boolean)) {
        add(aliases, name, row);
        add(aliases, name.split('/')[1], row);
      }
    }
    indexes.set(catalog, {exact, aliases});
  }
  const key = model.toLowerCase();
  const {exact, aliases} = indexes.get(catalog);
  return exact.has(key) ? exact.get(key) : aliases.get(key) ?? null;
}

function priceUsage(row, price) {
  if (!price || row.tokens == null || row.input == null || row.output == null || row.cached == null) return null;
  let input = BigInt(row.input);
  const cached = BigInt(row.cached), output = BigInt(row.output), write = BigInt(row.write ?? 0);
  const total = BigInt(row.tokens);
  if (total === input + cached + output && write <= input) input -= write;
  else if (total !== input + cached + output + write) return null;
  const perResponse = row.basis === 'native-response';
  const context = input + cached + write;
  const tier = perResponse ? price.tiers.filter(tier => context >= BigInt(tier.from)).at(-1) : null;
  const rates = { ...price.rates, ...tier?.rates };
  if ((cached > 0n && rates.input_cache_read == null) || (write > 0n && rates.input_cache_write == null)) return null;
  return { value: Number(input) * rates.prompt + Number(output) * rates.completion
    + Number(cached) * (rates.input_cache_read ?? 0) + Number(write) * (rates.input_cache_write ?? 0),
  approximate: price.specialized || (!perResponse && price.tiers.length > 0) };
}

export function estimateCost(rows, catalog, incomplete = false) {
  let value = null, pricedTokens = 0n, knownTokens = 0n, priced = 0, unpriced = 0, approximate = false;
  const seen = new Set();
  for (const row of rows) {
    if (row.kind !== 'usage' && row.kind !== 'session_usage') continue;
    if (row.key && seen.has(row.key)) continue;
    if (row.key) seen.add(row.key);
    if (row.tokens != null) knownTokens += BigInt(row.tokens);
    const result = priceUsage(row, modelPrice(catalog, row.model));
    if (!result) { unpriced++; continue; }
    value = (value ?? 0) + result.value;
    pricedTokens += BigInt(row.tokens);
    priced++;
    approximate ||= result.approximate;
  }
  return { value, pricedTokens, knownTokens, priced, unpriced, approximate,
    state: value == null ? 'unavailable' : unpriced || incomplete ? 'partial' : 'complete' };
}

// The service worker supplies its disposable IndexedDB cache and existing
// optional host grant. Only the constant public URL ever reaches the network.
export function createPriceLoader({ read, write, allowed, fetchCatalog = fetch, now = Date.now }) {
  let pending, memory;
  async function load() {
    const cached = memory ?? await read().catch(() => null);
    const age = now() - (cached?.asOf ?? 0);
    const usable = Array.isArray(cached?.catalog) && cached.catalog.length > 0 && Number.isSafeInteger(cached.asOf);
    if (usable && age >= 0 && age < catalogTTL) return { ...cached, status: 'ready' };
    if (!await allowed().catch(() => false)) return usable ? { ...cached, status: 'stale' } : { status: 'disabled' };
    if (cached?.retryAfter > now()) return { ...cached, status: usable ? 'stale' : 'unavailable' };
    try {
      const response = await fetchCatalog(pricingURL, { method:'GET', credentials:'omit', redirect:'error',
        referrerPolicy:'no-referrer', signal:AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('OpenRouter unavailable');
      const next = { asOf: now(), catalog: parsePriceCatalog(await response.json()) };
      memory = next;
      await write(next).catch(() => {});
      return { ...next, status: 'ready' };
    } catch {
      const previous = { ...(usable ? cached : {}), retryAfter: now() + retryDelay };
      memory = previous;
      await write(previous).catch(() => {});
      return { ...previous, status: previous.catalog?.length ? 'stale' : 'unavailable' };
    }
  }
  return () => pending ??= load().finally(() => { pending = null; });
}
