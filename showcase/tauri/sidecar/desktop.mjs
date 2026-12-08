// Isolated visible Nova Virtual Desktop (Linux Xephyr / Xvfb).
// Gives Nova her own dedicated nested desktop window (DISPLAY=:99...) so she can launch, visually inspect,
// and interact with GUI apps, Pygame/SDL/Godot/Electron games, or visual tools with ZERO conflict with the
// user's real OS mouse or keyboard, while the user can watch live or click inside the window anytime.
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

// Pure Python3 + ctypes libX11 XGetImage -> PNG capture (zero scrot/ffmpeg/imagemagick dependency!).
const X11_CAPTURE_PY = `
import ctypes, os, struct, sys, zlib

display_name = os.environ.get("DISPLAY", ":99").encode()
out_path = sys.argv[1]
w = int(sys.argv[2])
h = int(sys.argv[3])

x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
x11.XGetImage.restype = ctypes.c_void_p
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]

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
    sys.exit(2)
try:
    root = x11.XDefaultRootWindow(dpy)
    # ZPixmap = 2, AllPlanes = 0xFFFFFFFF
    img_ptr = x11.XGetImage(dpy, root, 0, 0, w, h, 0xFFFFFFFF, 2)
    if not img_ptr:
        sys.exit(3)
    img = ctypes.cast(img_ptr, ctypes.POINTER(XImage)).contents
    bpl = img.bytes_per_line
    bpp = img.bits_per_pixel // 8
    raw = ctypes.string_at(img.data, bpl * h)
    rows = bytearray()
    for y in range(h):
        rows.append(0)
        off = y * bpl
        if bpp == 4:
            # BGRA/BGRX -> RGB
            row = raw[off:off + w * 4]
            rgb = bytearray(w * 3)
            rgb[0::3] = row[2::4]
            rgb[1::3] = row[1::4]
            rgb[2::3] = row[0::4]
            rows.extend(rgb)
        else:
            row = raw[off:off + w * 3]
            rgb = bytearray(w * 3)
            rgb[0::3] = row[2::3]
            rgb[1::3] = row[1::3]
            rgb[2::3] = row[0::3]
            rows.extend(rgb)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(rows), 3)) + chunk(b"IEND", b"")
    with open(out_path, "wb") as f:
        f.write(png)
finally:
    x11.XCloseDisplay(dpy)
`;

// Pure Python3 + ctypes libX11/libXtst helper (zero xdotool dependency!) scoped strictly to DISPLAY=:N.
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

try:
    req = json.loads(sys.argv[1])
    op = req.get("op")
    if op == "click":
        sx, sy = int(req.get("fromX", req["x"])), int(req.get("fromY", req["y"]))
        tx, ty = int(req["x"]), int(req["y"])
        steps = max(4, min(12, int(req.get("steps", 8))))
        for i in range(1, steps + 1):
            t = i / steps
            e = 2 * t * t if t < 0.5 else 1 - ((-2 * t + 2) ** 2) / 2
            xtst.XTestFakeMotionEvent(dpy, -1, int(sx + (tx - sx) * e), int(sy + (ty - sy) * e), 0)
            x11.XFlush(dpy)
            time.sleep(0.012)
        btn = {"left": 1, "middle": 2, "right": 3}.get(req.get("button", "left"), 1)
        clicks = 2 if req.get("double") else 1
        for i in range(clicks):
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            x11.XFlush(dpy)
            time.sleep(0.025)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XFlush(dpy)
            if i + 1 < clicks:
                time.sleep(0.045)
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
            time.sleep(0.01)
            press_code(kc, False)
            if need_shift:
                press_code(shift_kc, False)
            time.sleep(0.008)
    elif op == "key":
        parts = [p.strip() for p in str(req.get("key", "")).split("+") if p.strip()]
        mods = [sym_to_kc(KEY_MAP.get(p.lower(), p)) for p in parts[:-1]]
        main = parts[-1] if parts else ""
        mk = sym_to_kc(KEY_MAP.get(main.lower(), CHAR_SYMS.get(main, main)))
        for m in mods:
            press_code(m, True)
        if mk:
            press_code(mk, True)
            time.sleep(0.025)
            press_code(mk, False)
        for m in reversed(mods):
            press_code(m, False)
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
      ? [disp, '-screen', `${w}x${h}`, '-resizeable', '-ac', '-br', '-title', 'Nova Desktop · Watch or click anytime']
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

    // Wait for /tmp/.X11-unix/X<n> socket to appear.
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

    // Start a tiny window manager if installed so GUI apps get clean geometry/focus inside Nova Desktop.
    const wmBin = which('openbox') || which('fluxbox') || which('matchbox-window-manager');
    if (wmBin) {
      wmProc = spawn(wmBin, [], {
        stdio: 'ignore',
        env: { ...process.env, DISPLAY: disp },
      });
      wmProc.on('exit', () => { wmProc = null; });
    }
    await sleep(180);
    onEvent({ type: 'desktop_open', display: disp, kind: srv.kind, width: w, height: h });
    return { display: disp, kind: srv.kind, width: w, height: h };
  }

  async function screenshot() {
    await ensureOpen();
    const tmp = path.join(os.tmpdir(), `nova-vdesk-${process.pid}-${Date.now()}.png`);
    const env = { ...process.env, DISPLAY: display };
    try {
      let ok = false;
      const scrot = which('scrot');
      if (scrot) {
        const r = spawnSync(scrot, ['-o', tmp], { env, timeout: 6000 });
        if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) ok = true;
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
      if (!ok) {
        const py = which('python3');
        if (py) {
          const r = spawnSync(py, ['-c', X11_CAPTURE_PY, tmp, String(dims.width), String(dims.height)], { env, timeout: 8000 });
          if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 200) ok = true;
        }
      }
      if (!ok) throw new Error('Could not capture Nova Virtual Desktop (install scrot, ffmpeg, imagemagick, or python3 with libX11).');
      const data = fs.readFileSync(tmp).toString('base64');
      return {
        display,
        kind: serverKind,
        width: dims.width,
        height: dims.height,
        image: { data, mediaType: 'image/png' },
        summary: `Nova Virtual Desktop (${serverKind}, ${display}, ${dims.width}x${dims.height}) — isolated from the user's real cursor.`,
      };
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  function runX11Input(payload) {
    const env = { ...process.env, DISPLAY: display };
    const py = which('python3');
    if (py) {
      const r = spawnSync(py, ['-c', X11_INPUT_PY, JSON.stringify(payload)], { encoding: 'utf8', env, timeout: 8000 });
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

  async function launchApp(command, { cwd, waitMs = 1500 } = {}) {
    await ensureOpen();
    const cmd = String(command ?? '').trim();
    if (!cmd) throw new Error('Provide a command to run inside Nova Virtual Desktop.');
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
    await sleep(Math.max(300, Math.min(6000, Number(waitMs) || 1500)));
    const snap = await screenshot();
    const exited = child.exitCode !== null;
    const notes = [
      snap.summary,
      `Launched inside ${display}: ${cmd}${exited ? ` (exited with code ${child.exitCode})` : ` (running, pid ${child.pid})`}`,
      ...(err.trim() ? [`stderr:\n${err.trim().slice(-600)}`] : []),
      ...(out.trim() ? [`stdout:\n${out.trim().slice(-400)}`] : []),
    ];
    return { ...snap, pid: child.pid, exited, exitCode: child.exitCode, stdout: out, stderr: err, summary: notes.join('\n') };
  }

  async function click({ x, y, button = 'left', double = false } = {}) {
    await ensureOpen();
    const tx = Math.max(0, Math.min(dims.width - 1, Math.round(Number(x))));
    const ty = Math.max(0, Math.min(dims.height - 1, Math.round(Number(y))));
    runX11Input({ op: 'click', fromX: cursor.x, fromY: cursor.y, x: tx, y: ty, button, double });
    cursor = { x: tx, y: ty };
    await sleep(220);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nClicked (${tx}, ${ty}) [${button}${double ? ' double' : ''}].` };
  }

  async function type({ text, key, pressEnter = false } = {}) {
    await ensureOpen();
    if (text) runX11Input({ op: 'type', text: String(text) });
    if (key) runX11Input({ op: 'key', key: String(key) });
    if (pressEnter) runX11Input({ op: 'key', key: 'Return' });
    await sleep(200);
    const snap = await screenshot();
    return { ...snap, summary: `${snap.summary}\nSent ${text ? `text (${String(text).length} chars)` : ''}${key ? ` key "${key}"` : ''}${pressEnter ? ' + Enter' : ''}.` };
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
    run: launchApp,
    screenshot,
    click,
    type,
    close,
  };
}
