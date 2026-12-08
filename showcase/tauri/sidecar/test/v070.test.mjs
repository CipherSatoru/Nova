// v0.7.0 regression & integration tests:
// - Hermes removed from main Model picker & demoted to subordinate worker (delegate_hermes + subagents)
// - Gemini 4 Live in LIVE_MODELS
// - Upgraded Nova Browser: console error capture, navigator.webdriver hidden, smooth glide, persistent profile & clear_data
// - Isolated Linux Virtual Desktop (desktop.mjs) live Xvfb/Xephyr test when installed
// - Inline Media Card (show_media) for local images, YouTube embeds, and Wikimedia photo fallback
// - MCP OAuth auto-detection on 401/OAuth errors + openAuthUrl launch + login_connection tool
// - Non-blocking background job promotion, TTS stale-beat superseding, proactive update prompt, visual verification gate
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNovaBrowser, findBrowserBinary } from '../browser.mjs';
import { createVirtualDesktop, findVirtualDisplayServer } from '../desktop.mjs';
import { photoFor } from '../draw.mjs';
import { createMcp, createMcpTools } from '../mcp.mjs';
import { createTools } from '../tools.mjs';
import { LIVE_MODELS, setLiveModel } from '../voicemode.mjs';
import { isYes } from '../safety.mjs';

const src = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

// 1. Hermes demoted from primary Model picker to subordinate worker + Gemini 4 Live added.
{
  const side = src('../sidekick.mjs');
  const panel = src('../../../panel/panel.js');
  assert.ok(!/MENU_PROVIDERS\s*=\s*\[HERMES_PROVIDER/.test(side), 'Hermes is no longer in main MENU_PROVIDERS');
  assert.match(side, /const DEFAULTS = \{\s*provider:\s*'anthropic'/, 'Hermes is no longer the default chat provider');
  assert.match(side, /name:\s*'delegate_hermes'/, 'Nova can boss Hermes around via delegate_hermes');
  assert.match(panel, /label:\s*'Hermes \(worker\)'/, 'Hermes appears as a subordinate worker engine in Subagents');
  assert.ok(LIVE_MODELS.some((m) => m.id === 'gemini-4-live' && m.name === 'Gemini 4 Live'), 'Gemini 4 Live is listed');
  const cfg = {};
  assert.equal(setLiveModel(cfg, 'gemini-4-live'), true);
  assert.equal(cfg.liveModel, 'gemini-4-live');
}

// 2. Non-blocking interrupt promotion, TTS stale-beat superseding, proactive update prompt, visual self-verification gate.
{
  const side = src('../sidekick.mjs');
  const run = src('../agentrun.mjs');
  const agentJs = src('../../../nova/agent.js');
  const ditherJs = src('../../../nova/10-dither.js');
  const handsLinux = src('../hands-linux.mjs');
  assert.match(side, /function maybePromoteToBackground\(/, 'interrupted substantive jobs promote to background');
  assert.match(side, /const supersedeStaleVoice = \(\) =>/, 'stale pre-tool TTS is superseded before final answer');
  assert.match(side, /function promptForUpdate\(/, 'proactive in-app update prompt wired');
  assert.match(run, /Visual verification required before finishing/, 'maker visual self-verification gate wired');
  assert.match(agentJs, /Contemplative thinking pose/, 'dedicated thinking animation pose wired');
  assert.match(ditherJs, /Dedicated thinking halo/, 'thinking halo rendered in dither engine');
  assert.match(handsLinux, /def get_pointer_pos\(\):[\s\S]*def restore_pointer_pos\(/, 'Linux physical clicks preserve & restore user OS pointer');
}

// 3. Inline show_media tool: YouTube embed, local image, close, and photoFor Wikimedia Commons fallback.
{
  const shown = [];
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-media-'));
  const imgFile = path.join(tmp, 'sample.png');
  // Valid 1x1 PNG
  await fsp.writeFile(imgFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  try {
    const { tools } = createTools({
      allowActions: () => true, ui: (m) => shown.push(m), ask: async () => 'yes',
      openUrl: () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: String,
      commitmentsText: () => '', userName: 'Test', workdir: tmp,
    });
    const media = tools.find((t) => t.name === 'show_media');
    assert.ok(media, 'show_media tool registered');
    const ytRes = await media.execute({ video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Clip' });
    assert.match(ytRes, /Playing YouTube video inline/);
    assert.equal(shown.at(-1).kind, 'media');
    assert.equal(shown.at(-1).media, 'embed');
    assert.match(shown.at(-1).src, /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);

    const imgRes = await media.execute({ path: imgFile, title: 'Tiny' });
    assert.match(imgRes, /Showing sample\.png/);
    assert.equal(shown.at(-1).media, 'image');
    assert.match(shown.at(-1).src, /^data:image\/png;base64,/);

    await media.execute({ close: true });
    assert.equal(shown.at(-1).close, true);

    // photoFor fallback: 404 on exact Wikipedia summary -> hits Wikipedia search -> fetches image data URL.
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const fakeFetch = async (u) => {
      const s = String(u);
      if (s.includes('/api/rest_v1/page/summary/')) return new Response('not found', { status: 404 });
      if (s.includes('generator=search')) {
        return new Response(JSON.stringify({ query: { pages: { 1: { index: 1, title: 'Capuchin monkey', thumbnail: { source: 'https://upload.wikimedia.org/monkey.png' } } } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s === 'https://upload.wikimedia.org/monkey.png') return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      return new Response('not found', { status: 404 });
    };
    const photo = await photoFor({ query: 'cute monkey' }, { fetchImpl: fakeFetch });
    assert.equal(photo.title, 'Capuchin monkey');
    assert.match(photo.src, /^data:image\/png;base64,/);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// 4. MCP OAuth auto-detection & browser launch via openAuthUrl + login_connection.
{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-mcp-oauth-'));
  const authOpened = [];
  const authNotices = [];
  let loggedIn = false;
  const fakeMgr = {
    async probe() { return { ok: false, error: 'HTTP 401 Unauthorized: OAuth login required', requiresAuth: false }; },
    async connectAllDetailed() {
      if (!loggedIn) return [{ ok: false, tools: [], error: '401 Unauthorized', requiresAuth: false }];
      return [{ ok: true, tools: [{ name: 'mcp__notion__search', description: 'Search Notion' }], toolCount: 1 }];
    },
    async login(_cfg, onUrl) {
      onUrl('https://auth.example.com/oauth/authorize?client_id=nova');
      loggedIn = true;
      return { ok: true };
    },
    async disconnect() {},
  };
  try {
    const mcp = createMcp({ file: path.join(tmp, 'mcp.json'), secrets: { get: async () => null, set: async () => {}, delete: async () => {} }, manager: fakeMgr });
    const tools = createMcpTools({
      mcp, ask: async () => 'Allow', isYes, checkCall: () => ({ level: 'safe' }),
      openUrl: () => {},
      openAuthUrl: (u) => authOpened.push(u),
      notifyAuth: (name, u) => authNotices.push([name, u]),
    });
    const add = tools.find((t) => t.name === 'add_connection');
    const login = tools.find((t) => t.name === 'login_connection');
    assert.ok(add && login);
    const out = await add.execute({ name: 'notion', url: 'https://mcp.notion.com/mcp' });
    assert.match(out, /^Connected notion: 1 tool/);
    assert.equal(authOpened.length, 1);
    assert.match(authOpened[0], /^https:\/\/auth\.example\.com\/oauth\/authorize/);
    assert.equal(authNotices[0][0], 'notion');
    const relog = await login.execute({ name: 'notion' });
    assert.match(relog, /Signed in and connected notion/);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// 5. Real Chromium Nova Browser check: navigator.webdriver is hidden, console errors captured, clear_data works.
if (findBrowserBinary() && process.platform !== 'win32') {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Error Probe</title></head><body>
      <div id="wd"></div>
      <button id="boom" onclick="console.error('Canvas shader missing')">Trigger</button>
      <script>
        document.getElementById('wd').textContent = 'webdriver=' + String(navigator.webdriver);
        localStorage.setItem('nova_keep', 'persist_me');
      </script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-v070-prof-'));
  const browser = createNovaBrowser({ profileDir, headless: true });
  try {
    const snap = await browser.goto(`http://127.0.0.1:${port}/`);
    assert.match(snap.pageText, /webdriver=undefined/, 'navigator.webdriver is hidden so sites like Google do not falsely flag Nova Browser');
    const after = await browser.click({ selector: '#boom' });
    assert.ok(after.errors.some((e) => e.includes('Canvas shader missing')), 'console.error captured in snapshot');
    assert.match(after.summary, /Console \/ runtime errors/, 'summary surfaces console errors to Nova');
    const cleared = await browser.tabs({ action: 'clear_data' });
    assert.match(cleared.text, /Cleared Nova Browser cookies/i);
  } finally {
    await browser.close();
    server.close();
    await new Promise((r) => setTimeout(r, 250));
    await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
}

// 6. Real Linux isolated Virtual Desktop test (Xvfb headless mode so it runs cleanly on desktop & CI alike).
if (process.platform === 'linux' && findVirtualDisplayServer({ headless: true })) {
  const desk = createVirtualDesktop({ width: 800, height: 600, headless: true });
  try {
    const opened = await desk.open();
    assert.equal(desk.isOpen(), true);
    assert.ok(opened.image && opened.image.data.length > 100, 'captures real virtual desktop screenshot');
    const clicked = await desk.click({ x: 200, y: 200 });
    assert.match(clicked.summary, /Clicked \(200, 200\)/);
    const typed = await desk.type({ key: 'Return' });
    assert.match(typed.summary, /key "Return"/);
  } finally {
    await desk.close();
    assert.equal(desk.isOpen(), false);
  }
}

console.log('v0.7.0 tests: passed');
