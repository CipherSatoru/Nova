// High-precision end-to-end test suite for Nova v0.8.0:
// 1. Nova Browser custom branding, dark obsidian-teal theme & profile naming (zero "Chromium" look).
// 2. Real Chromium high-precision DOM/input suite: sticky header occlusion avoidance, same-origin iframe,
//    Shadow DOM, hover-revealed menu, native <select>, smooth drag precision, React controlled input &
//    contenteditable typing with readback verification, inner scrollable container, async waitFor,
//    back/forward/reload navigation, and Set-of-Marks badge cleanup.
// 3. Real Linux Virtual Desktop (desktop.mjs) pixel-exact X11 test (±1px click, double/right click,
//    smooth Bezier drag path, scroll wheel, held key holdMs, and multi-step batch on a live libX11 GUI window).
// 4. Voice interruptions, misheard-command corrections, half-duplex barge-in, and laptop fan/echo rejection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { applyNovaBrowserTheme, createNovaBrowser, findBrowserBinary, NOVA_START_PAGE } from '../browser.mjs';
import { createVirtualDesktop, findVirtualDisplayServer } from '../desktop.mjs';
import { analyzePcmFrame, createLiveCall } from '../livecall.mjs';
import { isCorrection, isRogueVoiceTranscript, isStopCommand, shouldPromoteInterruptedJob } from '../voicefilter.mjs';

// ============================================================================
// 1. Nova Browser Custom Branding, Obsidian-Teal Dark Theme & Profile Identity
// ============================================================================
{
  const tmpProf = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-theme-test-'));
  try {
    applyNovaBrowserTheme(tmpProf);
    const prefs = JSON.parse(fs.readFileSync(path.join(tmpProf, 'Default', 'Preferences'), 'utf8'));
    const localState = JSON.parse(fs.readFileSync(path.join(tmpProf, 'Local State'), 'utf8'));
    assert.equal(prefs.profile.name, 'Nova Browser', 'profile name is Nova Browser (not stock Chromium/Person 1)');
    assert.equal(prefs.browser.theme.color_scheme2, 2, 'forces dark color scheme');
    assert.equal(prefs.browser.theme.user_color2, (0xFF0F5C63 | 0), 'applies obsidian-teal Material You seed');
    assert.equal(prefs.browser.custom_chrome_frame, true, 'uses custom chrome frame');
    assert.equal(localState.profile.info_cache.Default.name, 'Nova Browser', 'Local State profile cache names Nova Browser');
    const decodedStart = decodeURIComponent(NOVA_START_PAGE.replace(/^data:text\/html;charset=utf-8,/, ''));
    assert.match(decodedStart, /<title>Nova Browser<\/title>/);
    assert.doesNotMatch(decodedStart, /Chromium/i, 'start page never calls itself Chromium');
  } finally {
    await fsp.rm(tmpProf, { recursive: true, force: true });
  }
  console.log('precision [1/4] Nova Browser branding & dark theme: passed');
}

// ============================================================================
// 2. Real Chromium High-Precision Navigation, Clicking, Shadow DOM, Iframe,
//    Sticky Header Occlusion, Hover, Select, Drag, Inner Scroll, Wait & History
// ============================================================================
const bin = findBrowserBinary();
if (!bin || (process.env.CI && process.platform === 'win32')) {
  console.log('precision [2/4] real Chromium precision suite: skipped on this host');
} else {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (u.pathname === '/frame') {
      return res.end(`<!doctype html><html><body style="margin:8px;font-family:sans-serif">
        <input id="frame-input" aria-label="Frame Query" placeholder="Inside iframe" />
        <button id="frame-btn" onclick="document.getElementById('frame-out').textContent='IFRAME_OK:' + document.getElementById('frame-input').value">Frame Go</button>
        <div id="frame-out">FRAME_IDLE</div>
      </body></html>`);
    }
    if (u.pathname === '/page2') {
      return res.end(`<!doctype html><html><head><title>Nova Page Two</title></head><body>
        <h1>Second Page Reached</h1>
        <p id="p2-stamp">PAGE_TWO_OK</p>
      </body></html>`);
    }
    res.end(`<!doctype html><html><head><title>Nova Precision Lab</title><style>
      body { margin: 0; padding: 88px 24px 24px; font-family: sans-serif; }
      #sticky-bar { position: fixed; top: 0; left: 0; right: 0; height: 72px; background: #102a2e; color: #fff; z-index: 9999; display: flex; align-items: center; padding: 0 20px; }
      #hover-menu { display: none; padding: 8px; background: #1d3b40; color: #fff; }
      #hover-zone.open #hover-menu { display: block; }
      #drag-pad { width: 320px; height: 90px; background: #e8f4f5; border: 2px solid #0f5c63; position: relative; user-select: none; margin: 12px 0; }
      #inner-scroll { width: 320px; height: 120px; overflow-y: auto; border: 1px solid #0f5c63; padding: 8px; }
      #rich-editor { min-height: 36px; border: 1px solid #444; padding: 6px; margin: 8px 0; }
    </style></head><body>
      <header id="sticky-bar"><span>Fixed Sticky Header</span></header>

      <div id="hover-zone">
        <button id="hover-trigger" type="button">Hover Options</button>
        <div id="hover-menu"><button id="hover-action" type="button">Reveal Confirmed</button></div>
      </div>

      <label for="lang-select">Language</label>
      <select id="lang-select">
        <option value="js">JavaScript</option>
        <option value="py">Python</option>
        <option value="rust">Rust</option>
      </select>

      <div id="drag-pad">Drag Arena</div>

      <label for="react-input">Controlled Field</label>
      <input id="react-input" type="text" value="stale" />

      <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Rich Notes">old notes</div>

      <button id="async-trigger" type="button">Load Async</button>
      <div id="async-slot"></div>

      <a id="to-page2" href="/page2">Go Page Two</a>

      <nova-shadow-card id="shadow-host"></nova-shadow-card>

      <iframe id="subframe" src="/frame" width="380" height="90" style="border:1px solid #0f5c63;display:block;margin:12px 0"></iframe>

      <div id="inner-scroll">
        <div style="height:820px;padding-top:12px">Scrollable Inner Pane</div>
        <div id="inner-bottom">INNER_BOTTOM_MARKER</div>
      </div>

      <div style="height:900px"></div>
      <button id="deep-btn" type="button" style="padding:10px 18px">Deep Sticky Target</button>
      <div style="height:600px"></div>

      <pre id="state">READY</pre>
      <div id="scroll-probe">INNER_TOP=0:WIN_Y=0</div>
      <button id="check-som" type="button" onclick="document.getElementById('som-probe').textContent='SOM_CLEAN=' + (!document.getElementById('__nova_som_layer__'))">Check SoM</button>
      <div id="som-probe">SOM_IDLE</div>

      <script>
        const logState = (msg) => { window.__events = (window.__events || []); window.__events.push(msg); document.getElementById('state').textContent = window.__events.join(' | '); };

        // Sticky header trap check: fails if sticky header was accidentally clicked
        document.getElementById('sticky-bar').addEventListener('click', () => logState('HIT_STICKY_HEADER_BUG'));
        document.getElementById('deep-btn').addEventListener('click', () => logState('DEEP_BTN_OK'));

        // Hover-revealed menu
        const hz = document.getElementById('hover-zone');
        document.getElementById('hover-trigger').addEventListener('mouseenter', () => hz.classList.add('open'));
        document.getElementById('hover-action').addEventListener('click', () => logState('HOVER_CLICK_OK'));

        // Native <select>
        document.getElementById('lang-select').addEventListener('change', (e) => logState('SELECT_' + e.target.value.toUpperCase()));

        // Drag coordinates recorder
        const pad = document.getElementById('drag-pad');
        window.__drag = { down: null, moves: 0, up: null };
        pad.addEventListener('mousedown', (e) => { window.__drag.down = { x: Math.round(e.clientX), y: Math.round(e.clientY) }; });
        window.addEventListener('mousemove', () => { if (window.__drag.down && !window.__drag.up) window.__drag.moves++; });
        window.addEventListener('mouseup', (e) => {
          if (window.__drag.down && !window.__drag.up) {
            window.__drag.up = { x: Math.round(e.clientX), y: Math.round(e.clientY) };
            const d = window.__drag;
            logState('DRAG_OK:' + d.down.x + ',' + d.down.y + '->' + d.up.x + ',' + d.up.y + ':M' + d.moves);
          }
        });
        // Inner scroll recorder
        const sc = document.getElementById('inner-scroll');
        sc.addEventListener('scroll', () => { document.getElementById('scroll-probe').textContent = 'INNER_TOP=' + Math.round(sc.scrollTop) + ':WIN_Y=' + Math.round(window.scrollY); });

        // Async delayed render
        document.getElementById('async-trigger').addEventListener('click', () => {
          setTimeout(() => {
            const p = document.createElement('p');
            p.id = 'async-ready';
            p.textContent = 'Async Ready!';
            document.getElementById('async-slot').appendChild(p);
          }, 280);
        });

        // Shadow DOM custom element
        class NovaShadowCard extends HTMLElement {
          constructor() {
            super();
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = '<button id="shadow-btn" style="padding:8px 14px">Shadow Action</button>';
            root.getElementById('shadow-btn').addEventListener('click', () => logState('SHADOW_OK'));
          }
        }
        customElements.define('nova-shadow-card', NovaShadowCard);
      </script>
    </body></html>`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-prec-browser-'));
  const browser = createNovaBrowser({ profileDir, headless: true, binary: bin });

  try {
    const snap = await browser.goto(`${baseUrl}/`);
    assert.equal(snap.title, 'Nova Precision Lab');
    assert.ok(snap.image?.data && snap.image.data.length > 500, 'captures Set-of-Marks JPEG screenshot');

    // A. Shadow DOM indexed & clicked cleanly
    const shadowEl = snap.elements.find((e) => e.label.includes('Shadow Action'));
    assert.ok(shadowEl && shadowEl.inShadow, 'indexes open Shadow DOM button');
    const afterShadow = await browser.click({ ref: shadowEl.ref });
    assert.match(afterShadow.pageText, /SHADOW_OK/, 'Shadow DOM click succeeded');

    // B. Same-origin <iframe> indexed, typed, and clicked with exact frame-offset coordinates
    const frameInput = afterShadow.elements.find((e) => e.inFrame && e.label.includes('Frame Query'));
    const frameBtn = afterShadow.elements.find((e) => e.inFrame && e.label.includes('Frame Go'));
    assert.ok(frameInput && frameBtn, 'indexes same-origin iframe input and button');
    const typedFrame = await browser.type({ ref: frameInput.ref, text: 'orbit42', clear: true });
    assert.equal(typedFrame.verified, true, 'verified typing inside iframe');
    const clickedFrame = await browser.click({ ref: frameBtn.ref });
    assert.match(clickedFrame.pageText, /IFRAME_OK:orbit42/, 'clicked button inside iframe');

    // C. Hover-revealed dropdown menu
    await browser.hover({ selector: '#hover-trigger' });
    const afterHoverClick = await browser.click({ selector: '#hover-action' });
    assert.match(afterHoverClick.pageText, /HOVER_CLICK_OK/, 'hover revealed menu item and click activated it');

    // D. Native <select> dropdown option selection
    const afterSelect = await browser.selectOption({ selector: '#lang-select', option: 'Rust' });
    assert.match(afterSelect.pageText, /SELECT_RUST/, 'browser_select picked option and fired change event');

    // E. Controlled input & contenteditable typing with clear + readback verification
    const typedInput = await browser.type({ selector: '#react-input', text: 'precision_text', clear: true });
    assert.equal(typedInput.verified, true, 'controlled input verified');
    const typedRich = await browser.type({ selector: '#rich-editor', text: 'rich hello', clear: true });
    assert.equal(typedRich.verified, true, 'contenteditable editor verified');

    // F. Smooth drag precision check (via public inspectTarget + DOM coordinate readback)
    const padTarget = await browser.inspectTarget({ selector: '#drag-pad' });
    const fx = padTarget.x - 100, fy = padTarget.y;
    const tx = padTarget.x + 100, ty = padTarget.y;
    const afterDrag = await browser.drag({ fromX: fx, fromY: fy, toX: tx, toY: ty, steps: 10 });
    const dragMatch = afterDrag.pageText.match(/DRAG_OK:(\d+),(\d+)->(\d+),(\d+):M(\d+)/);
    assert.ok(dragMatch, `drag recorded coordinates in pageText: ${afterDrag.pageText}`);
    const [, dx1, dy1, dx2, dy2, dMoves] = dragMatch.map(Number);
    assert.ok(Math.abs(dx1 - fx) <= 2 && Math.abs(dy1 - fy) <= 2, `drag start within ±2px: got (${dx1},${dy1}), want (${fx},${fy})`);
    assert.ok(Math.abs(dx2 - tx) <= 2 && Math.abs(dy2 - ty) <= 2, `drag end within ±2px: got (${dx2},${dy2}), want (${tx},${ty})`);
    assert.ok(dMoves >= 3, `smooth drag emitted intermediate moves (${dMoves})`);

    // G. Inner scrollable container detection & targeted inner scroll (without scrolling window body)
    assert.ok(afterDrag.scrollers.some((s) => s.selector === '#inner-scroll'), `detects inner scrollable container (got ${JSON.stringify(afterDrag.scrollers)})`);
    const beforeWinY = afterDrag.scroll.y;
    const afterInnerScroll = await browser.scroll({ selector: '#inner-scroll', direction: 'down', amount: 340 });
    const scrollerAfter = afterInnerScroll.scrollers.find((s) => s.selector === '#inner-scroll');
    assert.ok(scrollerAfter && scrollerAfter.scrollY >= 150, `inner container scrolled (scrollY=${scrollerAfter?.scrollY})`);
    assert.equal(afterInnerScroll.scroll.y, beforeWinY, 'targeted inner scroll did not accidentally scroll window body');

    // H. Sticky header occlusion avoidance on far-below-the-fold target
    const afterDeep = await browser.click({ selector: '#deep-btn' });
    assert.match(afterDeep.pageText, /DEEP_BTN_OK/, 'scrolled clear of 72px sticky header and clicked deep button');
    assert.doesNotMatch(afterDeep.pageText, /HIT_STICKY_HEADER_BUG/, 'never hit sticky header instead of target');

    // I. Async waitFor text
    await browser.click({ selector: '#async-trigger' });
    const waited = await browser.waitFor({ text: 'Async Ready!', timeoutMs: 3000 });
    assert.match(waited.pageText, /Async Ready!/, 'browser_wait detected delayed DOM update');

    // J. Set-of-Marks overlay is cleanly removed from the live DOM after every snapshot
    const afterSomCheck = await browser.click({ selector: '#check-som' });
    assert.match(afterSomCheck.pageText, /SOM_CLEAN=true/, 'Set-of-Marks badge layer removed cleanly after screenshot');

    // K. History navigation: click link -> back -> forward -> reload
    const p2 = await browser.click({ selector: '#to-page2' });
    assert.match(p2.url, /\/page2/);
    assert.match(p2.pageText, /PAGE_TWO_OK/);
    const back = await browser.nav({ action: 'back' });
    assert.equal(new URL(back.url).pathname, '/', 'browser_nav back returned to /');
    const fwd = await browser.nav({ action: 'forward' });
    assert.equal(new URL(fwd.url).pathname, '/page2', 'browser_nav forward returned to /page2');
    const rel = await browser.nav({ action: 'reload' });
    assert.match(rel.pageText, /PAGE_TWO_OK/, 'browser_nav reload succeeded');
  } finally {
    await browser.close();
    srv.close();
    await new Promise((r) => setTimeout(r, 200));
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
  console.log('precision [2/4] real Chromium 11-scenario precision suite: passed');
}

// ============================================================================
// 3. Real Linux Virtual Desktop (desktop.mjs) ±1px X11 GUI Precision Suite
// ============================================================================
if (process.platform === 'linux' && findVirtualDisplayServer({ headless: true })) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-vdesk-prec-'));
  const logFile = path.join(tmpDir, 'x11-events.jsonl');
  const appScript = path.join(tmpDir, 'x11_target.py');

  // Zero-dependency pure libX11 GUI window: creates a real 480x320 mapped window inside Nova Virtual Desktop
  // and logs every received X11 ButtonPress, ButtonRelease, MotionNotify, KeyPress, and KeyRelease with exact coordinates.
  await fsp.writeFile(appScript, `
import ctypes, ctypes.util, json, sys, time

log_path = sys.argv[1]
x11 = ctypes.cdll.LoadLibrary(ctypes.util.find_library('X11'))

class XButtonEvent(ctypes.Structure):
    _fields_ = [
        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('root', ctypes.c_ulong),
        ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
        ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
        ('state', ctypes.c_uint), ('button', ctypes.c_uint), ('same_screen', ctypes.c_int),
    ]

class XKeyEvent(ctypes.Structure):
    _fields_ = [
        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('root', ctypes.c_ulong),
        ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
        ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
        ('state', ctypes.c_uint), ('keycode', ctypes.c_uint), ('same_screen', ctypes.c_int),
    ]

class XMotionEvent(ctypes.Structure):
    _fields_ = [
        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('root', ctypes.c_ulong),
        ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
        ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
        ('state', ctypes.c_uint), ('is_hint', ctypes.c_char), ('same_screen', ctypes.c_int),
    ]

class XEvent(ctypes.Union):
    _fields_ = [('type', ctypes.c_int), ('xbutton', XButtonEvent), ('xkey', XKeyEvent), ('xmotion', XMotionEvent), ('pad', ctypes.c_long * 24)]

x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XRootWindow.restype = ctypes.c_ulong
x11.XCreateSimpleWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_ulong]
x11.XCreateSimpleWindow.restype = ctypes.c_ulong
x11.XStoreName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_char_p]
x11.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]
x11.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XMoveResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
x11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
x11.XLookupKeysym.argtypes = [ctypes.POINTER(XKeyEvent), ctypes.c_int]
x11.XLookupKeysym.restype = ctypes.c_ulong
x11.XFlush.argtypes = [ctypes.c_void_p]

dpy = x11.XOpenDisplay(None)
scr = x11.XDefaultScreen(dpy)
root = x11.XRootWindow(dpy, scr)
win = x11.XCreateSimpleWindow(dpy, root, 160, 120, 480, 320, 2, 0x1FB6B8, 0x102428)
x11.XStoreName(dpy, win, b'Nova Precision Target')
# KeyPressMask(1) | KeyReleaseMask(2) | ButtonPressMask(4) | ButtonReleaseMask(8) | PointerMotionMask(64)
x11.XSelectInput(dpy, win, 1 | 2 | 4 | 8 | 64)
x11.XMapRaised(dpy, win)
x11.XMoveResizeWindow(dpy, win, 160, 120, 480, 320)
x11.XFlush(dpy)

ev = XEvent()
with open(log_path, 'a', buffering=1) as fp:
    while True:
        x11.XNextEvent(dpy, ctypes.byref(ev))
        t = time.monotonic() * 1000.0
        et = ev.type
        if et in (4, 5):  # ButtonPress, ButtonRelease
            b = ev.xbutton
            fp.write(json.dumps({'type': 'ButtonPress' if et == 4 else 'ButtonRelease', 'button': b.button, 'x': b.x, 'y': b.y, 'root_x': b.x_root, 'root_y': b.y_root, 't': t}) + '\\n')
        elif et == 6:     # MotionNotify
            m = ev.xmotion
            fp.write(json.dumps({'type': 'MotionNotify', 'x': m.x, 'y': m.y, 'root_x': m.x_root, 'root_y': m.y_root, 'state': m.state, 't': t}) + '\\n')
        elif et in (2, 3):  # KeyPress, KeyRelease
            k = ev.xkey
            ks = x11.XLookupKeysym(ctypes.byref(k), 0)
            fp.write(json.dumps({'type': 'KeyPress' if et == 2 else 'KeyRelease', 'keysym': int(ks), 't': t}) + '\\n')
`);

  const desk = createVirtualDesktop({ width: 800, height: 600, headless: true });
  const readEvents = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];

  try {
    const opened = await desk.open();
    const pngBuf = Buffer.from(opened.image.data, 'base64');
    assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4E, 0x47], 'virtual desktop produces real PNG');
    assert.equal(pngBuf.readUInt32BE(16), 800, 'PNG exact 1:1 width 800');
    assert.equal(pngBuf.readUInt32BE(20), 600, 'PNG exact 1:1 height 600');

    // Launch real GUI target window inside Nova Virtual Desktop; desktop.run auto-detects & focuses it
    const launched = await desk.run(`python3 ${JSON.stringify(appScript)} ${JSON.stringify(logFile)}`, { waitMs: 3500 });
    const targetWin = launched.windows.find((w) => w.title === 'Nova Precision Target');
    assert.ok(targetWin, `listWindows detected "Nova Precision Target" (got ${JSON.stringify(launched.windows)})`);
    const [wx, wy, ww, wh] = targetWin.bounds;
    assert.ok(ww >= 400 && wh >= 260, `window geometry reported accurately: [${targetWin.bounds.join(', ')}]`);

    // A. Single left click ±1px precision inside target window
    const c1x = wx + 120, c1y = wy + 90;
    await desk.click({ x: c1x, y: c1y });
    let evs = readEvents();
    const p1 = evs.find((e) => e.type === 'ButtonPress' && e.button === 1);
    assert.ok(p1, 'X11 target window received left ButtonPress');
    assert.ok(Math.abs(p1.root_x - c1x) <= 1 && Math.abs(p1.root_y - c1y) <= 1, `click landed within ±1px: got (${p1.root_x},${p1.root_y}), want (${c1x},${c1y})`);

    // B. Double click & right click precision
    const beforeDbl = evs.length;
    const c2x = wx + 220, c2y = wy + 150;
    await desk.click({ x: c2x, y: c2y, double: true });
    evs = readEvents();
    const dblPresses = evs.slice(beforeDbl).filter((e) => e.type === 'ButtonPress' && e.button === 1);
    assert.equal(dblPresses.length, 2, 'double click delivered exactly 2 ButtonPress events');
    assert.ok(Math.abs(dblPresses[1].root_x - c2x) <= 1 && Math.abs(dblPresses[1].root_y - c2y) <= 1);

    const beforeRight = evs.length;
    const c3x = wx + 300, c3y = wy + 180;
    await desk.click({ x: c3x, y: c3y, button: 'right' });
    evs = readEvents();
    const rightPress = evs.slice(beforeRight).find((e) => e.type === 'ButtonPress' && e.button === 3);
    assert.ok(rightPress, 'right click delivered button 3');
    assert.ok(Math.abs(rightPress.root_x - c3x) <= 1 && Math.abs(rightPress.root_y - c3y) <= 1);

    // C. Smooth drag from (wx+80, wy+80) -> (wx+340, wy+210)
    const beforeDrag = evs.length;
    const dfx = wx + 80, dfy = wy + 80, dtx = wx + 340, dty = wy + 210;
    await desk.drag({ fromX: dfx, fromY: dfy, toX: dtx, toY: dty, steps: 10 });
    evs = readEvents();
    const dragSlice = evs.slice(beforeDrag);
    const dragDown = dragSlice.find((e) => e.type === 'ButtonPress' && e.button === 1);
    const dragUp = [...dragSlice].reverse().find((e) => e.type === 'ButtonRelease' && e.button === 1);
    const dragMoves = dragSlice.filter((e) => e.type === 'MotionNotify' && (e.state & 256) !== 0);
    assert.ok(dragDown && dragUp, 'drag delivered ButtonPress and ButtonRelease');
    assert.ok(Math.abs(dragDown.root_x - dfx) <= 1 && Math.abs(dragDown.root_y - dfy) <= 1, `drag start ±1px: (${dragDown.root_x},${dragDown.root_y}) vs (${dfx},${dfy})`);
    assert.ok(Math.abs(dragUp.root_x - dtx) <= 1 && Math.abs(dragUp.root_y - dty) <= 1, `drag end ±1px: (${dragUp.root_x},${dragUp.root_y}) vs (${dtx},${dty})`);
    assert.ok(dragMoves.length >= 4, `drag emitted smooth held-button motion events (${dragMoves.length})`);

    // D. Scroll wheel down at target point
    const beforeScroll = evs.length;
    await desk.scroll({ x: wx + 200, y: wy + 140, direction: 'down', amount: 3 });
    evs = readEvents();
    const wheelPresses = evs.slice(beforeScroll).filter((e) => e.type === 'ButtonPress' && e.button === 5);
    assert.equal(wheelPresses.length, 3, 'scroll down emitted 3 X11 button-5 wheel presses');

    // E. Held key duration (holdMs: 180) for game/app controls
    const beforeKey = evs.length;
    await desk.type({ key: 'Right', holdMs: 180 });
    evs = readEvents();
    const keySlice = evs.slice(beforeKey);
    const kDown = keySlice.find((e) => e.type === 'KeyPress' && e.keysym === 0xff53);
    const kUp = keySlice.find((e) => e.type === 'KeyRelease' && e.keysym === 0xff53);
    assert.ok(kDown && kUp, 'Right arrow KeyPress and KeyRelease received by focused X11 app');
    assert.ok((kUp.t - kDown.t) >= 130, `held key duration respected (${Math.round(kUp.t - kDown.t)}ms)`);

    // F. Multi-step batch execution
    const beforeBatch = evs.length;
    const bx = wx + 150, by = wy + 220;
    await desk.batch([
      { do: 'click', x: bx, y: by },
      { do: 'key', key: 'space' },
    ]);
    evs = readEvents();
    const batchSlice = evs.slice(beforeBatch);
    assert.ok(batchSlice.some((e) => e.type === 'ButtonPress' && Math.abs(e.root_x - bx) <= 1 && Math.abs(e.root_y - by) <= 1), 'batch click hit ±1px');
    assert.ok(batchSlice.some((e) => e.type === 'KeyPress' && e.keysym === 0x0020), 'batch space key delivered');
  } finally {
    await desk.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  console.log('precision [3/4] Linux Virtual Desktop ±1px X11 GUI suite: passed');
} else {
  console.log('precision [3/4] Linux Virtual Desktop ±1px X11 GUI suite: skipped (non-Linux or no Xvfb)');
}

// ============================================================================
// 4. Voice Interruptions, Misheard Corrections, Half-Duplex Barge-In &
//    Background/Laptop Fan Noise + Speaker Echo Rejection
// ============================================================================
{
  // 4a. Corrections & stops NEVER promote misheard jobs to background agents
  const now = Date.now();
  const activeJob = { text: 'Build a Django website', startedAt: now - 8000, tools: 3, isSystem: false, promoted: false };
  for (const corr of ['No, I meant Flask', 'Wait, hold on, use FastAPI', 'Actually cancel that and make a CLI', 'Sorry, I meant Rust', 'Not that one', 'Wrong, I said Tokyo']) {
    assert.equal(isCorrection(corr), true, `detects correction: "${corr}"`);
    assert.equal(shouldPromoteInterruptedJob(corr, activeJob, now), false, `never promotes misheard job on "${corr}"`);
  }
  for (const stop of ['Stop', 'Cancel', 'Never mind', 'Abort please']) {
    assert.equal(isStopCommand(stop), true, `detects stop: "${stop}"`);
    assert.equal(shouldPromoteInterruptedJob(stop, activeJob, now), false, `never promotes on "${stop}"`);
  }
  assert.equal(shouldPromoteInterruptedJob('Also check the weather in Tokyo', activeJob, now), true, 'promotes genuine separate parallel task');
  assert.equal(shouldPromoteInterruptedJob('What is 2 plus 2', { ...activeJob, tools: 0, startedAt: now - 2000 }, now), false, 'does not promote trivial brief turn');

  // 4b. Rogue noise hallucinations & laptop speaker echo bleed filtering
  for (const noise of ['', '...', '[music]', '(applause)', '♪', 'Thank you for watching.', 'thanks for watching', 'uh', 'hmm', 'um um']) {
    assert.equal(isRogueVoiceTranscript(noise).reject, true, `rejects noise hallucination: "${noise}"`);
  }
  const spoken = 'I opened your calendar and added the dentist appointment for Tuesday at three.';
  assert.equal(isRogueVoiceTranscript('opened your calendar and added the dentist appointment', { lastSpoken: spoken, lastSpokenAt: now - 1500, now }).reject, true, 'rejects laptop speaker echo');
  assert.equal(isRogueVoiceTranscript('opened your calendar and added the dentist appointment', { lastSpoken: spoken, lastSpokenAt: now - 1500, now }).reason, 'speaker_echo');
  // Genuine short user commands/corrections right after Nova spoke MUST NEVER be rejected
  for (const real of ['No', 'Stop', 'Wait', 'No, I meant Wednesday', 'Yes', 'Actually make it 4pm']) {
    assert.equal(isRogueVoiceTranscript(real, { lastSpoken: spoken, lastSpokenAt: now - 600, now }).reject, false, `allows genuine user interruption/reply: "${real}"`);
  }

  // 4c. Live PCM DSP: 80 Hz laptop fan rumble strongly attenuated vs 800 Hz human vocal band
  const sineFrame = (hz, amp, ms = 20) => {
    const n = Math.round(16 * ms), b = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hz * i / 16000) * amp * 32767), i * 2);
    return b.toString('base64');
  };
  const fanState = { x: 0, y: 0 };
  analyzePcmFrame(sineFrame(80, 0.08), fanState);
  const fanMetrics = analyzePcmFrame(sineFrame(80, 0.08), fanState);
  const voiceState = { x: 0, y: 0 };
  analyzePcmFrame(sineFrame(800, 0.08), voiceState);
  const voiceMetrics = analyzePcmFrame(sineFrame(800, 0.08), voiceState);
  assert.ok(voiceMetrics.speechRms > fanMetrics.speechRms * 2.0, `800Hz speech (${voiceMetrics.speechRms.toFixed(4)}) > 2x 80Hz fan rumble (${fanMetrics.speechRms.toFixed(4)})`);

  // 4d. Live half-duplex (Linux/Windows): quiet speaker bleed stays suppressed, deliberate loud speech barges in cleanly!
  let tNow = 5000;
  let brain = null;
  const pushed = [], uis = [];
  const call = createLiveCall({
    halfDuplex: true,
    now: () => tNow,
    makeBrain: async (emit) => {
      brain = { emit, start: async () => emit({ type: 'state', state: 'listening' }), stop() {}, pushAudio: (d) => pushed.push(d), pushImage() {}, quiet: () => true };
      return brain;
    },
    ui: (m) => uis.push(m), send() {}, ask: async () => false, toClassic() {},
  });
  await call.toggle();
  // Nova starts speaking 2s of audio
  brain.emit({ type: 'audio', id: 'live-1', rate: 24000, pcm: Buffer.alloc(96000).toString('base64') });
  // Moderate speaker bleed (0.06 amp) for 200ms -> MUST stay suppressed
  for (let i = 0; i < 10; i++) call.pcm(sineFrame(800, 0.06, 20));
  assert.equal(pushed.length, 0, 'moderate speaker echo stays suppressed in half-duplex');
  assert.ok(!uis.some((m) => m.kind === 'speech' && m.stop), 'speaker echo never interrupts Nova');
  // Deliberate loud human speech (0.32 amp) for 180ms -> MUST barge in, stop playback, and flush speech frames!
  for (let i = 0; i < 9; i++) call.pcm(sineFrame(850, 0.32, 20));
  assert.ok(uis.some((m) => m.kind === 'speech' && m.stop), 'loud sustained speech triggers half-duplex barge-in stop');
  assert.ok(pushed.length >= 6, `barge-in flushes buffered opening syllables to Gemini (${pushed.length} frames)`);

  // 4e. Steady laptop fan noise gate: after settling on steady 90 Hz fan hum, frames are gated to silence; real voice opens gate!
  pushed.length = 0;
  tNow += 5000; // past speech hangover
  for (let i = 0; i < 20; i++) call.pcm(sineFrame(90, 0.03, 20)); // 400ms steady laptop fan hum
  const gatedFan = Buffer.from(pushed.at(-1), 'base64');
  assert.ok(gatedFan.every((b) => b === 0), 'steady laptop fan hum is gated to digital silence');
  call.pcm(sineFrame(850, 0.20, 20)); // real human speech burst
  const liveVoice = Buffer.from(pushed.at(-1), 'base64');
  assert.ok(liveVoice.some((b) => b !== 0), 'human speech burst immediately passes noise gate cleanly');
  call.hangUp('tap');

  console.log('precision [4/4] interruptions, corrections, barge-in & noise rejection: passed');
}

console.log('ALL HIGH-PRECISION TESTS PASSED');
