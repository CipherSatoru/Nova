// KiloCode, Groq and NVIDIA models must be runnable: gg-ai needs a stream for each, gg-core a model entry. Run: npm test
import assert from 'node:assert/strict';
import { CUSTOM_PROVIDERS, registerCustomProviders } from '../custom-providers.mjs';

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
