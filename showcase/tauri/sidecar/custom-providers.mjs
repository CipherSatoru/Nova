// Independent AI providers that Hermes supports but gg-core doesn't list natively.
// Each has its own API key, base URL, and model catalog. They plug into the same
// credential storage, model picker, and fallback chain as the built-in providers.
import { openAuth } from './providers.mjs';

export const CUSTOM_PROVIDERS = [
  {
    value: 'kilocode',
    label: 'KiloCode',
    description: 'Claude, GPT, Gemini and more via KiloCode',
    methods: ['apikey'],
    apiKeyLabel: 'KiloCode',
    apiKeyBaseUrl: 'https://api.kilocode.ai/v1',
    models: [
      { id: 'anthropic/claude-opus-4-7', name: 'Claude Opus 4.7', supportsImages: true },
      { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', supportsImages: true },
      { id: 'anthropic/claude-haiku-4-5', name: 'Claude Haiku 4.5', supportsImages: true },
      { id: 'openai/gpt-5.4', name: 'GPT-5.4', supportsImages: true },
      { id: 'openai/gpt-5.4-mini', name: 'GPT-5.4 Mini', supportsImages: true },
      { id: 'google/gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', supportsImages: true },
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', supportsImages: true },
      { id: 'x-ai/grok-4', name: 'Grok 4', supportsImages: true },
      { id: 'x-ai/grok-code-fast-1', name: 'Grok Code Fast', supportsImages: false },
      { id: 'deepseek/deepseek-v3.2', name: 'DeepSeek V3.2', supportsImages: false },
      { id: 'moonshotai/kimi-k2.5', name: 'Kimi K2.5', supportsImages: false },
      { id: 'minimax/minimax-m2.7', name: 'MiniMax M2.7', supportsImages: false },
      { id: 'qwen/qwen3-max', name: 'Qwen3 Max', supportsImages: false },
    ],
  },
  {
    value: 'groq',
    label: 'Groq',
    description: 'Ultra-fast inference on LPU',
    methods: ['apikey'],
    apiKeyLabel: 'Groq',
    apiKeyBaseUrl: 'https://api.groq.com/openai/v1',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', supportsImages: false },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B', supportsImages: false },
      { id: 'mixtral-8x7b-32768', name: 'Mixtral 8x7B', supportsImages: false },
      { id: 'gemma2-9b-it', name: 'Gemma 2 9B', supportsImages: false },
      { id: 'deepseek-r1-distill-llama-70b', name: 'DeepSeek R1 Distill 70B', supportsImages: false },
      { id: 'qwen-2.5-72b-instruct', name: 'Qwen 2.5 72B', supportsImages: false },
    ],
  },
  {
    value: 'nvidia',
    label: 'NVIDIA NIM',
    description: 'NVIDIA AI Foundation models',
    methods: ['apikey'],
    apiKeyLabel: 'NVIDIA',
    apiKeyBaseUrl: 'https://integrate.api.nvidia.com/v1',
    models: [
      { id: 'nvidia/llama-3.1-nemotron-70b-instruct', name: 'Llama 3.1 Nemotron 70B', supportsImages: false },
      { id: 'nvidia/llama-3.1-nemotron-8b-instruct', name: 'Llama 3.1 Nemotron 8B', supportsImages: false },
      { id: 'meta/llama-3.1-405b-instruct', name: 'Llama 3.1 405B', supportsImages: false },
      { id: 'meta/llama-3.1-70b-instruct', name: 'Llama 3.1 70B', supportsImages: false },
      { id: 'mistralai/mistral-large-2', name: 'Mistral Large 2', supportsImages: false },
      { id: 'google/gemma-2-27b-it', name: 'Gemma 2 27B', supportsImages: false },
      { id: 'microsoft/phi-3.5-mini-instruct', name: 'Phi 3.5 Mini', supportsImages: false },
    ],
  },
];

export const CUSTOM_PROVIDER_MAP = Object.fromEntries(CUSTOM_PROVIDERS.map((p) => [p.value, p]));

export const getCustomProvider = (id) => CUSTOM_PROVIDER_MAP[id] ?? null;

export const getCustomModels = (id) => CUSTOM_PROVIDER_MAP[id]?.models ?? [];

export const customProviderLabels = () => Object.fromEntries(CUSTOM_PROVIDERS.map((p) => [p.value, p.label]));

export const customKeyCards = (on) => CUSTOM_PROVIDERS.map((p) => ({
  id: p.value,
  name: p.label,
  billing: 'Pay-per-token',
  connected: !!on(p.value),
  link: p.value === 'kilocode' ? 'https://kilocode.ai/settings/keys'
    : p.value === 'groq' ? 'https://console.groq.com/keys'
    : 'https://build.nvidia.com/explore/discover',
}));

// gg-core replacements that also know custom providers
export const seesImagesCustom = (provider, id) => {
  const m = getCustomModels(provider).find((mm) => mm.id === id);
  return m ? !!m.supportsImages : true; // default: supports images if not specified
};

// KiloCode dynamic model fetch: pulls the live model list from Kilo's gateway
// when the user has an API key, so free models appear without hardcoding them.
// Call from async contexts only (menu handlers, panel refresh).
const kiloModelCache = { models: [], fetchedAt: 0 };

async function fetchKiloCodeModels(apiKey) {
  const now = Date.now();
  if (kiloModelCache.models.length && now - kiloModelCache.fetchedAt < 10 * 60 * 1000) return kiloModelCache.models;
  try {
    const res = await fetch('https://ai-gateway.kilo.ai/api/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return kiloModelCache.models;
    const data = await res.json();
    const list = (data.data ?? data.models ?? data ?? []).filter((m) => m && (m.id || m.name));
    const models = list.map((m) => ({
      id: m.id,
      name: m.name || m.id.split('/').pop() || m.id,
      supportsImages: !!m.supports_images ?? m.supportsImages ?? false,
    }));
    kiloModelCache.models = models;
    kiloModelCache.fetchedAt = now;
    return models;
  } catch { return kiloModelCache.models; }
}

// Sync: static KiloCode models (always available, no key needed).
export const getModelsForProviderCustom = (provider) => {
  const models = getCustomModels(provider);
  return models.length ? models : null;
};

// Async: merge static + live KiloCode models when the user has an API key.
export const getModelsForProviderCustomAsync = async (provider) => {
  const staticModels = getCustomModels(provider);
  if (provider !== 'kilocode') return staticModels.length ? staticModels : null;
  const creds = await auth_getKiloCodeCredentials();
  if (!creds) return staticModels.length ? staticModels : null;
  const dynamic = await fetchKiloCodeModels(creds);
  const seen = new Set(staticModels.map((m) => m.id));
  const merged = [...staticModels, ...dynamic.filter((m) => !seen.has(m.id))];
  return merged.length ? merged : null;
};

export const getAuthStorageKeysCustom = (provider, id) => {
  const p = getCustomProvider(provider);
  if (!p) return [];
  const variant = p.apiKeyVariants?.find((v) => v.key === provider) ?? p.apiKeyVariants?.[0];
  return variant ? [variant.key] : [provider];
};

const kiloAuth = openAuth();

export const auth_getKiloCodeCredentials = async () => {
  try {
    const c = await kiloAuth.getCredentials('kilocode').catch(() => null);
    if (!c?.accessToken) return null;
    return c.accessToken;
  } catch { return null; }
};