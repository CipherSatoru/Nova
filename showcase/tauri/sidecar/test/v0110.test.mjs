// Nova v0.11.0 regression & integration suite:
//   [1/5] Schema sanitization (zero Zod v4 / Gemini propertyNames 400s) & Hermes-grade argument coercion
//   [2/5] Native multi-provider SSE clients (OpenAI-compat/NVIDIA NIM, Gemini, Anthropic) via real local HTTP servers
//   [3/5] NovaAgent engine loop (multi-turn, parallel+sequential, retry, overflow compaction, steer, dynamic enable_tools)
//   [4/5] 4-tier fuzzy edit_file, unified patch_file, sanity checks & persistent shell sessions with process-group cleanup
//   [5/5] Lazy tool manager, loopguard read-only exemption, OS-neutral safety & complete gg-agent replacement
// Run: node test/v0110.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { coerceAndValidateArgs, sanitizeSchemaNode, toolToJsonSchema } from '../schema-sanitize.mjs';
import { NovaProviderError, classifyHttpError, streamTurn } from '../provider-client.mjs';
import { NovaAgent, capToolOutput, repairMessagePairing } from '../engine.mjs';
import { applySmartEdit, applyUnifiedPatch, quickSanityCheck } from '../patch-engine.mjs';
import { createShellSession } from '../shell-session.mjs';
import { createToolManager, detectGroupsForText, groupForTool } from '../tool-loader.mjs';
import { guardTools } from '../loopguard.mjs';
import { classifyCommand } from '../safety.mjs';
import { createTools, shellFor } from '../tools.mjs';
import { createMcpTools } from '../mcp.mjs';

const SIDECAR = path.dirname(fileURLToPath(new URL('../engine.mjs', import.meta.url)));

// Helper: verify no forbidden keys exist anywhere in a JSON schema tree
function findKeys(node, forbidden, at = '', hits = []) {
  if (Array.isArray(node)) { node.forEach((n, i) => findKeys(n, forbidden, `${at}[${i}]`, hits)); return hits; }
  if (!node || typeof node !== 'object') return hits;
  for (const [k, v] of Object.entries(node)) {
    if (forbidden.has(k)) hits.push(`${at}.${k}`);
    if (k === 'format' && typeof v === 'string') hits.push(`${at}.format=${v}`);
    findKeys(v, forbidden, `${at}.${k}`, hits);
  }
  return hits;
}

// ============================================================================
// [1/5] Schema Sanitization & Argument Coercion
// ============================================================================
{
  // Zod v4 z.record + union emits propertyNames + anyOf; Gemini MUST receive none of those!
  const trickyTool = {
    name: 'mcp_dynamic_call',
    description: 'Calls an arbitrary MCP tool',
    parameters: z.object({
      server: z.string(),
      args: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
      count: z.number().int().min(1).max(100).optional(),
      flag: z.boolean().optional(),
      items: z.array(z.object({ id: z.string(), score: z.number() })).optional(),
    }),
  };

  const rawZod = z.toJSONSchema(trickyTool.parameters, { unrepresentable: 'any' });
  assert.ok(JSON.stringify(rawZod).includes('propertyNames'), 'raw Zod v4 schema indeed produces propertyNames');

  const geminiSchema = toolToJsonSchema(trickyTool, 'gemini');
  const geminiBad = findKeys(geminiSchema, new Set(['propertyNames', '$schema', '$defs', 'additionalProperties', 'default', 'anyOf', 'oneOf', 'minimum', 'maximum']));
  assert.deepEqual(geminiBad, [], `Gemini schema must be 100% clean, got: ${geminiBad.join(', ')}`);

  const openaiSchema = toolToJsonSchema(trickyTool, 'openai');
  assert.deepEqual(findKeys(openaiSchema, new Set(['propertyNames', '$schema', '$defs'])), [], 'OpenAI schema has no propertyNames');

  // Verify ALL real Nova tools + MCP tools produce 100% Gemini-clean schemas!
  const noop = async () => {};
  const { tools } = createTools({
    allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test',
    focus: { start: () => 'ok', stop: () => 'ok' },
    jobs: { changed: () => {}, run: async () => ({ id: 'a1' }) },
    skills: { changed: () => {} },
  });
  const mcpTools = createMcpTools({ mcp: {}, ask: async () => null, isYes: () => true, checkCall: () => ({ level: 'safe' }) });
  for (const t of [...tools, ...mcpTools]) {
    const g = toolToJsonSchema(t, 'gemini');
    const bad = findKeys(g, new Set(['propertyNames', '$schema', '$defs', 'additionalProperties', 'anyOf', 'oneOf']));
    assert.deepEqual(bad, [], `Tool ${t.name} has invalid Gemini schema keys: ${bad.join(', ')}`);
  }

  // Argument coercion (Hermes-style recovery for open-weight models)
  const r1 = coerceAndValidateArgs(trickyTool, {
    server: 'github',
    count: '42',
    flag: 'true',
    args: null,
    items: '[{"id":"a","score":"3.5"}]',
  });
  assert.equal(r1.ok, true, `coercion should succeed: ${r1.error}`);
  assert.equal(r1.args.count, 42);
  assert.equal(r1.args.flag, true);
  assert.equal(r1.args.args, undefined);
  assert.deepEqual(r1.args.items, [{ id: 'a', score: 3.5 }]);

  // JSON string wrapped in markdown fences
  const r2 = coerceAndValidateArgs(trickyTool, '```json\n{"server":"linear","count":"7"}\n```');
  assert.equal(r2.ok, true);
  assert.equal(r2.args.server, 'linear');
  assert.equal(r2.args.count, 7);

  // Missing required field returns actionable message
  const r3 = coerceAndValidateArgs(trickyTool, { count: 5 });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /Invalid arguments for mcp_dynamic_call.*Required fields: server/);

  console.log('v0.11.0 [1/5] schema sanitization & argument coercion: passed');
}

// ============================================================================
// [2/5] Native Multi-Provider SSE Clients (OpenAI/NVIDIA, Gemini, Anthropic)
// ============================================================================
{
  const captured = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    captured.push({ url: req.url, headers: req.headers, body });

    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Planning edit...' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Checking file.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_nv1', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"app.js"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 25 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Inspecting...' }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Done!' }, { functionCall: { name: 'ping', args: { n: 3 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 15 } })}\n\n`);
      res.end();
      return;
    }

    if (req.url.endsWith('/v1/messages')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 90, cache_read_input_tokens: 40 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Reasoning' } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi!' } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ping' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"n":9}' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 18 } })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(404); res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sampleTool = { name: 'ping', description: 'Ping', parameters: z.object({ n: z.number(), meta: z.record(z.string(), z.any()).optional() }) };

  try {
    // 2a. OpenAI-compat / NVIDIA NIM SSE + image handling
    const nvEvents = [];
    for await (const e of streamTurn({
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      system: 'Be concise.',
      messages: [
        { role: 'user', content: 'Look' },
        { role: 'assistant', content: [{ type: 'tool_call', id: 'c0', name: 'browser_snapshot', args: {} }] },
        { role: 'tool', content: [{ toolCallId: 'c0', content: [{ type: 'text', text: 'Page ok' }, { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }] }] },
      ],
      tools: [sampleTool],
      apiKey: 'nvapi-test',
      baseUrl,
      supportsImages: true,
    })) nvEvents.push(e);

    const nvDone = nvEvents.find((e) => e.type === 'stream_complete');
    assert.equal(nvDone.thinking, 'Planning edit...');
    assert.equal(nvDone.text, 'Checking file.');
    assert.deepEqual(nvDone.toolCalls, [{ id: 'call_nv1', name: 'read_file', args: { path: 'app.js' } }]);
    assert.equal(nvDone.usage.inputTokens, 120);
    // Verify tool image was moved into follow-up user image_url (not inside role:'tool')
    const nvReq = captured.at(-1).body;
    const toolMsg = nvReq.messages.find((m) => m.role === 'tool');
    assert.equal(typeof toolMsg.content, 'string', 'OpenAI/NVIDIA tool message content must be plain string');
    const imgUserMsg = nvReq.messages.at(-1);
    assert.equal(imgUserMsg.role, 'user');
    assert.ok(Array.isArray(imgUserMsg.content) && imgUserMsg.content.some((p) => p.type === 'image_url'), 'vision image attached cleanly');
    assert.equal(nvReq.reasoning_effort, undefined, 'NVIDIA NIM does not receive unsolicited reasoning_effort');

    // 2b. Gemini SSE + zero propertyNames in wire body
    const gEvents = [];
    for await (const e of streamTurn({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      system: 'Help',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [sampleTool],
      apiKey: 'gem-key',
      baseUrl,
    })) gEvents.push(e);

    const gDone = gEvents.find((e) => e.type === 'stream_complete');
    assert.equal(gDone.thinking, 'Inspecting...');
    assert.equal(gDone.text, 'Done!');
    assert.equal(gDone.toolCalls[0].name, 'ping');
    assert.deepEqual(gDone.toolCalls[0].args, { n: 3 });
    const gBodyStr = JSON.stringify(captured.at(-1).body);
    assert.ok(!gBodyStr.includes('propertyNames'), 'Gemini wire payload contains ZERO propertyNames');
    assert.ok(!gBodyStr.includes('additionalProperties'), 'Gemini wire payload contains ZERO additionalProperties');

    // 2c. Anthropic SSE + OAuth Bearer + caching
    const aEvents = [];
    for await (const e of streamTurn({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      system: 'System',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [sampleTool],
      thinking: 'low',
      cacheRetention: 'long',
      apiKey: 'sk-ant-oat-test-token',
      baseUrl,
    })) aEvents.push(e);

    const aDone = aEvents.find((e) => e.type === 'stream_complete');
    assert.equal(aDone.thinking, 'Reasoning');
    assert.equal(aDone.text, 'Hi!');
    assert.deepEqual(aDone.toolCalls, [{ id: 'toolu_1', name: 'ping', args: { n: 9 } }]);
    assert.equal(aDone.usage.cacheRead, 40);
    assert.match(captured.at(-1).headers.authorization, /^Bearer sk-ant-oat-test-token$/);
    assert.ok(Array.isArray(captured.at(-1).body.system) && captured.at(-1).body.system[0].cache_control?.type === 'ephemeral');

    // 2d. Error classification
    const e400 = classifyHttpError('gemini', 400, '{"error":{"message":"Invalid JSON payload"}}');
    assert.equal(e400.retryable, false); assert.equal(e400.contextOverflow, false);
    const eOv = classifyHttpError('nvidia', 400, '{"error":{"message":"maximum context length exceeded"}}');
    assert.equal(eOv.contextOverflow, true); assert.equal(eOv.retryable, false);
    const e429 = classifyHttpError('nvidia', 429, '{"error":{"message":"rate limited"}}', { get: (k) => (k === 'retry-after' ? '2' : null) });
    assert.equal(e429.retryable, true); assert.equal(e429.retryAfterMs, 2000);
    const e503 = classifyHttpError('nvidia', 503, 'Service Unavailable');
    assert.equal(e503.retryable, true);
  } finally {
    server.close();
  }

  console.log('v0.11.0 [2/5] native SSE provider clients (NVIDIA, Gemini, Anthropic): passed');
}

// ============================================================================
// [3/5] NovaAgent Engine Loop (Coercion, Retry, Compaction, Steer, enable_tools)
// ============================================================================
{
  let callNum = 0;
  let compactedCalled = false;
  const seenToolCounts = [];
  const allTools = [
    {
      name: 'add_nums',
      description: 'Add two numbers',
      parameters: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }) => String(a + b),
    },
    {
      name: 'browser_open',
      description: 'Open browser',
      parameters: z.object({ url: z.string() }),
      execute: async ({ url }) => `Opened ${url}`,
    },
  ];
  let agent;
  const mgr = createToolManager({
    allTools,
    deferredGroups: ['browser'],
    onChange: (next) => agent.setTools(next),
  });

  agent = new NovaAgent({
    provider: 'nvidia',
    model: 'nvidia/nemotron-3-ultra-550b-a55b',
    system: 'Coder',
    tools: mgr.activeTools(),
    deferredToolHint: (n) => mgr.hintFor(n),
    transformContext: (msgs, opts) => {
      if (opts?.force) {
        compactedCalled = true;
        return msgs.slice(-2);
      }
      return msgs;
    },
    streamFn: async function* ({ tools, messages }) {
      callNum++;
      seenToolCounts.push(tools.map((t) => t.name).sort());
      // Turn 1: transient 503 retry test
      if (callNum === 1) throw new NovaProviderError('nvidia', '503 busy', { statusCode: 503, retryable: true, retryAfterMs: 10 });
      // Turn 2: call add_nums with stringified args + call deferred browser_open before unlocking
      if (callNum === 2) {
        yield {
          type: 'stream_complete',
          text: '',
          thinking: '',
          toolCalls: [
            { id: 't1', name: 'add_nums', args: { a: '10', b: '32' } },
            { id: 't2', name: 'browser_open', args: { url: 'https://example.com' } },
          ],
          usage: { inputTokens: 100, outputTokens: 20, cacheRead: 0, cacheWrite: 0 },
        };
        return;
      }
      // Turn 3: trigger context overflow to test forced compaction recovery
      if (callNum === 3) throw new NovaProviderError('nvidia', 'maximum context length exceeded', { statusCode: 400, contextOverflow: true });
      // Turn 4: unlock browser group via enable_tools
      if (callNum === 4) {
        yield {
          type: 'stream_complete',
          text: '',
          thinking: '',
          toolCalls: [{ id: 't3', name: 'enable_tools', args: { groups: ['browser'] } }],
          usage: { inputTokens: 80, outputTokens: 15, cacheRead: 0, cacheWrite: 0 },
        };
        return;
      }
      // Turn 5: browser_open is now unlocked! Call it + inject mid-run steer
      if (callNum === 5) {
        assert.ok(tools.some((t) => t.name === 'browser_open'), 'browser_open unlocked dynamically on next turn');
        agent.steer('Also say done!');
        yield {
          type: 'stream_complete',
          text: '',
          thinking: '',
          toolCalls: [{ id: 't4', name: 'browser_open', args: { url: 'https://lichess.org' } }],
          usage: { inputTokens: 90, outputTokens: 15, cacheRead: 0, cacheWrite: 0 },
        };
        return;
      }
      // Turn 6: final answer sees the steered message
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      assert.equal(lastUser?.content, 'Also say done!', 'mid-run steering message delivered');
      yield { type: 'text_delta', text: 'All done: 42 and lichess opened!' };
      yield { type: 'stream_complete', text: 'All done: 42 and lichess opened!', thinking: '', toolCalls: [], usage: { inputTokens: 95, outputTokens: 10, cacheRead: 0, cacheWrite: 0 } };
    },
  });

  const events = [];
  for await (const e of agent.prompt('Compute and open lichess')) events.push(e);

  assert.equal(compactedCalled, true, 'overflow compaction ran');
  assert.ok(events.some((e) => e.type === 'retry' && /503/.test(e.reason)), 'transient retry emitted');
  const addRes = events.find((e) => e.type === 'tool_call_end' && e.name === 'add_nums');
  assert.equal(addRes.isError, false);
  assert.equal(addRes.result, '42', 'stringified numbers coerced cleanly');
  const deferredErr = events.find((e) => e.type === 'tool_call_end' && e.toolCallId === 't2');
  assert.equal(deferredErr.isError, true);
  assert.match(deferredErr.result, /enable_tools\(\{ groups: \["browser"\] \}\)/, 'helpful deferred tool hint');
  const openOk = events.find((e) => e.type === 'tool_call_end' && e.toolCallId === 't4');
  assert.equal(openOk.isError, false);
  assert.equal(openOk.result, 'Opened https://lichess.org');
  assert.equal(events.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'All done: 42 and lichess opened!');

  // Oversized output capping preserves both head and tail
  const big = 'HEAD_START\n' + 'x'.repeat(40_000) + '\nTAIL_ERROR_LINE_99';
  const capped = capToolOutput(big, 4000);
  assert.ok(capped.includes('HEAD_START') && capped.includes('TAIL_ERROR_LINE_99') && capped.includes('omitted'));

  // Message pairing repair drops orphaned tools and patches dangling calls
  const broken = [
    { role: 'tool', content: [{ toolCallId: 'orphan', content: 'x' }] },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'x', args: {} }] },
    { role: 'user', content: 'next' },
  ];
  const fixed = repairMessagePairing(broken);
  assert.equal(fixed[0].role, 'user', 'leading orphan tool removed');
  assert.equal(fixed[2].role, 'tool', 'missing tool result patched after dangling tool_call');
  assert.equal(fixed[2].content[0].toolCallId, 'c1');

  console.log('v0.11.0 [3/5] NovaAgent engine loop (coercion, retry, compaction, steer, unlock): passed');
}

// ============================================================================
// [4/5] 4-Tier Fuzzy Edit Engine, Unified Patch & Persistent Shell Session
// ============================================================================
{
  const src = [
    'function greet(name) {',
    '    const msg = "Hello, " + name;',
    '    console.log(msg);',
    '    return msg;',
    '}',
  ].join('\n');

  // Tier 1: exact
  const t1 = applySmartEdit(src, { old_string: 'return msg;', new_string: 'return msg.trim();' });
  assert.equal(t1.ok, true); assert.equal(t1.strategy, 'exact');

  // Tier 2: line-trimmed + automatic base indentation preservation (model sent 2-space indent, file has 4-space)
  const t2 = applySmartEdit(src, {
    old_string: '  const msg = "Hello, " + name;\n  console.log(msg);',
    new_string: '  const msg = `Hi, ${name}!`;\n  console.info(msg);',
  });
  assert.equal(t2.ok, true, `tier 2 failed: ${t2.error}`);
  assert.equal(t2.strategy, 'line-trimmed');
  assert.ok(t2.content.includes('    const msg = `Hi, ${name}!`;'), 'file indentation (4 spaces) preserved');

  // Tier 3: whitespace-normalized
  const t3 = applySmartEdit(src, {
    old_string: 'const   msg =  "Hello, " +   name;',
    new_string: 'const msg = "Hey, " + name;',
  });
  assert.equal(t3.ok, true);
  assert.equal(t3.strategy, 'whitespace-normalized');

  // Tier 4: unique fuzzy block match (>= 90% similarity, minor typo in old_string)
  const longSrc = [
    'export function computeDungeonRoomLayout(width, height, seed) {',
    '  const rooms = [];',
    '  for (let i = 0; i < 12; i++) {',
    '    rooms.push({ x: (seed + i * 7) % width, y: (seed + i * 5) % height });',
    '  }',
    '  return rooms;',
    '}',
  ].join('\n');
  const t4 = applySmartEdit(longSrc, {
    old_string: '  const rooms = [];\n  for (let i = 0; i < 12; i++) {\n    rooms.push({ x: (seed + i * 7) % width, y: (seed + i * 5) % heigth });\n  }',
    new_string: '  const rooms = [];\n  for (let i = 0; i < 16; i++) {\n    rooms.push({ x: (seed + i * 7) % width, y: (seed + i * 5) % height });\n  }',
  });
  assert.equal(t4.ok, true, `tier 4 failed: ${t4.error}`);
  assert.match(t4.strategy, /^fuzzy\(/);
  assert.ok(t4.content.includes('i < 16'));

  // Failure returns closest match with line numbers
  const miss = applySmartEdit(longSrc, { old_string: 'export function computeDungeonRoomLayout(w, h) {\n  const wrong = 999;\n  return null;\n}', new_string: 'x' });
  assert.equal(miss.ok, false);
  assert.match(miss.error, /Closest match.*around line 1/);

  // Unified multi-hunk patch
  const multi = 'line1\nalpha = 1\nline3\nline4\nbeta = 2\nline6\n';
  const patched = applyUnifiedPatch(multi, [
    '@@ -1,3 +1,3 @@',
    ' line1',
    '-alpha = 1',
    '+alpha = 10',
    ' line3',
    '@@ -4,3 +4,3 @@',
    ' line4',
    '-beta = 2',
    '+beta = 20',
    ' line6',
  ].join('\n'));
  assert.equal(patched.ok, true, patched.error);
  assert.equal(patched.hunksApplied, 2);
  assert.ok(patched.content.includes('alpha = 10') && patched.content.includes('beta = 20'));

  // Sanity checks
  assert.match(quickSanityCheck('cfg.json', '{bad json'), /not valid JSON/);
  assert.equal(quickSanityCheck('cfg.json', '{"ok":true}'), null);
  assert.match(quickSanityCheck('game.html', '<script>alert(1)'), /mismatched <script>/);

  // Persistent shell session (POSIX)
  if (process.platform !== 'win32') {
    const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nova-sh-')));
    const subDir = path.join(tmpDir, 'sub project'); // intentionally includes space!
    fs.mkdirSync(subDir);
    try {
      const sh = createShellSession({ initialCwd: tmpDir, shellFor });
      const r1 = await sh.run('cd "sub project"');
      assert.equal(r1.err, null);
      assert.equal(sh.getCwd(), subDir, 'persistent cwd tracks cd into folder with spaces');

      const r2 = await sh.run('pwd');
      assert.equal(r2.err, null);
      assert.equal(r2.stdout.trim(), subDir);

      // Non-zero exit code preserved accurately
      const rFail = await sh.run('exit 7');
      assert.equal(rFail.err?.code, 7);

      // Process-group timeout kills spawned grandchild cleanly without hanging!
      const t0 = Date.now();
      const rTimeout = await sh.run('sleep 30 & wait', { timeoutMs: 350 });
      assert.equal(rTimeout.timedOut, true);
      assert.ok(Date.now() - t0 < 2500, 'timed out shell + background child killed cleanly');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log('v0.11.0 [4/5] 4-tier fuzzy edit, unified patch & persistent shell session: passed');
}

// ============================================================================
// [5/5] Lazy Tool Loader, Loopguard Fix, OS-Neutral Safety & Engine Wiring
// ============================================================================
{
  assert.equal(groupForTool('browser_open'), 'browser');
  assert.equal(groupForTool('vault_lookup'), 'vault');
  assert.deepEqual(detectGroupsForText('Open lichess.org and save my password to vault').sort(), ['browser', 'vault']);

  // Loopguard never blocks read-only status tools (agent_report, board_read, list_peers, enable_tools)
  const calls = { report: 0, act: 0 };
  const guarded = guardTools([
    { name: 'agent_report', execute: async () => { calls.report++; return 'working on build'; } },
    { name: 'act_in_app', execute: async () => { calls.act++; return 'In Chrome: scrolled.\nNow showing: Page'; } },
  ]);
  const rep = guarded.find((t) => t.name === 'agent_report');
  for (let i = 0; i < 6; i++) await rep.execute({ id: 'a1' });
  assert.equal(calls.report, 6, 'agent_report is never blocked by loopguard');

  const act = guarded.find((t) => t.name === 'act_in_app');
  for (let i = 0; i < 3; i++) await act.execute({ target: 'front', steps: [{ do: 'scroll', direction: 'down' }] });
  await assert.rejects(act.execute({ target: 'front', steps: [{ do: 'scroll', direction: 'down' }] }), /nothing changed after 3 tries/);

  // OS-neutral safety message (no "shuts the Mac down" on Linux!)
  const vShut = classifyCommand('shutdown -h now', os.homedir());
  assert.equal(vShut.level, 'block');
  assert.ok(!/\bMac\b/.test(vShut.reason), `safety reason should be OS-neutral, got: ${vShut.reason}`);

  // Production wiring: sidekick.mjs, agentrun.mjs, and brain.mjs all use NovaAgent (zero gg-agent Agent!)
  for (const file of ['sidekick.mjs', 'agentrun.mjs', 'brain.mjs']) {
    const src = fs.readFileSync(path.join(SIDECAR, file), 'utf8');
    assert.ok(!/import\s*\{\s*Agent\s*\}\s*from\s*['"]@kenkaiiii\/gg-agent['"]/.test(src), `${file} must not import gg-agent Agent`);
    assert.match(src, /from\s*['"]\.\/engine\.mjs['"]/, `${file} imports Nova Native Engine`);
  }

  console.log('v0.11.0 [5/5] lazy tool loader, loopguard fix, safety & native engine wiring: passed');
}

console.log('v0.11.0 tests: ALL PASSED');
