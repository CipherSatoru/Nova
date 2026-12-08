// Loopback bridge + inline <nova-call> parser so Hermes Agent (running as a child CLI process) can invoke
// Nova's own desktop companion tools: reminders (remember_commitment, update_commitment, snooze_reminder,
// list_commitments, show_list), animations (animate_nova), screen drawing (draw), computer use (take_screenshot,
// list_windows, read_window, act_in_app, open), focus blocks, routines, background agents, and about_nova.
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const stripNulls = (v) => (Array.isArray(v)
  ? v.map(stripNulls)
  : v !== null && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]))
    : v);

function parseArgs(tool, rawArgs) {
  const obj = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  if (!tool.parameters?.parse) return obj;
  try {
    return tool.parameters.parse(obj);
  } catch (first) {
    try { return tool.parameters.parse(stripNulls(obj)); } catch { throw first; }
  }
}

async function formatToolOutput(raw) {
  if (typeof raw === 'string') return raw;
  const content = raw?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const lines = [];
    for (const part of content) {
      if (part?.type === 'text' && part.text) lines.push(part.text);
      else if (part?.type === 'image' && part.data) {
        const ext = part.mediaType === 'image/png' ? 'png' : 'jpg';
        const file = path.join(os.tmpdir(), `nova-shot-${Date.now()}-${randomUUID().slice(0, 6)}.${ext}`);
        await fsp.writeFile(file, Buffer.from(part.data, 'base64'), { mode: 0o600 });
        lines.push(`(Saved image to ${file})`);
      }
    }
    return lines.join('\n');
  }
  return JSON.stringify(raw ?? 'ok');
}

export const NOVA_TOOL_SUMMARY = `Nova desktop tools (call via \`nova-tool <name> '<json>'\` when terminal is available, or emit \`<nova-call name="<name>">{"key":"value"}</nova-call>\` when terminal is disabled):
- remember_commitment: {"text":"...","due":"in 10m"|"YYYY-MM-DDTHH:mm","kind":"reminder"|"commitment","repeat":"daily"|...} — ALWAYS use this when the user says "remind me" or commits to a task; it saves to Nova's Reminders list and schedules the desktop alert.
- update_commitment: {"id":"c1","status":"done"|"dropped"|"open","due":"...","repeat":"..."} — mark a reminder/commitment done, drop it, or reschedule it.
- snooze_reminder: {"until":"in 10m"|"tomorrow"|"tonight","id":"..."} — snooze a reminder.
- list_commitments: {} — list open reminders and commitments.
- show_list: {} — pop open Nova's Reminders & Today/Later list on screen.
- animate_nova: {"action":"wave"|"hype"|"celebrate"|"remind"|"upset"|"motivate"|"summon"|"hide","look":"nova"|"glayos"|"ultren"|"sarah"|"adrian"|"rita","size":"default"|"medium"|"small"} — animate your body on screen, come to the cursor, hide, or switch appearance.
- take_screenshot: {"target":"front"|"screen"|"<app>"} — capture the user's screen or an app window.
- list_windows: {} — list open desktop windows front to back.
- read_window: {"target":"front"|"<app>"|"browser"} — read interactive controls (ids, labels, values) and visible text of a window.
- act_in_app: {"target":"front"|"<app>","steps":[{"do":"click_text","text":"..."},{"do":"fill","field":"...","text":"..."},{"do":"key","key":"return"}]} — control apps with Nova's animated cursor hand (clicks, forms, dropdowns, keys, scrolling).
- draw: {"target":"front"|"screen","beats":[{"say":"...","marks":[...]}]} — draw annotations, walkthroughs, diagrams, charts, tables, flows, or cards directly on screen.
- open: {"target":"https://..."|"~/path"|"<App Name>"} — open a website, file/folder, or desktop app.
- browser_open / browser_snapshot / browser_click / browser_type / browser_scroll / browser_key / browser_tabs / browser_handoff / browser_close — Nova's own dedicated visible browser with live screenshot vision, 100% pixel-accurate CDP clicks (never hijacks the user's browser or OS mouse), and human-in-the-loop takeover (browser_handoff) so the user can log in or help directly! Prefer these for all web/browser tasks.
- start_focus / stop_focus: {"minutes":25,"task":"..."} / {} — start or end a distraction-aware focus block.
- schedule_job / update_job / list_jobs: schedule or manage recurring background routines in Nova.
- remember_fact / update_fact / forget_fact / search_memory: {"text":"...","category":"project"|"preference"|...,"pinned":true} / {"query":"..."} — save, update, remove, or search Nova's long-term memory facts, reminders, and past conversations.
- edit_file / find_files: surgical search-and-replace code edits and recursive file discovery inside projects.
- add_connection / remove_connection / connection_tools / use_connection: connect, inspect, and call tools on external MCP servers configured in Nova.
- use_skill / install_skill / save_skill / forget_skill: load, install, save, or delete reusable Nova skills.
- send_agent: {"type":"maker"|"researcher"|"organizer"|"operator","title":"...","brief":"...","returns":"files"|"answer"} — launch a background Nova agent when explicitly asked.
- about_nova: {} — read Nova's manual before answering questions about Nova's settings, menus, or features.`;

const CLI_SCRIPT = (nodeBin) => `#!${nodeBin}
const [name, raw] = process.argv.slice(2);
if (!name) { console.error('Usage: nova-tool <tool_name> [json_args]'); process.exit(2); }
let args = {};
if (raw && raw.trim()) {
  try { args = JSON.parse(raw); }
  catch (e) { console.error('Invalid JSON args for ' + name + ': ' + e.message); process.exit(2); }
}
const port = process.env.NOVA_BRIDGE_PORT;
const token = process.env.NOVA_BRIDGE_TOKEN;
if (!port || !token) { console.error('Nova tool bridge is not active in this environment.'); process.exit(2); }
const res = await fetch('http://127.0.0.1:' + port + '/call', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ name, args }),
});
const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response from Nova bridge' }));
if (!data.ok) {
  console.error(data.error || 'Tool call failed');
  process.exit(1);
}
process.stdout.write(String(data.output ?? '') + '\\n');
`;

/**
 * Extracts `<nova-call name="tool_name">{...}</nova-call>` blocks from model output, returning
 * `{ cleanText, calls: [{ name, args }] }` so tags are never shown or spoken out loud.
 */
export function extractNovaCalls(text) {
  const calls = [];
  const cleanText = String(text ?? '').replace(/<nova-call\s+name=["']([a-z0-9_]+)["']\s*>([\s\S]*?)<\/nova-call>/gi, (_, name, body) => {
    let args = {};
    const trimmed = String(body ?? '').trim();
    if (trimmed) {
      try { args = JSON.parse(trimmed); } catch { return ''; }
    }
    calls.push({ name, args });
    return '';
  });
  return { cleanText, calls };
}

/** Stateful streaming filter that strips `<nova-call ...>...</nova-call>` across arbitrary chunk boundaries. */
export class NovaCallStreamFilter {
  constructor() {
    this.buf = '';
    this.calls = [];
  }

  push(chunk) {
    this.buf += String(chunk ?? '');
    let out = '';
    while (this.buf.length) {
      const idx = this.buf.indexOf('<nova-call');
      if (idx < 0) {
        // Hold back a trailing partial `<nova-call` prefix if present.
        const lt = this.buf.lastIndexOf('<');
        if (lt >= 0 && '<nova-call'.startsWith(this.buf.slice(lt).toLowerCase())) {
          out += this.buf.slice(0, lt);
          this.buf = this.buf.slice(lt);
        } else {
          out += this.buf;
          this.buf = '';
        }
        break;
      }
      out += this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx);
      const endIdx = this.buf.toLowerCase().indexOf('</nova-call>');
      if (endIdx < 0) break; // wait for closing tag
      const fullTag = this.buf.slice(0, endIdx + '</nova-call>'.length);
      this.buf = this.buf.slice(endIdx + '</nova-call>'.length);
      const extracted = extractNovaCalls(fullTag);
      this.calls.push(...extracted.calls);
    }
    return out;
  }

  flush() {
    if (!this.buf) return '';
    const { cleanText, calls } = extractNovaCalls(this.buf);
    this.calls.push(...calls);
    this.buf = '';
    return cleanText;
  }

  takeCalls() {
    return this.calls.splice(0);
  }
}

export function createHermesBridge({ getTools }) {
  const token = randomBytes(24).toString('hex');
  const binDir = path.join(os.tmpdir(), `nova-hermes-bin-${process.pid}`);
  const binFile = path.join(binDir, process.platform === 'win32' ? 'nova-tool.cmd' : 'nova-tool');
  let server = null;
  let port = 0;
  let activeListener = null; // (event) => void during an active Hermes turn
  let activeSignal = null;

  async function invokeTool(name, rawArgs) {
    const tools = (typeof getTools === 'function' ? getTools() : getTools) || [];
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Unknown Nova tool "${name}". Available: ${tools.map((t) => t.name).join(', ')}`);
    const id = `nb-${randomUUID().slice(0, 8)}`;
    const t0 = Date.now();
    const parsed = parseArgs(tool, rawArgs);
    activeListener?.({ type: 'tool_call_start', toolCallId: id, name, args: parsed });
    try {
      const raw = await tool.execute(parsed, { signal: activeSignal, toolCallId: id });
      const output = await formatToolOutput(raw);
      activeListener?.({ type: 'tool_call_end', toolCallId: id, name, result: output, isError: false, durationMs: Date.now() - t0 });
      return output;
    } catch (err) {
      const msg = err?.message || String(err);
      activeListener?.({ type: 'tool_call_end', toolCallId: id, name, result: msg, isError: true, durationMs: Date.now() - t0 });
      throw err;
    }
  }

  async function ensureStarted() {
    if (!fs.existsSync(binFile)) {
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      if (process.platform === 'win32') {
        const jsFile = path.join(binDir, 'nova-tool.mjs');
        fs.writeFileSync(jsFile, CLI_SCRIPT(process.execPath).replace(/^#!.*\n/, ''), { mode: 0o600 });
        fs.writeFileSync(binFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, { mode: 0o700 });
      } else {
        fs.writeFileSync(binFile, CLI_SCRIPT(process.execPath), { mode: 0o700 });
      }
    }
    if (server && port) return { port, token, binDir };
    server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/call' || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2_000_000) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          return;
        }
      }
      try {
        const { name, args } = JSON.parse(body || '{}');
        const output = await invokeTool(String(name || ''), args ?? {});
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, output }));
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
    server.unref?.();
    return { port, token, binDir };
  }

  return {
    ensureStarted,
    invokeTool,
    bindTurn(listener, signal) {
      activeListener = listener;
      activeSignal = signal;
      return () => {
        if (activeListener === listener) activeListener = null;
        if (activeSignal === signal) activeSignal = null;
      };
    },
    close() {
      try { server?.close(); } catch {}
      server = null;
      port = 0;
      try { fs.rmSync(binDir, { recursive: true, force: true }); } catch {}
    },
  };
}
