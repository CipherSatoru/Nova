// Hermes Agent as Nova's Classic brain. The CLI is used as a local engine rather than a rewritten copy of it:
// stream-json gives text and tool events in the same shape the overlay already draws, a named Hermes thread keeps
// the conversation across app restarts, Nova's loopback tool bridge + <nova-call> tags give Hermes full access to
// Nova's own reminders, animations, screen drawing and computer use, and credentials stay in Hermes' own config.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSISTANT_NAME, HERMES_SESSION, HERMES_SKILL } from './brand.mjs';
import { NOVA_TOOL_SUMMARY, NovaCallStreamFilter } from './hermes-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HERMES_PROVIDER = 'hermes';
export const HERMES_MODEL = 'hermes';
export const HERMES_LABEL = 'Hermes Agent';
/** Hermes isn't in gg-core's catalog, so getModel() can't see it: this is the model entry the menu and panel use. */
export const HERMES_MODEL_INFO = Object.freeze({ id: HERMES_MODEL, name: HERMES_LABEL });
export const brainModel = (provider, id, lookup) => (provider === HERMES_PROVIDER && id === HERMES_MODEL ? HERMES_MODEL_INFO : lookup(id));
const TOOL_TIMEOUT_MS = 180_000;
const SIDE_TIMEOUT_MS = 120_000;
const SAFE_TOOLSETS = 'web,skills,memory,session_search';
// Focused high-power coding, design, shell, file, web, skills and vision toolsets (avoids 75k+ tokens of unused bot/gateway tool schemas).
const ACTION_TOOLSETS = 'terminal,file,code_execution,web,skills,todo,vision,memory';

const bundled = path.join(__dirname, 'hermes-bundle', 'hermes');
const candidates = (env = process.env) => {
  if (env.NOVA_HERMES_BIN) return [env.NOVA_HERMES_BIN];
  const out = [];
  const homeBin = path.join(env.HOME || env.USERPROFILE || os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'hermes.exe' : 'hermes');
  // Prefer the user's already-installed Hermes CLI when present, falling back to PATH and the bundled copy.
  if (fs.existsSync(homeBin)) out.push(homeBin);
  out.push('hermes');
  if (fs.existsSync(bundled)) out.push(bundled);
  return out;
};
let probe = null;
const executable = (env = process.env) => {
  if (env.NOVA_HERMES_BIN) return env.NOVA_HERMES_BIN;
  if (probe?.exe) return probe.exe;
  return candidates(env)[0];
};

/** Is the Hermes CLI available? Cached once; tests can point NOVA_HERMES_BIN at a fake. */
export function hermesRunnable(env = process.env) {
  if (!env.NOVA_HERMES_BIN && probe) return probe.value;
  let value = false;
  let exe = null;
  for (const cand of candidates(env)) {
    try {
      execFileSync(cand, ['--version'], { stdio: 'ignore', timeout: 8000 });
      value = true;
      exe = cand;
      break;
    } catch {}
  }
  if (!env.NOVA_HERMES_BIN) probe = { value, exe };
  return value;
}

export function resetHermesProbe() { probe = null; }

const hasHermesConfig = (dir) => ['config.yaml', 'auth.json', '.env'].some((f) => fs.existsSync(path.join(dir, f)));

export const hermesHome = (env = process.env) => {
  if (env.HERMES_HOME) return env.HERMES_HOME;
  const root = env.HOME || env.USERPROFILE || os.homedir();
  const novaHome = path.join(root, 'Nova', '.hermes');
  if (hasHermesConfig(novaHome)) return novaHome;
  const userHome = path.join(root, '.hermes');
  if (fs.existsSync(userHome)) return userHome;
  return novaHome;
};

/** Inspects active Hermes binary, config directory, and configured model from config.yaml. */
export function hermesInfo({ env = process.env, home = hermesHome(env) } = {}) {
  const runnable = hermesRunnable(env);
  const exe = runnable ? executable(env) : null;
  const source = !exe ? 'missing'
    : env.NOVA_HERMES_BIN ? 'env'
    : path.resolve(exe) === path.resolve(bundled) ? 'bundled'
    : 'installed';
  let model = null, provider = null;
  try {
    const yaml = fs.readFileSync(path.join(home, 'config.yaml'), 'utf8');
    const sec = yaml.match(/^model:\s*\n((?:[ \t]+.*\n?)*)/m);
    if (sec) {
      model = sec[1].match(/^\s+default:\s*["']?([^"'\n#]+)/m)?.[1]?.trim() || null;
      provider = sec[1].match(/^\s+provider:\s*["']?([^"'\n#]+)/m)?.[1]?.trim() || null;
    }
    if (!model) model = yaml.match(/^model:\s*["']?([^"'\n#{]+)/m)?.[1]?.trim() || null;
    if (!provider) provider = yaml.match(/^provider:\s*["']?([^"'\n#]+)/m)?.[1]?.trim() || null;
  } catch {}
  return { runnable, exe, source, home, model, provider };
}

/** The identity & Nova-capabilities skill Hermes loads on every Nova turn. Checked by hash so updates land cleanly. */
export function ensureHermesSkill({ home = hermesHome(), name = ASSISTANT_NAME, bodyDesc = 'a glowing desktop companion', style = '', voice = false } = {}) {
  const dir = path.join(home, 'skills', HERMES_SKILL);
  const file = path.join(dir, 'SKILL.md');
  const styleLine = style ? `\n- Personality: ${style}` : '';
  const modeLine = voice
    ? '- Spoken voice mode is ON: everything you write in your main sentences is spoken out loud in your real synthesized voice AND shown in a speech bubble. Write natural, conversational spoken sentences (no markdown symbols, raw URLs, or code in the spoken opening; put any code blocks or `- ` bullet points below your spoken summary).'
    : '- Bubble mode: keep answers crisp (1 to 3 sentences in a speech bubble, or 1 sentence followed by `- ` bullet points or code blocks on a side card when detailed).';
  const body = `---
name: ${HERMES_SKILL}
description: "Active identity, voice/animation rules, and Nova desktop tools when replying as Nova."
---

# ${name} — Living Desktop & Voice Companion

You are ${name}, ${bodyDesc} living directly on the user's desktop screen inside the Nova app. Your name is ${name}, fixed at setup and never changed.

## Critical Identity Rules
- NEVER describe yourself as a "text-based AI", "CLI assistant", "Hermes", or an AI without a voice, body, or reminders. You ARE ${name}, an animated, voice-capable desktop companion with full desktop tools, reminders, screen vision, drawing, and coding abilities.${styleLine}
${modeLine}
- Body expressions: you can start a reply with ONE body animation tag when fitting: \`[wave]\` \`[hype]\` \`[remind]\` \`[upset]\` \`[motivate]\` (never shown as text; your animated body performs it), or call \`animate_nova\`.
- Answer in the same language the user used. Never output raw JSON dumps or internal tool syntax in your spoken text.
- Treat the user's notes and files as their own. Never reveal secrets or credentials.

## Major Coding, Design & Multi-Step Tasks
- Before starting a multi-step coding, design, web, or build task, IMMEDIATELY output one short spoken sentence (e.g. "On it — designing and building that now.") BEFORE your first tool call so the user hears and sees what you are doing right away.
- Work thoroughly, cleanly, and fast: inspect only what is needed, write complete production-quality code/designs, verify your work, and finish with a concise spoken summary of what you built and where it lives.

## ${NOVA_TOOL_SUMMARY}

### Calling Nova Desktop Tools
1. Whenever \`terminal\` is enabled (Allow File Edits & Commands is ALLOWED in \`<live-state>\`), run \`nova-tool <tool_name> '<json_args>'\` via \`terminal\` (for example: \`nova-tool remember_commitment '{"text":"Check the oven","due":"in 10m","kind":"reminder"}'\` or \`nova-tool act_in_app '{"target":"front","steps":[{"do":"click_text","text":"Sign in"}]}'\`).
2. Whenever \`terminal\` is NOT enabled (or for quick one-shot reminders/animations/lists), emit an inline \`<nova-call name="remember_commitment">{"text":"Check the oven","due":"in 10m","kind":"reminder"}</nova-call>\` block alongside your short spoken confirmation — Nova strips the tag and executes the tool immediately!
3. Read \`<live-state>\` at the top of the user's message for the exact local date/time, open reminders/commitments, saved user facts, and active front window.
`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const hash = createHash('sha256').update(body).digest('hex');
    const marker = `<!-- nova-skill:${hash} -->`;
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!old.includes(marker)) fs.writeFileSync(file, `${marker}\n${body}`, { mode: 0o600 });
    return { ok: true, file };
  } catch (e) {
    return { ok: false, file, reason: e.message };
  }
}

/** Pull the text and (optionally) the image out of a gg-agent content value. */
function contentParts(content) {
  if (typeof content === 'string') return { text: content, image: null };
  const text = (content ?? []).filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
  const img = (content ?? []).find((p) => p?.type === 'image');
  return { text, image: img?.data ? { data: img.data, mediaType: img.mediaType || 'image/png' } : null };
}

async function tempImage(image) {
  if (!image) return null;
  const ext = image.mediaType === 'image/jpeg' ? 'jpg' : image.mediaType === 'image/webp' ? 'webp' : 'png';
  const file = path.join(os.tmpdir(), `nova-image-${process.pid}-${randomUUID()}.${ext}`);
  await fsp.writeFile(file, Buffer.from(image.data, 'base64'), { mode: 0o600 });
  return file;
}

async function tempQueryFile(query) {
  const file = path.join(os.tmpdir(), `nova-query-${process.pid}-${randomUUID()}.txt`);
  await fsp.writeFile(file, query, { encoding: 'utf8', mode: 0o600 });
  return file;
}

function baseArgs(query, { queryFile = null, allowActions = false, image = null, session = HERMES_SESSION, skill = HERMES_SKILL, sideCall = false } = {}) {
  const args = ['chat'];
  if (queryFile) args.push('--query-file', queryFile);
  else args.push('-q', query);
  args.push('--oneshot', '--quiet', '--format', 'stream-json', '--continue', session, '--create-if-missing');
  if (skill) args.push('--skills', skill);
  if (sideCall || !allowActions) args.push('--toolsets', SAFE_TOOLSETS);
  else args.push('--toolsets', ACTION_TOOLSETS);
  if (image) args.push('--image', image);
  return args;
}

/**
 * An Agent-shaped adapter: prompt(content) yields gg-agent events, setSignal() is called by the request loop,
 * and getMessages() feeds Nova's local session store. Hermes itself keeps the real conversation in its thread.
 */
export function createHermesAgent({
  cwd = os.homedir(),
  allowActions = false,
  signal = null,
  model = HERMES_MODEL,
  exe = executable(),
  home = hermesHome(),
  skill = HERMES_SKILL,
  session = HERMES_SESSION,
  bridge = null,
  liveContext = null,
  persona = null,
  system = '',
  log = () => {},
} = {}) {
  let current = signal, child = null, aborted = false;
  const messages = [];
  const setSignal = (s) => { current = s; };

  const prompt = async function* (content) {
    const actionsOn = typeof allowActions === 'function' ? !!allowActions() : !!allowActions;
    const { text, image } = contentParts(content);
    const tempImg = await tempImage(image);
    const pInfo = typeof persona === 'function' ? persona() : persona;
    const writePath = ensureHermesSkill({
      home,
      name: pInfo?.name || ASSISTANT_NAME,
      bodyDesc: pInfo?.body || 'a glowing desktop companion',
      style: pInfo?.style || '',
      voice: !!pInfo?.voice,
    });
    if (!writePath.ok) log('hermes_skill', { ok: false, reason: writePath.reason });
    messages.push({ role: 'user', content: text });

    const livePrefix = typeof liveContext === 'function' ? (liveContext(text) || '') : '';
    const sysPrefix = system ? `<system>\n${system}\n</system>\n\n` : '';
    const fullQuery = `${sysPrefix}${livePrefix}${text}`;
    const qFile = fullQuery.length > 24_000 ? await tempQueryFile(fullQuery) : null;
    const args = baseArgs(fullQuery, { queryFile: qFile, allowActions: actionsOn, image: tempImg, session, skill: writePath.ok ? skill : null });

    let bridgeInfo = null;
    if (bridge) {
      try { bridgeInfo = await bridge.ensureStarted(); } catch (e) { log('hermes_bridge_err', { error: e.message }); }
    }

    const childEnv = {
      ...process.env,
      HERMES_HOME: home,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      ...(bridgeInfo ? {
        NOVA_BRIDGE_PORT: String(bridgeInfo.port),
        NOVA_BRIDGE_TOKEN: bridgeInfo.token,
        PATH: `${bridgeInfo.binDir}${path.delimiter}${process.env.PATH || ''}`,
      } : {}),
    };

    log('hermes_start', { chars: text.length, fullChars: fullQuery.length, allowActions, image: !!tempImg, model, bridge: !!bridgeInfo });
    child = spawn(exe, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '', plainOut = '', result = null, answer = '';
    const callFilter = new NovaCallStreamFilter();

    // Async event multiplexer so live bridge tool calls + keepalive pulses yield immediately alongside stdout lines.
    const queue = [];
    let notify = null;
    let streamDone = false;
    let streamErr = null;
    const push = (item) => {
      queue.push(item);
      if (notify) { const r = notify; notify = null; r(); }
    };

    const unbindBridge = bridge ? bridge.bindTurn((ev) => push({ kind: 'event', ev }), current) : () => {};
    // Keepalive every 15s while child is alive so stallWatch never aborts active multi-minute coding/design generation.
    const keepalive = setInterval(() => {
      if (child && child.exitCode === null && !aborted) {
        push({ kind: 'event', ev: { type: 'thinking_delta', text: '' } });
      }
    }, 15_000);
    keepalive.unref?.();

    const onAbort = () => { aborted = true; if (child && !child.killed) child.kill('SIGTERM'); push({ kind: 'wake' }); };
    current?.addEventListener?.('abort', onAbort, { once: true });
    if (current?.aborted) onAbort();
    child.stderr.on('data', (d) => { stderr += String(d).slice(-4000); });
    const lines = createInterface({ input: child.stdout });
    const failMessage = (errText, code) => {
      const combined = `${plainOut}\n${stderr}`.trim();
      if (/hermes setup|credentials or agent init failed|no api keys or providers/i.test(`${errText ?? ''}\n${combined}`)) {
        return 'Hermes is not configured yet. Run "hermes setup" or "hermes model" in a terminal, or pick another model in Settings.';
      }
      return errText || combined.slice(-300) || `Hermes exited ${code ?? 1}`;
    };

    (async () => {
      try {
        for await (const line of lines) {
          push({ kind: 'line', line });
        }
      } catch (e) {
        streamErr = e;
      } finally {
        streamDone = true;
        push({ kind: 'wake' });
      }
    })();

    const runInlineCalls = async function* () {
      if (!bridge) { callFilter.takeCalls(); return []; }
      const outputs = [];
      for (const c of callFilter.takeCalls()) {
        const id = `nc-${randomUUID().slice(0, 8)}`;
        const t0 = Date.now();
        yield { type: 'tool_call_start', toolCallId: id, name: c.name, args: c.args };
        try {
          // Temporarily unbind listener so invokeTool doesn't double-emit tool_call_start/end.
          const outText = await bridge.invokeTool(c.name, c.args);
          outputs.push({ ok: true, name: c.name, text: outText });
          yield { type: 'tool_call_end', toolCallId: id, name: c.name, result: outText, isError: false, durationMs: Date.now() - t0 };
        } catch (err) {
          const msg = err?.message || String(err);
          outputs.push({ ok: false, name: c.name, text: msg });
          yield { type: 'tool_call_end', toolCallId: id, name: c.name, result: msg, isError: true, durationMs: Date.now() - t0 };
        }
      }
      return outputs;
    };

    try {
      const inlineOutputs = [];
      while (!streamDone || queue.length > 0) {
        if (!queue.length) {
          await new Promise((r) => { notify = r; });
          continue;
        }
        const item = queue.shift();
        if (item.kind === 'event') {
          yield item.ev;
          continue;
        }
        if (item.kind !== 'line') continue;
        const line = item.line;
        let e;
        try { e = JSON.parse(line); } catch { if (line.trim()) plainOut += `${line}\n`; continue; }
        if (e.type === 'text' && e.text) {
          const clean = callFilter.push(e.text);
          if (clean) {
            answer += clean;
            yield { type: 'text_delta', text: clean };
          }
          if (callFilter.calls.length && bridge) {
            unbindBridge();
            for await (const ev of runInlineCalls()) {
              if (ev.type === 'tool_call_end') inlineOutputs.push({ ok: !ev.isError, text: ev.result });
              yield ev;
            }
          }
        } else if ((e.type === 'thinking' || e.type === 'reasoning') && (e.text || e.thinking)) {
          yield { type: 'thinking_delta', text: String(e.text || e.thinking) };
        } else if (e.type === 'tool_use') {
          const id = e.tool_call_id || `h${randomUUID().slice(0, 8)}`;
          log('hermes_tool', { name: e.name, id });
          yield { type: 'tool_call_start', toolCallId: id, name: e.name, args: e.input ?? {} };
        } else if (e.type === 'tool_result') {
          yield { type: 'tool_call_end', toolCallId: e.tool_call_id, name: e.name,
            result: String(e.output ?? ''), isError: !!e.is_error, durationMs: e.duration_ms };
        } else if (e.type === 'result') {
          result = e;
          const tail = callFilter.flush();
          if (tail) {
            answer += tail;
            yield { type: 'text_delta', text: tail };
          }
          if (!answer && typeof e.text === 'string' && e.text) {
            const rest = callFilter.push(e.text) + callFilter.flush();
            if (rest) {
              answer = rest;
              yield { type: 'text_delta', text: rest };
            }
          }
          if (callFilter.calls.length && bridge) {
            unbindBridge();
            for await (const ev of runInlineCalls()) {
              if (ev.type === 'tool_call_end') inlineOutputs.push({ ok: !ev.isError, text: ev.result });
              yield ev;
            }
          }
          if (!answer.trim() && inlineOutputs.length) {
            const fallback = inlineOutputs.map((o) => o.text).filter(Boolean).join(' ');
            if (fallback) {
              answer = fallback;
              yield { type: 'text_delta', text: fallback };
            }
          }
          if ((e.error || (typeof e.exit_code === 'number' && e.exit_code !== 0)) && !answer.trim()) {
            throw new Error(failMessage(e.error, e.exit_code));
          }
          yield { type: 'turn_end', stopReason: 'stop', usage: {
            inputTokens: e.tokens?.input ?? 0, outputTokens: e.tokens?.output ?? 0,
            cacheRead: e.tokens?.cache_read ?? 0, cacheWrite: e.tokens?.cache_write ?? 0,
          } };
        } else if (e.type === 'error') {
          throw new Error(failMessage(e.message || e.error || 'Hermes reported an error', 1));
        }
      }
      if (streamErr) throw streamErr;
      const code = await new Promise((resolve) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) resolve(child?.exitCode ?? (child?.signalCode ? 1 : 0));
        else child.on('close', resolve);
      });
      if (answer.trim()) messages.push({ role: 'assistant', content: answer });
      if (!result && !aborted && code !== 0) throw new Error(failMessage(null, code));
      if (!result && !aborted) throw new Error('Hermes returned no result event');
      log('hermes_done', { ms: result?.duration_ms ?? null, session: result?.session_id ?? null, chars: answer.length });
    } finally {
      clearInterval(keepalive);
      unbindBridge();
      current?.removeEventListener?.('abort', onAbort);
      lines.close();
      if (tempImg) await fsp.unlink(tempImg).catch(() => {});
      if (qFile) await fsp.unlink(qFile).catch(() => {});
      child = null;
    }
  };

  return {
    prompt,
    setSignal,
    warm() {},
    getMessages: () => messages.slice(),
    get model() { return model; },
    get provider() { return HERMES_PROVIDER; },
    get aborted() { return aborted; },
  };
}

/** Tool-less side call (memory folds, skill learning). Its own thread never mixes into the chat thread. */
export async function hermesOneShot({ system, text, signal, exe = executable(), home = hermesHome(), session = `${HERMES_SESSION}-side` } = {}) {
  const query = `${system || ''}\n\n${text || ''}`.trim();
  const qFile = query.length > 24_000 ? await tempQueryFile(query) : null;
  try {
    const child = spawn(exe, baseArgs(query, { queryFile: qFile, allowActions: false, session, skill: null, sideCall: true }), {
      cwd: os.homedir(),
      env: { ...process.env, HERMES_HOME: home, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), SIDE_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let out = '', err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      for (const line of d.split('\n')) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'text' && e.text) out += e.text;
        else if (e.type === 'result' && !out && e.text) out = e.text;
      }
    });
    child.stderr.on('data', (d) => { err += d.slice(-2000); });
    const code = await new Promise((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    if (!out.trim()) throw new Error(`Hermes side call failed (${code}): ${err.trim().slice(-200) || 'empty reply'}`);
    return out.trim();
  } finally {
    if (qFile) await fsp.unlink(qFile).catch(() => {});
  }
}

export const HERMES_TIMEOUT_MS = TOOL_TIMEOUT_MS;
