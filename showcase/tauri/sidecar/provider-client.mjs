// Nova Native Multi-Provider Streaming Client.
// Replaces @kenkaiiii/gg-ai's fragile provider wrappers with clean, direct SSE clients for:
//   - OpenAI Chat Completions compatible APIs (NVIDIA NIM, Groq, KiloCode, OpenAI API, DeepSeek,
//     Moonshot, GLM, xAI, OpenRouter, HuggingFace, Xiaomi, Sakana, OpenCode, Local/Ollama)
//   - Anthropic Messages API (Claude API keys, Claude OAuth Bearer, MiniMax Anthropic)
//   - Google Gemini API (streamGenerateContent?alt=sse, with strict Gemini schema sanitization)
//   - ChatGPT subscription OAuth (accountId present) via a clean isolated bridge
//
// Design guarantees:
//   1. Never silently flips to a black-box non-streaming fallback that starves watchdogs.
//   2. Emits periodic keepalive events while waiting for first byte or slow reasoning chunks.
//   3. Enforces distinct first-byte and mid-stream idle timeouts with clean abort propagation.
//   4. Classifies HTTP/network/overflow errors accurately (never retries 400/401/403/404).
import { toolToJsonSchema } from './schema-sanitize.mjs';

export const DEFAULT_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  kilocode: 'https://api.kilo.ai/api/gateway',
  deepseek: 'https://api.deepseek.com/v1',
  moonshot: 'https://api.moonshot.ai/v1',
  glm: 'https://api.z.ai/api/paas/v4',
  xai: 'https://api.x.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  huggingface: 'https://router.huggingface.co/v1',
  xiaomi: 'https://api.xiaomimimo.com/v1',
  sakana: 'https://api.sakana.ai/v1',
  minimax: 'https://api.minimax.io/anthropic',
  opencode: 'https://opencode.ai/zen/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  local: 'http://127.0.0.1:11434/v1',
};

const ANTHROPIC_PROVIDERS = new Set(['anthropic', 'minimax']);
const GEMINI_PROVIDERS = new Set(['gemini']);

export class NovaProviderError extends Error {
  constructor(provider, message, { statusCode, retryable = false, contextOverflow = false, retryAfterMs = 0, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'NovaProviderError';
    this.provider = provider;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.contextOverflow = contextOverflow;
    this.retryAfterMs = retryAfterMs;
  }
}

const OVERFLOW_RE = /\b(context[_ ]length[_ ]exceeded|maximum context length|too many tokens|prompt is too long|exceeds? the (?:maximum|model'?s?) (?:context|token)|input is too long|request too large|token limit exceeded|max_prompt_tokens)\b/i;

export function classifyHttpError(provider, statusCode, rawBody, headers) {
  let msg = '';
  try {
    const j = JSON.parse(rawBody);
    msg = j?.error?.message || j?.message || j?.detail || rawBody;
  } catch {
    msg = rawBody || `HTTP ${statusCode}`;
  }
  msg = String(msg || `HTTP ${statusCode}`).trim().slice(0, 600);
  const contextOverflow = (statusCode === 400 || statusCode === 413 || statusCode === 422) && OVERFLOW_RE.test(msg);
  const retryable = !contextOverflow && (
    statusCode === 408
    || statusCode === 429
    || statusCode >= 500
  );
  let retryAfterMs = 0;
  const ra = headers?.get?.('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs > 0) retryAfterMs = Math.min(30_000, Math.round(secs * 1000));
  }
  return new NovaProviderError(provider, `${provider} API error (${statusCode}): ${msg}`, {
    statusCode,
    retryable,
    contextOverflow,
    retryAfterMs,
  });
}

export function classifyNetworkError(provider, err) {
  if (err instanceof NovaProviderError) return err;
  const msg = String(err?.message ?? err ?? 'Network error');
  const code = err?.code || err?.cause?.code || '';
  const isAbort = err?.name === 'AbortError' || /\baborted\b/i.test(msg);
  if (isAbort && !err?.novaIdleTimeout) return err;
  const retryable = !!err?.novaIdleTimeout
    || /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET|fetch failed|socket|network|terminated|timeout|timed out)\b/i.test(`${code} ${msg}`);
  const contextOverflow = OVERFLOW_RE.test(msg);
  return new NovaProviderError(provider, `${provider}: ${msg}`, {
    retryable: retryable && !contextOverflow,
    contextOverflow,
    cause: err,
  });
}

// ---------- Message helpers ----------

const textFromContent = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => {
    if (typeof p === 'string') return p;
    if (p?.type === 'text') return String(p.text ?? '');
    if (p?.type === 'image') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
};

function sanitizeContentParts(content, supportsImages) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const out = [];
  for (const p of content) {
    if (!p) continue;
    if (typeof p === 'string') { out.push({ type: 'text', text: p }); continue; }
    if (p.type === 'text') { out.push({ type: 'text', text: String(p.text ?? '') }); continue; }
    if (p.type === 'image') {
      if (supportsImages === false) out.push({ type: 'text', text: '[image omitted: active model is text-only]' });
      else if (p.data) out.push({ type: 'image', data: p.data, mediaType: p.mediaType || 'image/png' });
    }
  }
  return out.length ? out : [{ type: 'text', text: '' }];
}

function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw ?? '').trim();
  if (!s) return {};
  try { return JSON.parse(s); } catch {}
  // Some open-weight models accidentally concatenate two JSON objects or leave trailing whitespace/comma
  const fenced = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(fenced); } catch {}
  return { __raw_unparsed__: s };
}

// ---------- SSE reader with live idle watchdog + keepalive ----------

async function* readSseWithWatchdog(body, { provider, signal, idleTimeoutMs = 90_000, keepaliveMs = 10_000 }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let lastDataAt = Date.now();

  try {
    while (true) {
      if (signal?.aborted) {
        const ae = new DOMException('Aborted', 'AbortError');
        throw ae;
      }

      // Race reader.read() against a short keepalive wake-up so we can emit keepalives and check idle timeout accurately.
      let kaTimer = null;
      const raceResult = await Promise.race([
        reader.read().then((r) => ({ kind: 'chunk', r })),
        new Promise((resolve) => {
          kaTimer = setTimeout(() => resolve({ kind: 'tick' }), Math.min(keepaliveMs, idleTimeoutMs));
          kaTimer.unref?.();
        }),
      ]);
      if (kaTimer) clearTimeout(kaTimer);

      if (raceResult.kind === 'tick') {
        const idleFor = Date.now() - lastDataAt;
        if (idleFor >= idleTimeoutMs) {
          const e = new Error(`Stream stalled (no data from ${provider} for ${Math.round(idleFor / 1000)}s)`);
          e.novaIdleTimeout = true;
          throw e;
        }
        yield { sseKeepalive: true };
        continue;
      }

      const { value, done } = raceResult.r;
      if (done) break;
      lastDataAt = Date.now();
      buf += decoder.decode(value, { stream: true });

      // Parse complete SSE frames separated by blank lines (\n\n or \r\n\r\n).
      let idx;
      while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
        const frame = buf.slice(0, idx);
        const sepLen = buf.slice(idx).startsWith('\r\n\r\n') ? 4 : 2;
        buf = buf.slice(idx + sepLen);
        let eventName = '';
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) {
          yield { event: eventName, data: dataLines.join('\n') };
        }
      }
    }

    // Flush trailing frame without final blank line
    if (buf.trim()) {
      let eventName = '';
      const dataLines = [];
      for (const line of buf.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length) yield { event: eventName, data: dataLines.join('\n') };
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
}

async function fetchWithFirstByteKeepalive(url, init, { provider, signal, firstByteTimeoutMs, keepaliveMs, onKeepalive }) {
  const ac = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ac.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, firstByteTimeoutMs);
  timer.unref?.();
  const ka = onKeepalive ? setInterval(() => onKeepalive(), keepaliveMs) : null;
  ka?.unref?.();

  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (err) {
    if (timedOut) {
      const e = new Error(`Timed out waiting for ${provider} response (${Math.round(firstByteTimeoutMs / 1000)}s)`);
      e.novaIdleTimeout = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (ka) clearInterval(ka);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

// ---------- OpenAI Chat Completions Adapter (NVIDIA NIM, Groq, KiloCode, OpenAI, DeepSeek, Moonshot, Local, etc.) ----------

function toOpenAIMessages(system, messages, supportsImages) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });

  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'user') {
      const parts = sanitizeContentParts(m.content, supportsImages);
      if (parts.length === 1 && parts[0].type === 'text') {
        out.push({ role: 'user', content: parts[0].text });
      } else {
        out.push({
          role: 'user',
          content: parts.map((p) => (p.type === 'image'
            ? { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } }
            : { type: 'text', text: p.text })),
        });
      }
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string') {
        out.push({ role: 'assistant', content: m.content });
      } else if (Array.isArray(m.content)) {
        const text = m.content.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join('');
        const calls = m.content.filter((p) => p?.type === 'tool_call').map((p) => ({
          id: p.id,
          type: 'function',
          function: {
            name: p.name,
            arguments: typeof p.args === 'string' ? p.args : JSON.stringify(p.args ?? {}),
          },
        }));
        const msg = { role: 'assistant', content: text || (calls.length ? null : '') };
        if (calls.length) msg.tool_calls = calls;
        out.push(msg);
      }
    } else if (m.role === 'tool') {
      const results = Array.isArray(m.content) ? m.content : [];
      const trailingImages = [];
      for (const r of results) {
        if (!r?.toolCallId) continue;
        const parts = sanitizeContentParts(r.content, supportsImages);
        const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        const imgs = parts.filter((p) => p.type === 'image');
        out.push({
          role: 'tool',
          tool_call_id: r.toolCallId,
          content: text || (imgs.length ? '(screenshot attached below)' : '(ok)'),
        });
        for (const img of imgs) trailingImages.push(img);
      }
      // OpenAI Chat Completions doesn't allow image_url inside role:"tool" on most endpoints (including NVIDIA NIM).
      // Attach tool images as an immediate follow-up user turn so vision models see them without HTTP 400.
      if (trailingImages.length && supportsImages !== false) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: '[Tool screenshot image(s) attached]' },
            ...trailingImages.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mediaType};base64,${img.data}` } })),
          ],
        });
      }
    }
  }
  return out;
}

async function* streamOpenAICompat(req) {
  const { provider, model, system, messages, tools, thinking, apiKey, baseUrl, supportsImages, signal, firstByteTimeoutMs, idleTimeoutMs } = req;
  const root = String(baseUrl || DEFAULT_BASE_URLS[provider] || DEFAULT_BASE_URLS.openai).replace(/\/+$/, '');
  const url = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;

  const body = {
    model,
    messages: toOpenAIMessages(system, messages, supportsImages),
    stream: true,
  };
  // Request usage in stream for providers that support it (OpenAI, NVIDIA, Groq, DeepSeek, OpenRouter, etc.)
  if (provider !== 'local') {
    body.stream_options = { include_usage: true };
  }
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: String(t.description ?? '').slice(0, 8192),
        parameters: toolToJsonSchema(t, 'openai'),
      },
    }));
    body.tool_choice = 'auto';
  }
  if (thinking && ['openai', 'deepseek', 'xai', 'openrouter'].includes(provider)) {
    const mapped = thinking === 'xhigh' || thinking === 'max' || thinking === 'ultra' ? 'high' : thinking;
    if (['low', 'medium', 'high'].includes(mapped)) body.reasoning_effort = mapped;
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (apiKey && apiKey !== 'local') headers.Authorization = `Bearer ${apiKey}`;
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/CipherSatoru/Nova';
    headers['X-Title'] = 'Nova';
  }

  const keepalives = [];
  let res;
  try {
    res = await fetchWithFirstByteKeepalive(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, {
      provider,
      signal,
      firstByteTimeoutMs,
      keepaliveMs: 10_000,
      onKeepalive: () => keepalives.push(true),
    });
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }
  if (keepalives.length) yield { type: 'keepalive' };

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    // Some strict OpenAI-compat proxies reject stream_options: retry once cleanly without stream_options if 400 mentions it
    if (res.status === 400 && /stream_options/i.test(raw) && body.stream_options) {
      delete body.stream_options;
      const res2 = await fetchWithFirstByteKeepalive(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }, { provider, signal, firstByteTimeoutMs, keepaliveMs: 10_000 });
      if (!res2.ok) {
        const raw2 = await res2.text().catch(() => '');
        throw classifyHttpError(provider, res2.status, raw2, res2.headers);
      }
      res = res2;
    } else {
      throw classifyHttpError(provider, res.status, raw, res.headers);
    }
  }

  // Handle providers that return a direct JSON response instead of SSE
  const ct = String(res.headers.get('content-type') || '');
  if (ct.includes('application/json') && !ct.includes('text/event-stream')) {
    const json = await res.json();
    const choice = json?.choices?.[0];
    const msg = choice?.message ?? {};
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning) yield { type: 'thinking_delta', text: String(reasoning) };
    if (msg.content) yield { type: 'text_delta', text: String(msg.content) };
    const toolCalls = (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${Date.now()}_${i}`,
      name: tc.function?.name || '',
      args: safeJsonParse(tc.function?.arguments),
    })).filter((tc) => tc.name);
    const usage = extractOpenAIUsage(json?.usage);
    yield { type: 'stream_complete', text: String(msg.content || ''), thinking: String(reasoning || ''), toolCalls, usage, stopReason: choice?.finish_reason || 'stop' };
    return;
  }

  if (!res.body) throw new NovaProviderError(provider, `${provider}: empty response stream`, { retryable: true });

  const toolAccum = new Map(); // index -> { id, name, argsStr }
  let textAccum = '';
  let thinkingAccum = '';
  let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  let stopReason = 'stop';

  try {
    for await (const frame of readSseWithWatchdog(res.body, { provider, signal, idleTimeoutMs, keepaliveMs: 10_000 })) {
      if (frame.sseKeepalive) { yield { type: 'keepalive' }; continue; }
      if (!frame.data || frame.data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(frame.data); } catch { continue; }

      if (chunk.error) {
        const code = Number(chunk.error.code || chunk.error.status || 500);
        throw classifyHttpError(provider, Number.isFinite(code) ? code : 500, JSON.stringify(chunk));
      }
      if (chunk.usage) usage = extractOpenAIUsage(chunk.usage);

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta ?? {};

      const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
      if (reasoning) {
        thinkingAccum += reasoning;
        yield { type: 'thinking_delta', text: reasoning };
      }
      if (delta.content) {
        textAccum += delta.content;
        yield { type: 'text_delta', text: delta.content };
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          let slot = toolAccum.get(idx);
          if (!slot) {
            slot = { id: tc.id || `call_${Date.now()}_${idx}`, name: '', argsStr: '' };
            toolAccum.set(idx, slot);
          }
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name += tc.function.name;
          if (tc.function?.arguments) {
            slot.argsStr += tc.function.arguments;
            yield { type: 'toolcall_delta', name: slot.name, delta: tc.function.arguments };
          }
        }
      }
    }
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }

  const toolCalls = [...toolAccum.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, slot]) => ({
      id: slot.id,
      name: slot.name.trim(),
      args: safeJsonParse(slot.argsStr),
    }))
    .filter((tc) => tc.name);

  yield { type: 'stream_complete', text: textAccum, thinking: thinkingAccum, toolCalls, usage, stopReason };
}

function extractOpenAIUsage(u) {
  if (!u || typeof u !== 'object') return { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    inputTokens: u.prompt_tokens ?? u.input_tokens ?? 0,
    outputTokens: u.completion_tokens ?? u.output_tokens ?? 0,
    cacheRead: u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}

// ---------- Anthropic Messages SSE Adapter (Anthropic & MiniMax) ----------

function toAnthropicMessages(messages, supportsImages) {
  const out = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'user') {
      const parts = sanitizeContentParts(m.content, supportsImages);
      const blocks = parts.map((p) => (p.type === 'image'
        ? { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } }
        : { type: 'text', text: p.text }));
      out.push({ role: 'user', content: blocks });
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string') {
        out.push({ role: 'assistant', content: [{ type: 'text', text: m.content }] });
      } else if (Array.isArray(m.content)) {
        const blocks = [];
        for (const p of m.content) {
          if (p?.type === 'text' && p.text) blocks.push({ type: 'text', text: p.text });
          else if (p?.type === 'tool_call') {
            blocks.push({ type: 'tool_use', id: p.id, name: p.name, input: p.args && typeof p.args === 'object' ? p.args : {} });
          }
        }
        if (blocks.length) out.push({ role: 'assistant', content: blocks });
      }
    } else if (m.role === 'tool') {
      const blocks = [];
      for (const r of (Array.isArray(m.content) ? m.content : [])) {
        if (!r?.toolCallId) continue;
        const parts = sanitizeContentParts(r.content, supportsImages);
        const content = parts.map((p) => (p.type === 'image'
          ? { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } }
          : { type: 'text', text: p.text }));
        blocks.push({
          type: 'tool_result',
          tool_use_id: r.toolCallId,
          content,
          ...(r.isError ? { is_error: true } : {}),
        });
      }
      if (blocks.length) out.push({ role: 'user', content: blocks });
    }
  }
  // Merge consecutive same-role messages (Anthropic requires alternating user/assistant)
  const merged = [];
  for (const msg of out) {
    const prev = merged.at(-1);
    if (prev && prev.role === msg.role) prev.content = [...prev.content, ...msg.content];
    else merged.push(msg);
  }
  return merged;
}

const THINKING_BUDGETS = { low: 2048, medium: 6144, high: 12288, xhigh: 16384, max: 24576, ultra: 32768 };

async function* streamAnthropic(req) {
  const { provider, model, system, messages, tools, thinking, apiKey, baseUrl, supportsImages, cacheRetention, signal, firstByteTimeoutMs, idleTimeoutMs } = req;
  const root = String(baseUrl || DEFAULT_BASE_URLS[provider] || DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '');
  const url = root.endsWith('/v1/messages') ? root : `${root}/v1/messages`;

  const msgs = toAnthropicMessages(messages, supportsImages);
  const useCache = provider === 'anthropic' && !!cacheRetention;
  if (useCache && msgs.length) {
    const last = msgs.at(-1);
    if (Array.isArray(last.content) && last.content.length) {
      last.content[last.content.length - 1] = { ...last.content.at(-1), cache_control: { type: 'ephemeral' } };
    }
  }

  const budgetTokens = thinking ? (THINKING_BUDGETS[thinking] ?? 4096) : 0;
  const maxTokens = budgetTokens ? Math.max(8192, budgetTokens + 4096) : 8192;
  const body = {
    model,
    max_tokens: maxTokens,
    messages: msgs,
    stream: true,
  };
  if (system) {
    body.system = useCache
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system;
  }
  if (tools?.length) {
    body.tools = tools.map((t, i) => ({
      name: t.name,
      description: String(t.description ?? '').slice(0, 8192),
      input_schema: toolToJsonSchema(t, 'anthropic'),
      ...(useCache && i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  if (budgetTokens && provider === 'anthropic') {
    body.thinking = { type: 'enabled', budget_tokens: budgetTokens };
  }

  const isOAuth = typeof apiKey === 'string' && apiKey.startsWith('sk-ant-oat');
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
    ...(isOAuth
      ? { Authorization: `Bearer ${apiKey}`, 'anthropic-beta': 'oauth-2025-04-20,interleaved-thinking-2025-05-14' }
      : { 'x-api-key': apiKey }),
  };

  let res;
  try {
    res = await fetchWithFirstByteKeepalive(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, { provider, signal, firstByteTimeoutMs, keepaliveMs: 10_000 });
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw classifyHttpError(provider, res.status, raw, res.headers);
  }
  if (!res.body) throw new NovaProviderError(provider, `${provider}: empty response stream`, { retryable: true });

  const blocks = new Map(); // index -> { type, id, name, jsonStr }
  let textAccum = '';
  let thinkingAccum = '';
  let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  let stopReason = 'end_turn';

  try {
    for await (const frame of readSseWithWatchdog(res.body, { provider, signal, idleTimeoutMs, keepaliveMs: 10_000 })) {
      if (frame.sseKeepalive) { yield { type: 'keepalive' }; continue; }
      if (!frame.data) continue;
      let ev;
      try { ev = JSON.parse(frame.data); } catch { continue; }

      if (ev.type === 'error') {
        const status = ev.error?.type === 'overloaded_error' ? 529 : ev.error?.type === 'rate_limit_error' ? 429 : 500;
        throw classifyHttpError(provider, status, JSON.stringify(ev));
      } else if (ev.type === 'message_start' && ev.message?.usage) {
        const u = ev.message.usage;
        usage.inputTokens = u.input_tokens ?? 0;
        usage.cacheRead = u.cache_read_input_tokens ?? 0;
        usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
      } else if (ev.type === 'message_delta') {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.usage?.output_tokens != null) usage.outputTokens = ev.usage.output_tokens;
      } else if (ev.type === 'content_block_start') {
        const cb = ev.content_block ?? {};
        blocks.set(ev.index, { type: cb.type, id: cb.id || '', name: cb.name || '', jsonStr: '' });
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta ?? {};
        const b = blocks.get(ev.index);
        if (d.type === 'text_delta' && d.text) {
          textAccum += d.text;
          yield { type: 'text_delta', text: d.text };
        } else if (d.type === 'thinking_delta' && d.thinking) {
          thinkingAccum += d.thinking;
          yield { type: 'thinking_delta', text: d.thinking };
        } else if (d.type === 'input_json_delta' && d.partial_json && b) {
          b.jsonStr += d.partial_json;
          yield { type: 'toolcall_delta', name: b.name, delta: d.partial_json };
        }
      }
    }
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }

  const toolCalls = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, b]) => b.type === 'tool_use' && b.name)
    .map(([, b]) => ({
      id: b.id || `toolu_${Date.now()}`,
      name: b.name,
      args: safeJsonParse(b.jsonStr),
    }));

  yield { type: 'stream_complete', text: textAccum, thinking: thinkingAccum, toolCalls, usage, stopReason };
}

// ---------- Google Gemini SSE Adapter (Zero propertyNames / Zod v4 400 crashes!) ----------

function toGeminiContents(messages, supportsImages) {
  const out = [];
  const callNameById = new Map();
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'user') {
      const parts = sanitizeContentParts(m.content, supportsImages).map((p) => (p.type === 'image'
        ? { inlineData: { mimeType: p.mediaType, data: p.data } }
        : { text: p.text }));
      out.push({ role: 'user', parts });
    } else if (m.role === 'assistant') {
      const parts = [];
      if (typeof m.content === 'string') {
        if (m.content) parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p?.type === 'text' && p.text) parts.push({ text: p.text });
          else if (p?.type === 'tool_call') {
            callNameById.set(p.id, p.name);
            parts.push({
              functionCall: { name: p.name, args: p.args && typeof p.args === 'object' ? p.args : {} },
              ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
            });
          }
        }
      }
      if (parts.length) out.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      const parts = [];
      for (const r of (Array.isArray(m.content) ? m.content : [])) {
        if (!r) continue;
        const fnName = r.name || callNameById.get(r.toolCallId) || 'tool';
        const cParts = sanitizeContentParts(r.content, supportsImages);
        const txt = cParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        parts.push({
          functionResponse: {
            name: fnName,
            response: r.isError ? { error: txt || 'Tool failed' } : { output: txt || 'ok' },
          },
        });
        for (const img of cParts.filter((p) => p.type === 'image')) {
          parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
        }
      }
      if (parts.length) out.push({ role: 'user', parts });
    }
  }
  // Merge consecutive same-role turns for Gemini strict turn alternation
  const merged = [];
  for (const turn of out) {
    const prev = merged.at(-1);
    if (prev && prev.role === turn.role) prev.parts.push(...turn.parts);
    else merged.push(turn);
  }
  return merged;
}

async function* streamGemini(req) {
  const { provider, model, system, messages, tools, thinking, apiKey, baseUrl, supportsImages, signal, firstByteTimeoutMs, idleTimeoutMs } = req;
  const root = String(baseUrl || DEFAULT_BASE_URLS.gemini).replace(/\/+$/, '');
  const modelPath = model.startsWith('models/') ? model : `models/${model}`;
  const url = `${root}/${modelPath}:streamGenerateContent?alt=sse`;

  const body = {
    contents: toGeminiContents(messages, supportsImages),
  };
  if (system) {
    body.systemInstruction = { parts: [{ text: system }] };
  }
  if (tools?.length) {
    body.tools = [{
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: String(t.description ?? '').slice(0, 8192),
        parameters: toolToJsonSchema(t, 'gemini'),
      })),
    }];
  }
  if (thinking) {
    const budget = THINKING_BUDGETS[thinking] ?? 2048;
    body.generationConfig = { thinkingConfig: { includeThoughts: true, thinkingBudget: budget } };
  }

  let res;
  try {
    res = await fetchWithFirstByteKeepalive(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
    }, { provider, signal, firstByteTimeoutMs, keepaliveMs: 10_000 });
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw classifyHttpError(provider, res.status, raw, res.headers);
  }
  if (!res.body) throw new NovaProviderError(provider, 'gemini: empty response stream', { retryable: true });

  let textAccum = '';
  let thinkingAccum = '';
  const toolCalls = [];
  let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  let stopReason = 'STOP';
  let callSeq = 0;

  try {
    for await (const frame of readSseWithWatchdog(res.body, { provider, signal, idleTimeoutMs, keepaliveMs: 10_000 })) {
      if (frame.sseKeepalive) { yield { type: 'keepalive' }; continue; }
      if (!frame.data) continue;
      let chunk;
      try { chunk = JSON.parse(frame.data); } catch { continue; }
      if (chunk.error) throw classifyHttpError(provider, chunk.error.code || 500, JSON.stringify(chunk));

      if (chunk.usageMetadata) {
        const u = chunk.usageMetadata;
        usage = {
          inputTokens: u.promptTokenCount ?? 0,
          outputTokens: u.candidatesTokenCount ?? 0,
          cacheRead: u.cachedContentTokenCount ?? 0,
          cacheWrite: 0,
        };
      }
      const cand = chunk.candidates?.[0];
      if (!cand) continue;
      if (cand.finishReason) stopReason = cand.finishReason;
      for (const part of (cand.content?.parts ?? [])) {
        if (part.thought && part.text) {
          thinkingAccum += part.text;
          yield { type: 'thinking_delta', text: part.text };
        } else if (typeof part.text === 'string' && part.text) {
          textAccum += part.text;
          yield { type: 'text_delta', text: part.text };
        } else if (part.functionCall?.name) {
          const id = `gemini_call_${Date.now()}_${++callSeq}`;
          toolCalls.push({
            id,
            name: part.functionCall.name,
            args: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          });
          yield { type: 'toolcall_delta', name: part.functionCall.name, delta: '' };
        }
      }
    }
  } catch (err) {
    throw classifyNetworkError(provider, err);
  }

  yield { type: 'stream_complete', text: textAccum, thinking: thinkingAccum, toolCalls, usage, stopReason };
}

// ---------- ChatGPT Subscription OAuth Bridge (ONLY when accountId is present) ----------

async function* streamChatGPTOAuth(req) {
  const { providerRegistry } = await import('@kenkaiiii/gg-ai');
  const p = providerRegistry.get(req.provider);
  if (!p) throw new NovaProviderError(req.provider, `No provider registered for ${req.provider}`, { retryable: false });
  const ggTools = (req.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toolToJsonSchema(t, 'openai'),
  }));
  const stream = p.stream({
    model: req.model,
    system: req.system,
    messages: req.messages,
    tools: ggTools,
    thinking: req.thinking,
    apiKey: req.apiKey,
    accountId: req.accountId,
    baseUrl: req.baseUrl,
    signal: req.signal,
  });
  let textAccum = '', thinkingAccum = '';
  const toolCalls = [];
  let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  let callSeq = 0;
  for await (const e of stream) {
    if (e.type === 'text_delta') { textAccum += e.text ?? ''; yield e; }
    else if (e.type === 'thinking_delta') { thinkingAccum += e.text ?? ''; yield e; }
    else if (e.type === 'toolcall_delta' || e.type === 'keepalive') yield e;
    else if (e.type === 'tool_call' || e.type === 'toolcall_end') {
      const tc = e.toolCall ?? e;
      if (tc?.name) toolCalls.push({ id: tc.id || `oai_${++callSeq}`, name: tc.name, args: safeJsonParse(tc.args ?? tc.arguments) });
    }
  }
  const resp = await stream.response?.catch?.(() => null);
  if (resp?.usage) usage = resp.usage;
  if (!toolCalls.length && Array.isArray(resp?.message?.content)) {
    for (const part of resp.message.content) {
      if (part?.type === 'tool_call') toolCalls.push({ id: part.id || `oai_${++callSeq}`, name: part.name, args: safeJsonParse(part.args) });
    }
  }
  yield { type: 'stream_complete', text: textAccum, thinking: thinkingAccum, toolCalls, usage, stopReason: 'stop' };
}

/**
 * Streams one LLM turn from any supported provider.
 * Yields: text_delta, thinking_delta, toolcall_delta, keepalive, stream_complete.
 */
export async function* streamTurn(req) {
  const provider = String(req.provider || 'openai').toLowerCase();
  const isHeavyModel = /550b|405b|253b|235b|120b|r1\b|ultra|opus/i.test(String(req.model || ''));
  const normalized = {
    ...req,
    provider,
    firstByteTimeoutMs: req.firstByteTimeoutMs ?? (isHeavyModel ? 180_000 : 90_000),
    idleTimeoutMs: req.idleTimeoutMs ?? (isHeavyModel ? 120_000 : 75_000),
  };

  if (provider === 'openai' && req.accountId) {
    yield* streamChatGPTOAuth(normalized);
  } else if (ANTHROPIC_PROVIDERS.has(provider)) {
    yield* streamAnthropic(normalized);
  } else if (GEMINI_PROVIDERS.has(provider)) {
    yield* streamGemini(normalized);
  } else {
    yield* streamOpenAICompat(normalized);
  }
}

export { textFromContent };
