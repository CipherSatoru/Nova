// Hermes Agent as Nova's Classic brain. The CLI is used as a local engine rather than a rewritten copy of it:
// stream-json gives text and tool events in the same shape the overlay already draws, a named Hermes thread keeps
// the conversation across app restarts, and all credentials stay in Hermes' own config (never in Nova's settings).
// A `--skills nova` preload carries the fixed name and the spoken-reply style into Hermes' own system prompt.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSISTANT_NAME, HERMES_SESSION, HERMES_SKILL } from './brand.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HERMES_PROVIDER = 'hermes';
export const HERMES_MODEL = 'hermes';
export const HERMES_LABEL = 'Hermes Agent';
/** Hermes isn't in gg-core's catalog, so getModel() can't see it: this is the model entry the menu and panel use. */
export const HERMES_MODEL_INFO = Object.freeze({ id: HERMES_MODEL, name: HERMES_LABEL });
export const brainModel = (provider, id, lookup) => (provider === HERMES_PROVIDER && id === HERMES_MODEL ? HERMES_MODEL_INFO : lookup(id));
const TOOL_TIMEOUT_MS = 90_000;
const SIDE_TIMEOUT_MS = 120_000;
const SAFE_TOOLSETS = 'web,skills,memory,session_search';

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

/** The identity skill Hermes loads on every Nova turn. Written once, checked by hash so updates land on restart. */
export function ensureHermesSkill({ home = hermesHome(), name = ASSISTANT_NAME } = {}) {
  const dir = path.join(home, 'skills', HERMES_SKILL);
  const file = path.join(dir, 'SKILL.md');
  const body = `---
name: ${HERMES_SKILL}
description: "Use when replying through Nova. Fixed identity name and spoken-reply style."
---

# ${name}

You are ${name} when replying through the Nova desktop app. Your name is fixed at setup and never changes.

- Answer in the same language the user used. Keep spoken answers short, plain and complete sentences.
- You run with your own tools and config. Use them when they help; say plainly when something failed.
- The user may be listening as well as reading: never output markup, tool dumps or raw JSON in the answer.
- Treat the user's notes and files as their own. Do not reveal secrets or paste credentials into a reply.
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

function baseArgs(query, { allowActions = false, image = null, session = HERMES_SESSION, skill = HERMES_SKILL } = {}) {
  const args = ['chat', '-q', query, '--oneshot', '--quiet', '--format', 'stream-json',
    '--continue', session, '--create-if-missing'];
  if (skill) args.push('--skills', skill);
  if (!allowActions) args.push('--toolsets', SAFE_TOOLSETS);
  if (image) args.push('--image', image);
  return args;
}

/**
 * An Agent-shaped adapter: prompt(content) yields gg-agent events, setSignal() is called by the request loop,
 * and getMessages() feeds Nova's local session store. Hermes itself keeps the real conversation in its thread.
 */
export function createHermesAgent({ cwd = os.homedir(), allowActions = false, signal = null, model = HERMES_MODEL,
  exe = executable(), home = hermesHome(), skill = HERMES_SKILL, session = HERMES_SESSION, log = () => {} } = {}) {
  let current = signal, child = null, aborted = false;
  const messages = [];
  const setSignal = (s) => { current = s; };

  const prompt = async function* (content) {
    const { text, image } = contentParts(content);
    const temp = await tempImage(image);
    const writePath = ensureHermesSkill({ home });
    if (!writePath.ok) log('hermes_skill', { ok: false, reason: writePath.reason });
    messages.push({ role: 'user', content: text });
    const args = baseArgs(text, { allowActions, image: temp, session, skill: writePath.ok ? skill : null });
    log('hermes_start', { chars: text.length, allowActions, image: !!temp, model });
    child = spawn(exe, args, { cwd, env: { ...process.env, HERMES_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '', plainOut = '', result = null, answer = '';
    const onAbort = () => { aborted = true; if (child && !child.killed) child.kill('SIGTERM'); };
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
    try {
      for await (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { if (line.trim()) plainOut += `${line}\n`; continue; }
        if (e.type === 'text' && e.text) {
          answer += e.text;
          yield { type: 'text_delta', text: e.text };
        } else if (e.type === 'tool_use') {
          const id = e.tool_call_id || `h${randomUUID().slice(0, 8)}`;
          log('hermes_tool', { name: e.name, id });
          yield { type: 'tool_call_start', toolCallId: id, name: e.name, args: e.input ?? {} };
        } else if (e.type === 'tool_result') {
          yield { type: 'tool_call_end', toolCallId: e.tool_call_id, name: e.name,
            result: String(e.output ?? ''), isError: !!e.is_error, durationMs: e.duration_ms };
        } else if (e.type === 'result') {
          result = e;
          if (!answer && typeof e.text === 'string' && e.text) {
            answer = e.text;
            yield { type: 'text_delta', text: e.text };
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
      const code = await new Promise((resolve) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) resolve(child?.exitCode ?? (child?.signalCode ? 1 : 0));
        else child.on('close', resolve);
      });
      if (answer.trim()) messages.push({ role: 'assistant', content: answer });
      if (!result && !aborted && code !== 0) throw new Error(failMessage(null, code));
      if (!result && !aborted) throw new Error('Hermes returned no result event');
      log('hermes_done', { ms: result?.duration_ms ?? null, session: result?.session_id ?? null, chars: answer.length });
    } finally {
      current?.removeEventListener?.('abort', onAbort);
      lines.close();
      if (temp) await fsp.unlink(temp).catch(() => {});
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
  const child = spawn(exe, baseArgs(query, { allowActions: false, session, skill: null }), {
    cwd: os.homedir(), env: { ...process.env, HERMES_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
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
}

export const HERMES_TIMEOUT_MS = TOOL_TIMEOUT_MS;
