// Isolated visible, high-precision Nova Virtual Desktop (Linux Xephyr / Xvfb).
// Gives Nova her own dedicated nested desktop window (DISPLAY=:99...) with ZERO conflict with the user's real OS
// mouse or keyboard, while the user can watch live or click inside the window anytime.
//
// Precision capabilities (zero xdotool / scrot / imagemagick dependency — pure libX11 + libXtst + Python stdlib!):
// - Pure libX11 window tree inspection (lists every mapped window's exact title & [x, y, w, h] bounds).
// - Sleek dark obsidian root backdrop (#071417) instead of ugly X11 blank void.
// - 1:1 exact pixel screenshots with optional subtle 100px coordinate edge ruler & cursor reticle.
// - Smooth eased Bezier virtual cursor motion, single/double/triple click, right/middle click, smooth drag,
//   directional scroll at (x, y), UTF-8 typing, key combos with optional holdMs (for games!), and multi-step batching.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const which = (bin) => {
  if (process.platform === 'win32') return null;
  const r = spawnSync('which', [bin], { encoding: 'utf8', timeout: 1500 });
  const p = r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
  return p && fs.existsSync(p) ? p : null;
};

/** Detect available Linux virtual desktop server (visible Xephyr preferred, Xvfb fallback). */
export function findVirtualDisplayServer({ headless = false } = {}) {
  if (process.platform !== 'linux') return null;
  const hasHostDisplay = !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  if (!headless && hasHostDisplay) {
    const xephyr = which('Xephyr');
    if (xephyr) return { kind: 'xephyr', bin: xephyr };
  }
  const xvfb = which('Xvfb');
  if (xvfb) return { kind: 'xvfb', bin: xvfb };
  if (headless) {
    const xephyr = which('Xephyr');
    if (xephyr && hasHostDisplay) return { kind: 'xephyr', bin: xephyr };
  }
  return null;
}

/** Pick an unused X11 display number (e.g. ":99"). */
export function pickFreeDisplay(start = 99, end = 60) {
  for (let n = start; n >= end; n--) {
    const sock = `/tmp/.X11-unix/X${n}`;
    const lock = `/tmp/.X${n}-lock`;
    if (!fs.existsSync(sock) && !fs.existsSync(lock)) return `:${n}`;
  }
  return `:99`;
}

// Pure Python3 + ctypes libX11 helper: paints dark backdrop, lists mapped windows with geometry, captures lossless PNG
// (with optional crisp 100px coordinate edge ticks & virtual cursor crosshair so Nova hits pixel-exact targets!).
const X11_INSPECT_AND_CAPTURE_PY = `
import ctypes, json, os, struct, sys, zlib

display_name = os.environ.get("DISPLAY", ":99").encode()
req = json.loads(sys.argv[1])
op = req.get("op")

x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XSetWindowBackground.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
x11.XClearWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
x11.XQueryTree.restype = ctypes.c_int
x11.XFree.argtypes = [ctypes.c_void_p]
x11.XFetchName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_char_p)]
x11.XFetchName.restype = ctypes.c_int
x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
x11.XGetImage.restype = ctypes.c_void_p
x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]

class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int), ("y", ctypes.c_int),
        ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("border_width", ctypes.c_int), ("depth", ctypes.c_int),
        ("visual", ctypes.c_void_p), ("root", ctypes.c_ulong),
        ("c_class", ctypes.c_int), ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int), ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong), ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int), ("map_state", ctypes.c_int),
        ("all_event_masks", ctypes.c_long), ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long), ("override_redirect", ctypes.c_int),
        ("screen", ctypes.c_void_p),
    ]

x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XWindowAttributes)]
x11.XGetWindowAttributes.restype = ctypes.c_int

class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("xoffset", ctypes.c_int), ("format", ctypes.c_int),
        ("data", ctypes.c_void_p), ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int), ("bitmap_bit_order", ctypes.c_int),
        ("bitmap_pad", ctypes.c_int), ("depth", ctypes.c_int),
        ("bytes_per_line", ctypes.c_int), ("bits_per_pixel", ctypes.c_int),
        ("red_mask", ctypes.c_ulong), ("green_mask", ctypes.c_ulong), ("blue_mask", ctypes.c_ulong),
    ]

dpy = x11.XOpenDisplay(display_name)
if not dpy:
    sys.stderr.write("Cannot open virtual display\\n")
    sys.exit(2)

def list_windows():
    root = x11.XDefaultRootWindow(dpy)
    r_ret, p_ret = ctypes.c_ulong(), ctypes.c_ulong()
    children = ctypes.POINTER(ctypes.c_ulong)()
    n = ctypes.c_uint(0)
    wins = []
    if x11.XQueryTree(dpy, root, ctypes.byref(r_ret), ctypes.byref(p_ret), ctypes.byref(children), ctypes.byref(n)):
        for i in range(n.value):
            wid = children[i]
            attr = XWindowAttributes()
            if not x11.XGetWindowAttributes(dpy, wid, ctypes.byref(attr)):
                continue
            # IsViewable == 2
            if attr.map_state != 2 or attr.width < 12 or attr.height < 12:
                continue
            name_ptr = ctypes.c_char_p()
            title = ""
            if x11.XFetchName(dpy, wid, ctypes.byref(name_ptr)) and name_ptr.value:
                title = name_ptr.value.decode("utf-8", "replace").strip()
                x11.XFree(name_ptr)
            wins.append({"id": int(wid), "title": title or "(window)", "bounds": [int(attr.x), int(attr.y), int(attr.width), int(attr.height)]})
        if children:
            x11.XFree(children)
    return wins

try:
    root = x11.XDefaultRootWindow(dpy)
    if op == "backdrop":
        # Paint sleek dark obsidian #071417 root backdrop
        x11.XSetWindowBackground(dpy, root, 0x071417)
        x11.XClearWindow(dpy, root)
        x11.XFlush(dpy)
        print(json.dumps({"ok": True}))
    elif op == "windows":
        print(json.dumps({"ok": True, "windows": list_windows()}))
    elif op == "focus":
        wid = int(req.get("id", 0))
        if wid:
            x11.XRaiseWindow(dpy, wid)
            x11.XSetInputFocus(dpy, wid, 1, 0)
            x11.XFlush(dpy)
        print(json.dumps({"ok": True}))
    elif op == "capture":
        out_path = req["out"]
        w, h = int(req["w"]), int(req["h"])
        cx, cy = req.get("cx"), req.get("cy")
        show_grid = bool(req.get("grid", True))
        img_ptr = x11.XGetImage(dpy, root, 0, 0, w, h, 0xFFFFFFFF, 2)
        if not img_ptr:
            sys.exit(3)
        img = ctypes.cast(img_ptr, ctypes.POINTER(XImage)).contents
        bpl = img.bytes_per_line
        bpp = img.bits_per_pixel // 8
        raw = ctypes.string_at(img.data, bpl * h)
        # Build flat mutable RGB buffer
        pix = bytearray(w * h * 3)
        for y in range(h):
            off = y * bpl
            dst = y * w * 3
            if bpp == 4:
                row = raw[off:off + w * 4]
                pix[dst:dst + w * 3:3] = row[2::4]
                pix[dst + 1:dst + w * 3:3] = row[1::4]
                pix[dst + 2:dst + w * 3:3] = row[0::4]
            else:
                row = raw[off:off + w * 3]
                pix[dst:dst + w * 3:3] = row[2::3]
                pix[dst + 1:dst + w * 3:3] = row[1::3]
                pix[dst + 2:dst + w * 3:3] = row[0::3]

        def set_px(px, py, r, g, b):
            if 0 <= px < w and 0 <= py < h:
                i = (py * w + px) * 3
                pix[i] = r; pix[i + 1] = g; pix[i + 2] = b

        # Draw subtle teal 100px precision coordinate ruler ticks on top/left borders for pixel-accurate grounding.
        if show_grid:
            for gx in range(100, w, 100):
                for dy in range(0, 7):
                    set_px(gx, dy, 120, 255, 226)
            for gy in range(100, h, 100):
                for dx in range(0, 7):
                    set_px(dx, gy, 120, 255, 226)
        # Draw tiny glowing cursor reticle at current virtual cursor position.
        if isinstance(cx, (int, float)) and isinstance(cy, (int, float)):
            ix, iy = int(cx), int(cy)
            for d in range(-6, 7):
                if abs(d) >= 2:
                    set_px(ix + d, iy, 120, 255, 226)
                    set_px(ix, iy + d, 120, 255, 226)

        rows = bytearray()
        row_len = w * 3
        for y in range(h):
            rows.append(0)
            rows.extend(pix[y * row_len:(y + 1) * row_len])

        def chunk(tag, data):
            return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

        ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
        png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(rows), 3)) + chunk(b"IEND", b"")
        with open(out_path, "wb") as f:
            f.write(png)
        print(json.dumps({"ok": True, "windows": list_windows()}))
finally:
    x11.XCloseDisplay(dpy)
`;

// Pure Python3 + ctypes libX11/libXtst input engine (zero xdotool dependency!) strictly scoped to DISPLAY=:N.
const X11_INPUT_PY = `
import ctypes, json, os, sys, time

display_name = os.environ.get("DISPLAY", ":99").encode()
x11 = ctypes.CDLL("libX11.so.6")
xtst = ctypes.CDLL("libXtst.so.6")

x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_uint

xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

dpy = x11.XOpenDisplay(display_name)
if not dpy:
    sys.stderr.write(f"Cannot open virtual display {display_name.decode()}\\n")
    sys.exit(2)

KEY_MAP = {
    "enter": "Return", "return": "Return", "tab": "Tab", "escape": "Escape", "esc": "Escape",
    "space": "space", "backspace": "BackSpace", "delete": "Delete",
    "up": "Up", "arrowup": "Up", "down": "Down", "arrowdown": "Down",
    "left": "Left", "arrowleft": "Left", "right": "Right", "arrowright": "Right",
    "home": "Home", "end": "End", "pageup": "Page_Up", "pagedown": "Page_Down",
    "ctrl": "Control_L", "control": "Control_L", "alt": "Alt_L", "option": "Alt_L",
    "shift": "Shift_L", "super": "Super_L", "cmd": "Super_L", "meta": "Super_L",
}
SHIFT_CHARS = set('~!@#$%^&*()_+{}|:"<>?ABCDEFGHIJKLMNOPQRSTUVWXYZ')
CHAR_SYMS = {
    ' ': 'space', '!': 'exclam', '"': 'quotedbl', '#': 'numbersign', '$': 'dollar',
    '%': 'percent', '&': 'ampersand', "'": 'apostrophe', '(': 'parenleft', ')': 'parenright',
    '*': 'asterisk', '+': 'plus', ',': 'comma', '-': 'minus', '.': 'period', '/': 'slash',
    ':': 'colon', ';': 'semicolon', '<': 'less', '=': 'equal', '>': 'greater', '?': 'question',
    '@': 'at', '[': 'bracketleft', '\\\\': 'backslash', ']': 'bracketright', '^': 'asciicircum',
    '_': 'underscore', '\`': 'grave', '{': 'braceleft', '|': 'bar', '}': 'braceright', '~': 'asciitilde',
    '\\n': 'Return', '\\t': 'Tab',
}

def press_code(kc, down):
    if kc:
        xtst.XTestFakeKeyEvent(dpy, kc, 1 if down else 0, 0)
        x11.XFlush(dpy)

def sym_to_kc(name):
    ks = x11.XStringToKeysym(name.encode())
    return x11.XKeysymToKeycode(dpy, ks) if ks else 0

def glide(sx, sy, tx, ty, steps=8):
    steps = max(2, min(16, int(steps)))
    mx = (sx + tx) / 2.0 + (sy - ty) * 0.05
    my = (sy + ty) / 2.0 + (tx - sx) * 0.05
    for i in range(1, steps + 1):
        t = i / steps
        e = 2 * t * t if t < 0.5 else 1 - ((-2 * t + 2) ** 2) / 2
        u = 1.0 - e
        px = int(round(u * u * sx + 2 * u * e * mx + e * e * tx))
        py = int(round(u * u * sy + 2 * u * e * my + e * e * ty))
        xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
        x11.XFlush(dpy)
        time.sleep(0.01)

def run_op(req):
    op = req.get("op")
    if op == "move":
        glide(int(req.get("fromX", req["x"])), int(req.get("fromY", req["y"])), int(req["x"]), int(req["y"]), req.get("steps", 8))
    elif op == "click":
        glide(int(req.get("fromX", req["x"])), int(req.get("fromY", req["y"])), int(req["x"]), int(req["y"]), req.get("steps", 8))
        btn = {"left": 1, "middle": 2, "right": 3}.get(req.get("button", "left"), 1)
        clicks = 3 if req.get("triple") else (2 if req.get("double") else 1)
        for i in range(clicks):
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            x11.XFlush(dpy)
            time.sleep(0.025)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XFlush(dpy)
            if i + 1 < clicks:
                time.sleep(0.045)
    elif op == "drag":
        sx, sy = int(req["fromX"]), int(req["fromY"])
        tx, ty = int(req["toX"]), int(req["toY"])
        btn = {"left": 1, "middle": 2, "right": 3}.get(req.get("button", "left"), 1)
        xtst.XTestFakeMotionEvent(dpy, -1, sx, sy, 0)
        x11.XFlush(dpy)
        time.sleep(0.02)
        xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
        x11.XFlush(dpy)
        time.sleep(0.03)
        glide(sx, sy, tx, ty, req.get("steps", 12))
        time.sleep(0.02)
        xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
        x11.XFlush(dpy)
    elif op == "scroll":
        x, y = int(req.get("x", 640)), int(req.get("y", 400))
        xtst.XTestFakeMotionEvent(dpy, -1, x, y, 0)
        x11.XFlush(dpy)
        btn = {"up": 4, "down": 5, "left": 6, "right": 7}.get(req.get("direction", "down"), 5)
        ticks = max(1, min(25, int(req.get("amount", 5))))
        for _ in range(ticks):
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XFlush(dpy)
            time.sleep(0.02)
    elif op == "type":
        shift_kc = sym_to_kc("Shift_L")
        for ch in str(req.get("text", "")):
            sym = CHAR_SYMS.get(ch, ch)
            kc = sym_to_kc(sym)
            if not kc:
                continue
            need_shift = ch in SHIFT_CHARS
            if need_shift:
                press_code(shift_kc, True)
            press_code(kc, True)
            time.sleep(0.009)
            press_code(kc, False)
            if need_shift:
                press_code(shift_kc, False)
            time.sleep(0.007)
    elif op == "key":
        parts = [p.strip() for p in str(req.get("key", "")).split("+") if p.strip()]
        mods = [sym_to_kc(KEY_MAP.get(p.lower(), p)) for p in parts[:-1]]
        main = parts[-1] if parts else ""
        mk = sym_to_kc(KEY_MAP.get(main.lower(), CHAR_SYMS.get(main, main)))
        hold_s = max(0.025, min(3.0, float(req.get("holdMs", 25)) / 1000.0))
        for m in mods:
            press_code(m, True)
        if mk:
            press_code(mk, True)
            time.sleep(hold_s)
            press_code(mk, False)
        for m in reversed(mods):
            press_code(m, False)
    elif op == "wait":
        time.sleep(max(0.05, min(5.0, float(req.get("ms", 250)) / 1000.0)))

try:
    payload = json.loads(sys.argv[1])
    if payload.get("op") == "batch":
        for step in payload.get("steps", []):
            run_op(step)
    else:
        run_op(payload)
    x11.XSync(dpy, 0)
finally:
    x11.XCloseDisplay(dpy)
`;

/** Create an isolated visible Nova Virtual Desktop controller (Linux Xephyr / Xvfb). */
export function createVirtualDesktop({
  width = 1280,
  height = 800,
  headless = false,
  onEvent = () => {},
} = {}) {
  let serverProc = null;
  let wmProc = null;
  const appProcs = new Set();
  let display = null;
  let serverKind = null;
  let dims = { width, height };
  let cursor = { x: Math.round(width / 2), y: Math.round(height / 2) };

  const isRunning = () => !!(serverProc && serverProc.exitCode === null && display);

  function runInspect(payload) {
    const py = which('python3');
    if (!py) return null;
    const r = spawnSync(py, ['-c', X11_INSPECT_AND_CAPTURE_PY, JSON.stringify(payload)], {
      encoding: 'utf8',
      env: { ...process.env, DISPLAY: display },
      timeout: 8000,
    });
    if (r.status !== 0) return null;
    try { return JSON.parse((r.stdout || '').trim().split('\n').pop() || 'null'); } catch { return null; }
  }

  async function ensureOpen(opts = {}) {
    if (isRunning()) return { display, kind: serverKind, ...dims };
    if (process.platform !== 'linux') {
      throw new Error('Nova Virtual Desktop is available on Linux (via Xephyr/Xvfb). On macOS/Windows, use Nova Browser (browser_open) for isolated visual previews and games.');
    }
    const srv = findVirtualDisplayServer({ headless: opts.headless ?? headless });
    if (!srv) {
      throw new Error('Install Xephyr (xorg-server-xephyr / xserver-xephyr) or Xvfb so Nova can open her isolated virtual desktop.');
    }
    const w = Math.max(640, Math.min(1920, Math.round(Number(opts.width) || width)));
    const h = Math.max(480, Math.min(1200, Math.round(Number(opts.height) || height)));
    const disp = pickFreeDisplay();
    const args = srv.kind === 'xephyr'
      ? [disp, '-screen', `${w}x${h}`, '-resizeable', '-ac', '-br', '-title', 'Nova Virtual Desktop · Watch or click anytime']
      : [disp, '-screen', '0', `${w}x${h}x24`, '-ac'];

    const child = spawn(srv.bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env },
    });
    serverProc = child;
    display = disp;
    serverKind = srv.kind;
    dims = { width: w, height: h };
    cursor = { x: Math.round(w / 2), y: Math.round(h / 2) };

    let errBuf = '';
    child.stderr?.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('exit', () => {
      if (serverProc === child) {
        serverProc = null;
        display = null;
        serverKind = null;
      }
    });

    const num = disp.replace(/^:/, '');
    const sock = `/tmp/.X11-unix/X${num}`;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`${srv.kind} exited early (${child.exitCode}): ${errBuf.slice(-240)}`);
      }
      if (fs.existsSync(sock)) break;
      await sleep(80);
    }
    if (!fs.existsSync(sock)) {
      await close();
      throw new Error(`${srv.kind} failed to open display ${disp}: ${errBuf.slice(-240)}`);
    }

    const wmBin = which('openbox') || which('fluxbox') || which('matchbox-window-manager');
    if (wmBin) {
      wmProc = spawn(wmBin, [], {
        stdio: 'ignore',
        env: { ...process.env, DISPLAY: disp },
      });
      wmProc.on('exit', () => { wmProc = null; });
    }
    await sleep(160);
    runInspect({ op: 'backdrop' });
    onEvent({ type: 'desktop_open', display: disp, kind: srv.kind, width: w, height: h });
    return { display: disp, kind: srv.kind, width: w, height: h };
  }

  async function listWindows() {
    if (!isRunning()) return [];
    const r = runInspect({ op: 'windows' });
    return Array.isArray(r?.windows) ? r.windows : [];
  }

  async function screenshot({ grid = true } = {}) {
    await ensureOpen();
    const tmp = path.join(os.tmpdir(), `nova-vdesk-${process.pid}-${Date.now()}.png`);
    const env = { ...process.env, DISPLAY: display };
    let windows = [];
    try {
      let ok = false;
      // Primary: zero-dependency pure libX11 PNG capture (1:1 exact pixel resolution + 100px ruler ticks + cursor reticle + window list!).
      const pyRes = runInspect({ op: 'capture', out: tmp, w: dims.width, h: dims.height, cx: cursor.x, cy: cursor.y, grid });
      if (pyRes?.ok && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) {
        ok = true;
        windows = pyRes.windows ?? [];
      }
      if (!ok) {
        const scrot = which('scrot');
        if (scrot) {
          const r = spawnSync(scrot, ['-o', tmp], { env, timeout: 6000 });
          if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) ok = true;
        }
      }
      if (!ok) {
        const ffmpeg = which('ffmpeg');
        if (ffmpeg) {
          const r = spawnSync(ffmpeg, [
            '-y', '-loglevel', 'error', '-f', 'x11grab',
            '-video_size', `${dims.width}x${dims.height}`,
            '-i', `${display}.0`, '-frames:v', '1', tmp,
          ], { env, timeout: 6000 });
          if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) ok = true;
        }
      }
      if (!ok) {
        const imp = which('import');
        if (imp) {
          const r = spawnSync(imp, ['-window', 'root', tmp], { env, timeout: 6000 });
          if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) ok = true;
        }
      }
      if (!ok) throw new Error('Could not capture Nova Virtual Desktop (need python3 with libX11, scrot, ffmpeg, or imagemagick).');
      const data = fs.readFileSync(tmp).toString('base64');
      const winLines = windows.length
        ? `\nOpen windows (exact pixel bounds [x, y, w, h]):\n${windows.map((w) => `- "${w.title}" [${w.bounds.join(', ')}]`).join('\n')}`
        : '\n(No mapped app windows open inside Nova Desktop yet.)';
      return {
        display,
        kind: serverKind,
        width: dims.width,
        height: dims.height,
        cursor: { ...cursor },
        windows,
        image: { data, mediaType: 'image/png' },
        summary: `Nova Virtual Desktop (${serverKind}, ${display}, ${dims.width}x${dims.height}, 1:1 pixels, ruler ticks every 100px, cursor at (${cursor.x},${cursor.y})) — isolated from user's real mouse.${winLines}`,
      };
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  function runX11Input(payload) {
    const env = { ...process.env, DISPLAY: display };
    const py = which('python3');
    if (py) {
      const r = spawnSync(py, ['-c', X11_INPUT_PY, JSON.stringify(payload)], { encoding: 'utf8', env, timeout: 10_000 });
      if (r.status === 0) return;
      throw new Error(`Virtual desktop input error: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 220)}`);
    }
    const xdo = which('xdotool');
    if (!xdo) throw new Error('Need python3 (with libX11/libXtst) or xdotool to send input to Nova Virtual Desktop.');
    if (payload.op === 'click') {
      const btn = payload.button === 'right' ? '3' : payload.button === 'middle' ? '2' : '1';
      spawnSync(xdo, ['mousemove', String(payload.x), String(payload.y), 'click', ...(payload.double ? ['--repeat', '2'] : []), btn], { env, timeout: 5000 });
    } else if (payload.op === 'type') {
      spawnSync(xdo, ['type', '--delay', '12', '--', String(payload.text ?? '')], { env, timeout: 8000 });
    } else if (payload.op === 'key') {
      spawnSync(xdo, ['key', String(payload.key ?? '')], { env, timeout: 5000 });
    }
  }

  const clampX = (x) => Math.max(0, Math.min(dims.width - 1, Math.round(Number(x))));
  const clampY = (y) => Math.max(0, Math.min(dims.height - 1, Math.round(Number(y))));

  async function launchApp(command, { cwd, waitMs = 2500 } = {}) {
    await ensureOpen();
    const cmd = String(command ?? '').trim();
    if (!cmd) throw new Error('Provide a command to run inside Nova Virtual Desktop.');
    const beforeIds = new Set((await listWindows()).map((w) => w.id));
    const child = spawn('bash', ['-lc', cmd], {
      cwd: cwd || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DISPLAY: display, SDL_VIDEODRIVER: 'x11', GDK_BACKEND: 'x11', QT_QPA_PLATFORM: 'xcb' },
    });
    let out = '', err = '';
    child.stdout?.on('data', (d) => { out = (out + d.toString('utf8')).slice(-2000); });
    child.stderr?.on('data', (d) => { err = (err + d.toString('utf8')).slice(-2000); });
    appProcs.add(child);
    child.on('exit', () => appProcs.delete(child));

    // Poll until a new mapped GUI window appears (or process exits, or waitMs elapses).
    const cap = Math.max(400, Math.min(8000, Number(waitMs) || 2500));
    const deadline = Date.now() + cap;
    let appeared = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      const nowWins = await listWindows();
      const fresh = nowWins.find((w) => !beforeIds.has(w.id));
      if (fresh) {
        appeared = fresh;
        runInspect({ op: 'focus', id: fresh.id });
        await sleep(320); // let first GUI frame paint
        break;
      }
      await sleep(140);
    }
    const snap = await screenshot();
    const exited = child.exitCode !== null;
    const notes = [
      snap.summary,
      `Launched inside ${display}: ${cmd}${exited ? ` (exited with code ${child.exitCode})` : ` (running, pid ${child.pid})`}${appeared ? ` · opened window "${appeared.title}"` : ''}`,
      ...(err.trim() ? [`stderr:\n${err.trim().slice(-600)}`] : []),
      ...(out.trim() ? [`stdout:\n${out.trim().slice(-400)}`] : []),
    ];
    return { ...snap, pid: child.pid, exited, exitCode: child.exitCode, stdout: out, stderr: err, summary: notes.join('\n') };
  }

  async function move({ x, y } = {}) {
    await ensureOpen();
    const tx = clampX(x), ty = clampY(y);
    runX11Input({ op: 'move', fromX: cursor.x, fromY: cursor.y, x: tx, y: ty });
    cursor = { x: tx, y: ty };
    await sleep(120);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nMoved virtual cursor to (${tx}, ${ty}).` };
  }

  async function click({ x, y, button = 'left', double = false, triple = false } = {}) {
    await ensureOpen();
    const tx = clampX(x), ty = clampY(y);
    runX11Input({ op: 'click', fromX: cursor.x, fromY: cursor.y, x: tx, y: ty, button, double, triple });
    cursor = { x: tx, y: ty };
    await sleep(200);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nClicked (${tx}, ${ty}) [${button}${triple ? ' triple' : double ? ' double' : ''}].` };
  }

  async function drag({ fromX, fromY, toX, toY, button = 'left', steps = 12 } = {}) {
    await ensureOpen();
    const fx = clampX(fromX), fy = clampY(fromY), tx = clampX(toX), ty = clampY(toY);
    runX11Input({ op: 'drag', fromX: fx, fromY: fy, toX: tx, toY: ty, button, steps });
    cursor = { x: tx, y: ty };
    await sleep(200);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nDragged (${fx}, ${fy}) -> (${tx}, ${ty}).` };
  }

  async function scroll({ x, y, direction = 'down', amount = 5 } = {}) {
    await ensureOpen();
    const tx = x != null ? clampX(x) : cursor.x;
    const ty = y != null ? clampY(y) : cursor.y;
    runX11Input({ op: 'scroll', x: tx, y: ty, direction, amount });
    cursor = { x: tx, y: ty };
    await sleep(180);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nScrolled ${direction} (${amount}) at (${tx}, ${ty}).` };
  }

  async function type({ text, key, holdMs, pressEnter = false } = {}) {
    await ensureOpen();
    if (text) runX11Input({ op: 'type', text: String(text) });
    if (key) runX11Input({ op: 'key', key: String(key), ...(holdMs ? { holdMs } : {}) });
    if (pressEnter) runX11Input({ op: 'key', key: 'Return' });
    await sleep(180);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nSent ${text ? `text (${String(text).length} chars)` : ''}${key ? ` key "${key}"${holdMs ? ` (${holdMs}ms)` : ''}` : ''}${pressEnter ? ' + Enter' : ''}.` };
  }

  async function batch(steps = []) {
    await ensureOpen();
    const mapped = [];
    for (const s of steps.slice(0, 25)) {
      if (s.do === 'click') {
        const tx = clampX(s.x), ty = clampY(s.y);
        mapped.push({ op: 'click', fromX: cursor.x, fromY: cursor.y, x: tx, y: ty, button: s.button || 'left', double: !!s.double, triple: !!s.triple });
        cursor = { x: tx, y: ty };
      } else if (s.do === 'move') {
        const tx = clampX(s.x), ty = clampY(s.y);
        mapped.push({ op: 'move', fromX: cursor.x, fromY: cursor.y, x: tx, y: ty });
        cursor = { x: tx, y: ty };
      } else if (s.do === 'drag') {
        const fx = clampX(s.from_x ?? s.fromX), fy = clampY(s.from_y ?? s.fromY), tx = clampX(s.to_x ?? s.toX), ty = clampY(s.to_y ?? s.toY);
        mapped.push({ op: 'drag', fromX: fx, fromY: fy, toX: tx, toY: ty, button: s.button || 'left' });
        cursor = { x: tx, y: ty };
      } else if (s.do === 'scroll') {
        const tx = s.x != null ? clampX(s.x) : cursor.x, ty = s.y != null ? clampY(s.y) : cursor.y;
        mapped.push({ op: 'scroll', x: tx, y: ty, direction: s.direction || 'down', amount: s.amount || 5 });
        cursor = { x: tx, y: ty };
      } else if (s.do === 'type' && s.text) {
        mapped.push({ op: 'type', text: String(s.text) });
      } else if (s.do === 'key' && s.key) {
        mapped.push({ op: 'key', key: String(s.key), ...(s.hold_ms || s.holdMs ? { holdMs: s.hold_ms ?? s.holdMs } : {}) });
      } else if (s.do === 'wait') {
        mapped.push({ op: 'wait', ms: s.ms || 250 });
      }
    }
    if (mapped.length) runX11Input({ op: 'batch', steps: mapped });
    await sleep(160);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nExecuted ${mapped.length} virtual desktop step(s).` };
  }

  async function close() {
    for (const p of [...appProcs]) {
      try { p.kill('SIGTERM'); } catch {}
    }
    appProcs.clear();
    if (wmProc) { try { wmProc.kill('SIGTERM'); } catch {} wmProc = null; }
    if (serverProc) {
      const p = serverProc;
      serverProc = null;
      display = null;
      serverKind = null;
      await new Promise((resolve) => {
        if (p.exitCode !== null) return resolve();
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(); }, 1200);
        p.once('exit', () => { clearTimeout(t); resolve(); });
        try { p.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
      });
    }
  }

  return {
    get display() { return display; },
    get kind() { return serverKind; },
    isOpen: isRunning,
    open: async (opts = {}) => { await ensureOpen(opts); return screenshot(); },
    listWindows,
    run: launchApp,
    screenshot,
    move,
    click,
    drag,
    scroll,
    type,
    batch,
    close,
  };
}
