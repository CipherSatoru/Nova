// KiloCode, Groq and NVIDIA models must be runnable: gg-ai needs a stream, gg-core a model entry,
// and brain side-calls must not switch away to another provider's summary model. Run: npm test
import assert from 'node:assert/strict';
import {
  CUSTOM_PROVIDERS,
  KILOCODE_BASE_URL,
  getCustomModels,
  getModelsForProviderCustomAsync,
  normalizeCustomBaseUrl,
  registerCustomProviders,
} from '../custom-providers.mjs';
import { summaryModelFor } from '../brain.mjs';

const streams = new Map(), calls = [], models = [];
const registry = {
  get: (n) => (n === 'deepseek' ? { stream: (o) => { calls.push(o); return 'stream'; } } : streams.get(n)),
  has: (n) => streams.has(n),
  register: (n, e) => streams.set(n, e),
};
registerCustomProviders(registry, (m) => models.push(...m));
registerCustomProviders(registry, () => {}); // twice is harmless

for (const p of CUSTOM_PROVIDERS) {
  assert.ok(streams.has(p.value), `${p.value} streams`);
  assert.equal(streams.get(p.value).stream({ model: 'x' }), 'stream');
  assert.equal(calls.at(-1).baseUrl, p.apiKeyBaseUrl, `${p.value} defaults to its own endpoint`);
  streams.get(p.value).stream({ model: 'x', baseUrl: 'https://mine.example/v1' });
  assert.equal(calls.at(-1).baseUrl, 'https://mine.example/v1', 'a saved base URL wins');
  for (const m of p.models) assert.ok(models.some((r) => r.provider === p.value && r.id === m.id && r.supportsImages === !!m.supportsImages), `${p.value}:${m.id} has a model entry`);
}

// Legacy kilocode URL is normalized to Kilo Gateway.
assert.equal(normalizeCustomBaseUrl('kilocode', 'https://api.kilocode.ai/v1'), KILOCODE_BASE_URL);
assert.equal(streams.get('kilocode').stream({ model: 'x', baseUrl: 'https://api.kilocode.ai/v1' }), 'stream');
assert.equal(calls.at(-1).baseUrl, KILOCODE_BASE_URL);

// Dynamic KiloCode fetch merges live models and preserves explicit false supports_images.
{
  const registered = [];
  const auth = { getCredentials: async () => ({ accessToken: 'kc-test-key' }) };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      data: [
        { id: 'kilo-auto/free', name: 'Kilo Auto Free', supports_images: false },
        { id: 'vendor/vision-model', name: 'Vision Model', supportsImages: true },
      ],
    }),
  });
  const merged = await getModelsForProviderCustomAsync('kilocode', auth, { fetchImpl, register: (m) => registered.push(...m) });
  assert.ok(merged.some((m) => m.id === 'kilo-auto/free' && m.supportsImages === false));
  assert.ok(merged.some((m) => m.id === 'vendor/vision-model' && m.supportsImages === true));
  assert.ok(getCustomModels('kilocode').some((m) => m.id === 'kilo-auto/free'));
  assert.ok(registered.some((m) => m.provider === 'kilocode' && m.id === 'kilo-auto/free'));
}

// Dynamic NVIDIA fetch includes Nemotron models and filters embedding/rerank entries.
{
  const registered = [];
  const auth = { getCredentials: async () => ({ accessToken: 'nvapi-test' }) };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      data: [
        { id: 'nvidia/llama-3.3-nemotron-super-49b-v1.5', name: 'Llama 3.3 Nemotron Super 49B v1.5' },
        { id: 'nvidia/nv-embedqa-e5-v5', name: 'NV Embed' },
      ],
    }),
  });
  const merged = await getModelsForProviderCustomAsync('nvidia', auth, { fetchImpl, register: (m) => registered.push(...m) });
  assert.ok(merged.some((m) => m.id === 'nvidia/llama-3.3-nemotron-super-49b-v1.5'));
  assert.ok(!merged.some((m) => m.id === 'nvidia/nv-embedqa-e5-v5'));
  assert.ok(registered.some((m) => m.provider === 'nvidia' && m.id === 'nvidia/llama-3.3-nemotron-super-49b-v1.5'));
}

// Custom providers stay on their own model for summary/memory side calls instead of falling back to Anthropic.
assert.equal(summaryModelFor('groq', 'llama-3.3-70b-versatile'), 'llama-3.3-70b-versatile');
assert.equal(summaryModelFor('kilocode', 'kilo-auto/free'), 'kilo-auto/free');

console.log('custom providers tests: passed');
