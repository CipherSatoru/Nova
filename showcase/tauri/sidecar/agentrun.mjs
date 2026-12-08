// One background agent, in its own process (forked by agents.mjs): a crash or a heavy task here never slows the chat.
// It talks to the sidecar over Node's IPC channel and exits when the sidecar goes away.
//
// in:  {t:'start', agent, model, content} {t:'reply', id, value} {t:'steer', text} {t:'allow', on}
// out: {t:'beat'} {t:'tick'} {t:'tool', name} {t:'ui', m} (an operator's {kind:'hands'} overlay message) {t:'turn', usage} {t:'plan', text} {t:'ask', id, question} {t:'ask_cancel', id}
//      {t:'creds', id} {t:'finish', result} {t:'end', ok, error?}
import { Agent } from '@kenkaiiii/gg-agent';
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
process.on('disconnect', () => process.exit(0));
process.on('unhandledRejection', (err) => {
  console.error('[agentrun] unhandledRejection:', err?.stack ?? err);
  end(false, String(err?.message ?? err ?? 'Unhandled error').slice(0, 200));
});
process.on('uncaughtException', (err) => {
  console.error('[agentrun] uncaughtException:', err?.stack ?? err);
  end(false, String(err?.message ?? err ?? 'Uncaught error').slice(0, 200));
});

let seq = 0;
const waiting = new Map();
// A question for the sidecar (a yes, credentials); null when the call is cut off.
function request(msg, signal) {
  return new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    send({ ...msg, id });
    signal?.addEventListener('abort', () => { if (waiting.delete(id)) { send({ t: 'ask_cancel', id }); resolve(null); } }, { once: true });
  });
}

let allow = true, agent = null, route = 'api', started = false;
const queued = [];
function steer(text) {
  const t = `(Message from the user while you work: ${text})`;
  // The API route takes it mid-run; Claude Code and Codex get it as the next turn.
  if (route === 'api' && agent?.running) agent.steer({ role: 'user', content: t });
  else queued.push(t);
}

process.on('message', (m) => {
  if (m?.t === 'start' && !started) { started = true; run(m).catch((e) => end(false, String(e?.message ?? e).slice(0, 300))); }
  else if (m?.t === 'reply') { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.value ?? null); }
  else if (m?.t === 'steer' && typeof m.text === 'string') steer(m.text.slice(0, 4000));
  else if (m?.t === 'allow') allow = !!m.on;
});

let ended = false;
function end(ok, error) {
  if (ended) return;
  ended = true;
  clearInterval(beat);
  send({ t: 'end', ok, ...(error ? { error } : {}) }, () => process.exit(0));
}
const beat = setInterval(() => send({ t: 'beat' }), 15_000);
send({ t: 'beat' });

// Old tool results shrink once the run outgrows its budget; the brief and the latest turns stay whole.
const sizeOf = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p?.type === 'image' ? 6000 : String(p?.text ?? p?.content ?? '').length + JSON.stringify(p?.args ?? '').length), 0) : 0);
const msgSize = (m) => (m.role === 'tool' ? m.content.reduce((n, r) => n + sizeOf(r.content), 0) : sizeOf(m.content));
export function trimRun(msgs, budgetChars) {
  if (msgs.reduce((n, m) => n + msgSize(m), 0) <= budgetChars) return msgs;
  const keep = msgs.length - 12;
  const short = (c) => { const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : ''); return t.length > 300 ? `${t.slice(0, 300)}\n…(trimmed to save space; read it again if you need it)` : t; };
  return msgs.map((m, i) => (m.role === 'tool' && i > 1 && i < keep ? { ...m, content: m.content.map((r) => ({ ...r, content: short(r.content) })) } : m));
}

async function run({ agent: a, model: md, content }) {
  allow = a.allow !== false;
  route = steersAfterTurn(md.route) ? md.route : 'api';
  let result = null;
  const usedTools = new Set();
  let visualGateNudged = false;
  const VISUAL_EXT = /\.(html?|jsx|tsx|vue|svelte|css|svg)$/i;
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
      const c = await request({ t: 'creds' });
      return c?.apiKey ? { apiKey: c.apiKey, baseUrl: md.baseUrl } : null;
    },
  });
  const tools = [
    ...guardTools(toolsFor(a.type, all), { headless: a.type !== 'operator' }),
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
        // Self-verification critic for real maker runs: if visual/web/UI files were built without any visual check or test run, nudge once!
        if (!process.env.NOVA_FAKE_AGENT && a.type === 'maker' && !visualGateNudged) {
          const madeVisual = (r.result.files ?? []).some((f) => VISUAL_EXT.test(f.name || f.rel || ''));
          const didVisual = usedTools.has('browser_open') || usedTools.has('browser_snapshot') || usedTools.has('desktop_run') || usedTools.has('desktop_screenshot');
          if (madeVisual && !didVisual) {
            visualGateNudged = true;
            throw new Error('Visual verification required before finishing: serve your web/game/UI file locally and open it in Nova Browser (browser_open) to inspect the rendered screenshot and console errors (or use desktop_run/desktop_screenshot for native GUIs), test interactions, fix any visual or runtime flaws, and then call finish.');
          }
        }
        result = r.result;
        send({ t: 'finish', result });
        return 'Saved: that is what they see. You are done; stop now and write nothing more.';
      },
    },
  ];
  if (md.modelInfo) registerRuntimeModels([md.modelInfo]);
  const ctl = new AbortController();
  const budget = (md.budget ?? 150_000) * 4;
  const common = {
    model: md.model, system: agentSystem(a.type, { dir: a.dir, userName: a.userName, deliverTo: a.deliverTo, returns: a.returns }), tools, maxTurns: a.maxTurns ?? 120,
    thinking: md.thinking ?? undefined, signal: ctl.signal, priorMessages: [], transformContext: (msgs) => trimRun(msgs, budget),
  };
  const Fake = process.env.NOVA_FAKE_AGENT ? (await import(pathToFileURL(process.env.NOVA_FAKE_AGENT).href)).default : null;
  if (Fake) agent = new Fake({ ...common, provider: md.provider });
  else if (route === 'claude-code') agent = new ClaudeCodeAgent({ ...common, executable: md.cc.executable, env: md.cc.env, cwd: a.dir });
  else if (route === 'codex') agent = new CodexAgent({ ...common, codex: md.codex, cwd: a.dir, write: () => allow && (a.type === 'maker' || a.type === 'organizer') });
  else if (md.provider === 'hermes' || route === 'hermes') {
    agent = createHermesAgent({ system: common.system, cwd: a.dir, allowActions: () => allow, tools });
  } else {
    agent = new Agent({
      ...common, provider: md.provider, maxTurnExtensions: 0, baseUrl: md.baseUrl, transportSessionId: a.id ? `nova-agent-${a.id}` : undefined,
      resolveCredentials: async () => {
        const c = await request({ t: 'creds' });
        if (!c?.apiKey) throw new Error(c?.error || 'No sign-in for this model.');
        return { apiKey: c.apiKey, ...(c.accountId !== undefined ? { accountId: c.accountId } : {}) };
      },
    });
  }

  let lastTick = 0, outOfTurns = false, inTool = 0, lastText = '';
  const tick = () => { const n = Date.now(); if (n - lastTick > 5000) { lastTick = n; send({ t: 'tick' }); } };
  // Keep alive while a long-running shell/build/fetch tool is actively running so stuckMs doesn't kill active work.
  const toolPulse = setInterval(() => { if (inTool > 0) send({ t: 'tick' }); }, 15_000);
  const once = async (input) => {
    let cur = '';
    for await (const e of agentEvents(agent.prompt(input))) {
      if (e.type === 'text_delta') { cur += e.text ?? ''; tick(); }
      else if (e.type === 'thinking_delta' || e.type === 'toolcall_delta') tick();
      else if (e.type === 'tool_call_start') { inTool++; usedTools.add(e.name); send({ t: 'tool', name: e.name }); }
      else if (e.type === 'tool_call_end') { inTool = Math.max(0, inTool - 1); tick(); }
      else if (e.type === 'server_tool_call') send({ t: 'tool', name: 'web_search' });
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
    // Fallback synthesis: if the agent produced real files or a substantive reply without calling finish, keep its work.
    if (!result && !outOfTurns) {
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
