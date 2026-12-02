// Independent AI providers that Hermes supports but gg-core doesn't list natively.
// Each has its own API key, base URL, and model catalog. They plug into the same
// credential storage, model picker, and fallback chain as the built-in providers.
import { providerRegistry } from '@kenkaiiii/gg-ai';
import { registerRuntimeModels } from '@kenkaiiii/gg-core';

export const CUSTOM_PROVIDERS = [
  {
    value: 'kilocode',
    label: 'KiloCode',
    description: 'Claude, GPT, Gemini and more via KiloCode',
    methods: ['apikey'],
    apiKeyLabel: 'KiloCode',
    apiKeyBaseUrl: 'https://api.kilocode.ai/v1',
    models: [
      { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5', supportsImages: true },
      { id: 'anthropic/claude-opus-4-5', name: 'Claude Opus 4.5', supportsImages: true },
      { id: 'openai/gpt-5.2', name: 'GPT-5.2', supportsImages: true },
      { id: 'openai/gpt-5.2-mini', name: 'GPT-5.2 Mini', supportsImages: true },
      { id: 'google/gemini-3-pro', name: 'Gemini 3 Pro', supportsImages: true },
      { id: 'google/gemini-3-flash', name: 'Gemini 3 Flash', supportsImages: true },
      { id: 'deepseek/deepseek-v4', name: 'DeepSeek V4', supportsImages: false },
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

export const getModelsForProviderCustom = (provider) => {
  const models = getCustomModels(provider);
  return models.length ? models : null;
};

export const getAuthStorageKeysCustom = (provider, id) => {
  const p = getCustomProvider(provider);
  if (!p) return [];
  const variant = p.apiKeyVariants?.find((v) => v.key === provider) ?? p.apiKeyVariants?.[0];
  return variant ? [variant.key] : [provider];
};

/** gg-ai only streams for providers it knows, and gg-core's getModel() only knows its own catalog, so without this a
 * KiloCode, Groq or NVIDIA model could be listed but never picked (ensureModel dropped it) or run ("Unknown provider").
 * Each one streams through gg-ai's OpenAI-compatible path against its own base URL. Safe to call more than once. */
export function registerCustomProviders(registry = providerRegistry, register = registerRuntimeModels) {
  const base = registry.get('deepseek') ?? registry.get('openai');
  for (const p of CUSTOM_PROVIDERS) {
    if (base && !registry.has(p.value)) {
      registry.register(p.value, { stream: (options) => base.stream({ ...options, baseUrl: options.baseUrl ?? p.apiKeyBaseUrl }) });
    }
  }
  register(CUSTOM_PROVIDERS.flatMap((p) => p.models.map((m) => ({
    id: m.id, name: m.name, provider: p.value, contextWindow: 128_000, maxOutputTokens: 8192, supportsThinking: false,
    supportsImages: !!m.supportsImages, supportsVideo: false, costTier: 'low', maxThinkingLevel: 'high',
  }))));
}
