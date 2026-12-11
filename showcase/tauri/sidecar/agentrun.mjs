// One background agent, in its own process (forked by agents.mjs): a crash or a heavy task here never slows the chat.
// It talks to the sidecar over Node's IPC channel and exits when the sidecar goes away.
//
// in:  {t:'start', agent, model, content} {t:'reply', id, value} {t:'steer', text} {t:'allow', on}
// out: {t:'beat'} {t:'tick'} {t:'tool', name} {t:'ui', m} (an operator's {kind:'hands'} overlay message) {t:'turn', usage} {t:'plan', text} {t:'ask', id, question} {t:'ask_cancel', id}
//      {t:'creds', id} {t:'finish', result} {t:'end', ok, error?}
import { NovaAgent } from './engine.mjs';
import { createToolManager } from './tool-loader.mjs';
import { pointScale, registerRuntimeModels } from '@kenkaiiii/gg-core';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { CodexAgent } from './codex.mjs';
import { createHermesAgent } from './hermes.mjs';
import { agentEvents } from './agentstream.mjs';
import { createTools } from './tools.mjs';
import { guardTools } from './loopguard.mjs';
import { agentSystem, checkFinish, steersAfterTurn, toolsFor } from './agents.mjs';
import { registerCustomProviders } from './custom-providers.mjs';

registerCustomProviders();

// stdout isn't the app's protocol here, but the sidecar only reads stderr from this process.
console.log = console.info = (...a) => console.error(...a);
const send = (m, done) => { try { if (process.connected) process.send(m, done); else done?.(); } catch { done?.(); } };
if (process.send) {
  process.on('disconnect', () => process.exit(0));
  process.on('unhandledRejection', (err) => {
    console.error('[agentrun] unhandledRejection:', err?.stack ?? err);
    end(false, String(err?.message ?? err ?? 'Unhandled error').slice(0, 200));
  });
  process.on('uncaughtException', (err) => {
    console.error('[agentrun] uncaughtException:', err?.stack ?? err);
    end(false, String(err?.message ?? err ?? 'Uncaught error').slice(0, 200));
  });
}

let seq = 0;
const waiting = new Map();
// A question for the sidecar (a yes, credentials, team bus/blackboard); null when cut off or timed out.
function request(msg, signal, timeoutMs = 0) {
  return new Promise((resolve) => {
    const id = ++seq;
    let timer = null;
    const settle = (v) => {
      if (!waiting.delete(id)) return;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    waiting.set(id, settle);
    send({ ...msg, id });
    if (timeoutMs > 0) {
      timer = setTimeout(() => settle(null), timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', () => { if (waiting.has(id)) { send({ t: 'ask_cancel', id }); settle(null); } }, { once: true });
  });
}

let allow = true, agent = null, route = 'api', started = false;
const queued = [];
function steer(text, prefix = 'Message from the user while you work') {
  const t = `(${prefix}: ${text})`;
  // The API route takes it mid-run; Claude Code and Codex get it as the next turn.
  if (route === 'api' && agent?.running) agent.steer({ role: 'user', content: t });
  else queued.push(t);
}

process.on('message', (m) => {
  if (m?.t === 'start' && !started) { started = true; run(m).catch((e) => end(false, String(e?.message ?? e).slice(0, 300))); }
  else if (m?.t === 'reply') { const r = waiting.get(m.id); r?.(m.value ?? null); }
  else if (m?.t === 'steer' && typeof m.text === 'string') steer(m.text.slice(0, 4000));
  else if (m?.t === 'bus_msg' && typeof m.body === 'string') {
    const who = m.from ? `${m.from.sub || m.from.title} (${m.from.id})` : 'peer agent';
    steer(`[${m.topic || 'note'}] ${m.body.slice(0, 2000)}`, `Message from peer agent ${who}`);
  } else if (m?.t === 'allow') allow = !!m.on;
});

let ended = false;
function end(ok, error) {
  if (ended) return;
  ended = true;
  clearInterval(beat);
  send({ t: 'end', ok, ...(error ? { error } : {}) }, () => process.exit(0));
}
const beat = process.send ? setInterval(() => send({ t: 'beat' }), 15_000) : null;
if (process.send) send({ t: 'beat' });

// Old tool results and old screenshots shrink once the run outgrows its budget; when still over budget
// (or when `force` is passed on provider context overflow), drop oldest middle turns so compacted.length < msgs.length.
const sizeOf = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p?.type === 'image' ? Math.max(6000, Math.min(24000, Math.round(String(p?.data ?? '').length / 4))) : String(p?.text ?? p?.content ?? '').length + JSON.stringify(p?.args ?? '').length), 0) : 0);
const msgSize = (m) => (m.role === 'tool'
  ? (Array.isArray(m.content) ? m.content.reduce((n, r) => n + sizeOf(r?.content), 0) : sizeOf(m.content))
  : sizeOf(m.content));
export function trimRun(msgs, budgetChars, opts = {}) {
  const force = !!opts?.force;
  const totalOf = (arr) => arr.reduce((n, m) => n + msgSize(m), 0);
  if (!force && totalOf(msgs) <= budgetChars) return msgs;
  const keepImages = Math.max(2, msgs.length - 4);
  const keepText = Math.max(2, msgs.length - 12);
  const short = (c, stripImg) => {
    if (typeof c === 'string') return c.length > 300 ? `${c.slice(0, 300)}\n…(trimmed to save space; read it again if you need it)` : c;
    if (Array.isArray(c)) {
      const txt = c.filter((p) => !stripImg || p?.type !== 'image').map((p) => (p?.type === 'image' ? '[image]' : String(p?.text ?? ''))).join('\n');
      return txt.length > 300 ? `${txt.slice(0, 300)}\n…(trimmed to save space; read it again if you need it)` : (txt || '(old screenshot trimmed)');
    }
    return '';
  };
  let out = msgs.map((m, i) => {
    if (m.role === 'tool' && Array.isArray(m.content)) {
      if (i > 1 && i < keepText) return { ...m, content: m.content.map((r) => ({ ...r, content: short(r?.content, true) })) };
      if (i > 1 && i < keepImages && m.content.some((r) => Array.isArray(r?.content) && r.content.some((p) => p?.type === 'image'))) {
        return { ...m, content: m.content.map((r) => ({ ...r, content: Array.isArray(r?.content) ? r.content.filter((p) => p?.type !== 'image') : r?.content })) };
      }
    }
    return m;
  });
  // On forced context-overflow recovery (`force: true` from gg-agent), drop oldest middle messages (keeping opening brief
  // + latest turns) so gg-agent sees compacted.length < msgs.length and cleanly retries instead of overflow_compact_noop!
  if (force && out.length > 6) {
    const keepTail = Math.min(8, Math.max(4, Math.floor(out.length / 2)));
    const head = out.slice(0, 1);
    let tailStart = Math.max(1, out.length - keepTail);
    // Avoid starting tail with an orphaned tool-result message (must start on user or assistant).
    while (tailStart > 1 && out[tailStart]?.role === 'tool') tailStart--;
    if (tailStart > 1) out = [...head, ...out.slice(tailStart)];
  }
  return out;
}

async function run({ agent: a, model: md, content }) {
  allow = a.allow !== false;
  route = steersAfterTurn(md.route) ? md.route : 'api';
  let result = null;
  const usedTools = new Set();
  let visualGateNudged = false;
  const VISUAL_EXT = /\.html?$/i;
  const { tools: all, browser, desktop } = createTools({
    // The overlay hears an operator take the cursor (and where each step lands), as it does for the chat's own act_in_app.
    allowActions: () => allow, ui: (m) => { if (m?.kind === 'hands') send({ t: 'ui', m }); }, openUrl: () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: (ms) => new Date(ms).toLocaleString(),
    commitmentsText: () => '', userName: a.userName || 'The user', workdir: a.dir, own: a.dir, readOnly: () => a.readOnly ?? [], pointScale: () => pointScale(md.model ?? ''),
    // Its whole job is one request (nothing here starts a new one), so a yes covers one risky click, never the rest of the run.
    rememberAllow: false,
    ask: (opts, signal) => request({ t: 'ask', question: String(opts?.placeholder ?? '').slice(0, 300) }, signal).then((yes) => (yes ? 'yes' : null)),
    // web_search's side search runs on the same Anthropic sign-in as this agent; other providers use the keyless engines.
    sideSearch: async () => {
      if (md.provider !== 'anthropic') return null;
      if (route === 'claude-code') return { cc: md.cc, cwd: a.dir };
      const c = await request({ t: 'creds' }, null, 15_000);
      return c?.apiKey ? { apiKey: c.apiKey, baseUrl: md.baseUrl } : null;
    },
  });
  const allAgentTools = [
    ...guardTools(toolsFor(a.type, all), { headless: a.type !== 'operator' }),
    {
      name: 'list_peers', description: 'List other active and recently finished Nova background agents (their ids, roles, status, folders, and outcomes) so you can coordinate or collaborate with them.',
      parameters: z.object({}),
      execute: async () => {
        const res = await request({ t: 'board_op', op: 'peers' }, null, 8000);
        const peers = res?.peers ?? [];
        if (!peers.length) return 'No other agents right now.';
        return peers.map((p) => `- ${p.id}${p.self ? ' (you)' : ''} "${p.title}" [${p.subLabel || p.type}] state=${p.state}${p.step ? ` step="${p.step}"` : ''} dir=${p.dir}${p.outcome ? ` outcome="${p.outcome}"` : ''}`).join('\n');
      },
    },
    {
      name: 'message_agent', description: 'Send a direct message to another running Nova agent (or broadcast with to="*") so agents can collaborate, hand off findings, request fixes, or coordinate code reviews in real time. Also archives the message on the shared team blackboard.',
      parameters: z.object({
        to: z.string().min(1).max(60).describe('Target peer agent id (from list_peers), role name (e.g. "builder", "reviewer", "scout", "browser"), or "*" to broadcast to all active peers.'),
        topic: z.string().min(1).max(40).optional().describe('Short topic label like "review", "spec", "fix", "findings", "handoff".'),
        body: z.string().min(1).max(2000).describe('Clear, actionable message content (file paths, concrete findings, contract, or question).'),
      }),
      execute: async ({ to, topic = 'note', body }) => {
        const res = await request({ t: 'bus_send', to, topic, body }, null, 8000);
        if (!res?.ok) return 'Could not reach the team message bus.';
        return res.deliveredTo?.length
          ? `Delivered [${topic}] live to ${res.deliveredTo.join(', ')} (archived on blackboard as ${res.archivedKey}).`
          : `No live peer matched "${to}" right now, so posted [${topic}] to the shared blackboard (${res.archivedKey}) for peers to read via board_read.`;
      },
    },
    {
      name: 'board_write', description: 'Write a shared key/value note to the team blackboard so collaborating Nova agents can read specs, file paths, test results, or review checklists.',
      parameters: z.object({ key: z.string().min(1).max(80), value: z.string().min(1).max(4000) }),
      execute: async ({ key, value }) => {
        const res = await request({ t: 'board_op', op: 'set', key, value }, null, 8000);
        return res?.ok ? `Saved "${key}" to the shared team blackboard.` : 'Failed to write to blackboard.';
      },
    },
    {
      name: 'board_read', description: 'Read a specific key or list recent entries (optional prefix filter like "msg:" or "spec:") from the shared team blackboard.',
      parameters: z.object({ key: z.string().max(80).optional(), prefix: z.string().max(40).optional() }),
      execute: async ({ key, prefix } = {}) => {
        const res = await request({ t: 'board_op', op: 'get', ...(key ? { key } : {}), ...(prefix ? { prefix } : {}) }, null, 8000);
        if (key) return res?.entry ? `${key} (by ${res.entry.authorLabel || res.entry.author}): ${res.entry.value ?? res.entry.body ?? JSON.stringify(res.entry)}` : `No blackboard entry for "${key}".`;
        const entries = res?.entries ?? [];
        if (!entries.length) return 'Shared team blackboard is empty.';
        return entries.map((e) => `- ${e.key} (${e.authorLabel || e.fromLabel || e.author || e.from || 'agent'}): ${String(e.value ?? e.body ?? '').slice(0, 300)}`).join('\n');
      },
    },
    {
      name: 'plan', description: 'Say what you are doing now, in one short line (under 60 characters). It shows on your row in the corner of their screen. Call it at the start of each new stage.',
      parameters: z.object({ now: z.string().min(1).max(120) }),
      execute: async ({ now }) => { send({ t: 'plan', text: String(now).replace(/\s+/g, ' ').trim().slice(0, 60) }); return 'ok'; },
    },
    {
      name: 'finish', description: `Report the result, once, when the work is done (or can't be done). outcome: one plain sentence under 90 characters. report: what you found or did, plain text under 1,200 characters, answer first${a.returns === 'answer' ? ' (required: it is passed on to them)' : ' (optional)'}. place: the folder, file or http(s) web address you worked on, if any. files: what they should open, paths from your folder (files/…), each with a few words on what it is. needs_you: under 70 characters, only if they must do something. Then stop.`,
      parameters: z.object({ outcome: z.string(), report: z.string().optional(), place: z.string().optional(), files: z.array(z.object({ path: z.string(), what: z.string().optional() })).max(20).optional(), needs_you: z.string().optional() }),
      execute: async (args) => {
        // Gracefully clamp slightly long summary strings so completed work is never discarded on formatting length.
        const clamp = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
        const safeArgs = {
          ...args,
          outcome: clamp(args?.outcome, 89),
          ...(args?.needs_you != null ? { needs_you: clamp(args.needs_you, 69) } : {}),
          ...(args?.report != null ? { report: String(args.report).trim().slice(0, 1190) } : {}),
        };
        const r = checkFinish(safeArgs, { dir: a.dir, deliverTo: a.deliverTo, returns: a.returns });
        if (r.error) throw new Error(r.error);
        // Self-verification critic for real vision-capable maker runs: only gate runnable HTML pages when the model can see images!
        if (!process.env.NOVA_FAKE_AGENT && a.type === 'maker' && a.sub !== 'writer' && md.supportsImages !== false && !visualGateNudged) {
          const madeVisual = (r.result.files ?? []).some((f) => VISUAL_EXT.test(f.name || f.rel || ''));
          const didVisual = usedTools.has('browser_open') || usedTools.has('browser_snapshot') || usedTools.has('desktop_run') || usedTools.has('desktop_screenshot');
          if (madeVisual && !didVisual) {
            visualGateNudged = true;
            throw new Error('Visual verification required before finishing: inspect your HTML page/game in Nova Browser (browser_open) to verify rendering and zero console errors, fix any flaws, and then call finish.');
          }
        }
        result = r.result;
        send({ t: 'finish', result });
        return 'Saved: that is what they see. You are done; stop now and write nothing more.';
      },
    },
  ];
  // Lean toolset for coding/research/organizer agents: defer bulky browser/desktop/skills schemas behind enable_tools
  // unless the brief explicitly requests them, cutting per-turn prompt bloat by >50% on open-weight models!
  const useLazyTools = a.type === 'maker' || a.type === 'researcher' || a.type === 'organizer';
  const toolMgr = useLazyTools
    ? createToolManager({
      allTools: allAgentTools,
      deferredGroups: ['browser', 'desktop', 'skills'],
      onChange: (next) => { agent?.setTools?.(next); },
    })
    : null;
  if (toolMgr) {
    // Only pre-unlock groups explicitly mentioned in the user's brief (never pre-load desktop/browser for pure coding).
    const briefText = typeof content === 'string' ? content : (Array.isArray(content) ? content.map((p) => p?.text ?? '').join(' ') : '');
    if (/\b(virtual desktop|xvfb|desktop_open|desktop_run|pygame|tkinter|gui app)\b/i.test(briefText)) toolMgr.unlock(['desktop']);
    if (/\b(browser|lichess|chess|itch\.io|gmail|youtube|login|sign in)\b/i.test(briefText)) toolMgr.unlock(['browser']);
  }
  const tools = toolMgr ? toolMgr.activeTools() : allAgentTools;
  if (md.modelInfo) registerRuntimeModels([md.modelInfo]);
  const ctl = new AbortController();
  const budget = (md.budget ?? 150_000) * 4;
  const common = {
    model: md.model, system: agentSystem(a.type, { dir: a.dir, userName: a.userName, deliverTo: a.deliverTo, returns: a.returns, sub: a.sub ?? null }), tools, maxTurns: a.maxTurns ?? 120,
    thinking: md.thinking ?? undefined, signal: ctl.signal, priorMessages: [], transformContext: (msgs, opts) => trimRun(msgs, budget, opts),
  };
  const Fake = process.env.NOVA_FAKE_AGENT ? (await import(pathToFileURL(process.env.NOVA_FAKE_AGENT).href)).default : null;
  if (Fake) agent = new Fake({ ...common, provider: md.provider });
  else if (route === 'claude-code') agent = new ClaudeCodeAgent({ ...common, executable: md.cc.executable, env: md.cc.env, cwd: a.dir });
  else if (route === 'codex') agent = new CodexAgent({ ...common, codex: md.codex, cwd: a.dir, write: () => allow && (a.type === 'maker' || a.type === 'organizer') });
  else if (md.provider === 'hermes' || route === 'hermes') {
    agent = createHermesAgent({ system: common.system, cwd: a.dir, allowActions: () => allow, tools: allAgentTools, signal: ctl.signal, session: `nova-agent-${a.id}` });
  } else {
    agent = new NovaAgent({
      ...common, provider: md.provider, baseUrl: md.baseUrl, transportSessionId: a.id ? `nova-agent-${a.id}` : undefined,
      ...(md.supportsImages === false ? { supportsImages: false } : {}),
      deferredToolHint: (name) => toolMgr?.hintFor(name) ?? null,
      resolveCredentials: async () => {
        const c = await request({ t: 'creds' }, null, 15_000);
        if (!c?.apiKey && md.provider !== 'local') throw new Error(c?.error || 'No sign-in for this model.');
        return { apiKey: c?.apiKey || 'local', ...(c?.accountId !== undefined ? { accountId: c.accountId } : {}) };
      },
    });
  }

  let lastTick = 0, outOfTurns = false, inTool = 0, lastText = '';
  const activeToolNames = new Map();
  const detailOf = (name, args = {}) => {
    const a0 = args && typeof args === 'object' ? args : {};
    if (name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'patch_file') return `${name}: ${path.basename(String(a0.path ?? ''))}`;
    if (name === 'enable_tools') return `unlock: ${(Array.isArray(a0.groups) ? a0.groups : []).join(', ')}`;
    if (name === 'run_command') return `run: ${String(a0.command ?? '').slice(0, 60)}`;
    if (name === 'web_search') return `search: ${String(a0.query ?? '').slice(0, 50)}`;
    if (name === 'web_fetch' || name === 'browser_open') return `${name}: ${String(a0.url ?? '').slice(0, 60)}`;
    if (name === 'message_agent') return `msg -> ${a0.to ?? '*'}: ${String(a0.topic ?? 'note')}`;
    if (name === 'board_write' || name === 'board_read') return `${name}: ${String(a0.key ?? a0.prefix ?? 'all')}`;
    return name;
  };
  const tick = () => { const n = Date.now(); if (n - lastTick > 5000) { lastTick = n; send({ t: 'tick' }); } };
  // Keep alive while a long-running shell/build/fetch tool is actively running so stuckMs doesn't kill active work.
  const toolPulse = setInterval(() => { if (inTool > 0) send({ t: 'tick' }); }, 15_000);
  const once = async (input) => {
    let cur = '';
    for await (const e of agentEvents(agent.prompt(input))) {
      if (e.type === 'text_delta') { cur += e.text ?? ''; tick(); }
      else if (e.type === 'thinking_delta' || e.type === 'toolcall_delta' || e.type === 'keepalive') tick();
      else if (e.type === 'retry') { tick(); send({ t: 'retry', reason: String(e.reason ?? e.message ?? 'Retrying…').slice(0, 90) }); }
      else if (e.type === 'tool_call_start') {
        inTool++; usedTools.add(e.name);
        if (e.toolCallId) activeToolNames.set(e.toolCallId, e.name);
        send({ t: 'tool', phase: 'start', name: e.name, detail: detailOf(e.name, e.args) });
      } else if (e.type === 'tool_call_end') {
        inTool = Math.max(0, inTool - 1);
        const nm = activeToolNames.get(e.toolCallId) || e.name || 'tool';
        activeToolNames.delete(e.toolCallId);
        send({ t: 'tool', phase: 'end', name: nm, ok: !e.isError, ms: e.durationMs ?? null, detail: e.isError ? `${nm} failed: ${String(e.result ?? '').slice(0, 60)}` : `${nm} ok` });
      } else if (e.type === 'server_tool_call') send({ t: 'tool', phase: 'start', name: 'web_search', detail: 'web_search' });
      else if (e.type === 'server_tool_result') tick();
      else if (e.type === 'turn_end') {
        if (cur.trim()) lastText = cur.trim();
        cur = '';
        const u = e.usage ?? {}; send({ t: 'turn', usage: { in: (u.inputTokens ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), out: u.outputTokens ?? 0 } });
      }
      else if (e.type === 'max_turns') outOfTurns = true;
      else if (e.type === 'error') throw e.error;
    }
    if (cur.trim()) lastText = cur.trim();
  };
  try {
    await once(content);
    // Claude Code and Codex have no mid-run steering: what was said meanwhile is the next turn.
    while (queued.length && !outOfTurns) await once(queued.splice(0).join('\n'));
    if (!result && !outOfTurns) await once('(You stopped without calling finish. Call finish now with what you made. If you couldn\'t make it, finish with an outcome that says so in plain words.)');
    // Fallback synthesis: if the agent produced real files or a substantive reply (even if it hit max turns!), salvage its work.
    if (!result) {
      const filesDir = path.join(a.dir, 'files');
      let madeFiles = [];
      try {
        if (fs.existsSync(filesDir)) {
          madeFiles = fs.readdirSync(filesDir).slice(0, 20).map((name) => ({ path: `files/${name}`, what: name }));
        }
      } catch {}
      const cleanText = lastText.replace(/\s+/g, ' ').trim();
      if (madeFiles.length || cleanText.length >= 20) {
        const outcome = (cleanText.split(/(?<=[.!?])\s+/)[0] || `Completed ${a.title || 'task'}`).slice(0, 88);
        const syn = checkFinish({
          outcome,
          report: cleanText ? cleanText.slice(0, 1180) : (a.returns === 'answer' ? outcome : undefined),
          files: madeFiles,
        }, { dir: a.dir, deliverTo: a.deliverTo, returns: a.returns });
        if (syn.result) { result = syn.result; send({ t: 'finish', result }); }
      }
    }
  } finally {
    clearInterval(toolPulse);
    // Keep Nova Browser open when the dedicated browser subagent finishes so the user can see the live result or continue playing!
    await Promise.all([a.type === 'browser' ? Promise.resolve() : browser?.close().catch(() => {}), desktop?.close().catch(() => {})]);
  }
  if (result) return end(true);
  end(false, outOfTurns ? `Used all its ${common.maxTurns} turns` : 'Ended without a result');
}
