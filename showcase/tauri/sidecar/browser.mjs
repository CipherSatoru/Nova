// Dedicated custom-branded, high-precision Nova Browser driven over Chrome DevTools Protocol (CDP)
// with automatic Camofox (Firefox) engine support when running locally.
//
// Features:
// - Native dark obsidian-teal Nova Browser branding & Material You theme (no stock white Chromium chrome,
//   custom WM_CLASS=NovaBrowser, branded Nova Browser start page & SVG icon, persistent ~/Nova/Data/browser-profile).
// - High-precision vision + DOM automation: visual Set-of-Marks (SoM) numbered badges stamped onto vision screenshots,
//   cross-frame (same-origin iframe) & Shadow DOM traversal, occlusion-aware sticky-header avoidance,
//   network-idle + DOM settle detection, React/Vue/contenteditable-safe typing with readback verification,
//   live JS/console/network error capture, smooth Bezier virtual cursor glide, hover, select, drag, wait, and nav.
// - Never hijacks the user's personal browser or OS mouse cursor; preserves logins/cookies unless clear_data is called.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIR } from './store.mjs';

const VIEWPORT_W = 1280;
const VIEWPORT_H = 860;

// Signed 32-bit ARGB for Nova Browser's deep obsidian-teal Material You chrome theme (#FF0F5C63).
const NOVA_CHROME_SEED_COLOR = (0xFF0F5C63 | 0);

const BLOCKED_HOSTS = /^(?:169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|100\.100\.100\.200)$/i;

const NOVA_BROWSER_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <radialGradient id="bg" cx="50%" cy="35%" r="70%">
      <stop offset="0%" stop-color="#13474f"/>
      <stop offset="60%" stop-color="#071b1f"/>
      <stop offset="100%" stop-color="#030c0e"/>
    </radialGradient>
  </defs>
  <rect width="128" height="128" rx="30" fill="url(#bg)"/>
  <rect x="3" y="3" width="122" height="122" rx="27" fill="none" stroke="#78ffe2" stroke-opacity="0.45" stroke-width="3"/>
  <circle cx="64" cy="64" r="38" fill="none" stroke="#78ffe2" stroke-width="7"/>
  <circle cx="50" cy="58" r="6.5" fill="#78ffe2"/>
  <circle cx="78" cy="58" r="6.5" fill="#78ffe2"/>
  <path d="M46 79c6 7 30 7 36 0" fill="none" stroke="#78ffe2" stroke-width="6" stroke-linecap="round"/>
</svg>`;

/**
 * Install a Linux desktop entry + Nova Browser icon so `--class=NovaBrowser` displays Nova's real teal icon
 * in KDE Plasma, GNOME, Wayland, and X11 docks/taskbars instead of a generic gear icon.
 */
export function ensureNovaBrowserDesktopEntry({ homeDir = os.homedir(), iconSource = null } = {}) {
  if (process.platform !== 'linux') return null;
  try {
    const appsDir = path.join(homeDir, '.local', 'share', 'applications');
    const svgDir = path.join(homeDir, '.local', 'share', 'icons', 'hicolor', 'scalable', 'apps');
    const pngDir = path.join(homeDir, '.local', 'share', 'icons', 'hicolor', '256x256', 'apps');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(svgDir, { recursive: true });
    const svgPath = path.join(svgDir, 'nova-browser.svg');
    fs.writeFileSync(svgPath, NOVA_BROWSER_ICON_SVG, 'utf8');

    // Prefer a real bundled Nova PNG icon when available (KDE/GNOME docks resolve absolute PNG paths immediately).
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pngCandidates = [
      iconSource,
      path.resolve(here, '../src-tauri/icons/128x128@2x.png'),
      path.resolve(here, '../src-tauri/icons/icon.png'),
      path.resolve(here, '../src-tauri/icons/128x128.png'),
      '/usr/share/icons/hicolor/256x256@2/apps/nova.png',
      '/usr/share/icons/hicolor/128x128/apps/nova.png',
    ].filter(Boolean);
    let iconPath = svgPath;
    for (const src of pngCandidates) {
      if (fs.existsSync(src)) {
        fs.mkdirSync(pngDir, { recursive: true });
        const dst = path.join(pngDir, 'nova-browser.png');
        fs.copyFileSync(src, dst);
        iconPath = dst;
        break;
      }
    }

    const desktopPath = path.join(appsDir, 'NovaBrowser.desktop');
    const desktopContent = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Nova Browser',
      'GenericName=Nova AI Browser',
      'Comment=Dedicated high-precision visual browser for Nova',
      `Icon=${iconPath}`,
      'StartupWMClass=NovaBrowser',
      'Categories=Network;WebBrowser;',
      'NoDisplay=true',
      '',
    ].join('\n');
    fs.writeFileSync(desktopPath, desktopContent, 'utf8');
    return { desktopPath, iconPath };
  } catch {
    return null;
  }
}

/** Sleek dark-glass Nova Browser start page shown on initial launch (instead of stark white about:blank). */
export const NOVA_START_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Nova Browser</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#061417"/><circle cx="32" cy="32" r="20" fill="none" stroke="#78ffe2" stroke-width="5"/><circle cx="25" cy="29" r="3.5" fill="#78ffe2"/><circle cx="39" cy="29" r="3.5" fill="#78ffe2"/><path d="M23 40c3 3.5 15 3.5 18 0" fill="none" stroke="#78ffe2" stroke-width="3.2" stroke-linecap="round"/></svg>')}">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { min-height: 100vh; display: grid; place-items: center; background: radial-gradient(circle at 50% 28%, #0d2b31 0%, #061316 58%, #030a0c 100%); color: #e8fffa; font: 500 15px/1.5 ui-monospace, "Martian Mono", Menlo, monospace; }
  .card { width: min(620px, 90vw); padding: 36px 34px; border-radius: 18px; background: rgba(7, 24, 27, 0.88); border: 1px solid rgba(120, 255, 226, 0.28); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(120, 255, 226, 0.14); text-align: center; }
  .logo { width: 58px; height: 58px; margin: 0 auto 16px; border-radius: 16px; background: rgba(120, 255, 226, 0.1); border: 1.5px solid rgba(120, 255, 226, 0.5); display: grid; place-items: center; box-shadow: 0 0 24px rgba(120, 255, 226, 0.22); }
  h1 { font-size: 24px; letter-spacing: .04em; color: #78ffe2; margin-bottom: 8px; }
  p { color: #a7d4cc; font-size: 13px; margin-bottom: 22px; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
  .pill { padding: 6px 12px; border-radius: 999px; background: rgba(120, 255, 226, 0.08); border: 1px solid rgba(120, 255, 226, 0.24); color: #ccf9ef; font-size: 11.5px; }
</style></head><body>
<div class="card">
  <div class="logo"><svg viewBox="0 0 64 64" width="38" height="38"><circle cx="32" cy="32" r="21" fill="none" stroke="#78ffe2" stroke-width="4.5"/><circle cx="25" cy="29" r="3.5" fill="#78ffe2"/><circle cx="39" cy="29" r="3.5" fill="#78ffe2"/><path d="M23 40c3 3.5 15 3.5 18 0" fill="none" stroke="#78ffe2" stroke-width="3.2" stroke-linecap="round"/></svg></div>
  <h1>NOVA BROWSER</h1>
  <p>Dedicated visual workspace — logins stay saved, your mouse stays free, and you can click or take over anytime.</p>
  <div class="pills">
    <span class="pill">Persistent Sessions</span>
    <span class="pill">Isolated Virtual Cursor</span>
    <span class="pill">Live Vision + Console Diagnostics</span>
  </div>
</div></body></html>`)}`;

/** Configure the persistent profile directory with Nova Browser's obsidian-teal dark theme & profile branding. */
export function applyNovaBrowserTheme(profileDir) {
  try {
    const defDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defDir, { recursive: true });
    // 1. Default/Preferences: dark color scheme, obsidian-teal Material You chrome seed, profile name "Nova Browser".
    const prefFile = path.join(defDir, 'Preferences');
    let prefs = {};
    if (fs.existsSync(prefFile)) {
      try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')) || {}; } catch { prefs = {}; }
    }
    prefs.browser = {
      ...(prefs.browser || {}),
      custom_chrome_frame: true,
      has_seen_welcome_page: true,
      theme: {
        ...(prefs.browser?.theme || {}),
        color_scheme2: 2, // dark
        user_color2: NOVA_CHROME_SEED_COLOR,
        color_variant2: 1, // tonal spot
        is_grayscale2: false,
        follows_system_colors: false,
      },
    };
    prefs.profile = {
      ...(prefs.profile || {}),
      name: 'Nova Browser',
      default_content_setting_values: { ...(prefs.profile?.default_content_setting_values || {}) },
    };
    prefs.bookmark_bar = { ...(prefs.bookmark_bar || {}), show_on_all_tabs: false };
    prefs.session = { ...(prefs.session || {}), restore_on_startup: 5 };
    // Clear external extension alert prompts (e.g., KDE plasma-browser-integration on Linux).
    prefs.extensions = {
      ...(prefs.extensions || {}),
      alerts: { initialized: true },
    };
    fs.writeFileSync(prefFile, JSON.stringify(prefs));

    // 2. Local State: set profile cache display name to "Nova Browser".
    const stateFile = path.join(profileDir, 'Local State');
    let state = {};
    if (fs.existsSync(stateFile)) {
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch { state = {}; }
    }
    state.profile = state.profile || {};
    state.profile.info_cache = state.profile.info_cache || {};
    state.profile.info_cache.Default = {
      ...(state.profile.info_cache.Default || {}),
      name: 'Nova Browser',
      shortcut_name: 'Nova Browser',
      is_using_default_name: false,
    };
    fs.writeFileSync(stateFile, JSON.stringify(state));
  } catch {}
}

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
    const names = ['google-chrome', 'google-chrome-stable', 'brave-browser', 'microsoft-edge', 'chromium', 'chromium-browser', 'vivaldi'];
    for (const n of names) {
      const r = spawnSync('which', [n], { encoding: 'utf8', timeout: 1500 });
      const p = r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
      if (p && fs.existsSync(p)) return p;
    }
    const fixed = ['/usr/bin/google-chrome', '/usr/bin/brave-browser', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', ...playwrightGlobs()];
    for (const p of fixed) if (fs.existsSync(p)) return p;
    return null;
  }
  if (process.platform === 'darwin') {
    const fixed = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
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
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(la, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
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

// High-precision DOM + Shadow DOM + same-origin <iframe> interactive element indexer with occlusion probing.
const INDEX_SCRIPT = `(() => {
  const vw = window.innerWidth || 1280, vh = window.innerHeight || 860;
  const clean = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const norm = (s) => clean(s).replace(/\\u2026/g, '...').slice(0, 120);
  const INTERACTIVE = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,label[for],[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="checkbox"],[role="radio"],[role="combobox"],[role="textbox"],[role="searchbox"],[role="option"],[role="switch"],[role="slider"],[contenteditable="true"],[contenteditable=""],[onclick],[tabindex]:not([tabindex="-1"])';

  // Detect active top-layer modal dialogs (<dialog open> or aria-modal="true") so we focus on modal controls
  // instead of indexing background links occluded behind the modal backdrop (e.g. Lichess AI setup dialog).
  const openDialogs = [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')].filter((d) => {
    const st = window.getComputedStyle(d);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = d.getBoundingClientRect();
    return r.width > 40 && r.height > 40 && r.bottom > 0 && r.top < vh;
  });
  const activeModal = openDialogs.length ? openDialogs[openDialogs.length - 1] : null;

  const entries = [];
  const seen = new Set();
  const scrollers = [];
  const frameTexts = [];
  const boards = [];

  // Detect interactive boards / game canvases (e.g. Lichess Chessground <cg-board>, large <canvas> games).
  try {
    for (const cg of document.querySelectorAll('cg-board')) {
      const r = cg.getBoundingClientRect();
      if (r.width < 120 || r.height < 120) continue;
      const wrap = cg.closest('.cg-wrap') || cg.parentElement;
      const orient = wrap?.classList?.contains('orientation-black') ? 'black' : 'white';
      const sq = r.width / 8;
      const files = orient === 'white' ? 'abcdefgh' : 'hgfedcba';
      const ranks = orient === 'white' ? '87654321' : '12345678';
      const pieces = [];
      for (const p of cg.querySelectorAll('piece')) {
        const pr = p.getBoundingClientRect();
        if (pr.width < 4 || pr.height < 4) continue;
        const col = Math.max(0, Math.min(7, Math.floor((pr.left + pr.width / 2 - r.left) / sq)));
        const row = Math.max(0, Math.min(7, Math.floor((pr.top + pr.height / 2 - r.top) / sq)));
        const square = files[col] + ranks[row];
        const cls = [...p.classList].filter((c) => c !== 'dragging' && c !== 'ghost').join(' ');
        pieces.push({
          piece: cls,
          square,
          x: Math.round(r.left + (col + 0.5) * sq),
          y: Math.round(r.top + (row + 0.5) * sq),
        });
      }
      let moves = [...document.querySelectorAll('l4x kwdb, .rm6 kwdb, .tview2 move, rm6 kwdb')].map((m) => clean(m.textContent)).filter(Boolean);
      if (!moves.length) {
        // Lichess obfuscates move-list tag names per build (e.g. R7LV/DV2X/AUX8); match SAN move leaves inside the game table.
        const SAN = /^(?:[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#!?]*$/;
        const table = document.querySelector('.round__app, .round__app__table, .analyse__moves, .puzzle__moves, main');
        if (table) {
          for (const node of table.querySelectorAll('*')) {
            if (node.children.length === 0 && !node.closest('cg-board, coords, script, style')) {
              const t = clean(node.textContent);
              if (t && SAN.test(t)) moves.push(t);
            }
          }
        }
      }
      moves = moves.slice(-16);
      const lastMove = [];
      for (const sqEl of cg.querySelectorAll('square.last-move')) {
        const sr = sqEl.getBoundingClientRect();
        if (sr.width < 4 || sr.height < 4) continue;
        const col = Math.max(0, Math.min(7, Math.floor((sr.left + sr.width / 2 - r.left) / sq)));
        const row = Math.max(0, Math.min(7, Math.floor((sr.top + sr.height / 2 - r.top) / sq)));
        lastMove.push(files[col] + ranks[row]);
      }
      const turn = /your turn/i.test(document.title) ? 'your-turn' : /waiting for opponent/i.test(document.title) ? 'opponent-turn' : '';
      const status = clean(document.querySelector('.rcontrols .status, .result-wrap .status, .status')?.textContent || '') || turn;
      boards.push({
        kind: 'chessground',
        orientation: orient,
        left: Math.round(r.left),
        top: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        squareSize: Math.round(sq * 10) / 10,
        pieces,
        moves,
        ...(lastMove.length ? { lastMove } : {}),
        ...(status ? { status: status.slice(0, 80) } : {}),
      });
    }
    if (!boards.length) {
      for (const cv of document.querySelectorAll('canvas')) {
        const r = cv.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 180 && r.bottom > 0 && r.top < vh) {
          boards.push({
            kind: 'canvas',
            label: norm(cv.getAttribute('aria-label') || cv.id || 'canvas'),
            left: Math.round(r.left),
            top: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          });
          if (boards.length >= 3) break;
        }
      }
    }
  } catch {}

  const collect = (root, doc, win, ox, oy, depth, inShadow = false) => {
    if (!root || depth > 4) return;
    try {
      for (const el of root.querySelectorAll(INTERACTIVE)) {
        if (!seen.has(el)) { seen.add(el); entries.push({ el, doc, win, ox, oy, inShadow }); }
      }
      for (const el of root.querySelectorAll('label')) {
        if (!seen.has(el) && el.querySelector?.('input[type="radio"],input[type="checkbox"]')) {
          seen.add(el);
          entries.push({ el, doc, win, ox, oy, inShadow });
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collect(el.shadowRoot, doc, win, ox, oy, depth + 1, true);
        if (el.tagName === 'IFRAME') {
          try {
            const fr = el.getBoundingClientRect();
            const fdoc = el.contentDocument;
            const fwin = el.contentWindow;
            if (fdoc && fwin && fr.width > 12 && fr.height > 12) {
              const ft = clean((fdoc.body?.innerText || '').slice(0, 400));
              if (ft && frameTexts.length < 4) frameTexts.push(ft);
              collect(fdoc, fdoc, fwin, ox + fr.left, oy + fr.top, depth + 1, false);
            }
          } catch {}
        }
        // Catch custom React/Vue/Lichess clickable controls styled with cursor:pointer (not native <button>/<a>).
        if (!seen.has(el) && entries.length < 240 && !el.closest?.('#__nova_browser_hud__') && !el.closest?.('#__nova_som_layer__')) {
          const tag = el.tagName;
          const insideInteractive = el.parentElement?.closest?.('a[href],button,label,summary,[role="button"],[role="tab"],[role="menuitem"],[role="option"]');
          if (!insideInteractive && tag !== 'HTML' && tag !== 'BODY' && tag !== 'CG-BOARD' && tag !== 'PIECE' && tag !== 'SQUARE') {
            const st = win.getComputedStyle(el);
            if (st && st.cursor === 'pointer' && st.display !== 'none' && st.visibility !== 'hidden') {
              const r = el.getBoundingClientRect();
              if (r.width >= 14 && r.height >= 14 && r.width <= 460 && r.height <= 220) {
                const hasChildInteractive = el.querySelector?.('a[href],button,input,select,textarea,[role="button"]');
                const txt = clean(el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.innerText || '');
                if (!hasChildInteractive && txt && txt.length <= 90) {
                  seen.add(el);
                  entries.push({ el, doc, win, ox, oy, inShadow, customPointer: true });
                }
              }
            }
          }
        }
        // Detect scrollable inner panes (sidebars, modals, chat panes, lists).
        if (scrollers.length < 6 && el !== doc.body && el !== doc.documentElement && !el.closest?.('#__nova_browser_hud__')) {
          const st = win.getComputedStyle(el);
          if (st && /(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 40 && el.clientHeight >= 100 && el.clientWidth >= 100) {
            const r = el.getBoundingClientRect();
            const gx = ox + r.left, gy = oy + r.top;
            if (gx + r.width > 0 && gx < vw && gy + r.height > 0 && gy < vh) {
              const lbl = norm(el.getAttribute?.('aria-label') || el.getAttribute?.('role') || el.id || el.tagName.toLowerCase());
              const selector = el.id ? '#' + el.id : '';
              scrollers.push({ label: lbl, ...(selector ? { selector } : {}), x: Math.round(gx + r.width / 2), y: Math.round(gy + r.height / 2), scrollY: Math.round(el.scrollTop), maxY: Math.round(el.scrollHeight - el.clientHeight) });
            }
          }
        }
      }
    } catch {}
  };
  collect(activeModal || document, document, window, 0, 0, 0, false);

  const labelFor = (el, doc) => {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return norm(aria);
    const lblBy = el.getAttribute?.('aria-labelledby');
    if (lblBy) {
      const txt = lblBy.split(/\\s+/).map((id) => doc.getElementById(id)?.innerText ?? '').join(' ');
      if (clean(txt)) return norm(txt);
    }
    if (el.id) {
      try {
        const l = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l && clean(l.innerText)) return norm(l.innerText);
      } catch {}
    }
    const wrapLabel = el.closest?.('label');
    if (wrapLabel && clean(wrapLabel.innerText)) return norm(wrapLabel.innerText);
    for (const attr of ['placeholder', 'title', 'data-tooltip', 'aria-description', 'alt']) {
      const v = el.getAttribute?.(attr);
      if (v) return norm(v);
    }
    const svgTitle = el.querySelector?.('svg title')?.textContent;
    if (svgTitle && clean(svgTitle)) return norm(svgTitle);
    const imgAlt = el.querySelector?.('img[alt]')?.getAttribute?.('alt');
    if (imgAlt && clean(imgAlt)) return norm(imgAlt);
    const txt = clean(el.innerText || el.textContent || '');
    if (txt) return norm(txt);
    if (el.value && el.type !== 'password') return norm(el.value);
    const tid = el.getAttribute?.('data-testid') || el.name;
    if (tid) return norm(tid);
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
    if (t === 'label') {
      const inp = el.control || el.querySelector?.('input');
      if (inp?.type === 'radio') return 'radio';
      if (inp?.type === 'checkbox') return 'checkbox';
      return 'button';
    }
    if (el.isContentEditable) return 'textbox';
    return t;
  };

  // Find an unoccluded clickable point inside the element (pierces open Shadow DOMs; checks center + 4 quadrants).
  const probeHit = (el, doc, r) => {
    const pts = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + r.width * 0.25, r.top + r.height * 0.5],
      [r.left + r.width * 0.75, r.top + r.height * 0.5],
      [r.left + r.width * 0.5, r.top + r.height * 0.25],
      [r.left + r.width * 0.5, r.top + r.height * 0.75],
    ];
    for (const [px, py] of pts) {
      if (px < 1 || py < 1) continue;
      let hit = doc.elementFromPoint(px, py);
      let guard = 0;
      while (hit && hit.shadowRoot && guard++ < 6) {
        const inner = hit.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (!hit || hit === el || el.contains(hit) || (hit !== doc.documentElement && hit !== doc.body && hit.contains(el))) return [px, py, true];
      const hr = hit.getBoundingClientRect();
      if (hr.width <= r.width * 1.5 && hr.height <= r.height * 1.5) return [px, py, true];
    }
    return [r.left + r.width / 2, r.top + r.height / 2, false];
  };

  const items = [];
  const refs = [];
  const FORM_ROLES = new Set(['text', 'search', 'email', 'password', 'url', 'tel', 'number', 'textarea', 'textbox', 'select', 'checkbox', 'radio', 'switch', 'combobox', 'searchbox', 'slider']);

  for (const { el, doc, win, ox, oy, inShadow } of entries) {
    if (items.length >= 140) break;
    if (el.closest?.('#__nova_browser_hud__') || el.closest?.('#__nova_som_layer__')) continue;
    const st = win.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0 || st.pointerEvents === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const gl = ox + r.left, gt = oy + r.top, gr = gl + r.width, gb = gt + r.height;
    if (gb < 0 || gt > vh || gr < 0 || gl > vw) continue;
    const [lx, ly, visible] = probeHit(el, doc, r);
    if (!visible) continue;
    const cx = Math.max(1, Math.min(vw - 2, Math.round(ox + lx)));
    const cy = Math.max(1, Math.min(vh - 2, Math.round(oy + ly)));
    const label = labelFor(el, doc);
    const role = roleOf(el);
    if (!label && !FORM_ROLES.has(role) && role !== 'button') continue;
    refs.push({ el, doc, win, ox, oy });
    const entry = {
      ref: refs.length,
      role,
      label: label || role,
      x: cx,
      y: cy,
      left: Math.max(0, Math.round(gl)),
      top: Math.max(0, Math.round(gt)),
      w: Math.round(r.width),
      h: Math.round(r.height),
      ...(ox || oy ? { inFrame: true } : {}),
      ...(inShadow ? { inShadow: true } : {}),
    };
    if (['text', 'search', 'email', 'url', 'tel', 'number', 'textarea', 'textbox', 'select', 'searchbox', 'combobox'].includes(role)) {
      const val = el.tagName === 'SELECT' ? (el.options?.[el.selectedIndex]?.text || el.value || '') : (el.isContentEditable ? el.innerText : el.value);
      if (val) entry.value = norm(val);
    }
    if (el.tagName === 'SELECT') {
      entry.options = [...(el.options || [])].slice(0, 12).map((o) => norm(o.text || o.value));
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      const ctrl = el.tagName === 'LABEL' ? (el.control || el.querySelector?.('input')) : el;
      entry.checked = !!(ctrl?.checked ?? (el.getAttribute('aria-checked') === 'true'));
    }
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') entry.disabled = true;
    items.push(entry);
  }
  window.__novaRefs = refs;

  const mainText = clean((document.body?.innerText || '').slice(0, 2000));
  const pageText = frameTexts.length ? clean(mainText + ' | [iframe] ' + frameTexts.join(' | ')) : mainText;
  const errors = Array.isArray(window.__novaErrors) ? window.__novaErrors.slice(-10) : [];
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), maxY: Math.max(0, Math.round((document.documentElement?.scrollHeight || vh) - vh)) },
    elements: items,
    scrollers,
    boards,
    errors,
    pageText: pageText.slice(0, 1400),
  };
})()`;

// Stamp crisp Set-of-Marks (SoM) numeric badges (plus optional 100px precision coordinate ruler for boards/canvases)
// strictly for the vision screenshot frame, then remove immediately.
const SOM_STAMP_SCRIPT = (elements, { showGrid = false } = {}) => `(() => {
  try {
    let layer = document.getElementById('__nova_som_layer__');
    if (layer) layer.remove();
    layer = document.createElement('div');
    layer.id = '__nova_som_layer__';
    layer.setAttribute('popover', 'manual');
    layer.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:none;background:transparent;pointer-events:none;z-index:2147483646;overflow:hidden;';
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 860;
    if (${showGrid ? 'true' : 'false'}) {
      for (let x = 100; x < vw; x += 100) {
        const tick = document.createElement('div');
        tick.textContent = String(x);
        tick.style.cssText = 'position:fixed;left:' + (x - 14) + 'px;top:0;width:28px;height:12px;line-height:12px;text-align:center;background:rgba(4,20,22,0.82);color:#78ffe2;border-bottom:1px solid rgba(120,255,226,0.55);font:700 8.5px/12px ui-monospace,monospace;';
        layer.appendChild(tick);
      }
      for (let y = 100; y < vh; y += 100) {
        const tick = document.createElement('div');
        tick.textContent = String(y);
        tick.style.cssText = 'position:fixed;left:0;top:' + (y - 6) + 'px;width:24px;height:12px;line-height:12px;text-align:center;background:rgba(4,20,22,0.82);color:#78ffe2;border-right:1px solid rgba(120,255,226,0.55);font:700 8.5px/12px ui-monospace,monospace;';
        layer.appendChild(tick);
      }
    }
    const items = ${JSON.stringify(elements.slice(0, 90).map((e) => ({ ref: e.ref, l: e.left, t: e.top, w: e.w, h: e.h, isForm: ['text', 'search', 'email', 'password', 'url', 'tel', 'number', 'textarea', 'textbox', 'select', 'combobox', 'searchbox'].includes(e.role) })))};
    const placed = [];
    for (const it of items) {
      const bx = Math.max(1, Math.min(vw - 24, it.l));
      const by = Math.max(1, Math.min(vh - 16, it.t - 1));
      if (placed.some((p) => Math.abs(p[0] - bx) < 18 && Math.abs(p[1] - by) < 13)) continue;
      placed.push([bx, by]);
      const accent = it.isForm ? '#ffd166' : '#78ffe2';
      const tag = document.createElement('div');
      tag.textContent = String(it.ref);
      tag.style.cssText = 'position:fixed;left:' + bx + 'px;top:' + by + 'px;padding:0 3.5px;min-width:14px;height:13px;line-height:13px;text-align:center;border-radius:3px;background:rgba(4,20,22,0.92);border:1px solid ' + accent + ';color:' + accent + ';font:700 9.5px/13px ui-monospace,monospace;box-shadow:0 1px 3px rgba(0,0,0,0.6);';
      layer.appendChild(tag);
    }
    (document.documentElement || document.body).appendChild(layer);
    try { layer.showPopover?.(); } catch {}
  } catch {}
})()`;

const SOM_CLEAR_SCRIPT = `(() => { document.getElementById('__nova_som_layer__')?.remove(); })()`;

const HUD_SHOW_SCRIPT = (x, y, click, status = '') => `(() => {
  try {
    let hud = document.getElementById('__nova_browser_hud__');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = '__nova_browser_hud__';
      hud.setAttribute('popover', 'manual');
      hud.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:none;background:transparent;pointer-events:none;z-index:2147483647;overflow:hidden;';
      hud.innerHTML = '<div id="__nova_cursor__" style="position:fixed;left:0;top:0;width:24px;height:24px;transform:translate(-40px,-40px);transition:transform 90ms linear;filter:drop-shadow(0 2px 8px rgba(120,255,226,.8));">'
        + '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 3l15 9.5-6.6 1.7-3.2 6.3z" fill="#78ffe2" stroke="#04191b" stroke-width="1.8" stroke-linejoin="round"/></svg></div>'
        + '<div id="__nova_badge__" style="position:fixed;right:12px;bottom:12px;display:flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;background:rgba(5,20,23,0.92);border:1px solid rgba(120,255,226,0.5);color:#d7fff6;font:600 11px/1.2 ui-monospace,monospace;letter-spacing:.03em;box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(8px);"><span style="width:7px;height:7px;border-radius:50%;background:#78ffe2;box-shadow:0 0 8px #78ffe2;display:inline-block;"></span><span id="__nova_badge_txt__">NOVA BROWSER · You can click anytime</span></div>';
      (document.documentElement || document.body).appendChild(hud);
      try { hud.showPopover?.(); } catch {}
    }
    hud.style.display = 'block';
    const btxt = document.getElementById('__nova_badge_txt__');
    if (btxt) btxt.textContent = ${JSON.stringify(status ? `NOVA BROWSER · ${status}` : 'NOVA BROWSER · You can click anytime')};
    const cur = document.getElementById('__nova_cursor__');
    if (cur && Number.isFinite(${Number(x)}) && Number.isFinite(${Number(y)})) {
      cur.style.transform = 'translate(' + Math.round(${Number(x)} - 3) + 'px,' + Math.round(${Number(y)} - 3) + 'px)';
    }
    if (${click ? 'true' : 'false'}) {
      const ring = document.createElement('div');
      ring.style.cssText = 'position:fixed;left:' + Math.round(${Number(x)} - 14) + 'px;top:' + Math.round(${Number(y)} - 14) + 'px;width:28px;height:28px;border-radius:50%;border:2px solid #78ffe2;box-shadow:0 0 14px rgba(120,255,226,.8);transform:scale(0.35);opacity:0.95;transition:transform 260ms ease-out,opacity 260ms ease-out;';
      hud.appendChild(ring);
      requestAnimationFrame(() => { ring.style.transform = 'scale(1.5)'; ring.style.opacity = '0'; });
      setTimeout(() => ring.remove(), 300);
    }
  } catch {}
})()`;

const HUD_TOGGLE_SCRIPT = (visible) => `(() => {
  const h = document.getElementById('__nova_browser_hud__');
  if (h) h.style.display = ${visible ? "'block'" : "'none'"};
})()`;

/** Create a dedicated visible custom-branded Nova Browser controller. */
export function createNovaBrowser({
  profileDir = path.join(DIR, 'browser-profile'),
  headless = false,
  binary = null,
  width = VIEWPORT_W,
  height = VIEWPORT_H,
  onEvent = () => {},
} = {}) {
  let proc = null;
  let attachedExisting = false;
  let debugPort = null;
  let activeTargetId = null;
  let pageCdp = null;
  let launching = null;
  let browserUa = '';
  let cursorPos = { x: Math.round(width / 2), y: Math.round(height / 2) };
  const cdpErrors = [];
  const inflight = new Map(); // requestId -> timestamp
  let lastNetActivity = 0;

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
    if (!debugPort) return false;
    if (!attachedExisting && (!proc || proc.exitCode !== null)) return false;
    try {
      const res = await fetch(`${baseHttp()}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {}
    if (attachedExisting) { attachedExisting = false; debugPort = null; }
    return false;
  }

  async function connectToTarget(target) {
    if (pageCdp && !pageCdp.closed && activeTargetId === target.id) return pageCdp;
    pageCdp?.close();
    inflight.clear();
    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable').catch(() => {});
    await client.send('Log.enable').catch(() => {});
    if (headless && browserUa) {
      await client.send('Emulation.setUserAgentOverride', {
        userAgent: browserUa,
        acceptLanguage: 'en-US,en;q=0.9',
      }).catch(() => {});
    }
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: NEW_DOC_SCRIPT }).catch(() => {});
    await client.send('Runtime.evaluate', { expression: NEW_DOC_SCRIPT }).catch(() => {});
    client.on('Network.requestWillBeSent', (p) => {
      if (p?.type === 'WebSocket' || p?.type === 'EventSource') return;
      if (p?.requestId) { inflight.set(p.requestId, Date.now()); lastNetActivity = Date.now(); }
    });
    const finishReq = (p) => {
      if (p?.requestId) inflight.delete(p.requestId);
      lastNetActivity = Date.now();
    };
    client.on('Network.loadingFinished', finishReq);
    client.on('Network.loadingFailed', (p) => {
      finishReq(p);
      if (p?.errorText && !/ERR_ABORTED/i.test(p.errorText) && p?.type && ['Document', 'XHR', 'Fetch', 'Script'].includes(p.type)) {
        pushCdpError(`Network ${p.type}: ${p.errorText}`);
      }
    });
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
      await fetch(`${baseHttp()}/json/new?${encodeURIComponent(NOVA_START_PAGE)}`, { method: 'PUT' })
        .catch(() => fetch(`${baseHttp()}/json/new?about:blank`));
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
        throw new Error('No Chromium-based browser found (install Chrome, Brave, Edge, or Chromium, or set NOVA_BROWSER_BIN).');
      }
      fs.mkdirSync(profileDir, { recursive: true });
      const resolvedProfile = (fs.realpathSync.native ?? fs.realpathSync)(profileDir);
      const activePortFile = path.join(resolvedProfile, 'DevToolsActivePort');

      // Reuse an already-running Nova Browser on this same profile (e.g. main Nova + Browser Subagent sharing one window!).
      if (fs.existsSync(activePortFile)) {
        try {
          const existingPort = Number(fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/)[0]);
          if (Number.isInteger(existingPort) && existingPort > 0) {
            const vr = await fetch(`http://127.0.0.1:${existingPort}/json/version`, { signal: AbortSignal.timeout(1200) });
            if (vr.ok) {
              const vj = await vr.json().catch(() => null);
              if (vj?.['User-Agent']) browserUa = String(vj['User-Agent']).replace(/HeadlessChrome\//g, 'Chrome/');
              debugPort = existingPort;
              attachedExisting = true;
              proc = null;
              onEvent({ type: 'browser_attach', port: debugPort });
              return;
            }
          }
        } catch {}
      }

      applyNovaBrowserTheme(profileDir);
      if (!headless && process.platform === 'linux') ensureNovaBrowserDesktopEntry();
      try { fs.unlinkSync(activePortFile); } catch {}
      attachedExisting = false;
      const args = [
        `--user-data-dir=${resolvedProfile}`,
        '--remote-debugging-port=0',
        `--window-size=${width},${height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        '--no-service-autorun',
        '--disable-component-update',
        '--disable-domain-reliability',
        '--disable-infobars',
        '--disable-features=Translate',
        '--disable-popup-blocking',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--force-dark-mode',
        '--lang=en-US',
        ...(process.platform === 'linux' ? ['--class=NovaBrowser', '--password-store=basic'] : []),
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
        ...(headless ? ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] : ['--new-window']),
        ...(!headless && process.platform === 'linux' && (process.getuid?.() === 0 || process.env.CI) ? ['--no-sandbox'] : []),
        NOVA_START_PAGE,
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

  /** Wait for readyState === 'complete' AND network idle (pruning stale >5s requests) + paint settle. */
  async function waitForSettle(cdp, maxMs = 5500) {
    const deadline = Date.now() + maxMs;
    const minWait = Date.now() + 140;
    while (Date.now() < deadline) {
      const now = Date.now();
      for (const [id, ts] of inflight) if (now - ts > 4500) inflight.delete(id);
      let ready = false;
      try {
        const st = await evalJs(cdp, 'document.readyState');
        ready = st === 'complete';
      } catch { break; }
      const netQuiet = inflight.size === 0 && (now - lastNetActivity >= 220);
      if (ready && netQuiet && now >= minWait) break;
      await sleep(90);
    }
    // Wait two animation frames so SPA DOM updates & layout measurements stabilize.
    await evalJs(cdp, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))').catch(() => {});
  }

  // Pruned CDP Accessibility tree (Antigravity-style semantic landmarks & controls that supplement DOM refs).
  async function fetchPrunedAxTree(cdp) {
    try {
      const res = await cdp.send('Accessibility.getFullAXTree', { depth: 5 }, 3500);
      const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
      const KEEP = new Set(['heading', 'dialog', 'alert', 'status', 'alertdialog', 'tablist', 'tab', 'menu', 'menuitem', 'grid', 'slider', 'switch']);
      const out = [];
      for (const n of nodes) {
        if (n.ignored) continue;
        const role = String(n.role?.value ?? '').toLowerCase();
        const name = String(n.name?.value ?? '').replace(/\s+/g, ' ').trim();
        if (!name || !KEEP.has(role)) continue;
        out.push(`${role}: ${name.slice(0, 80)}`);
        if (out.length >= 24) break;
      }
      return out;
    } catch { return []; }
  }

  // Lightweight state signature captured before/after actions to verify whether the page actually changed.
  async function captureStateSig(cdp) {
    return evalJs(cdp, `(() => {
      const txt = (document.body?.innerText || '').slice(0, 4000);
      let h = 2166136261;
      for (let i = 0; i < txt.length; i++) h = Math.imul(h ^ txt.charCodeAt(i), 16777619);
      const cg = [...document.querySelectorAll('cg-board piece')].map((p) => p.className + '@' + Math.round(p.getBoundingClientRect().left) + ',' + Math.round(p.getBoundingClientRect().top)).sort().join('|');
      return {
        url: location.href,
        title: document.title || '',
        hash: (h >>> 0).toString(16),
        domCount: document.querySelectorAll('*').length,
        boardSig: cg,
        activeTag: document.activeElement?.tagName || '',
      };
    })()`).catch(() => null);
  }

  function describeStateDiff(before, after, actionLabel = 'action') {
    if (!before || !after) return '';
    const changes = [];
    if (before.url !== after.url) changes.push(`navigated to ${after.url}`);
    else if (before.title !== after.title) changes.push(`title -> "${after.title}"`);
    if (before.boardSig !== after.boardSig) changes.push('board pieces moved');
    if (before.hash !== after.hash) changes.push('page content updated');
    if (Math.abs((after.domCount ?? 0) - (before.domCount ?? 0)) >= 2) changes.push(`DOM nodes ${before.domCount}->${after.domCount}`);
    if (changes.length) return `Verified (${actionLabel}): ${changes.join(', ')}.`;
    return `Notice (${actionLabel}): page state did not change — check coordinates, try drag vs click, or inspect with browser_eval.`;
  }

  async function snapshot({ includeImage = true, fullPage = false, showTags = true, grid = false } = {}) {
    const cdp = await ensurePage();
    if (!headless) await evalJs(cdp, HUD_TOGGLE_SCRIPT(false)).catch(() => {});
    const [info, axSummary] = await Promise.all([evalJs(cdp, INDEX_SCRIPT), fetchPrunedAxTree(cdp)]);
    const hasBoard = Array.isArray(info.boards) && info.boards.length > 0;
    const showGrid = Boolean(grid || hasBoard);
    let image = null;
    if (includeImage) {
      if ((showTags && info.elements?.length) || showGrid) {
        await evalJs(cdp, SOM_STAMP_SCRIPT(showTags ? (info.elements ?? []) : [], { showGrid })).catch(() => {});
      }
      try {
        const vw = Math.max(100, info.viewport?.width || VIEWPORT_W);
        const vh = Math.max(100, info.viewport?.height || VIEWPORT_H);
        // 1:1 exact CSS-pixel capture (scale: 1) eliminates HiDPI 1.25x/1.5x/2x coordinate drift for vision models!
        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          ...(fullPage ? { captureBeyondViewport: true } : { clip: { x: 0, y: 0, width: vw, height: vh, scale: 1 } }),
        });
        if (shot?.data) image = { data: shot.data, mediaType: 'image/jpeg' };
      } finally {
        if ((showTags && info.elements?.length) || showGrid) {
          await evalJs(cdp, SOM_CLEAR_SCRIPT).catch(() => {});
        }
      }
    }
    if (!headless) await evalJs(cdp, HUD_SHOW_SCRIPT(cursorPos.x, cursorPos.y, false)).catch(() => {});

    const lines = [
      `Nova Browser — ${info.title || '(untitled)'}`,
      `URL: ${info.url}`,
      `Viewport: ${info.viewport.width}x${info.viewport.height} (1:1 CSS pixels${showGrid ? ', 100px ruler ticks on screenshot' : ''}) · Scroll: ${info.scroll.y}/${info.scroll.maxY}px`,
    ];
    if (info.boards?.length) {
      for (const b of info.boards) {
        if (b.kind === 'chessground') {
          lines.push(`Interactive Chessboard (Lichess Chessground): orientation=${b.orientation} rect=[${b.left},${b.top},${b.width}x${b.height}] square=${b.squareSize}px${b.status ? ` status="${b.status}"` : ''}`);
          if (b.lastMove?.length) lines.push(`Last move squares: ${b.lastMove.join(' <-> ')}`);
          if (b.moves?.length) lines.push(`Recent moves: ${b.moves.join(' ')}`);
          if (b.pieces?.length) {
            const pStr = b.pieces.map((p) => `${p.piece.replace(/\bwhite\b/g, 'W').replace(/\bblack\b/g, 'B').replace(/\s+/g, '')}@${p.square}(${p.x},${p.y})`).join(' ');
            lines.push(`Pieces (exact pixel centers): ${pStr}`);
          }
          lines.push(`Square center formula (${b.orientation}): file a..h col=${b.orientation === 'white' ? '0..7' : '7..0'}, rank 8..1 row=${b.orientation === 'white' ? '0..7' : '7..0'} -> x=${b.left}+(col+0.5)*${b.squareSize}, y=${b.top}+(row+0.5)*${b.squareSize}. Move by browser_drag or browser_batch click(from)->click(to).`);
        } else {
          lines.push(`Interactive Canvas "${b.label}": rect=[${b.left},${b.top},${b.width}x${b.height}] center=(${Math.round(b.left + b.width / 2)},${Math.round(b.top + b.height / 2)})`);
        }
      }
    }
    if (info.elements?.length) {
      lines.push('Interactive elements (numbered badges match the screenshot — pass ref to browser_click / browser_type / browser_select):');
      for (const e of info.elements) {
        const val = e.value ? ` = "${e.value}"` : '';
        const chk = e.checked !== undefined ? (e.checked ? ' [checked]' : ' [unchecked]') : '';
        const dis = e.disabled ? ' [disabled]' : '';
        const frm = e.inFrame ? ' [iframe]' : '';
        const opts = e.options?.length ? ` options=[${e.options.slice(0, 6).join(', ')}]` : '';
        lines.push(`[${e.ref}] ${e.role} "${e.label}"${val}${chk}${dis}${frm}${opts} (${e.x},${e.y})`);
      }
    } else {
      lines.push('(No interactive elements indexed on this viewport — you can still click by x,y or scroll.)');
    }
    if (axSummary.length) {
      lines.push(`Accessibility landmarks: ${axSummary.slice(0, 14).join(' · ')}`);
    }
    if (info.scrollers?.length) {
      lines.push(`Scrollable containers: ${info.scrollers.map((s) => `"${s.label}" at (${s.x},${s.y}) ${s.scrollY}/${s.maxY}px`).join('; ')}`);
    }
    const mergedErrors = [...new Set([...(info.errors ?? []), ...cdpErrors.slice(-10)])].slice(-12);
    if (mergedErrors.length) {
      lines.push('', `Console / runtime errors (${mergedErrors.length}):`);
      for (const err of mergedErrors) lines.push(`! ${err}`);
    }
    if (info.pageText) {
      lines.push('', 'Visible text:', info.pageText.slice(0, 900));
    }
    return { ...info, axSummary, errors: mergedErrors, image, summary: lines.join('\n') };
  }

  async function goto(url) {
    const cleanUrl = normalizeBrowserUrl(url);
    cdpErrors.length = 0;
    inflight.clear();
    const cdp = await ensurePage();
    await cdp.send('Page.navigate', { url: cleanUrl });
    await waitForSettle(cdp, 9000);
    return snapshot();
  }

  /** Glide the isolated virtual browser cursor smoothly along an eased quadratic Bezier path (0 OS cursor conflict). */
  async function smoothMove(cdp, toX, toY, { clickRipple = false, status = '' } = {}) {
    const sx = cursorPos.x, sy = cursorPos.y;
    const dist = Math.hypot(toX - sx, toY - sy);
    const steps = headless ? 2 : Math.max(5, Math.min(12, Math.round(dist / 55)));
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
        await evalJs(cdp, HUD_SHOW_SCRIPT(px, py, clickRipple && i === steps, status)).catch(() => {});
      }
      if (!headless && i < steps) await sleep(12);
    }
    cursorPos = { x: toX, y: toY };
  }

  /** Occlusion-aware target resolver (handles refs across iframes/Shadow DOM, CSS selectors, text labels, and sticky-header avoidance). */
  async function resolveTarget(cdp, { ref, text, selector, x, y }) {
    if (typeof x === 'number' && typeof y === 'number') {
      return { x: Math.round(x), y: Math.round(y), label: `(${Math.round(x)}, ${Math.round(y)})` };
    }
    const numRef = typeof ref === 'number' ? ref : (typeof ref === 'string' && /^e?\d+$/i.test(ref.trim()) ? Number(ref.trim().replace(/^e/i, '')) : null);
    const expr = `(async () => {
      const ref = ${numRef != null && Number.isFinite(numRef) ? numRef : 'null'};
      const sel = ${selector ? JSON.stringify(String(selector)) : 'null'};
      const txt = ${text ? JSON.stringify(String(text)) : 'null'};
      const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').replace(/\\u2026/g, '...').trim().toLowerCase();
      const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      let hit = null; // { el, doc, win, ox, oy }
      if (ref != null && Array.isArray(window.__novaRefs) && window.__novaRefs[ref - 1]) {
        const cand = window.__novaRefs[ref - 1];
        if (cand?.el?.isConnected) hit = cand;
      }
      if (!hit && sel) {
        try {
          const el = document.querySelector(sel);
          if (el) hit = { el, doc: document, win: window, ox: 0, oy: 0 };
        } catch {}
        if (!hit) {
          // Search same-origin iframes too.
          for (const fr of document.querySelectorAll('iframe')) {
            try {
              const el = fr.contentDocument?.querySelector(sel);
              if (el) {
                const frRect = fr.getBoundingClientRect();
                hit = { el, doc: fr.contentDocument, win: fr.contentWindow, ox: frRect.left, oy: frRect.top };
                break;
              }
            } catch {}
          }
        }
      }
      if (!hit && txt) {
        const q = norm(txt);
        const list = Array.isArray(window.__novaRefs) && window.__novaRefs.length
          ? window.__novaRefs.filter((c) => c?.el?.isConnected)
          : [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[tabindex]')].map((el) => ({ el, doc: document, win: window, ox: 0, oy: 0 }));
        const labelOf = (c) => {
          const n = c.el;
          return norm(n.getAttribute?.('aria-label') || n.getAttribute?.('placeholder') || n.getAttribute?.('title') || n.innerText || n.textContent || n.value || '');
        };
        hit = list.find((c) => labelOf(c) === q)
          || list.find((c) => labelOf(c).startsWith(q))
          || list.find((c) => labelOf(c).includes(q));
        if (!hit) {
          const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
          let cur;
          while ((cur = w.nextNode())) {
            const r = cur.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) continue;
            const t = norm(cur.innerText || '');
            if (t === q || (t.includes(q) && t.length < q.length + 40)) { hit = { el: cur, doc: document, win: window, ox: 0, oy: 0 }; break; }
          }
        }
      }
      if (!hit) return null;
      const { el, doc, win } = hit;
      let ox = hit.ox || 0, oy = hit.oy || 0;
      const vw = window.innerWidth || 1280, vh = window.innerHeight || 860;
      let r = el.getBoundingClientRect();
      // Scroll into center only if off-viewport or near extreme edges.
      if (oy + r.top < 36 || oy + r.bottom > vh - 24 || ox + r.left < 0 || ox + r.right > vw) {
        try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        await raf2();
        // Refresh iframe offset if inside iframe.
        if (doc !== document && win.frameElement) {
          const fr = win.frameElement.getBoundingClientRect();
          ox = fr.left; oy = fr.top;
        }
        r = el.getBoundingClientRect();
      }
      // Sticky-header avoidance: if center is covered by a top sticky bar, scroll up slightly and re-measure.
      let lx = r.left + r.width / 2, ly = r.top + r.height / 2;
      const topHit = doc.elementFromPoint(lx, ly);
      if (topHit && topHit !== el && !el.contains(topHit) && !topHit.contains(el)) {
        const hr = topHit.getBoundingClientRect();
        if (hr.top <= 4 && hr.height <= 140) {
          win.scrollBy(0, -(hr.height + 28));
          await raf2();
          r = el.getBoundingClientRect();
          lx = r.left + r.width / 2; ly = r.top + r.height / 2;
        }
      }
    // Pick first unoccluded interior point if center is still partially covered (piercing Shadow DOM).
      const probes = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + r.width * 0.25, r.top + r.height * 0.5],
        [r.left + r.width * 0.75, r.top + r.height * 0.5],
        [r.left + r.width * 0.5, r.top + r.height * 0.25],
        [r.left + r.width * 0.5, r.top + r.height * 0.75],
      ];
      for (const [px, py] of probes) {
        let h = doc.elementFromPoint(px, py), g = 0;
        while (h && h.shadowRoot && g++ < 6) {
          const inn = h.shadowRoot.elementFromPoint(px, py);
          if (!inn || inn === h) break;
          h = inn;
        }
        if (!h || h === el || el.contains(h) || h.contains(el)) { lx = px; ly = py; break; }
      }
      const cx = Math.max(1, Math.min(vw - 2, Math.round(ox + lx)));
      const cy = Math.max(1, Math.min(vh - 2, Math.round(oy + ly)));
      const label = String(el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.innerText || el.value || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
      window.__novaLastEl = el;
      return { x: cx, y: cy, label, tag: el.tagName.toLowerCase(), isContentEditable: !!el.isContentEditable };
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
    const beforeSig = await captureStateSig(cdp);
    const target = await resolveTarget(cdp, { ref, text, selector, x, y });
    await smoothMove(cdp, target.x, target.y, { clickRipple: true, status: `Clicking ${target.label.slice(0, 26)}` });
    if (!headless) await sleep(35);
    const btn = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    const btnMask = btn === 'right' ? 2 : btn === 'middle' ? 4 : 1;
    const clicks = double ? 2 : 1;
    for (let i = 1; i <= clicks; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: btn, buttons: btnMask, clickCount: i, pointerType: 'mouse' });
      await sleep(22);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: btn, buttons: 0, clickCount: i, pointerType: 'mouse' });
      if (i < clicks) await sleep(40);
    }
    await waitForSettle(cdp, 3000);
    const afterSig = await captureStateSig(cdp);
    const diff = describeStateDiff(beforeSig, afterSig, `click ${target.label.slice(0, 32)}`);
    const snap = await snapshot();
    const navigated = Boolean(beforeSig?.url && snap.url && snap.url !== beforeSig.url);
    return { ...snap, clicked: target, navigated, diff, summary: `${diff ? `${diff}\n` : ''}${snap.summary}` };
  }

  async function hover({ ref, text, selector, x, y } = {}) {
    const cdp = await ensurePage();
    const target = await resolveTarget(cdp, { ref, text, selector, x, y });
    await smoothMove(cdp, target.x, target.y, { clickRipple: false, status: `Hovering ${target.label.slice(0, 26)}` });
    await sleep(260);
    const snap = await snapshot();
    return { ...snap, hovered: target };
  }

  async function selectOption({ ref, selector, label, option, value, index } = {}) {
    const cdp = await ensurePage();
    const target = await resolveTarget(cdp, { ref, text: label, selector });
    await smoothMove(cdp, target.x, target.y, { clickRipple: true, status: `Selecting ${String(option ?? value ?? '').slice(0, 22)}` });
    const chosen = await evalJs(cdp, `(() => {
      const el = window.__novaLastEl;
      if (!el || el.tagName !== 'SELECT') return { error: 'Target is not a <select> dropdown.' };
      const opts = [...el.options];
      const wantVal = ${value != null ? JSON.stringify(String(value)) : 'null'};
      const wantOpt = ${option != null ? JSON.stringify(String(option)) : 'null'};
      const wantIdx = ${typeof index === 'number' ? index : 'null'};
      const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
      let pick = null;
      if (wantIdx != null && opts[wantIdx]) pick = opts[wantIdx];
      else if (wantVal != null) pick = opts.find((o) => o.value === wantVal || norm(o.value) === norm(wantVal));
      if (!pick && wantOpt != null) {
        const q = norm(wantOpt);
        pick = opts.find((o) => norm(o.text) === q) || opts.find((o) => norm(o.text).includes(q)) || opts.find((o) => norm(o.value) === q);
      }
      if (!pick) return { error: 'No matching option. Available: ' + opts.map((o) => o.text).slice(0, 12).join(', ') };
      el.focus();
      el.value = pick.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { value: pick.value, text: pick.text };
    })()`);
    if (chosen?.error) throw new Error(chosen.error);
    await waitForSettle(cdp, 1800);
    const snap = await snapshot();
    return { ...snap, selected: chosen };
  }

  async function drag({ fromRef, fromX, fromY, x, y, toRef, toX, toY, steps = 12 } = {}) {
    const cdp = await ensurePage();
    const beforeSig = await captureStateSig(cdp);
    const from = await resolveTarget(cdp, { ref: fromRef, x: fromX ?? x, y: fromY ?? y });
    const to = await resolveTarget(cdp, { ref: toRef, x: toX, y: toY });
    await smoothMove(cdp, from.x, from.y, { status: 'Dragging' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
    await sleep(35);
    const n = Math.max(6, Math.min(20, Number(steps) || (headless ? 8 : 12)));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const px = Math.round(from.x + (to.x - from.x) * ease);
      const py = Math.round(from.y + (to.y - from.y) * ease);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'left', buttons: 1, clickCount: 0, pointerType: 'mouse' });
      if (!headless && i % 2 === 0) await evalJs(cdp, HUD_SHOW_SCRIPT(px, py, false, 'Dragging')).catch(() => {});
      await sleep(headless ? 10 : 18);
    }
    await sleep(25);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    cursorPos = { x: to.x, y: to.y };
    await waitForSettle(cdp, 2000);
    const afterSig = await captureStateSig(cdp);
    const diff = describeStateDiff(beforeSig, afterSig, `drag (${from.x},${from.y})->(${to.x},${to.y})`);
    const snap = await snapshot();
    return { ...snap, dragged: { from, to }, diff, summary: `${diff ? `${diff}\n` : ''}${snap.summary}` };
  }

  async function type({ text, ref, label, selector, clear = false, pressEnter = false } = {}) {
    const cdp = await ensurePage();
    let target = null;
    if (ref != null || label || selector) {
      target = await resolveTarget(cdp, { ref, text: label, selector });
      await smoothMove(cdp, target.x, target.y, { clickRipple: true, status: `Typing into ${target.label.slice(0, 22)}` });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await sleep(18);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await evalJs(cdp, 'try { window.__novaLastEl?.focus?.(); } catch {}').catch(() => {});
      await sleep(45);
    }
    if (clear) {
      const mod = process.platform === 'darwin' ? 4 : 2;
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await sleep(25);
    }
    const str = String(text ?? '');
    if (str) {
      await cdp.send('Input.insertText', { text: str });
    }
    const deepActiveExpr = `(() => {
      let a = document.activeElement, g = 0;
      while (a && g++ < 8) {
        if (a.shadowRoot?.activeElement) { a = a.shadowRoot.activeElement; continue; }
        if (a.tagName === 'IFRAME') {
          try { if (a.contentDocument?.activeElement) { a = a.contentDocument.activeElement; continue; } } catch {}
        }
        break;
      }
      return a && a !== document.body && a.tagName !== 'IFRAME' && a.tagName !== 'HTML' ? a : window.__novaLastEl;
    })()`;
    const readActive = () => evalJs(cdp, `(() => {
      const a = ${deepActiveExpr};
      if (!a) return '';
      if ('value' in a && a.type !== 'password') return String(a.value ?? '');
      if (a.isContentEditable) return String(a.innerText ?? '');
      return '';
    })()`).catch(() => '');
    let readback = await readActive();
    // React / Vue controlled input fallback when Input.insertText was dropped (supports iframes & Shadow DOM).
    if (str && !readback.includes(str.slice(0, 20))) {
      await evalJs(cdp, `(() => {
        const a = ${deepActiveExpr};
        if (!a) return;
        const win = a.ownerDocument?.defaultView || window;
        const val = ${JSON.stringify(str)};
        if ('value' in a) {
          const proto = a.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const next = ${clear ? 'val' : '(a.value || "") + val'};
          if (setter) setter.call(a, next); else a.value = next;
          a.dispatchEvent(new win.Event('input', { bubbles: true }));
          a.dispatchEvent(new win.Event('change', { bubbles: true }));
        } else if (a.isContentEditable) {
          if (${clear ? 'true' : 'false'}) a.textContent = val;
          else a.textContent = (a.textContent || '') + val;
          a.dispatchEvent(new win.InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
        }
      })()`).catch(() => {});
      readback = await readActive();
    }
    if (pressEnter) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await waitForSettle(cdp, 3500);
    } else {
      await sleep(120);
    }
    const snap = await snapshot();
    const verified = !str || (typeof readback === 'string' && readback.includes(str.slice(0, 24)));
    return { ...snap, target, readback, verified };
  }

  async function scroll({ direction = 'down', amount = 520, ref, selector, x, y } = {}) {
    const cdp = await ensurePage();
    let sx = Number.isFinite(x) ? x : 640;
    let sy = Number.isFinite(y) ? y : 430;
    if (ref != null || selector) {
      const target = await resolveTarget(cdp, { ref, selector });
      sx = target.x; sy = target.y;
    }
    const amt = Math.max(80, Math.min(2400, Number(amount) || 520));
    const totalY = direction === 'up' ? -amt : direction === 'down' ? amt : 0;
    const totalX = direction === 'left' ? -amt : direction === 'right' ? amt : 0;
    const ticks = headless ? 1 : 5;
    for (let i = 0; i < ticks; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sx, y: sy, deltaX: Math.round(totalX / ticks), deltaY: Math.round(totalY / ticks) });
      if (ticks > 1) await sleep(28);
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
    await waitForSettle(cdp, 2200);
    return snapshot();
  }

  async function nav({ action = 'reload' } = {}) {
    const cdp = await ensurePage();
    if (action === 'reload') {
      cdpErrors.length = 0;
      await cdp.send('Page.reload', { ignoreCache: false });
    } else if (action === 'back' || action === 'forward') {
      const hist = await cdp.send('Page.getNavigationHistory');
      const nextIdx = hist.currentIndex + (action === 'back' ? -1 : 1);
      const entry = hist.entries?.[nextIdx];
      if (!entry) throw new Error(`Cannot go ${action}: at the ${action === 'back' ? 'start' : 'end'} of tab history.`);
      await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    } else {
      throw new Error(`Unknown browser_nav action "${action}". Use back, forward, or reload.`);
    }
    await waitForSettle(cdp, 6000);
    return snapshot();
  }

  async function waitFor({ text, selector, urlContains, timeoutMs = 8000, ms } = {}) {
    const cdp = await ensurePage();
    if (ms && !text && !selector && !urlContains) {
      await sleep(Math.max(50, Math.min(15_000, Number(ms) || 500)));
      return snapshot();
    }
    const cap = Math.max(300, Math.min(20_000, Number(timeoutMs) || 8000));
    const deadline = Date.now() + cap;
    let matched = false;
    while (Date.now() < deadline) {
      const ok = await evalJs(cdp, `(() => {
        const wantText = ${text ? JSON.stringify(String(text).toLowerCase()) : 'null'};
        const wantSel = ${selector ? JSON.stringify(String(selector)) : 'null'};
        const wantUrl = ${urlContains ? JSON.stringify(String(urlContains).toLowerCase()) : 'null'};
        if (wantUrl && !location.href.toLowerCase().includes(wantUrl)) return false;
        if (wantSel) {
          const el = document.querySelector(wantSel);
          if (!el) return false;
          const st = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (st.display === 'none' || st.visibility === 'hidden' || r.width < 2 || r.height < 2) return false;
        }
        if (wantText && !(document.body?.innerText || '').toLowerCase().includes(wantText)) return false;
        return true;
      })()`).catch(() => false);
      if (ok) { matched = true; break; }
      await sleep(120);
    }
    const snap = await snapshot();
    return { ...snap, waited: matched };
  }

  async function tabs({ action = 'list', index, url } = {}) {
    if (!(await isAlive())) {
      if (action === 'new') return goto(url || NOVA_START_PAGE);
      return { tabs: [], text: 'Nova Browser is not open yet. Call browser_open first.' };
    }
    const pages = await listPages();
    if (action === 'list') {
      const lines = pages.map((p, i) => `${i + 1}${p.id === activeTargetId ? ' [active]' : ''}: ${p.title || '(untitled)'} — ${p.url}`);
      return { tabs: pages.map((p, i) => ({ index: i + 1, active: p.id === activeTargetId, title: p.title, url: p.url })), text: lines.join('\n') || 'No tabs open.' };
    }
    if (action === 'new') {
      const targetUrl = url ? normalizeBrowserUrl(url) : NOVA_START_PAGE;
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

  /** Execute an atomic multi-step browser workflow in ONE round-trip (click, drag, type, select, hover, scroll, key, wait). */
  async function batch(steps = []) {
    const cdp = await ensurePage();
    const beforeSig = await captureStateSig(cdp);
    const done = [];
    for (const raw of (Array.isArray(steps) ? steps : []).slice(0, 20)) {
      const kind = String(raw?.do ?? '').toLowerCase();
      if (kind === 'click') {
        const target = await resolveTarget(cdp, { ref: raw.ref, text: raw.text, selector: raw.selector, x: raw.x, y: raw.y });
        await smoothMove(cdp, target.x, target.y, { clickRipple: true, status: `Clicking ${target.label.slice(0, 22)}` });
        const btn = raw.button === 'right' ? 'right' : raw.button === 'middle' ? 'middle' : 'left';
        const btnMask = btn === 'right' ? 2 : btn === 'middle' ? 4 : 1;
        const clicks = raw.double ? 2 : 1;
        for (let i = 1; i <= clicks; i++) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: btn, buttons: btnMask, clickCount: i, pointerType: 'mouse' });
          await sleep(20);
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: btn, buttons: 0, clickCount: i, pointerType: 'mouse' });
          if (i < clicks) await sleep(35);
        }
        done.push(`click ${target.label.slice(0, 28)} (${target.x},${target.y})`);
        await sleep(160);
      } else if (kind === 'drag') {
        const from = await resolveTarget(cdp, { ref: raw.from_ref ?? raw.fromRef, x: raw.from_x ?? raw.fromX, y: raw.from_y ?? raw.fromY });
        const to = await resolveTarget(cdp, { ref: raw.to_ref ?? raw.toRef, x: raw.to_x ?? raw.toX, y: raw.to_y ?? raw.toY });
        await smoothMove(cdp, from.x, from.y, { status: 'Dragging' });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
        await sleep(30);
        for (let i = 1; i <= 8; i++) {
          const t = i / 8;
          const px = Math.round(from.x + (to.x - from.x) * t);
          const py = Math.round(from.y + (to.y - from.y) * t);
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'left', buttons: 1, clickCount: 0, pointerType: 'mouse' });
          await sleep(12);
        }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
        cursorPos = { x: to.x, y: to.y };
        done.push(`drag (${from.x},${from.y})->(${to.x},${to.y})`);
        await sleep(180);
      } else if (kind === 'hover') {
        const target = await resolveTarget(cdp, { ref: raw.ref, text: raw.text, selector: raw.selector, x: raw.x, y: raw.y });
        await smoothMove(cdp, target.x, target.y, { status: `Hovering ${target.label.slice(0, 22)}` });
        done.push(`hover ${target.label.slice(0, 24)}`);
        await sleep(180);
      } else if (kind === 'type') {
        if (raw.ref != null || raw.label || raw.selector) {
          const target = await resolveTarget(cdp, { ref: raw.ref, text: raw.label, selector: raw.selector });
          await smoothMove(cdp, target.x, target.y, { clickRipple: true, status: 'Typing' });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
          await evalJs(cdp, 'try { window.__novaLastEl?.focus?.(); } catch {}').catch(() => {});
          await sleep(40);
        }
        if (raw.clear) {
          const mod = process.platform === 'darwin' ? 4 : 2;
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod });
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        }
        const s = String(raw.text ?? '');
        if (s) await cdp.send('Input.insertText', { text: s });
        if (raw.press_enter || raw.pressEnter) {
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        }
        done.push(`type ${s.length} chars`);
        await sleep(120);
      } else if (kind === 'key' && raw.key) {
        const k = parseKeySpec(raw.key);
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers: k.modifiers, ...(k.text ? { text: k.text } : {}) });
        await sleep(18);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers: k.modifiers });
        done.push(`key ${raw.key}`);
        await sleep(120);
      } else if (kind === 'scroll') {
        const amt = Math.max(80, Math.min(2400, Number(raw.amount) || 480));
        const dy = raw.direction === 'up' ? -amt : raw.direction === 'down' ? amt : 0;
        const dx = raw.direction === 'left' ? -amt : raw.direction === 'right' ? amt : 0;
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Number.isFinite(raw.x) ? raw.x : 640, y: Number.isFinite(raw.y) ? raw.y : 430, deltaX: dx, deltaY: dy });
        done.push(`scroll ${raw.direction || 'down'}`);
        await sleep(140);
      } else if (kind === 'wait') {
        await sleep(Math.max(50, Math.min(10_000, Number(raw.ms) || 500)));
        done.push(`wait ${Number(raw.ms) || 500}ms`);
      }
    }
    await waitForSettle(cdp, 3000);
    const afterSig = await captureStateSig(cdp);
    const diff = describeStateDiff(beforeSig, afterSig, `batch (${done.length} steps)`);
    const snap = await snapshot();
    return { ...snap, steps: done, diff, summary: `${diff ? `${diff}\n` : ''}Steps: ${done.join(' -> ')}\n${snap.summary}` };
  }

  /** Safe read-only page/DOM/canvas inspector (blocks cookie/storage/network exfiltration). */
  const UNSAFE_EVAL_RE = /\b(?:document\s*\.\s*cookie\b|localStorage\b|sessionStorage\b|indexedDB\b|fetch\s*\(|XMLHttpRequest\b|WebSocket\b|sendBeacon\b|navigator\s*\.\s*clipboard\b)/i;
  async function evalReadOnly(script) {
    const code = String(script ?? '').trim();
    if (!code) throw new Error('Provide a short JavaScript inspection expression.');
    if (code.length > 4000) throw new Error('Inspection script is too long (max 4000 chars).');
    if (UNSAFE_EVAL_RE.test(code)) {
      throw new Error('Blocked unsafe inspection script (reading cookies, storage, clipboard, or making network requests is not allowed in browser_eval).');
    }
    const cdp = await ensurePage();
    const val = await evalJs(cdp, `(async () => { ${/^\s*(return|const|let|var|for|if|try)\b/.test(code) ? code : `return (${code});`} })()`);
    const text = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
    return { value: val, text: String(text ?? 'undefined').slice(0, 4000) };
  }

  async function close() {
    pageCdp?.close();
    pageCdp = null;
    activeTargetId = null;
    debugPort = null;
    if (attachedExisting) {
      // Never kill the user's running Nova Browser window when disconnecting an attached subagent client.
      attachedExisting = false;
      return;
    }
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
    hover,
    selectOption,
    drag,
    type,
    scroll,
    pressKey,
    nav,
    waitFor,
    batch,
    evalReadOnly,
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
  const camofoxTabs = [];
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
    async hover({ ref, text, selector } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/hover`, { userId: camofoxUser, ...(ref != null ? { ref: camofoxRef(ref) } : selector ? { selector } : { text }) }).catch(() => {});
      return camofoxSnapshot();
    },
    async selectOption({ ref, selector, option, value } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/select`, { userId: camofoxUser, ...(ref != null ? { ref: camofoxRef(ref) } : { selector }), value: value ?? option });
      return camofoxSnapshot();
    },
    async drag() { throw new Error('browser_drag requires Nova Browser Chromium engine (call browser_open with engine: "chromium").'); },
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
    async nav({ action = 'reload' } = {}) {
      if (!camofoxTabId) throw new Error('No open Camofox tab.');
      await camofoxReq('POST', `/tabs/${encodeURIComponent(camofoxTabId)}/${action}`, { userId: camofoxUser });
      return camofoxSnapshot();
    },
    async waitFor({ ms = 1000 } = {}) {
      await sleep(Math.max(100, Math.min(10_000, Number(ms) || 1000)));
      return camofoxSnapshot();
    },
    async batch(steps = []) {
      for (const s of (Array.isArray(steps) ? steps : []).slice(0, 20)) {
        const k = String(s?.do ?? '').toLowerCase();
        if (k === 'click') await camofoxEngine.click({ ref: s.ref, selector: s.selector, x: s.x, y: s.y });
        else if (k === 'type') await camofoxEngine.type({ ref: s.ref, text: s.text, pressEnter: s.press_enter ?? s.pressEnter });
        else if (k === 'key' && s.key) await camofoxEngine.pressKey(s.key);
        else if (k === 'scroll') await camofoxEngine.scroll({ direction: s.direction, amount: s.amount });
        else if (k === 'wait') await sleep(Math.max(50, Math.min(10_000, Number(s.ms) || 500)));
      }
      return camofoxSnapshot();
    },
    async evalReadOnly() {
      throw new Error('browser_eval requires the Chromium Nova Browser engine.');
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
      throw new Error(`Camofox browser server isn't running at ${camofoxBase}. Start camofox-browser (default port 9377), set CAMOFOX_URL, or call browser_open with engine: "chromium".`);
    }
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
    hover: (opts) => current().hover(opts),
    selectOption: (opts) => current().selectOption(opts),
    drag: (opts) => current().drag(opts),
    type: (opts) => current().type(opts),
    scroll: (opts) => current().scroll(opts),
    pressKey: (key) => current().pressKey(key),
    nav: (opts) => current().nav(opts),
    waitFor: (opts) => current().waitFor(opts),
    batch: (steps) => current().batch(steps),
    evalReadOnly: (script) => current().evalReadOnly(script),
    tabs: (opts) => current().tabs(opts),
    close: async () => { await Promise.all([chromiumEngine.close(), camofoxEngine.close()]); },
  };
}
