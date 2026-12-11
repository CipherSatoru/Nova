// Nova Native Agent Engine (replaces @kenkaiiii/gg-agent's Agent loop).
// Built for high-reliability autonomous coding & multi-tool execution across
// NVIDIA NIM, Gemini, Anthropic, OpenAI, Groq, KiloCode, DeepSeek, Moonshot, and Local models.
import { coerceAndValidateArgs } from './schema-sanitize.mjs';
import { NovaProviderError, classifyNetworkError, streamTurn } from './provider-client.mjs';

const DEFAULT_MAX_TURNS = 40;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 28_000;

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Preserves both the beginning and the tail (where stack traces and test summaries live) of oversized tool output. */
export function capToolOutput(raw, maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS) {
  const clipStr = (s) => {
    const str = String(s ?? '');
    if (str.length <= maxChars) return str;
    const head = Math.floor(maxChars * 0.65);
    const tail = Math.floor(maxChars * 0.30);
    const omitted = str.length - head - tail;
    return `${str.slice(0, head)}\n\n…[${omitted.toLocaleString()} chars omitted to protect context budget; use read_file(start_line, end_line) or search_files for specific lines]…\n\n${str.slice(str.length - tail)}`;
  };
  if (typeof raw === 'string') return clipStr(raw);
  if (raw && typeof raw === 'object' && Array.isArray(raw.content)) {
    return raw.content.map((part) => (part?.type === 'text' ? { ...part, text: clipStr(part.text) } : part));
  }
  if (Array.isArray(raw)) {
    return raw.map((part) => (part?.type === 'text' ? { ...part, text: clipStr(part.text) } : part));
  }
  return clipStr(raw == null ? 'ok' : (typeof raw === 'object' ? JSON.stringify(raw) : String(raw)));
}

/**
 * Guarantees valid assistant(tool_call) -> tool(tool_result) pairing before every provider call
 * so compaction, mid-turn aborts, or resumed sessions never cause HTTP 400 protocol errors.
 */
export function repairMessagePairing(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || !m.role) continue;
    if (m.role === 'tool') {
      const prev = out.at(-1);
      const prevCalls = prev?.role === 'assistant' && Array.isArray(prev.content)
        ? new Set(prev.content.filter((p) => p?.type === 'tool_call').map((p) => p.id))
        : null;
      if (!prevCalls || !prevCalls.size) continue; // drop orphaned tool message
      const validResults = (Array.isArray(m.content) ? m.content : []).filter((r) => r?.toolCallId && prevCalls.has(r.toolCallId));
      if (!validResults.length) continue;
      // Ensure every tool_call in prev has a result
      const seen = new Set(validResults.map((r) => r.toolCallId));
      const filled = [...validResults];
      for (const id of prevCalls) {
        if (!seen.has(id)) filled.push({ toolCallId: id, content: '(cancelled)', isError: true });
      }
      out.push({ role: 'tool', content: filled });
      continue;
    }
    // If the previous message was an assistant with tool_calls and this message is NOT role:'tool', patch missing results.
    const prev = out.at(-1);
    if (prev?.role === 'assistant' && Array.isArray(prev.content)) {
      const prevCalls = prev.content.filter((p) => p?.type === 'tool_call');
      if (prevCalls.length) {
        out.push({
          role: 'tool',
          content: prevCalls.map((c) => ({ toolCallId: c.id, name: c.name, content: '(interrupted before completion)', isError: true })),
        });
      }
    }
    out.push(m);
  }
  // Never end with a dangling assistant tool_call without tool results if another user turn is about to follow
  return out;
}

function summarizeResult(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p?.type === 'text' ? p.text : p?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
  }
  return String(content ?? '');
}

export class NovaAgent {
  constructor(opts = {}) {
    this.provider = opts.provider || 'openai';
    this.model = opts.model || '';
    this.system = opts.system || '';
    this.tools = Array.isArray(opts.tools) ? [...opts.tools] : [];
    this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.thinking = opts.thinking;
    this.signal = opts.signal ?? null;
    this.messages = Array.isArray(opts.priorMessages) ? [...opts.priorMessages] : [];
    this.transformContext = opts.transformContext ?? null;
    this.resolveCredentials = opts.resolveCredentials ?? null;
    this.baseUrl = opts.baseUrl;
    this.supportsImages = opts.supportsImages;
    this.cacheRetention = opts.cacheRetention;
    this.promptCacheKey = opts.promptCacheKey;
    this.transportSessionId = opts.transportSessionId;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxToolOutputChars = opts.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    this.deferredToolHint = opts.deferredToolHint ?? null;
    this._streamFn = opts.streamFn ?? streamTurn;
    this._steers = [];
    this._running = false;
  }

  get running() { return this._running; }

  getMessages() { return [...this.messages]; }

  setSignal(signal) { this.signal = signal; }

  setTools(tools) { this.tools = Array.isArray(tools) ? [...tools] : []; }

  steer(msg) {
    if (!msg) return;
    if (typeof msg === 'string') this._steers.push({ role: 'user', content: msg });
    else if (msg.role) this._steers.push(msg);
  }

  prompt(input) {
    const self = this;
    async function* runLoop() {
      self._running = true;
      try {
        if (input !== undefined && input !== null) {
          self.messages.push({ role: 'user', content: input });
        }

        let turns = 0;
        let overflowAttempts = 0;
        let forceCompactNext = false;
        let emptyRetries = 0;

        while (turns < self.maxTurns) {
          if (self.signal?.aborted) {
            yield { type: 'error', error: new DOMException('Aborted', 'AbortError') };
            return;
          }

          // Drain any queued steering messages before calling the model
          while (self._steers.length) {
            self.messages.push(self._steers.shift());
          }

          let outgoing = repairMessagePairing(self.messages);
          if (typeof self.transformContext === 'function') {
            outgoing = repairMessagePairing(await self.transformContext(outgoing, { force: forceCompactNext }));
          }
          forceCompactNext = false;

          // Resolve credentials fresh (handles OAuth token refresh cleanly)
          let creds = { apiKey: '' };
          if (typeof self.resolveCredentials === 'function') {
            creds = await self.resolveCredentials();
          }

          // Stream one LLM turn with accurate retry & overflow handling
          let complete = null;
          let attempt = 0;
          while (true) {
            if (self.signal?.aborted) {
              yield { type: 'error', error: new DOMException('Aborted', 'AbortError') };
              return;
            }
            try {
              const stream = self._streamFn({
                provider: self.provider,
                model: self.model,
                system: typeof self.system === 'function' ? self.system() : self.system,
                messages: outgoing,
                tools: self.tools,
                thinking: self.thinking,
                apiKey: creds?.apiKey ?? '',
                accountId: creds?.accountId,
                baseUrl: self.baseUrl,
                supportsImages: self.supportsImages,
                cacheRetention: self.cacheRetention,
                promptCacheKey: self.promptCacheKey,
                transportSessionId: self.transportSessionId,
                signal: self.signal,
              });

              for await (const ev of stream) {
                if (ev.type === 'stream_complete') {
                  complete = ev;
                } else {
                  yield ev;
                }
              }
              break;
            } catch (rawErr) {
              if (self.signal?.aborted || rawErr?.name === 'AbortError') {
                yield { type: 'error', error: rawErr };
                return;
              }
              const err = rawErr instanceof NovaProviderError ? rawErr : classifyNetworkError(self.provider, rawErr);

              // Context overflow: compact aggressively and retry
              if (err.contextOverflow && overflowAttempts < 2 && typeof self.transformContext === 'function') {
                overflowAttempts++;
                const beforeLen = outgoing.length;
                const compacted = repairMessagePairing(await self.transformContext(self.messages, { force: true }));
                if (compacted.length < beforeLen || JSON.stringify(compacted).length < JSON.stringify(outgoing).length) {
                  self.messages = compacted;
                  outgoing = compacted;
                  yield { type: 'retry', reason: 'Context full — compacting history and retrying…', attempt: overflowAttempts };
                  continue;
                }
              }

              // Transient error (429 / 5xx / stream stall / socket reset): exponential backoff
              if (err.retryable && attempt < self.maxRetries) {
                attempt++;
                const backoff = err.retryAfterMs || Math.min(12_000, Math.round(1500 * (2 ** (attempt - 1)) + Math.random() * 400));
                yield { type: 'retry', reason: `${err.message.slice(0, 75)} (retry ${attempt}/${self.maxRetries})`, attempt };
                try {
                  await sleep(backoff, self.signal);
                } catch (abortErr) {
                  yield { type: 'error', error: abortErr };
                  return;
                }
                continue;
              }

              yield { type: 'error', error: err };
              return;
            }
          }

          turns++;
          const text = complete?.text ?? '';
          const toolCalls = complete?.toolCalls ?? [];
          const usage = complete?.usage ?? { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };

          // Empty response recovery: some providers occasionally drop an empty finish frame
          if (!text.trim() && !toolCalls.length && emptyRetries < 1) {
            emptyRetries++;
            yield { type: 'retry', reason: 'Empty model reply — retrying once…', attempt: emptyRetries };
            continue;
          }
          emptyRetries = 0;

          // Record assistant turn
          if (toolCalls.length) {
            const parts = [];
            if (text) parts.push({ type: 'text', text });
            for (const tc of toolCalls) {
              parts.push({
                type: 'tool_call',
                id: tc.id,
                name: tc.name,
                args: tc.args,
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              });
            }
            self.messages.push({ role: 'assistant', content: parts });
          } else if (text) {
            self.messages.push({ role: 'assistant', content: text });
          }

          yield { type: 'turn_end', usage, stopReason: toolCalls.length ? 'tool_use' : (complete?.stopReason || 'end_turn') };

          // No tool calls -> done (unless a steering message arrived mid-stream)
          if (!toolCalls.length) {
            if (self._steers.length) continue;
            return;
          }

          // Execute tool calls: respect sequential vs parallel execution modes
          const toolMap = new Map(self.tools.map((t) => [t.name, t]));
          const results = [];

          const runOne = async (tc) => {
            const t0 = Date.now();
            const tool = toolMap.get(tc.name);
            if (!tool) {
              const hint = typeof self.deferredToolHint === 'function' ? self.deferredToolHint(tc.name) : null;
              const msg = hint
                ? `Tool "${tc.name}" is not currently loaded. Call enable_tools({ groups: ["${hint}"] }) first, then call ${tc.name}.`
                : `Unknown tool "${tc.name}". Available tools: ${self.tools.map((t) => t.name).join(', ')}.`;
              return { tc, content: msg, isError: true, durationMs: Date.now() - t0 };
            }

            if (tc.args?.__raw_unparsed__ !== undefined) {
              return {
                tc,
                content: `Malformed JSON arguments for ${tc.name}: ${String(tc.args.__raw_unparsed__).slice(0, 200)}. Fix the JSON syntax and retry.`,
                isError: true,
                durationMs: Date.now() - t0,
              };
            }

            const validated = coerceAndValidateArgs(tool, tc.args);
            if (!validated.ok) {
              return { tc, content: validated.error, isError: true, durationMs: Date.now() - t0 };
            }

            const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            const execSignal = self.signal ? AbortSignal.any([self.signal, timeoutSignal]) : timeoutSignal;

            try {
              const raw = await tool.execute(validated.args, { toolCallId: tc.id, signal: execSignal });
              return { tc, content: capToolOutput(raw, self.maxToolOutputChars), isError: false, durationMs: Date.now() - t0 };
            } catch (e) {
              const errMsg = timeoutSignal.aborted && !self.signal?.aborted
                ? `Tool ${tc.name} timed out after ${Math.round(timeoutMs / 1000)}s.`
                : String(e?.message ?? e ?? 'Tool execution failed');
              return { tc, content: capToolOutput(errMsg, 6000), isError: true, durationMs: Date.now() - t0 };
            }
          };

          // Partition into batches: sequential tools run alone in order; consecutive non-sequential tools run in parallel
          const batches = [];
          for (const tc of toolCalls) {
            const tool = toolMap.get(tc.name);
            const isSeq = !tool || tool.executionMode === 'sequential' || tc.name === 'enable_tools' || tc.name === 'finish';
            if (isSeq || !batches.length || batches.at(-1).seq) {
              batches.push({ seq: isSeq, calls: [tc] });
            } else {
              batches.at(-1).calls.push(tc);
            }
          }

          for (const batch of batches) {
            if (self.signal?.aborted) break;
            for (const tc of batch.calls) {
              yield { type: 'tool_call_start', toolCallId: tc.id, name: tc.name, args: tc.args };
            }
            const settled = batch.seq
              ? [await runOne(batch.calls[0])]
              : await Promise.all(batch.calls.map(runOne));
            for (const r of settled) {
              results.push({ toolCallId: r.tc.id, name: r.tc.name, content: r.content, isError: r.isError });
              yield {
                type: 'tool_call_end',
                toolCallId: r.tc.id,
                name: r.tc.name,
                result: summarizeResult(r.content),
                isError: r.isError,
                durationMs: r.durationMs,
              };
            }
          }

          // Append tool results (filling any aborted calls cleanly so history stays valid)
          const doneIds = new Set(results.map((r) => r.toolCallId));
          for (const tc of toolCalls) {
            if (!doneIds.has(tc.id)) {
              results.push({ toolCallId: tc.id, name: tc.name, content: '(aborted)', isError: true });
            }
          }
          self.messages.push({ role: 'tool', content: results });

          if (self.signal?.aborted) {
            yield { type: 'error', error: new DOMException('Aborted', 'AbortError') };
            return;
          }
        }

        yield { type: 'max_turns' };
      } finally {
        self._running = false;
      }
    }
    return runLoop();
  }
}

export { NovaAgent as Agent };
