// Nova v0.9.0 precision & architecture regression suite:
// 1. Extension-error & generic-gear-icon fix (Chromium flags + Linux .desktop/icon installer)
// 2. Shared-window CDP attachment via DevToolsActivePort (subagent attaches without SingletonLock crash or killing user window)
// 3. Top-Layer <dialog open> modal indexing + radio <label> detection + popover SoM overlay
// 4. 1:1 CSS-pixel screenshot grounding + Chessground board/piece/last-move/obfuscated-SAN detection + drag & batch click-to-move
// 5. Safe read-only browser_eval (blocks cookies, storage, network, clipboard)
// 6. Live double-response fix (SLOW_TOOLS + Live vision pause + Browser subagent handoff)
// 7. NVIDIA NIM Vision models + Browser subagent + Settings panel agent/model switcher
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNovaBrowser, ensureNovaBrowserDesktopEntry, findBrowserBinary } from '../browser.mjs';
import { NVIDIA_VISION_PREFERRED, VISION_ID_RE, getCustomModels, seesImagesCustom } from '../custom-providers.mjs';
import { AGENT_TYPES, agentSystem, toolsFor } from '../agents.mjs';
import { SUBAGENTS } from '../subagents.mjs';
import { SLOTS } from '../effort.mjs';
import { SLOW_TOOLS } from '../tools.mjs';

const SIDECAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserSrc = fs.readFileSync(path.join(SIDECAR, 'browser.mjs'), 'utf8');
const sidekickSrc = fs.readFileSync(path.join(SIDECAR, 'sidekick.mjs'), 'utf8');
const liveBrainSrc = fs.readFileSync(path.join(SIDECAR, 'livebrain.mjs'), 'utf8');
const panelSrc = fs.readFileSync(path.join(SIDECAR, '..', '..', 'panel', 'panel.js'), 'utf8');

// ---- 1. Extension-error & gear-icon fix ----
{
  assert.match(browserSrc, /--disable-extensions/, 'Chromium disables system extensions (fixes KDE plasma-browser-integration error)');
  assert.match(browserSrc, /--disable-component-extensions-with-background-pages/, 'Chromium disables background component extensions');
  assert.match(browserSrc, /--no-service-autorun/, 'Chromium disables service autorun');
  assert.match(browserSrc, /alerts:\s*\{\s*initialized:\s*true\s*\}/, 'Clears stale extension alert banners');

  if (process.platform === 'linux') {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v090-desk-'));
    try {
      const res = ensureNovaBrowserDesktopEntry({ homeDir: tmpHome });
      assert.ok(res && fs.existsSync(res.desktopPath), 'NovaBrowser.desktop created');
      const desktop = fs.readFileSync(res.desktopPath, 'utf8');
      assert.match(desktop, /StartupWMClass=NovaBrowser/, 'StartupWMClass matches Chromium --class=NovaBrowser');
      assert.match(desktop, /Name=Nova Browser/, 'Desktop entry names Nova Browser');
      assert.ok(fs.existsSync(res.iconPath), 'Nova Browser PNG icon installed');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }
  console.log('v0.9.0 [1/5] extension-error & gear-icon fixes: passed');
}

// ---- 2. NVIDIA NIM Vision models + Browser subagent + Panel selector ----
{
  const nvModels = getCustomModels('nvidia');
  const nvVision = nvModels.filter((m) => m.supportsImages);
  assert.ok(nvVision.length >= 7, `NVIDIA has >= 7 vision models (got ${nvVision.length})`);
  for (const id of NVIDIA_VISION_PREFERRED) {
    assert.ok(nvVision.some((m) => m.id === id), `Preferred NVIDIA vision model present: ${id}`);
    assert.equal(seesImagesCustom('nvidia', id), true, `seesImagesCustom true for ${id}`);
  }
  assert.equal(seesImagesCustom('nvidia', 'nvidia/llama-3.1-nemotron-70b-instruct'), false, 'text-only NVIDIA model marked non-vision');
  assert.equal(seesImagesCustom('kilocode', 'moonshotai/kimi-k2.5'), true, 'Kimi K2.5 marked vision on KiloCode');
  assert.ok(VISION_ID_RE.test('meta/llama-4-maverick-17b-128e-instruct'));
  assert.ok(VISION_ID_RE.test('nvidia/nemotron-3.5-super-vl-120b-a12b'));
  assert.ok(VISION_ID_RE.test('qwen/qwen2.5-vl-72b-instruct'));
  assert.ok(!VISION_ID_RE.test('deepseek-ai/deepseek-r1'));

  assert.equal(SUBAGENTS[0].id, 'scout', 'SUBAGENTS[0] remains scout');
  assert.ok(SUBAGENTS.some((s) => s.id === 'browser' && s.type === 'browser'), 'Browser specialist registered in SUBAGENTS');
  assert.ok(AGENT_TYPES.includes('browser'), 'browser in AGENT_TYPES');
  assert.ok(SLOTS.includes('sub_browser'), 'sub_browser in effort SLOTS');

  const sampleTools = ['browser_open', 'browser_snapshot', 'browser_click', 'browser_drag', 'browser_batch', 'browser_eval', 'browser_handoff', 'web_search', 'web_fetch', 'run_command', 'write_file', 'act_in_app'].map((name) => ({ name }));
  const bTools = toolsFor('browser', sampleTools).map((t) => t.name).sort();
  assert.deepEqual(bTools, ['browser_batch', 'browser_click', 'browser_drag', 'browser_eval', 'browser_handoff', 'browser_open', 'browser_snapshot', 'web_fetch', 'web_search']);
  const bSys = agentSystem('browser', { dir: '/tmp/job', userName: 'Alex' });
  assert.match(bSys, /browser_batch/);
  assert.match(bSys, /Chessground|Lichess/i);

  assert.match(sidekickSrc, /function pickBestVisionModel\(\)/, 'sidekick has pickBestVisionModel()');
  assert.match(sidekickSrc, /NVIDIA_VISION_PREFERRED/, 'sidekick prefers NVIDIA vision models when connected');
  assert.match(panelSrc, /Auto \(best vision\)/, 'panel.js shows Auto (best vision) for Browser subagent');
  assert.match(panelSrc, /\[Vision\]/, 'panel.js tags vision models for Browser subagent picker');
  console.log('v0.9.0 [2/5] NVIDIA vision models, Browser subagent & panel UI: passed');
}

// ---- 3. Live double-response fix ----
{
  for (const fast of ['browser_click', 'browser_drag', 'browser_batch', 'browser_snapshot', 'browser_type', 'browser_hover', 'browser_select', 'browser_scroll', 'browser_key', 'browser_wait', 'browser_eval', 'browser_tabs', 'browser_nav', 'browser_close']) {
    assert.ok(!SLOW_TOOLS.has(fast), `Interactive ${fast} is NOT in SLOW_TOOLS (prevents Live WHEN_IDLE double replies)`);
  }
  assert.ok(SLOW_TOOLS.has('web_search') && SLOW_TOOLS.has('take_screenshot') && SLOW_TOOLS.has('browser_open') && SLOW_TOOLS.has('browser_handoff'));
  assert.match(sidekickSrc, /liveCall\.busy\?\.\(\)/, 'startLiveVision skips frames while Live is busy');
  assert.match(sidekickSrc, /browser\.isOpen\?\.\(\)/, 'startLiveVision skips desktop frames while Nova Browser is open');
  assert.match(liveBrainSrc, /type "browser"/, 'Live guidance delegates multi-step browsing to Browser subagent');
  console.log('v0.9.0 [3/5] Live double-response & handoff fixes: passed');
}

// ---- 4 & 5. Real Chromium CDP suite: Shared-window attach, Top-Layer modal, Chessground drag+batch, safe eval ----
const bin = findBrowserBinary();
if (!bin || (process.env.CI && process.platform === 'win32')) {
  console.log('v0.9.0 [4-5/5] skipped on this host');
} else {
  const HTML = `<!doctype html><html><head><title>Chess Fixture</title><style>
    body{margin:0;background:#161512;color:#eee;font-family:sans-serif}
    #bg-link{position:fixed;left:20px;top:20px;padding:8px 12px;background:#333;color:#fff}
    #open-modal{position:fixed;left:20px;top:70px;padding:10px 14px;background:#0a6;color:#fff;border:0;cursor:pointer}
    dialog{background:#222;color:#fff;border:1px solid #555;padding:20px;border-radius:8px}
    dialog::backdrop{background:rgba(0,0,0,.75)}
    .side-opt{display:inline-block;padding:10px 18px;margin:6px;background:#333;cursor:pointer}
    .side-opt input{position:absolute;opacity:0;width:0;height:0}
    .round__app{display:flex;gap:24px;padding:40px 120px}
    .cg-wrap{width:400px;height:400px;position:relative}
    cg-board{display:block;width:400px;height:400px;position:relative;background:#b58863}
    piece,square{position:absolute;width:50px;height:50px;left:0;top:0}
    square.last-move{background:rgba(155,199,0,.41)}
  </style></head><body>
    <a id="bg-link" href="#bg">Background Link</a>
    <button id="open-modal">Play against computer</button>
    <dialog id="ai-dialog">
      <h3>Play against computer</h3>
      <label class="side-opt"><input type="radio" name="side" value="white"><span>White</span></label>
      <label class="side-opt"><input type="radio" name="side" value="black" checked><span>Black</span></label>
      <button id="start-btn" type="button">Start Game</button>
    </dialog>
    <div class="round__app" id="game" style="display:none">
      <div class="cg-wrap orientation-white"><cg-board id="board"></cg-board></div>
      <div class="moves-box"><r7lv><dv2x id="move-list"></dv2x></r7lv></div>
    </div>
    <script>
      const dlg = document.getElementById('ai-dialog');
      document.getElementById('open-modal').onclick = () => dlg.showModal();
      const board = document.getElementById('board');
      const moveList = document.getElementById('move-list');
      const sqPx = 50;
      const sqToXY = (sq) => [(sq.charCodeAt(0) - 97) * sqPx, (8 - Number(sq[1])) * sqPx];
      const xyToSq = (x, y) => {
        const r = board.getBoundingClientRect();
        const col = Math.max(0, Math.min(7, Math.floor((x - r.left) / sqPx)));
        const row = Math.max(0, Math.min(7, Math.floor((y - r.top) / sqPx)));
        return 'abcdefgh'[col] + '87654321'[row];
      };
      const state = new Map([['e2', 'white pawn'], ['g1', 'white knight'], ['e7', 'black pawn'], ['e1', 'white king'], ['e8', 'black king']]);
      let lastFrom = null, lastTo = null, selectedSq = null, dragFrom = null;
      function render() {
        board.innerHTML = '';
        if (lastFrom && lastTo) {
          for (const s of [lastFrom, lastTo]) {
            const sq = document.createElement('square');
            sq.className = 'last-move';
            const [x, y] = sqToXY(s);
            sq.style.transform = 'translate(' + x + 'px,' + y + 'px)';
            board.appendChild(sq);
          }
        }
        for (const [sq, cls] of state.entries()) {
          const p = document.createElement('piece');
          p.className = cls;
          const [x, y] = sqToXY(sq);
          p.style.transform = 'translate(' + x + 'px,' + y + 'px)';
          board.appendChild(p);
        }
      }
      function play(from, to) {
        if (!state.has(from) || from === to) return;
        const cls = state.get(from);
        state.delete(from);
        state.set(to, cls);
        lastFrom = from; lastTo = to;
        const san = cls.includes('knight') ? ('N' + to) : to;
        const n = document.createElement('aux8');
        n.textContent = san;
        moveList.appendChild(n);
        document.title = 'Your turn - Chess Fixture';
        render();
      }
      board.addEventListener('pointerdown', (e) => {
        const sq = xyToSq(e.clientX, e.clientY);
        if (selectedSq && selectedSq !== sq && state.has(selectedSq)) {
          play(selectedSq, sq);
          selectedSq = null;
          dragFrom = null;
          return;
        }
        if (state.has(sq)) { dragFrom = sq; selectedSq = sq; }
      });
      board.addEventListener('pointerup', (e) => {
        const sq = xyToSq(e.clientX, e.clientY);
        if (dragFrom && dragFrom !== sq) {
          play(dragFrom, sq);
          selectedSq = null;
        }
        dragFrom = null;
      });
      document.getElementById('start-btn').onclick = () => {
        const chosen = dlg.querySelector('input[name="side"]:checked')?.value || 'black';
        dlg.close();
        document.getElementById('game').style.display = 'flex';
        document.getElementById('game').dataset.side = chosen;
        document.title = 'Your turn - Chess Fixture';
        render();
      };
    </script></body></html>`;

  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(HTML); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v090-cdp-'));
  const b1 = createNovaBrowser({ profileDir, headless: true, width: 1000, height: 700 });
  const b2 = createNovaBrowser({ profileDir, headless: true, width: 1000, height: 700 });
  try {
    // 4a. Goto + Top-Layer <dialog open> modal indexing
    const home = await b1.goto(url);
    assert.ok(home.elements.some((e) => /Play against computer/.test(e.label)), 'Indexed Play against computer button');
    const modal = await b1.click({ text: 'Play against computer' });
    assert.ok(!modal.elements.some((e) => /Background Link/.test(e.label)), 'Occluded background link excluded while <dialog open> is active');
    const whiteRef = modal.elements.find((e) => /^White$/.test(e.label));
    const startRef = modal.elements.find((e) => /Start Game/.test(e.label));
    assert.ok(whiteRef && startRef, 'Indexed radio <label> White and Start Game inside Top-Layer <dialog open>');

    // 4b. Atomic browser_batch to pick White & start game
    const started = await b1.batch([
      { do: 'click', ref: whiteRef.ref },
      { do: 'wait', ms: 60 },
      { do: 'click', ref: startRef.ref },
    ]);
    assert.ok(started.boards?.length === 1 && started.boards[0].kind === 'chessground', 'Chessground board detected after batch start');
    const bd = started.boards[0];
    assert.equal(bd.orientation, 'white');
    assert.equal(bd.pieces.length, 5);

    // 4c. PointerEvent drag (e2 -> e4) + diff verification + obfuscated SAN move list + lastMove squares
    const e2 = bd.pieces.find((p) => p.square === 'e2');
    const e4X = Math.round(bd.left + 4.5 * bd.squareSize);
    const e4Y = Math.round(bd.top + 4.5 * bd.squareSize);
    const afterDrag = await b1.drag({ fromX: e2.x, fromY: e2.y, toX: e4X, toY: e4Y, steps: 8 });
    assert.match(afterDrag.diff, /board pieces moved/, 'Drag verified board pieces moved');
    assert.deepEqual(afterDrag.boards[0].moves, ['e4'], 'Obfuscated SAN move e4 detected');
    assert.deepEqual([...afterDrag.boards[0].lastMove].sort(), ['e2', 'e4'], 'lastMove squares detected');

    // 4d. Atomic batch click-to-move (g1 -> f3)
    const g1 = afterDrag.boards[0].pieces.find((p) => p.square === 'g1');
    const f3X = Math.round(bd.left + 5.5 * bd.squareSize);
    const f3Y = Math.round(bd.top + 5.5 * bd.squareSize);
    const afterBatch = await b1.batch([
      { do: 'click', x: g1.x, y: g1.y },
      { do: 'wait', ms: 60 },
      { do: 'click', x: f3X, y: f3Y },
    ]);
    assert.deepEqual(afterBatch.boards[0].moves, ['e4', 'Nf3'], 'Batch click-to-move played Nf3');

    // 4e. Safe read-only browser_eval + safety blocks
    const ev = await b1.evalReadOnly('document.getElementById("game").dataset.side');
    assert.equal(ev.value, 'white', 'browser_eval returned verified side="white"');
    for (const bad of ['document.cookie', 'localStorage.getItem("x")', 'fetch("https://example.com")', 'navigator.clipboard.readText()']) {
      await assert.rejects(() => b1.evalReadOnly(bad), /Blocked unsafe/, `browser_eval blocked: ${bad}`);
    }
    console.log('v0.9.0 [4/5] Top-Layer modal, Chessground drag+batch & safe browser_eval: passed');

    // 5. Shared-window CDP attach via DevToolsActivePort (b2 attaches to b1 without crashing or killing b1)
    const snap2 = await b2.snapshot();
    assert.equal(snap2.boards?.[0]?.moves?.join(' '), 'e4 Nf3', 'Second browser client attached via DevToolsActivePort to same live Chromium');
    await b2.close();
    assert.equal(await b1.isOpen(), true, 'Closing attached subagent client did NOT kill primary Nova Browser window');
    const snap1StillAlive = await b1.snapshot();
    assert.equal(snap1StillAlive.boards?.[0]?.moves?.join(' '), 'e4 Nf3', 'Primary browser still alive and responsive after attached client disconnected');
    console.log('v0.9.0 [5/5] shared-window DevToolsActivePort attach & non-destructive close: passed');
  } finally {
    await b2.close().catch(() => {});
    await b1.close().catch(() => {});
    server.close();
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
}

console.log('v0.9.0 tests: ALL PASSED');
