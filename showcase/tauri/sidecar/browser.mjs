// Dedicated visible Nova Browser driven directly over Chrome DevTools Protocol (CDP).
// Launches an isolated Chromium/Chrome/Brave/Edge window under ~/Nova/Data/browser-profile so Nova can see,
// click, type, scroll, and collaborate with the user without hijacking their personal browser or OS cursor.
// Zero external dependencies: uses Node 22 built-in WebSocket + fetch.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DIR } from './store.mjs';

const VIEWPORT_W = 1280;
const VIEWPORT_H = 860;

const BLOCKED_HOSTS = /^(?:169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|100\.100\.100\.200)$/i;

/** Validate and normalize a URL for Nova Browser (allows http/https including localhost dev servers, blocks file/chrome/metadata). */
export function normalizeBrowserUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) throw new Error('Provide a URL to open.');
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(s)) s = `http://${s}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error(`Invalid URL: "${raw}"`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Blocked protocol "${u.protocol}". Nova Browser only opens http:// and https:// pages.`);
  }
  if (BLOCKED_HOSTS.test(u.hostname)) {
    throw new Error(`Blocked host "${u.hostname}" for safety.`);
  }
  return u.toString();
}

/** Find an installed Chromium-family browser binary on Linux, macOS, or Windows. */
export function findBrowserBinary(override = process.env.NOVA_BROWSER_BIN) {
  if (override && fs.existsSync(override)) return override;
  const home = os.homedir();
  // Check Nova's own local browser directory first (~/Nova/Data/browser/*) so a bundled/custom browser always wins.
  const novaBrowserCands = [
    path.join(DIR, 'browser', 'chrome'),
    path.join(DIR, 'browser', 'chromium'),
    path.join(DIR, 'browser', 'chrome.exe'),
    path.join(DIR, 'browser', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
  ];
  for (const c of novaBrowserCands) if (fs.existsSync(c)) return c;
  const playwrightGlobs = () => {
    const roots = [
      path.join(home, '.cache', 'ms-playwright'),
      path.join(home, 'Library', 'Caches', 'ms-playwright'),
      path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright'),
    ];
    const hits = [];
    for (const r of roots) {
      if (!fs.existsSync(r)) continue;
      try {
        for (const d of fs.readdirSync(r)) {
          if (!d.startsWith('chromium')) continue;
          const cands = [
            path.join(r, d, 'chrome-linux', 'chrome'),
            path.join(r, d, 'chrome-linux64', 'chrome'),
            path.join(r, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            path.join(r, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            path.join(r, d, 'chrome-win', 'chrome.exe'),
            path.join(r, d, 'chrome-win64', 'chrome.exe'),
          ];
          for (const c of cands) if (fs.existsSync(c)) hits.push(c);
        }
      } catch {}
    }
    return hits;
  };

  if (process.platform === 'linux') {
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge', 'vivaldi'];
    for (const n of names) {
      const r = spawnSync('which', [n], { encoding: 'utf8', timeout: 1500 });
      const p = r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
      if (p && fs.existsSync(p)) return p;
    }
    const fixed = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/brave-browser', ...playwrightGlobs()];
    for (const p of fixed) if (fs.existsSync(p)) return p;
    return null;
  }
  if (process.platform === 'darwin') {
    const fixed = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ...playwrightGlobs(),
    ];
    for (const p of fixed) if (fs.existsSync(p)) return p;
    return null;
  }
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const la = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const fixed = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(la, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ...playwrightGlobs(),
    ];
    for (const p of fixed) if (fs.existsSync(p)) return p;
    return null;
  }
  return null;
}

/** Lightweight Chrome DevTools Protocol client over Node 22 built-in WebSocket. */
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }
  async connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP connection timed out')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`CDP error: ${e?.message || 'connection failed'}`)); });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej, timer: t } of this.pending.values()) { clearTimeout(t); rej(new Error('Browser tab disconnected')); }
        this.pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        let m;
        try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
          else p.resolve(m.result ?? {});
        } else if (m.method) {
          const set = this.listeners.get(m.method);
          if (set) for (const fn of [...set]) try { fn(m.params ?? {}); } catch {}
        }
      });
    });
  }
  send(method, params = {}, timeoutMs = 15_000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Browser connection is closed'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }
  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KEY_DEFS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

function parseKeySpec(spec) {
  const parts = String(spec ?? '').trim().split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Empty key name.');
  let modifiers = 0;
  const rawKey = parts.pop();
  for (const m of parts) {
    const low = m.toLowerCase();
    if (low === 'alt' || low === 'option') modifiers |= 1;
    else if (low === 'ctrl' || low === 'control') modifiers |= 2;
    else if (low === 'cmd' || low === 'command' || low === 'meta' || low === 'super') modifiers |= 4;
    else if (low === 'shift') modifiers |= 8;
  }
  const low = rawKey.toLowerCase();
  if (KEY_DEFS[low]) return { ...KEY_DEFS[low], modifiers };
  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) {
    const n = Number(rawKey.slice(1));
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n, modifiers };
  }
  if (rawKey.length === 1) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(ch);
    return {
      key: ch,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : ch,
      keyCode: upper.charCodeAt(0),
      text: modifiers & 6 ? undefined : ch,
      modifiers,
    };
  }
  return { key: rawKey, code: rawKey, keyCode: 0, modifiers };
}

// Installed on every new document via Page.addScriptToEvaluateOnNewDocument:
// 1. Removes false automation marker (navigator.webdriver) so standard sites like Google don't falsely reject Nova Browser.
// 2. Captures runtime/console/promise errors in window.__novaErrors so Nova immediately sees JS/game bugs on snapshot.
const NEW_DOC_SCRIPT = `(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
  } catch {}
  try {
    if (!window.chrome) window.chrome = { runtime: {} };
  } catch {}
  try {
    const errs = (window.__novaErrors = window.__novaErrors || []);
    const push = (msg) => {
      const s = String(msg ?? '').replace(/\\s+/g, ' ').trim().slice(0, 260);
      if (!s) return;
      errs.push(s);
      if (errs.length > 25) errs.shift();
    };
    window.addEventListener('error', (e) => {
      push(e.message ? (e.filename ? e.message + ' (' + e.filename.split('/').pop() + ':' + e.lineno + ')' : e.message) : 'Script error');
    });
    window.addEventListener('unhandledrejection', (e) => {
      const r = e.reason;
      push('UnhandledRejection: ' + (r?.message || r));
    });
    const origErr = console.error;
    console.error = function (...args) {
      try { push('console.error: ' + args.map((a) => (a && a.message) ? a.message : (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')); } catch {}
      return origErr.apply(this, args);
    };
  } catch {}
})();`;

// In-page JS injected to index visible interactive elements with 100% viewport CSS pixel accuracy.
const INDEX_SCRIPT = `(() => {
  const vw = window.innerWidth || 1280, vh = window.innerHeight || 860;
  const clean = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const norm = (s) => clean(s).replace(/\\u2026/g, '...').slice(0, 120);
  const INTERACTIVE = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="combobox"],[role="textbox"],[role="searchbox"],[role="option"],[role="switch"],[contenteditable="true"],[contenteditable=""],[onclick]';
  const els = [];
  const seen = new Set();
  const collect = (root) => {
    if (!root) return;
    try {
      for (const el of root.querySelectorAll(INTERACTIVE)) {
        if (!seen.has(el)) { seen.add(el); els.push(el); }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collect(el.shadowRoot);
      }
    } catch {}
  };
  collect(document);

  const labelFor = (el) => {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return norm(aria);
    const lblBy = el.getAttribute?.('aria-labelledby');
    if (lblBy) {
      const txt = lblBy.split(/\\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
      if (clean(txt)) return norm(txt);
    }
    if (el.id) {
      try {
        const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l && clean(l.innerText)) return norm(l.innerText);
      } catch {}
    }
    const wrapLabel = el.closest?.('label');
    if (wrapLabel && clean(wrapLabel.innerText)) return norm(wrapLabel.innerText);
    if (el.getAttribute?.('placeholder')) return norm(el.getAttribute('placeholder'));
    if (el.getAttribute?.('title')) return norm(el.getAttribute('title'));
    if (el.getAttribute?.('alt')) return norm(el.getAttribute('alt'));
    const txt = clean(el.innerText || el.textContent || '');
    if (txt) return norm(txt);
    if (el.value && el.type !== 'password') return norm(el.value);
    if (el.name) return norm(el.name);
    return '';
  };

  const roleOf = (el) => {
    const r = el.getAttribute?.('role');
    if (r) return r.toLowerCase();
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'textarea') return 'textarea';
    if (t === 'select') return 'select';
    if (t === 'input') return (el.type || 'text').toLowerCase();
    if (el.isContentEditable) return 'textbox';
    return t;
  };

  const items = [];
  const refs = [];
  for (const el of els) {
    if (items.length >= 120) break;
    if (el.closest?.('#__nova_browser_hud__')) continue;
    const st = getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0 || st.pointerEvents === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
    const cx = Math.max(1, Math.min(vw - 2, Math.round(r.left + r.width / 2)));
    const cy = Math.max(1, Math.min(vh - 2, Math.round(r.top + r.height / 2)));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      const hitRect = hit.getBoundingClientRect();
      // Skip if covered by an unrelated opaque overlay/modal, allow tiny decorative icons inside wrapper.
      if (hitRect.width > r.width * 1.5 && hitRect.height > r.height * 1.5) continue;
    }
    const label = labelFor(el);
    const role = roleOf(el);
    if (!label && !['text', 'search', 'email', 'password', 'url', 'tel', 'number', 'textarea', 'textbox', 'select', 'checkbox', 'radio'].includes(role)) continue;
    refs.push(el);
    const entry = {
      ref: refs.length,
      role,
      label: label || role,
      x: cx,
      y: cy,
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
    if (['text', 'search', 'email', 'url', 'tel', 'number', 'textarea', 'textbox', 'select'].includes(role)) {
      const val = el.tagName === 'SELECT' ? (el.options?.[el.selectedIndex]?.text || el.value || '') : (el.isContentEditable ? el.innerText : el.value);
      if (val) entry.value = norm(val);
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      entry.checked = !!(el.checked ?? (el.getAttribute('aria-checked') === 'true'));
    }
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') entry.disabled = true;
    items.push(entry);
  }
  window.__novaRefs = refs;

  const pageText = clean((document.body?.innerText || '').slice(0, 2200));
  const errors = Array.isArray(window.__novaErrors) ? window.__novaErrors.slice(-10) : [];
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), maxY: Math.max(0, Math.round((document.documentElement?.scrollHeight || vh) - vh)) },
    elements: items,
    errors,
    pageText: pageText.slice(0, 1400),
  };
})()`;

const HUD_SHOW_SCRIPT = (x, y, click) => `(() => {
  try {
    let hud = document.getElementById('__nova_browser_hud__');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = '__nova_browser_hud__';
      hud.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
      hud.innerHTML = '<div id="__nova_cursor__" style="position:fixed;left:0;top:0;width:24px;height:24px;transform:translate(-40px,-40px);transition:transform 200ms cubic-bezier(.2,.8,.2,1);filter:drop-shadow(0 2px 6px rgba(0,220,190,.65));">'
        + '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 3l15 9.5-6.6 1.7-3.2 6.3z" fill="#78ffe2" stroke="#062220" stroke-width="1.8" stroke-linejoin="round"/></svg></div>'
        + '<div id="__nova_badge__" style="position:fixed;right:12px;bottom:12px;padding:5px 10px;border-radius:999px;background:rgba(7,24,23,0.88);border:1px solid rgba(120,255,226,0.45);color:#aefdf0;font:600 11px/1.2 ui-monospace,monospace;letter-spacing:.03em;box-shadow:0 4px 14px rgba(0,0,0,.35);">NOVA BROWSER · You can click anytime</div>';
      (document.documentElement || document.body).appendChild(hud);
    }
    hud.style.display = 'block';
    const cur = document.getElementById('__nova_cursor__');
    if (cur && Number.isFinite(${Number(x)}) && Number.isFinite(${Number(y)})) {
      cur.style.transform = 'translate(' + Math.round(${Number(x)} - 3) + 'px,' + Math.round(${Number(y)} - 3) + 'px)';
    }
    if (${click ? 'true' : 'false'}) {
      const ring = document.createElement('div');
      ring.style.cssText = 'position:fixed;left:' + Math.round(${Number(x)} - 14) + 'px;top:' + Math.round(${Number(y)} - 14) + 'px;width:28px;height:28px;border-radius:50%;border:2px solid #78ffe2;box-shadow:0 0 12px rgba(120,255,226,.7);transform:scale(0.35);opacity:0.95;transition:transform 260ms ease-out,opacity 260ms ease-out;';
      hud.appendChild(ring);
      requestAnimationFrame(() => { ring.style.transform = 'scale(1.45)'; ring.style.opacity = '0'; });
      setTimeout(() => ring.remove(), 300);
    }
  } catch {}
})()`;

const HUD_TOGGLE_SCRIPT = (visible) => `(() => {
  const h = document.getElementById('__nova_browser_hud__');
  if (h) h.style.display = ${visible ? "'block'" : "'none'"};
})()`;

/** Create a dedicated visible Nova Browser controller. */
export function createNovaBrowser({
  profileDir = path.join(DIR, 'browser-profile'),
  headless = false,
  binary = null,
  width = VIEWPORT_W,
  height = VIEWPORT_H,
  onEvent = () => {},
} = {}) {
  let proc = null;
  let debugPort = null;
  let activeTargetId = null;
  let pageCdp = null;
  let launching = null;
  let browserUa = '';
  let cursorPos = { x: Math.round(width / 2), y: Math.round(height / 2) };
  const cdpErrors = [];
  const pushCdpError = (msg) => {
    const s = String(msg ?? '').replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!s) return;
    cdpErrors.push(s);
    if (cdpErrors.length > 25) cdpErrors.shift();
  };

  const baseHttp = () => `http://127.0.0.1:${debugPort}`;

  async function listPages() {
    if (!debugPort) return [];
    try {
      const res = await fetch(`${baseHttp()}/json/list`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return [];
      const arr = await res.json();
      return arr.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch { return []; }
  }

  async function isAlive() {
    if (!proc || proc.exitCode !== null || !debugPort) return false;
    try {
      const res = await fetch(`${baseHttp()}/json/version`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch { return false; }
  }

  async function connectToTarget(target) {
    if (pageCdp && !pageCdp.closed && activeTargetId === target.id) return pageCdp;
    pageCdp?.close();
    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Log.enable').catch(() => {});
    if (headless && browserUa) {
      await client.send('Emulation.setUserAgentOverride', {
        userAgent: browserUa,
        acceptLanguage: 'en-US,en;q=0.9',
      }).catch(() => {});
    }
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: NEW_DOC_SCRIPT }).catch(() => {});
    await client.send('Runtime.evaluate', { expression: NEW_DOC_SCRIPT }).catch(() => {});
    client.on('Runtime.exceptionThrown', (p) => {
      const d = p?.exceptionDetails;
      const msg = d?.exception?.description || d?.text || 'Uncaught exception';
      pushCdpError(`Exception: ${msg.split('\n')[0]}`);
    });
    client.on('Log.entryAdded', (p) => {
      const e = p?.entry;
      if (e?.level === 'error' && e?.text) pushCdpError(`${e.source || 'log'}: ${e.text}`);
    });
    pageCdp = client;
    activeTargetId = target.id;
    return client;
  }

  async function ensurePage() {
    if (!(await isAlive())) {
      await launch();
    }
    let pages = await listPages();
    if (!pages.length) {
      await fetch(`${baseHttp()}/json/new?about:blank`, { method: 'PUT' }).catch(() => fetch(`${baseHttp()}/json/new?about:blank`));
      await sleep(250);
      pages = await listPages();
    }
    if (!pages.length) throw new Error('Nova Browser has no open tab.');
    const cur = pages.find((p) => p.id === activeTargetId) ?? pages[0];
    return connectToTarget(cur);
  }

  async function launch() {
    if (launching) return launching;
    launching = (async () => {
      const bin = findBrowserBinary(binary);
      if (!bin) {
        throw new Error('No Chromium-based browser found (install Chrome, Chromium, Brave, or Edge, or set NOVA_BROWSER_BIN).');
      }
      fs.mkdirSync(profileDir, { recursive: true });
      const resolvedProfile = (fs.realpathSync.native ?? fs.realpathSync)(profileDir);
      const activePortFile = path.join(resolvedProfile, 'DevToolsActivePort');
      try { fs.unlinkSync(activePortFile); } catch {}
      const args = [
        `--user-data-dir=${resolvedProfile}`,
        '--remote-debugging-port=0',
        `--window-size=${width},${height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-features=Translate',
        '--disable-popup-blocking',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--lang=en-US',
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
        ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
        ...(headless ? ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] : ['--new-window']),
        ...(!headless && process.platform === 'linux' && (process.getuid?.() === 0 || process.env.CI) ? ['--no-sandbox'] : []),
        'about:blank',
      ];
      const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      proc = child;
      child.on('exit', () => {
        if (proc === child) {
          proc = null; debugPort = null; activeTargetId = null;
          pageCdp?.close(); pageCdp = null;
        }
      });
      const wsBrowser = await new Promise((resolve, reject) => {
        let buf = '', done = false;
        const finish = (err, port) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err); else resolve(port);
        };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          finish(new Error(`Nova Browser took too long to start. ${buf.slice(-240)}`));
        }, 15_000);
        // Poll DevToolsActivePort (essential on Windows where GUI Chrome detaches stderr, and fallback on Linux/macOS).
        const poll = setInterval(() => {
          try {
            if (fs.existsSync(activePortFile)) {
              const first = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/)[0];
              const port = Number(first);
              if (Number.isInteger(port) && port > 0) finish(null, port);
            }
          } catch {}
        }, 100);
        child.on('error', (e) => finish(e));
        child.on('exit', (code) => finish(new Error(`Nova Browser exited early (${code}). ${buf.slice(-240)}`)));
        child.stderr.on('data', (d) => {
          buf += d.toString('utf8');
          const m = buf.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//);
          if (m) finish(null, Number(m[1]));
        });
      });
      debugPort = wsBrowser;
      // Read the real browser User-Agent and strip HeadlessChrome so standard sites recognize a normal Chrome browser.
      try {
        const vr = await fetch(`${baseHttp()}/json/version`, { signal: AbortSignal.timeout(2500) });
        if (vr.ok) {
          const vj = await vr.json();
          if (vj?.['User-Agent']) browserUa = String(vj['User-Agent']).replace(/HeadlessChrome\//g, 'Chrome/');
        }
      } catch {}
      onEvent({ type: 'browser_open', port: debugPort });
    })().finally(() => { launching = null; });
    return launching;
  }

  async function evalJs(cdp, expression) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Page script error');
    }
    return r.result?.value;
  }

  async function waitForSettle(cdp, maxMs = 4500) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        const st = await evalJs(cdp, 'document.readyState');
        if (st === 'complete' || st === 'interactive') break;
      } catch { break; }
      await sleep(120);
    }
    await sleep(250);
  }

  async function snapshot({ includeImage = true, fullPage = false } = {}) {
    const cdp = await ensurePage();
    // Ensure HUD badge is present when visible, but hide it during the screenshot frame so it never covers page pixels.
    if (!headless) await evalJs(cdp, HUD_TOGGLE_SCRIPT(false)).catch(() => {});
    const info = await evalJs(cdp, INDEX_SCRIPT);
    let image = null;
    if (includeImage) {
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 80,
        ...(fullPage ? { captureBeyondViewport: true } : {}),
      });
      if (shot?.data) image = { data: shot.data, mediaType: 'image/jpeg' };
    }
    if (!headless) await evalJs(cdp, HUD_SHOW_SCRIPT(-40, -40, false)).catch(() => {});

    const lines = [
      `Nova Browser — ${info.title || '(untitled)'}`,
      `URL: ${info.url}`,
      `Viewport: ${info.viewport.width}x${info.viewport.height} · Scroll: ${info.scroll.y}/${info.scroll.maxY}px`,
    ];
    if (info.elements?.length) {
      lines.push('Interactive elements (use browser_click / browser_type with ref number):');
      for (const e of info.elements) {
        const val = e.value ? ` = "${e.value}"` : '';
        const chk = e.checked !== undefined ? (e.checked ? ' [checked]' : ' [unchecked]') : '';
        const dis = e.disabled ? ' [disabled]' : '';
        lines.push(`[${e.ref}] ${e.role} "${e.label}"${val}${chk}${dis} (${e.x},${e.y})`);
      }
    } else {
      lines.push('(No interactive elements indexed on this viewport — you can still click by x,y or scroll.)');
    }
    const mergedErrors = [...new Set([...(info.errors ?? []), ...cdpErrors.slice(-10)])].slice(-12);
    if (mergedErrors.length) {
      lines.push('', `Console / runtime errors (${mergedErrors.length}):`);
      for (const err of mergedErrors) lines.push(`! ${err}`);
    }
    if (info.pageText) {
      lines.push('', 'Visible text:', info.pageText.slice(0, 900));
    }
    return { ...info, errors: mergedErrors, image, summary: lines.join('\n') };
  }

  async function goto(url) {
    const cleanUrl = normalizeBrowserUrl(url);
    cdpErrors.length = 0;
    const cdp = await ensurePage();
    await cdp.send('Page.navigate', { url: cleanUrl });
    await waitForSettle(cdp, 9000);
    return snapshot();
  }

  /** Glide the isolated virtual browser cursor smoothly along an eased quadratic Bezier path (0 OS cursor conflict). */
  async function smoothMove(cdp, toX, toY, { clickRipple = false } = {}) {
    const sx = cursorPos.x, sy = cursorPos.y;
    const dist = Math.hypot(toX - sx, toY - sy);
    const steps = headless ? 2 : Math.max(5, Math.min(12, Math.round(dist / 55)));
    // Subtle perpendicular arc so movement looks natural and fluid.
    const mx = (sx + toX) / 2 + (sy - toY) * 0.08;
    const my = (sy + toY) / 2 + (toX - sx) * 0.08;
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      const u = 1 - t;
      const px = Math.round(u * u * sx + 2 * u * t * mx + t * t * toX);
      const py = Math.round(u * u * sy + 2 * u * t * my + t * t * toY);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', clickCount: 0 });
      if (!headless && (i === steps || i % 2 === 0)) {
        await evalJs(cdp, HUD_SHOW_SCRIPT(px, py, clickRipple && i === steps)).catch(() => {});
      }
      if (!headless && i < steps) await sleep(14);
    }
    cursorPos = { x: toX, y: toY };
  }

  async function resolveTarget(cdp, { ref, text, selector, x, y }) {
    if (typeof x === 'number' && typeof y === 'number') {
      return { x: Math.round(x), y: Math.round(y), label: `(${Math.round(x)}, ${Math.round(y)})` };
    }
    const numRef = typeof ref === 'number' ? ref : (typeof ref === 'string' && /^e?\d+$/i.test(ref.trim()) ? Number(ref.trim().replace(/^e/i, '')) : null);
    const expr = `(() => {
      const ref = ${numRef != null && Number.isFinite(numRef) ? numRef : 'null'};
      const sel = ${selector ? JSON.stringify(String(selector)) : 'null'};
      const txt = ${text ? JSON.stringify(String(text)) : 'null'};
      const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').replace(/\\u2026/g, '...').trim().toLowerCase();
      let el = null;
      if (ref != null && Array.isArray(window.__novaRefs) && window.__novaRefs[ref - 1]) {
        el = window.__novaRefs[ref - 1];
        if (el && !el.isConnected) el = null;
      }
      if (!el && sel) {
        try { el = document.querySelector(sel); } catch {}
      }
      if (!el && txt) {
        const q = norm(txt);
        const list = Array.isArray(window.__novaRefs) && window.__novaRefs.length
          ? window.__novaRefs.filter((n) => n && n.isConnected)
          : [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[tabindex]')];
        const labelOf = (n) => norm(n.getAttribute?.('aria-label') || n.getAttribute?.('placeholder') || n.getAttribute?.('title') || n.innerText || n.textContent || n.value || '');
        el = list.find((n) => labelOf(n) === q)
          || list.find((n) => labelOf(n).startsWith(q))
          || list.find((n) => labelOf(n).includes(q));
        if (!el) {
          // Fallback: visible text node match
          const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
          let cur;
          while ((cur = w.nextNode())) {
            const r = cur.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) continue;
            const t = norm(cur.innerText || '');
            if (t === q || (t.includes(q) && t.length < q.length + 40)) { el = cur; break; }
          }
        }
      }
      if (!el) return null;
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth || 1280, vh = window.innerHeight || 860;
      const cx = Math.max(1, Math.min(vw - 2, Math.round(r.left + r.width / 2)));
      const cy = Math.max(1, Math.min(vh - 2, Math.round(r.top + r.height / 2)));
      const label = String(el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.innerText || el.value || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
      return { x: cx, y: cy, label };
    })()`;
    const target = await evalJs(cdp, expr);
    if (!target) {
      throw new Error(`Could not find target (${ref != null ? `ref ${ref}` : selector ? `selector "${selector}"` : `text "${text}"`}). Call browser_snapshot to refresh elements.`);
    }
    return target;
  }

  async function inspectTarget(opts) {
    const cdp = await ensurePage();
    return resolveTarget(cdp, opts);
  }

  async function click({ ref, text, selector, x, y, button = 'left', double = false } = {}) {
    const cdp = await ensurePage();
    const target = await resolveTarget(cdp, { ref, text, selector, x, y });
    await smoothMove(cdp, target.x, target.y, { clickRipple: true });
    if (!headless) await sleep(45);
    const btn = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    const clicks = double ? 2 : 1;
    for (let i = 1; i <= clicks; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: btn, clickCount: i });
      await sleep(25);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: btn, clickCount: i });
      if (i < clicks) await sleep(40);
    }
    await waitForSettle(cdp, 2500);
    const snap = await snapshot();
    return { ...snap, clicked: target };
  }

  async function type({ text, ref, label, selector, clear = false, pressEnter = false } = {}) {
    const cdp = await ensurePage();
    let target = null;
    if (ref != null || label || selector) {
      target = await resolveTarget(cdp, { ref, text: label, selector });
      await smoothMove(cdp, target.x, target.y, { clickRipple: true });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await sleep(20);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await sleep(60);
    }
    if (clear) {
      const mod = process.platform === 'darwin' ? 4 : 2;
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    }
    const str = String(text ?? '');
    if (str) {
      await cdp.send('Input.insertText', { text: str });
    }
    const readback = await evalJs(cdp, `(() => {
      const a = document.activeElement;
      if (!a) return '';
      if ('value' in a && a.type !== 'password') return String(a.value ?? '');
      if (a.isContentEditable) return String(a.innerText ?? '');
      return '';
    })()`).catch(() => '');
    if (pressEnter) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await waitForSettle(cdp, 3000);
    } else {
      await sleep(150);
    }
    const snap = await snapshot();
    const verified = !str || (typeof readback === 'string' && readback.includes(str.slice(0, 24)));
    return { ...snap, target, readback, verified };
  }

  async function scroll({ direction = 'down', amount = 520, x = 640, y = 430 } = {}) {
    const cdp = await ensurePage();
    const amt = Math.max(80, Math.min(2400, Number(amount) || 520));
    const totalY = direction === 'up' ? -amt : direction === 'down' ? amt : 0;
    const totalX = direction === 'left' ? -amt : direction === 'right' ? amt : 0;
    const ticks = headless ? 1 : 5;
    for (let i = 0; i < ticks; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Math.round(totalX / ticks), deltaY: Math.round(totalY / ticks) });
      if (ticks > 1) await sleep(32);
    }
    await sleep(160);
    return snapshot();
  }

  async function pressKey(spec) {
    const cdp = await ensurePage();
    const k = parseKeySpec(spec);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      modifiers: k.modifiers,
      ...(k.text ? { text: k.text } : {}),
    });
    await sleep(20);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      modifiers: k.modifiers,
    });
    await waitForSettle(cdp, 1800);
    return snapshot();
  }

  async function tabs({ action = 'list', index, url } = {}) {
    if (!(await isAlive())) {
      if (action === 'new') return goto(url || 'about:blank');
      return { tabs: [], text: 'Nova Browser is not open yet. Call browser_open first.' };
    }
    const pages = await listPages();
    if (action === 'list') {
      const lines = pages.map((p, i) => `${i + 1}${p.id === activeTargetId ? ' [active]' : ''}: ${p.title || '(untitled)'} — ${p.url}`);
      return { tabs: pages.map((p, i) => ({ index: i + 1, active: p.id === activeTargetId, title: p.title, url: p.url })), text: lines.join('\n') || 'No tabs open.' };
    }
    if (action === 'new') {
      const targetUrl = url ? normalizeBrowserUrl(url) : 'about:blank';
      const created = await fetch(`${baseHttp()}/json/new?${encodeURIComponent(targetUrl)}`, { method: 'PUT' })
        .then((r) => (r.ok ? r.json() : fetch(`${baseHttp()}/json/new?${encodeURIComponent(targetUrl)}`).then((r2) => r2.json())));
      if (created?.id) {
        await connectToTarget(created);
        await waitForSettle(pageCdp, 8000);
      }
      return snapshot();
    }
    if (action === 'switch') {
      const target = pages[(Number(index) || 1) - 1];
      if (!target) throw new Error(`No tab #${index}. Open tabs: ${pages.length}.`);
      await fetch(`${baseHttp()}/json/activate/${target.id}`).catch(() => {});
      await connectToTarget(target);
      return snapshot();
    }
    if (action === 'close') {
      const target = index ? pages[Number(index) - 1] : pages.find((p) => p.id === activeTargetId);
      if (!target) throw new Error('No matching tab to close.');
      await fetch(`${baseHttp()}/json/close/${target.id}`).catch(() => {});
      if (target.id === activeTargetId) { pageCdp?.close(); pageCdp = null; activeTargetId = null; }
      await sleep(180);
      const rest = await listPages();
      return { text: `Closed tab. ${rest.length} tab${rest.length === 1 ? '' : 's'} remaining.` };
    }
    if (action === 'clear_data') {
      const cdp = await ensurePage();
      await cdp.send('Network.clearBrowserCookies').catch(() => {});
      await cdp.send('Network.clearBrowserCache').catch(() => {});
      await evalJs(cdp, 'try { localStorage.clear(); sessionStorage.clear(); } catch {}').catch(() => {});
      return { text: 'Cleared Nova Browser cookies, cache, and site storage as requested.' };
    }
    throw new Error(`Unknown browser_tabs action: "${action}".`);
  }

  async function close() {
    pageCdp?.close();
    pageCdp = null;
    activeTargetId = null;
    debugPort = null;
    if (proc) {
      const p = proc;
      proc = null;
      await new Promise((resolve) => {
        if (p.exitCode !== null) return resolve();
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(); }, 1500);
        p.once('exit', () => { clearTimeout(t); resolve(); });
        try { p.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
      });
    }
  }

  const chromiumEngine = {
    engine: 'chromium',
    isOpen: isAlive,
    goto,
    snapshot,
    inspectTarget,
    click,
    type,
    scroll,
    pressKey,
    tabs,
    close,
  };

  // Optional Camofox (Camoufox Firefox-based REST browser server, default http://127.0.0.1:9377)
  // Auto-used when CAMOFOX_URL or local port 9377 is running (or requested via engine: 'camofox').
  const camofoxBase = String(process.env.CAMOFOX_URL || 'http://127.0.0.1:9377').replace(/\/+$/, '');
  const camofoxUser = String(process.env.CAMOFOX_USER_ID || 'nova');
  const camofoxSession = `nova-${process.pid}`;
  const camofoxApiKey = String(process.env.CAMOFOX_API_KEY || '');
  let camofoxTabId = null;
  const camofoxTabs = []; // [{ id, url, title }]
  let activeEngine = 'chromium';

  const camofoxHeaders = () => ({
    'Content-Type': 'application/json',
    ...(camofoxApiKey ? { Authorization: `Bearer ${camofoxApiKey}` } : {}),
  });

  async function probeCamofox() {
    for (const ep of ['/health', `/tabs?userId=${encodeURIComponent(camofoxUser)}`]) {
      try {
        const res = await fetch(`${camofoxBase}${ep}`, { headers: camofoxHeaders(), signal: AbortSignal.timeout(450) });
        if (res.ok) return true;
      } catch {}
    }
    return false;
  }

  async function camofoxReq(method, endpoint, body = null, timeoutMs = 15_000) {
    const res = await fetch(`${camofoxBase}${endpoint}`, {
      method,
      headers: camofoxHeaders(),
      ...(body != null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(json?.error || json?.message || `Camofox HTTP ${res.status}: ${text.slice(0, 180)}`);
    return json ?? text;
  }

  const camofoxRef = (ref) => {
    if (ref == null) return undefined;
    const s = String(ref).trim();
    if (!s) return undefined;
    return /^\d+$/.test(s) ? `e${s}` : s;
  };

  async function camofoxSnapshot({ includeImage = true } = {}) {
    if (!camofoxTabId) throw new Error('No open Camofox tab. Call browser_open with a URL first.');
    const q = `userId=${encodeURIComponent(camofoxUser)}`;
    const data = await camofoxReq('GET', `/tabs/${encodeURIComponent(camofoxTabId)}/snapshot?${q}`);
    const snapText = typeof data === 'string' ? data : (data.snapshot || data.tree || data.text || JSON.stringify(data));
    const url = (typeof data === 'object' && data?.url) || camofoxTabs.find((t) => t.id === camofoxTabId)?.url || '';
    const title = (typeof data === 'object' && data?.title) || camofoxTabs.find((t) => t.id === camofoxTabId)?.title || '';
    let image = null;
    if (includeImage) {
      try {
        const sres = await fetch(`${camofoxBase}/tabs/${encodeURIComponent(camofoxTabId)}/screenshot?${q}`, { headers: camofoxHeaders(), signal: AbortSignal.timeout(6000) });
        if (sres.ok) {
          const ct = sres.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const sj = await sres.json();
            const raw = sj.data || sj.screenshot || sj.image;
            if (raw) image = { data: String(raw).replace(/^data:image\/\w+;base64,/, ''), mediaType: sj.mediaType || 'image/jpeg' };
          } else if (ct.includes('image/')) {
            const buf = Buffer.from(await sres.arrayBuffer());
            if (buf.length > 100) image = { data: buf.toString('base64'), mediaType: ct.split(';')[0] };
          }
        }
      } catch {}
    }
    const summary = `Nova Browser (Camofox) — ${title || '(untitled)'}\nURL: ${url}\nInteractive snapshot (pass ref like "e1" to browser_click / browser_type):\n${String(snapText).slice(0, 6000)}`;
    return { engine: 'camofox', url, title, elements: [], pageText: String(snapText).slice(0, 1400), image, summary };
  }

  const camofoxEngine = {
    engine: 'camofox',
    isOpen: async () => !!camofoxTabId && (await probeCamofox()),
    async goto(url) {
      const cleanUrl = normalizeBrowserUrl(url);
      if (!camofoxTabId) {
        const created = await camofoxReq('POST', '/tabs', { userId: camofoxUser, sessionKey: camofoxSession, url: cleanUrl });
        camofoxTabId = created.tabId || created.id;
        if (!camofoxTabId) throw new Error('Camofox did not return a tabId.');
        camofoxTabs.push({ id: camofoxTabId, url: cleanUrl, title: created.title || '' });
      } else {
        await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/navigate`, { userId: camofoxUser, url: cleanUrl });
        const cur = camofoxTabs.find((t) => t.id === camofoxTabId);
        if (cur) cur.url = cleanUrl;
      }
      return camofoxSnapshot();
    },
    snapshot: camofoxSnapshot,
    async inspectTarget({ ref, text, selector, x, y } = {}) {
      return { x: x ?? 0, y: y ?? 0, label: String(text || selector || camofoxRef(ref) || 'target') };
    },
    async click({ ref, text, selector, x, y } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      const payload = { userId: camofoxUser };
      if (ref != null) payload.ref = camofoxRef(ref);
      else if (selector) payload.selector = selector;
      else if (text) payload.text = text;
      else if (typeof x === 'number' && typeof y === 'number') { payload.x = x; payload.y = y; }
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/click`, payload);
      const snap = await camofoxSnapshot();
      return { ...snap, clicked: { label: String(text || selector || camofoxRef(ref) || 'target') } };
    },
    async type({ text, ref, label, selector, clear = false, pressEnter = false } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      const payload = { userId: camofoxUser, text: String(text ?? ''), clear: !!clear, submit: !!pressEnter };
      if (ref != null) payload.ref = camofoxRef(ref);
      else if (selector) payload.selector = selector;
      else if (label) payload.textTarget = label;
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/type`, payload);
      const snap = await camofoxSnapshot();
      return { ...snap, verified: true };
    },
    async scroll({ direction = 'down', amount = 520 } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/scroll`, { userId: camofoxUser, direction, amount });
      return camofoxSnapshot();
    },
    async pressKey(key) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/press`, { userId: camofoxUser, key });
      return camofoxSnapshot();
    },
    async tabs({ action = 'list', index, url } = {}) {
      if (action === 'list') {
        const lines = camofoxTabs.map((t, i) => `${i + 1}${t.id === camofoxTabId ? ' [active]' : ''}: ${t.title || '(untitled)'} — ${t.url}`);
        return { tabs: camofoxTabs.map((t, i) => ({ index: i + 1, active: t.id === camofoxTabId, title: t.title, url: t.url })), text: lines.join('\n') || 'No Camofox tabs open.' };
      }
      if (action === 'new') {
        const cleanUrl = url ? normalizeBrowserUrl(url) : 'about:blank';
        const created = await camofoxReq('POST', '/tabs', { userId: camofoxUser, sessionKey: camofoxSession, url: cleanUrl });
        camofoxTabId = created.tabId || created.id;
        camofoxTabs.push({ id: camofoxTabId, url: cleanUrl, title: created.title || '' });
        return camofoxSnapshot();
      }
      if (action === 'switch') {
        const t = camofoxTabs[(Number(index) || 1) - 1];
        if (!t) throw new Error(`No Camofox tab #${index}.`);
        camofoxTabId = t.id;
        return camofoxSnapshot();
      }
      if (action === 'close') {
        const idx = index ? Number(index) - 1 : camofoxTabs.findIndex((t) => t.id === camofoxTabId);
        const t = camofoxTabs[idx];
        if (!t) throw new Error('No matching Camofox tab to close.');
        await camofoxReq('DELETE', `/tabs/${encodeURIComponent(t.id)}?userId=${encodeURIComponent(camofoxUser)}`).catch(() => {});
        camofoxTabs.splice(idx, 1);
        if (t.id === camofoxTabId) camofoxTabId = camofoxTabs[0]?.id ?? null;
        return { text: `Closed Camofox tab. ${camofoxTabs.length} tab${camofoxTabs.length === 1 ? '' : 's'} remaining.` };
      }
      if (action === 'clear_data') {
      const cdp = await ensurePage();
      await cdp.send('Network.clearBrowserCookies').catch(() => {});
      await cdp.send('Network.clearBrowserCache').catch(() => {});
      await evalJs(cdp, 'try { localStorage.clear(); sessionStorage.clear(); } catch {}').catch(() => {});
      return { text: 'Cleared Nova Browser cookies, cache, and site storage as requested.' };
    }
    throw new Error(`Unknown browser_tabs action: "${action}".`);
    },
    async close() {
      for (const t of [...camofoxTabs]) {
        await camofoxReq('DELETE', `/tabs/${encodeURIComponent(t.id)}?userId=${encodeURIComponent(camofoxUser)}`).catch(() => {});
      }
      camofoxTabs.length = 0;
      camofoxTabId = null;
    },
  };

  async function pickEngine(requested = 'auto') {
    if (requested === 'chromium') { activeEngine = 'chromium'; return chromiumEngine; }
    if (requested === 'camofox') {
      if (await probeCamofox()) { activeEngine = 'camofox'; return camofoxEngine; }
      throw new Error(`Camofox browser server isn't running at ${camofoxBase}. Start camofox-browser (default port 9377), set CAMOFOX_URL, or connect the Camofox MCP preset in Settings -> Abilities -> Connections (or call browser_open with engine: "chromium").`);
    }
    // auto: prefer Camofox whenever a live camofox-browser server is running (avoids Chromium blocks), else dedicated visible Chromium CDP.
    if (await probeCamofox()) { activeEngine = 'camofox'; return camofoxEngine; }
    activeEngine = 'chromium';
    return chromiumEngine;
  }

  const current = () => (activeEngine === 'camofox' ? camofoxEngine : chromiumEngine);

  return {
    get engine() { return activeEngine; },
    isOpen: () => current().isOpen(),
    goto: async (url, { engine = 'auto' } = {}) => (await pickEngine(engine)).goto(url),
    snapshot: async (opts = {}) => (await (opts.engine ? pickEngine(opts.engine) : Promise.resolve(current()))).snapshot(opts),
    inspectTarget: (opts) => current().inspectTarget(opts),
    click: (opts) => current().click(opts),
    type: (opts) => current().type(opts),
    scroll: (opts) => current().scroll(opts),
    pressKey: (key) => current().pressKey(key),
    tabs: (opts) => current().tabs(opts),
    close: async () => { await Promise.all([chromiumEngine.close(), camofoxEngine.close()]); },
  };
}
