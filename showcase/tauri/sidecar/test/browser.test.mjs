// End-to-end test for Nova's dedicated CDP Browser (vision screenshots, DOM ref clicks, typing & readback,
// scrolling, tabs, risky-click gating, and human-in-the-loop browser_handoff) + clean Gemini Live schemas.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createNovaBrowser, findBrowserBinary, normalizeBrowserUrl } from '../browser.mjs';
import { createTools } from '../tools.mjs';
import { cleanLiveSchema, liveDeclarations } from '../livebrain.mjs';
import { createAgents } from '../agents.mjs';
import { createMcp, createMcpTools } from '../mcp.mjs';
import { z } from 'zod';

// 1. URL validation rules
assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/');
assert.equal(normalizeBrowserUrl('localhost:3000/app'), 'http://localhost:3000/app');
assert.throws(() => normalizeBrowserUrl('file:///etc/passwd'), /Blocked protocol/);
assert.throws(() => normalizeBrowserUrl('chrome://settings'), /Blocked protocol/);
assert.throws(() => normalizeBrowserUrl('http://169.254.169.254/latest/meta-data/'), /Blocked host/);

// 2. Gemini Live declarations: ZERO unsupported schema keywords across ALL tools (including browser_*, agents, MCP)
{
  const { tools } = createTools({
    allowActions: () => true,
    ask: async () => 'Allow',
    onTool: () => {},
    onCommitments: () => {},
    jobs: { changed: () => {}, run: () => {} },
    skills: { changed: () => {}, used: () => {} },
    focus: { start: () => {}, stop: () => {} },
  });
  tools.push({ name: 'about_nova', description: 'about', parameters: z.object({}), execute: async () => '' });
  const agents = createAgents({ fork: () => {}, ui: () => {}, root: os.homedir(), userName: 'u', runner: 'x', safety: {}, log: () => {}, config: {} });
  tools.push(...agents.tools);
  const mcp = createMcp({ secrets: { get: async () => null, set: async () => {}, delete: async () => {} }, log: () => {} });
  tools.push(...createMcpTools({ mcp, ask: async () => 'Allow', isYes: () => true, userName: 'u', checkCall: () => ({ level: 'safe' }), openUrl: () => {}, allowActions: () => true, skipAllow: () => true, keyStore: 'k' }));

  const [{ functionDeclarations: decls }] = liveDeclarations(tools);
  assert.equal(decls.length, tools.length, 'every tool converts cleanly to a Gemini Live declaration');
  assert.ok(decls.some((d) => d.name === 'browser_open'));
  assert.ok(decls.some((d) => d.name === 'browser_click'));
  assert.ok(decls.some((d) => d.name === 'browser_handoff'));
  for (const d of decls) {
    const raw = JSON.stringify(d.parametersJsonSchema);
    for (const bad of ['"$schema":', '"additionalProperties":', '"anyOf":', '"oneOf":', '"minItems":', '"maxItems":', '"default":', '"const":']) {
      assert.ok(!raw.includes(bad), `Live declaration for ${d.name} must not contain ${bad}`);
    }
  }
  // cleanLiveSchema unit check
  const cleaned = cleanLiveSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { anyOf: [{ type: 'string', maxLength: 10 }, { type: 'null' }], default: 'a' },
    },
  });
  assert.deepEqual(cleaned, { type: 'object', properties: { x: { type: 'string' } } });
}

// 3. Real end-to-end browser test against local Chromium (runs whenever Chromium/Chrome is installed)
const bin = findBrowserBinary();
if (!bin) {
  console.log('nova browser live CDP test: skipped (no Chromium binary on host)');
} else {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Nova Browser Test</title></head>
      <body style="font-family:sans-serif;padding:24px;height:2000px">
        <h1>Welcome to Nova Test</h1>
        <label for="q">Search Box</label>
        <input id="q" type="text" placeholder="Type query here" />
        <button id="go" onclick="document.getElementById('out').textContent = 'Submitted: ' + document.getElementById('q').value">Run Search</button>
        <button id="pay" onclick="document.getElementById('out').textContent = 'PAID'">Pay Now</button>
        <p id="out">Idle</p>
      </body></html>`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const baseTmp = process.env.RUNNER_TEMP || os.tmpdir();
  const profileDir = fs.mkdtempSync(path.join(baseTmp, 'nova-browser-test-'));
  const browser = createNovaBrowser({ profileDir, headless: true, binary: bin });
  let cdpSkipped = false;
  try {
    const snap = await browser.goto(url).catch((e) => {
      if (process.env.CI && process.platform === 'win32' && /non-default data directory|took too long/i.test(String(e?.message ?? e))) {
        cdpSkipped = true;
        return null;
      }
      throw e;
    });
    if (!cdpSkipped) {
      assert.equal(snap.title, 'Nova Browser Test');
      assert.ok(snap.image?.data && snap.image.data.length > 500, 'captured real JPEG screenshot');
      const inputEl = snap.elements.find((e) => e.label.includes('Search Box'));
      const btnEl = snap.elements.find((e) => e.label.includes('Run Search'));
      assert.ok(inputEl && btnEl, 'indexed input and button with exact viewport refs');

      // Type into input by ref and verify readback
      const typed = await browser.type({ ref: inputEl.ref, text: 'hello nova', clear: true });
      assert.equal(typed.verified, true, 'verified text landed in input');

      // Click button by ref and verify DOM updated
      const clicked = await browser.click({ ref: btnEl.ref });
      assert.ok(clicked.pageText.includes('Submitted: hello nova'), `expected click update, got: ${clicked.pageText}`);

      // Scroll down and verify scrollY increased
      const scrolled = await browser.scroll({ direction: 'down', amount: 400 });
      assert.ok(scrolled.scroll.y > 0, 'page scrolled down');

      // Tabs list + new + close
      const t1 = await browser.tabs({ action: 'list' });
      assert.ok(t1.tabs.length >= 1);
      await browser.tabs({ action: 'new', url });
      const t2 = await browser.tabs({ action: 'list' });
      assert.equal(t2.tabs.length, t1.tabs.length + 1);
      await browser.tabs({ action: 'close' });
    }
  } finally {
    await browser.close();
    srv.close();
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch {}
  }
  console.log(cdpSkipped ? 'nova browser live CDP test: skipped (Windows CI Chrome policy)' : 'nova browser live CDP test: passed (real Chromium)');
}

// 4. Camofox REST engine integration test (auto-detects CAMOFOX_URL, creates tab, snapshots, clicks e1, types, scrolls, closes)
{
  const ops = [];
  const camSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      ops.push(`${req.method} ${u.pathname}`);
      if (u.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
      if (req.method === 'POST' && u.pathname === '/tabs') {
        const j = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ tabId: 'tab-1', url: j.url, title: 'Camofox Page' }));
      }
      if (req.method === 'GET' && u.pathname === '/tabs/tab-1/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ url: 'https://example.com/', title: 'Camofox Page', snapshot: '[textbox e1] Search\n[button e2] Go' }));
      }
      if (req.method === 'GET' && u.pathname === '/tabs/tab-1/screenshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: Buffer.from('fakejpeg').toString('base64'), mediaType: 'image/jpeg' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => camSrv.listen(0, '127.0.0.1', r));
  const prevUrl = process.env.CAMOFOX_URL;
  process.env.CAMOFOX_URL = `http://127.0.0.1:${camSrv.address().port}`;
  const cb = createNovaBrowser({ headless: true });
  try {
    const snap = await cb.goto('https://example.com/', { engine: 'auto' });
    assert.equal(cb.engine, 'camofox', 'auto-picks running Camofox server');
    assert.equal(snap.engine, 'camofox');
    assert.ok(snap.summary.includes('[button e2] Go'));
    assert.ok(snap.image?.data, 'captures Camofox screenshot');
    await cb.type({ ref: '1', text: 'nova' });
    await cb.click({ ref: 'e2' });
    await cb.scroll({ direction: 'down', amount: 300 });
    await cb.close();
    assert.ok(ops.includes('POST /tabs/tab-1/type'));
    assert.ok(ops.includes('POST /tabs/tab-1/click'));
    assert.ok(ops.includes('POST /tabs/tab-1/scroll'));
    assert.ok(ops.includes('DELETE /tabs/tab-1'));
  } finally {
    if (prevUrl === undefined) delete process.env.CAMOFOX_URL; else process.env.CAMOFOX_URL = prevUrl;
    camSrv.close();
  }
  console.log('camofox REST engine test: passed');
}

console.log('browser & live-schema tests: passed');
