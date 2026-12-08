#!/usr/bin/env node
// Hands helper for Nova on Linux, the twin of hands/main.swift and hands-win:
// lets Nova list windows, inspect live AT-SPI2 accessibility trees, capture windows/screens,
// find visible/OCR text, and act in apps while streaming "@"-prefixed progress events on stderr
// so Nova's cursor-hand animation glides visibly to every target on screen.
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(0);
}

function fail(msg, extra = {}) {
  out({ ok: false, error: String(msg || 'hands error'), ...extra });
}

export function progress(obj) {
  try { process.stderr.write(`@${JSON.stringify(obj)}\n`); } catch {}
}

export function textFold(s) {
  return String(s ?? '').normalize('NFKC').replace(/\u2026/g, '...').replace(/\ufffc/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const RISKY_RE = /\b(delete|remove|erase|trash|uninstall|pay|purchase|buy\s+now|checkout|place\s+order|send|submit|post|publish|reply|sign\s*out|log\s*out|disconnect|terminate|format|wipe)\b/i;
export function isRiskyLabel(label) {
  return RISKY_RE.test(String(label ?? ''));
}

const KEY_ALIASES = {
  return: 'Return', enter: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape',
  space: 'space', backspace: 'BackSpace', delete: 'Delete',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
  plus: 'plus', minus: 'minus', slash: 'slash', period: 'period', comma: 'comma',
};

export function parseKeyCombo(combo) {
  const raw = String(combo ?? '').trim();
  if (!raw) return null;
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const mods = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === 'cmd' || m === 'command' || m === 'ctrl' || m === 'control') mods.push('ctrl');
    else if (m === 'alt' || m === 'option' || m === 'opt') mods.push('alt');
    else if (m === 'shift') mods.push('shift');
    else if (m === 'super' || m === 'win' || m === 'meta') mods.push('super');
    else return null;
  }
  const last = parts[parts.length - 1];
  const low = last.toLowerCase();
  const key = KEY_ALIASES[low] || (/^f([1-9]|1[0-2])$/i.test(low) ? low.toUpperCase() : last.length === 1 ? last : null);
  if (!key) return null;
  return { mods: [...new Set(mods)], key };
}

export function appMatches(winApp, winExe, query) {
  const q = textFold(query).replace(/\.app$/i, '');
  if (!q) return false;
  const a = textFold(winApp), e = textFold(winExe);
  if (q === 'browser') {
    return /\b(chrome|chromium|brave|firefox|zen|vivaldi|edge|opera|epiphany|librewolf|floorp|thorium)\b/.test(`${a} ${e}`);
  }
  if (q === 'terminal') {
    return /\b(terminal|kitty|alacritty|wezterm|ghostty|konsole|tilix|ptyxis|foot|xterm)\b/.test(`${a} ${e}`);
  }
  return a === q || e === q || a.includes(q) || e.includes(q);
}

// Single embedded Python helper that safely checks DBus org.a11y.Bus BEFORE calling Atspi.init()
// (avoiding libatspi SIGTRAP when no bus is running), enables toolkit accessibility on the fly when a session bus
// exists, enumerates X11/Wayland/AT-SPI windows, reads controls, captures screenshots, and synthesizes input.
const PY_HELPER = String.raw`
import glob, json, os, re, shutil, socket, subprocess, sys, tempfile, time

def fold(s):
    return re.sub(r"\s+", " ", str(s or "").replace("\u2026", "...").replace("\ufffc", "")).strip().lower()

NOVA_NAMES = {"nova", "nova-voice", "nova-node"}

def is_nova(app, title, exe=""):
    a, t, e = fold(app), fold(title), fold(exe)
    if a in NOVA_NAMES or e in NOVA_NAMES:
        return True
    if a == "nova" and t in ("nova", ""):
        return True
    return False

def ensure_a11y_bus():
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        return False
    try:
        import dbus
        bus = dbus.SessionBus()
        obj = bus.get_object("org.a11y.Bus", "/org/a11y/bus")
        addr = str(obj.GetAddress(dbus_interface="org.a11y.Bus") or "")
        if not addr:
            return False
        try:
            props = dbus.Interface(obj, "org.freedesktop.DBus.Properties")
            if not bool(props.Get("org.a11y.Status", "IsEnabled")):
                props.Set("org.a11y.Status", "IsEnabled", dbus.Boolean(True))
            if not bool(props.Get("org.a11y.Status", "ScreenReaderEnabled")):
                props.Set("org.a11y.Status", "ScreenReaderEnabled", dbus.Boolean(True))
        except Exception:
            pass
        os.environ.setdefault("AT_SPI_BUS_ADDRESS", addr)
        return True
    except Exception:
        return False

_ATSPI = None
def get_atspi():
    global _ATSPI
    if _ATSPI is not None:
        return _ATSPI or None
    if not ensure_a11y_bus():
        _ATSPI = False
        return None
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        Atspi.init()
        _ATSPI = Atspi
        return Atspi
    except Exception:
        _ATSPI = False
        return None

def proc_exe(pid):
    if not pid or pid <= 0:
        return ""
    try:
        return os.path.basename(os.readlink(f"/proc/{int(pid)}/exe"))
    except Exception:
        try:
            raw = open(f"/proc/{int(pid)}/comm", "rb").read().decode("utf-8", "ignore").strip()
            return raw
        except Exception:
            return ""

def x11_windows():
    if not os.environ.get("DISPLAY"):
        return [], None
    try:
        from Xlib import X, display as xdisplay
        d = xdisplay.Display()
        root = d.screen().root
        NET_STACK = d.intern_atom("_NET_CLIENT_LIST_STACKING")
        NET_LIST = d.intern_atom("_NET_CLIENT_LIST")
        NET_ACTIVE = d.intern_atom("_NET_ACTIVE_WINDOW")
        NET_NAME = d.intern_atom("_NET_WM_NAME")
        NET_PID = d.intern_atom("_NET_WM_PID")
        NET_STATE = d.intern_atom("_NET_WM_STATE")
        STATE_HIDDEN = d.intern_atom("_NET_WM_STATE_HIDDEN")
        WM_CLASS = d.intern_atom("WM_CLASS")
        UTF8 = d.intern_atom("UTF8_STRING")

        def prop(w, atom, typ=X.AnyPropertyType):
            try:
                p = w.get_full_property(atom, typ)
                return p.value if p else None
            except Exception:
                return None

        active_prop = prop(root, NET_ACTIVE)
        active_id = int(active_prop[0]) if active_prop is not None and len(active_prop) else None
        ids = prop(root, NET_STACK)
        if ids is None:
            ids = prop(root, NET_LIST)
        if ids is None:
            return [], None
        wins = []
        for xid in reversed(list(ids)):
            xid = int(xid)
            if not xid:
                continue
            w = d.create_resource_object("window", xid)
            try:
                attrs = w.get_attributes()
                if attrs.map_state != X.IsViewable or attrs.override_redirect:
                    continue
                st = prop(w, NET_STATE)
                if st is not None and STATE_HIDDEN in list(st):
                    continue
                geom = w.get_geometry()
                if geom.width < 40 or geom.height < 30:
                    continue
                tr = root.translate_coords(w, 0, 0)
                bx, by = int(tr.x), int(tr.y)
                bw, bh = int(geom.width), int(geom.height)
            except Exception:
                continue
            raw_name = prop(w, NET_NAME, UTF8) or prop(w, X.XA_WM_NAME)
            if isinstance(raw_name, bytes):
                title = raw_name.decode("utf-8", "ignore")
            else:
                title = str(raw_name or "")
            raw_cls = prop(w, WM_CLASS)
            app = ""
            if isinstance(raw_cls, bytes):
                parts = [p.decode("utf-8", "ignore") for p in raw_cls.split(b"\0") if p]
                app = parts[-1] if parts else ""
            elif isinstance(raw_cls, str):
                parts = [p for p in raw_cls.split("\0") if p]
                app = parts[-1] if parts else ""
            pid_v = prop(w, NET_PID)
            pid = int(pid_v[0]) if pid_v is not None and len(pid_v) else 0
            exe = proc_exe(pid) or app.lower()
            if not app:
                app = exe or "Window"
            if is_nova(app, title, exe):
                continue
            wins.append({
                "id": xid,
                "app": app,
                "exe": exe,
                "pid": pid,
                "title": title,
                "bounds": [bx, by, bw, bh],
                "frontApp": (xid == active_id),
                "source": "x11",
            })
        d.close()
        front_pid = next((w["pid"] for w in wins if w.get("frontApp") and w["pid"]), None)
        return wins, front_pid
    except Exception:
        return [], None

def compositor_windows():
    if shutil.which("hyprctl") and os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"):
        try:
            r = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=1.2)
            active = subprocess.run(["hyprctl", "activewindow", "-j"], capture_output=True, text=True, timeout=1.0)
            act_addr = (json.loads(active.stdout or "{}") or {}).get("address")
            out = []
            for c in json.loads(r.stdout or "[]"):
                if c.get("hidden") or not c.get("mapped", True):
                    continue
                at = c.get("at") or [0, 0]
                sz = c.get("size") or [0, 0]
                if sz[0] < 40 or sz[1] < 30:
                    continue
                app = c.get("class") or c.get("initialClass") or "App"
                title = c.get("title") or ""
                pid = int(c.get("pid") or 0)
                exe = proc_exe(pid) or app.lower()
                if is_nova(app, title, exe):
                    continue
                wid = int(str(c.get("address", "0")).replace("0x", "") or "0", 16) & 0x7FFFFFFF
                out.append({
                    "id": wid or (pid * 100 + len(out) + 1),
                    "app": app,
                    "exe": exe,
                    "pid": pid,
                    "title": title,
                    "bounds": [int(at[0]), int(at[1]), int(sz[0]), int(sz[1])],
                    "frontApp": bool(act_addr and c.get("address") == act_addr),
                    "source": "hyprland",
                })
            out.sort(key=lambda w: (not w["frontApp"], w.get("focusHistoryID", 99)))
            return out
        except Exception:
            pass
    if shutil.which("swaymsg") and os.environ.get("SWAYSOCK"):
        try:
            r = subprocess.run(["swaymsg", "-t", "get_tree"], capture_output=True, text=True, timeout=1.2)
            tree = json.loads(r.stdout or "{}")
            out = []
            def walk(node):
                if node.get("type") in ("con", "floating_con") and (node.get("pid") or node.get("app_id") or node.get("window_properties")):
                    rect = node.get("rect") or {}
                    bw, bh = int(rect.get("width") or 0), int(rect.get("height") or 0)
                    if bw >= 40 and bh >= 30 and node.get("visible", True):
                        props = node.get("window_properties") or {}
                        app = node.get("app_id") or props.get("class") or "App"
                        title = node.get("name") or ""
                        pid = int(node.get("pid") or 0)
                        exe = proc_exe(pid) or app.lower()
                        if not is_nova(app, title, exe):
                            out.append({
                                "id": int(node.get("id") or (len(out) + 1)),
                                "app": app,
                                "exe": exe,
                                "pid": pid,
                                "title": title,
                                "bounds": [int(rect.get("x") or 0), int(rect.get("y") or 0), bw, bh],
                                "frontApp": bool(node.get("focused")),
                                "source": "sway",
                            })
                for k in ("floating_nodes", "nodes"):
                    for ch in node.get(k) or []:
                        walk(ch)
            walk(tree)
            out.sort(key=lambda w: not w["frontApp"])
            return out
        except Exception:
            pass
    return []

def atspi_state_names(node, Atspi):
    out = set()
    try:
        ss = node.get_state_set()
        if not ss:
            return out
        for st in ss.get_states():
            n = getattr(st, "value_nick", "") or str(st)
            out.add(n.lower().replace("state_", "").replace("atspi_state_", ""))
    except Exception:
        pass
    return out

def atspi_bounds(node, Atspi):
    try:
        comp = node.get_component_iface()
        if not comp:
            return None
        r = comp.get_extents(Atspi.CoordType.SCREEN)
        w, h = int(r.width), int(r.height)
        if w <= 0 or h <= 0 or abs(r.x) > 50000 or abs(r.y) > 50000:
            return None
        return [int(r.x), int(r.y), w, h]
    except Exception:
        return None

def atspi_windows():
    Atspi = get_atspi()
    if not Atspi:
        return []
    out = []
    try:
        desk = Atspi.get_desktop(0)
        if not desk:
            return []
        n_apps = desk.get_child_count()
        for i in range(n_apps):
            try:
                app_node = desk.get_child_at_index(i)
                if not app_node:
                    continue
                app_name = (app_node.get_name() or "").strip()
                pid = 0
                try:
                    pid = int(app_node.get_process_id() or 0)
                except Exception:
                    pid = 0
                exe = proc_exe(pid) or app_name.lower()
                if app_name.lower() in ("gnome-shell", "mutter", "plasmashell", "kwin_wayland", "xdg-desktop-portal-gnome"):
                    continue
                wcount = app_node.get_child_count()
                for j in range(wcount):
                    win = app_node.get_child_at_index(j)
                    if not win:
                        continue
                    states = atspi_state_names(win, Atspi)
                    if "showing" not in states and "visible" not in states and "active" not in states:
                        continue
                    title = (win.get_name() or "").strip()
                    label_app = app_name or exe or "App"
                    if is_nova(label_app, title, exe):
                        continue
                    b = atspi_bounds(win, Atspi) or [0, 0, 1280, 800]
                    if b[2] < 40 or b[3] < 30:
                        continue
                    wid = ((pid & 0xFFFF) << 8) | ((i & 0xF) << 4) | (j & 0xF)
                    if wid <= 0:
                        wid = 10000 + i * 32 + j
                    out.append({
                        "id": wid,
                        "app": label_app,
                        "exe": exe,
                        "pid": pid,
                        "title": title,
                        "bounds": b,
                        "frontApp": ("active" in states or "focused" in states),
                        "source": "atspi",
                        "_atspi_idx": [i, j],
                    })
            except Exception:
                continue
    except Exception:
        pass
    out.sort(key=lambda w: not w["frontApp"])
    return out

def all_windows():
    comp = compositor_windows()
    atspi = atspi_windows()
    x11, _ = x11_windows()
    # Merge: AT-SPI knows native Wayland apps + active state; X11/compositor has exact stacking and XWayland geometry.
    merged = []
    seen = set()
    for src in (comp, atspi, x11):
        for w in src:
            key = (w.get("pid") or 0, fold(w.get("title")), fold(w.get("app")))
            if key in seen and w.get("pid"):
                # Enrich existing entry with _atspi_idx or better bounds if needed
                for m in merged:
                    if (m.get("pid") or 0) == w.get("pid") and (fold(m.get("title")) == fold(w.get("title")) or not m.get("title") or not w.get("title")):
                        if "_atspi_idx" in w and "_atspi_idx" not in m:
                            m["_atspi_idx"] = w["_atspi_idx"]
                        if m["bounds"] == [0, 0, 1280, 800] and w["bounds"] != [0, 0, 1280, 800]:
                            m["bounds"] = w["bounds"]
                        if w.get("frontApp"):
                            m["frontApp"] = True
                        break
                continue
            seen.add(key)
            merged.append(w)
    merged.sort(key=lambda w: not bool(w.get("frontApp")))
    if merged and not any(w.get("frontApp") for w in merged):
        merged[0]["frontApp"] = True
    return merged

def clean_win(w):
    if not w:
        return None
    o = {
        "id": int(w["id"]),
        "app": w.get("app") or "App",
        "exe": w.get("exe") or "",
        "pid": int(w.get("pid") or 0),
        "title": w.get("title") or "",
        "bounds": [int(v) for v in (w.get("bounds") or [0, 0, 1280, 800])],
    }
    if w.get("frontApp"):
        o["frontApp"] = True
    return o

def match_app(w, query):
    q = fold(query).removesuffix(".app")
    a, e, t = fold(w.get("app")), fold(w.get("exe")), fold(w.get("title"))
    if q == "browser":
        return any(b in f"{a} {e}" for b in ("chrome", "chromium", "brave", "firefox", "zen", "vivaldi", "edge", "opera", "epiphany", "librewolf", "floorp"))
    if q == "terminal":
        return any(b in f"{a} {e}" for b in ("terminal", "kitty", "alacritty", "wezterm", "ghostty", "konsole", "ptyxis", "foot", "xterm"))
    return q in a or q in e or (len(q) >= 3 and q in t)

def resolve_window(target, wins=None):
    wins = wins if wins is not None else all_windows()
    t = str(target or "front").strip()
    if t == "front":
        return wins[0] if wins else None
    if t.startswith("window:"):
        try:
            wid = int(t.split(":", 1)[1])
            for w in wins:
                if int(w["id"]) == wid:
                    return w
        except Exception:
            pass
        return None
    q = t.split(":", 1)[1] if t.startswith("app:") else t
    for w in wins:
        if match_app(w, q):
            return w
    return None

def find_atspi_win(w):
    Atspi = get_atspi()
    if not Atspi or not w:
        return None
    try:
        desk = Atspi.get_desktop(0)
        if not desk:
            return None
        idx = w.get("_atspi_idx")
        if idx:
            app_node = desk.get_child_at_index(idx[0])
            if app_node and idx[1] < app_node.get_child_count():
                cand = app_node.get_child_at_index(idx[1])
                if cand:
                    return cand
        # Match by PID or title/app name
        want_pid = int(w.get("pid") or 0)
        want_title = fold(w.get("title"))
        want_app = fold(w.get("app"))
        best = None
        for i in range(desk.get_child_count()):
            app_node = desk.get_child_at_index(i)
            if not app_node:
                continue
            apid = 0
            try:
                apid = int(app_node.get_process_id() or 0)
            except Exception:
                pass
            aname = fold(app_node.get_name())
            if want_pid and apid and apid != want_pid and want_app not in aname and aname not in want_app:
                continue
            for j in range(app_node.get_child_count()):
                win = app_node.get_child_at_index(j)
                if not win:
                    continue
                wtitle = fold(win.get_name())
                if want_title and wtitle == want_title:
                    return win
                if best is None and ( (want_pid and apid == want_pid) or (want_app and (want_app in aname or aname in want_app)) ):
                    best = win
        return best
    except Exception:
        return None

CONTROL_ROLES = {
    "push button": "button", "push-button": "button", "button": "button",
    "toggle button": "button", "toggle-button": "button",
    "link": "link", "visited link": "link",
    "text": "textbox", "entry": "textbox", "password text": "textbox", "password-text": "textbox",
    "search box": "searchbox", "search-box": "searchbox", "document text": "textbox", "autocomplete": "textbox",
    "combo box": "combobox", "combo-box": "combobox",
    "menu item": "menuitem", "menu-item": "menuitem", "check menu item": "menuitem", "radio menu item": "menuitem",
    "check box": "checkbox", "check-box": "checkbox", "radio button": "radio", "radio-button": "radio",
    "page tab": "tab", "page-tab": "tab", "tab": "tab",
    "slider": "slider", "spin button": "spinbutton", "spin-button": "spinbutton",
    "list item": "listitem", "list-item": "listitem", "tree item": "treeitem", "tree-item": "treeitem",
    "switch": "switch", "menu": "menu",
}

TEXT_ROLES = {"label", "static", "heading", "paragraph", "section", "document web", "document frame", "table cell", "list item", "list-item", "status bar"}
CONTAINER_ROLES = {"application", "frame", "dialog", "document web", "document frame", "scroll pane", "filler", "panel", "grouping", "page tab list", "layered pane", "viewport", "window"}

def node_text(node):
    try:
        ti = node.get_text_iface()
        if ti:
            cnt = ti.get_character_count()
            if cnt > 0:
                return (ti.get_text(0, min(cnt, 2000)) or "").replace("\ufffc", "").strip()
    except Exception:
        pass
    return ""

def child_label(node, max_children=6):
    parts = []
    try:
        cnt = min(node.get_child_count(), max_children)
        for i in range(cnt):
            ch = node.get_child_at_index(i)
            if not ch:
                continue
            t = (ch.get_name() or "").replace("\ufffc", "").strip() or node_text(ch)
            if t:
                parts.append(t)
    except Exception:
        pass
    return " ".join(parts).strip()[:160]

def node_has_click_action(node):
    try:
        act = node.get_action_iface()
        if act and act.get_n_actions() > 0:
            for i in range(min(act.get_n_actions(), 4)):
                an = fold(act.get_action_name(i))
                if an in ("click", "press", "activate", "jump", "open", "toggle"):
                    return True
    except Exception:
        pass
    return False

def walk_ui(w, max_controls=260, max_depth=64, time_budget=1.4, extra_roots=None):
    Atspi = get_atspi()
    root = find_atspi_win(w)
    if not Atspi or not root:
        return [], [], [], {}
    wx, wy, ww, wh = w.get("bounds") or [0, 0, 1920, 1080]
    controls = []
    nodes_by_id = {}
    on_texts = []
    off_texts = []
    visited = [0]
    deadline = time.monotonic() + time_budget

    def visit(node, depth):
        if not node or depth > max_depth or visited[0] > 6000:
            return
        if (visited[0] & 63) == 0 and time.monotonic() > deadline:
            return
        visited[0] += 1
        try:
            role_raw = (node.get_role_name() or "").strip().lower()
            name = (node.get_name() or "").replace("\ufffc", "").strip()
            states = atspi_state_names(node, Atspi)
        except Exception:
            return
        if "defunct" in states:
            return
        # Prune invisible/background subtrees (e.g. inactive browser tabs, hidden menus) for 5-10x faster walks.
        showing = "showing" in states
        visible = "visible" in states
        if depth > 2 and not showing and not visible and role_raw not in ("document web", "document frame", "scroll pane"):
            return
        b = atspi_bounds(node, Atspi)
        offscreen = True
        if b:
            cx, cy = b[0] + b[2] / 2.0, b[1] + b[3] / 2.0
            in_view = (wx - 8 <= cx <= wx + ww + 8 and wy - 8 <= cy <= wy + wh + 8)
            offscreen = not (in_view and (showing or visible))
        mapped_role = CONTROL_ROLES.get(role_raw)
        if not mapped_role and role_raw in ("section", "heading", "image", "panel", "table cell", "label") and showing and b and b[2] >= 8 and b[3] >= 8 and node_has_click_action(node):
            mapped_role = "button"
        txt = ""
        if mapped_role or role_raw in TEXT_ROLES or name:
            txt = node_text(node)
        if mapped_role and len(controls) < max_controls and b and b[2] >= 4 and b[3] >= 4:
            label = name or txt[:120] or child_label(node)
            val = ""
            if mapped_role in ("textbox", "searchbox", "combobox", "spinbutton"):
                val = txt if txt and txt != label else ""
            elif "checked" in states:
                val = "checked"
            cid = len(controls) + 1
            item = {
                "id": cid,
                "role": mapped_role,
                "label": label[:160],
                "bounds": b,
                "offscreen": bool(offscreen),
            }
            if val:
                item["value"] = val[:200]
            if "focused" in states:
                item["focused"] = True
            controls.append(item)
            nodes_by_id[cid] = node
        else:
            words = txt or name
            if words and len(words) > 1:
                bucket = off_texts if offscreen else on_texts
                if len(bucket) < 180 and (not bucket or bucket[-1] != words):
                    bucket.append(words[:300])
        try:
            cnt = min(node.get_child_count(), 200)
        except Exception:
            cnt = 0
        for i in range(cnt):
            if time.monotonic() > deadline:
                break
            try:
                ch = node.get_child_at_index(i)
                if ch:
                    visit(ch, depth + 1)
            except Exception:
                continue

    visit(root, 0)
    if extra_roots:
        for er in extra_roots:
            if er and er != root:
                visit(er, 0)
    return controls, on_texts, off_texts, nodes_by_id

def popup_roots_for(w):
    Atspi = get_atspi()
    root = find_atspi_win(w)
    if not Atspi or not root:
        return []
    out = []
    try:
        app = root.get_application()
        if app:
            for i in range(min(app.get_child_count(), 16)):
                ch = app.get_child_at_index(i)
                if ch and ch != root:
                    st = atspi_state_names(ch, Atspi)
                    if "showing" in st or "visible" in st:
                        out.append(ch)
    except Exception:
        pass
    return out

def browser_url_from_controls(controls):
    for c in controls:
        if c.get("role") in ("textbox", "searchbox") and any(k in fold(c.get("label")) for k in ("address", "url", "search or enter", "location")):
            v = (c.get("value") or "").strip()
            if v:
                return v if "://" in v else f"https://{v}"
    return None

_SCALE_CACHE = [None]
def display_scale():
    if _SCALE_CACHE[0] is not None:
        return _SCALE_CACHE[0]
    for env_k in ("NOVA_SCALE", "GDK_SCALE"):
        raw = os.environ.get(env_k)
        if raw:
            try:
                v = float(raw)
                if 0.5 <= v <= 4.0:
                    _SCALE_CACHE[0] = v
                    return v
            except Exception:
                pass
    try:
        import gi
        gi.require_version("Gdk", "3.0")
        from gi.repository import Gdk
        disp = Gdk.Display.get_default()
        if disp and disp.get_n_monitors() > 0:
            mon = disp.get_primary_monitor() or disp.get_monitor(0)
            s = float(mon.get_scale_factor() or 1)
            if 0.5 <= s <= 4.0:
                _SCALE_CACHE[0] = s
                return s
    except Exception:
        pass
    _SCALE_CACHE[0] = 1.0
    return 1.0

def to_phys(x, y):
    s = display_scale()
    return int(round(float(x) * s)), int(round(float(y) * s))

def screen_geometry():
    # Return global logical screen points (matching Tauri/Gdk/overlay coordinate space).
    try:
        import gi
        gi.require_version("Gdk", "3.0")
        from gi.repository import Gdk
        disp = Gdk.Display.get_default()
        if disp:
            mons = [disp.get_monitor(i).get_geometry() for i in range(disp.get_n_monitors())]
            if mons:
                x0 = min(m.x for m in mons)
                y0 = min(m.y for m in mons)
                x1 = max(m.x + m.width for m in mons)
                y1 = max(m.y + m.height for m in mons)
                return [int(x0), int(y0), int(x1 - x0), int(y1 - y0)]
    except Exception:
        pass
    if os.environ.get("DISPLAY"):
        try:
            from Xlib import display as xdisplay
            d = xdisplay.Display()
            s = d.screen()
            sc = display_scale()
            w, h = int(round(s.width_in_pixels / sc)), int(round(s.height_in_pixels / sc))
            d.close()
            if w > 0 and h > 0:
                return [0, 0, w, h]
        except Exception:
            pass
    return [0, 0, 1920, 1080]

def capture_raw_screen(tmp_png):
    # 0. Reuse live ScreenCast frame if active (exact path from NOVA_LIVE_FRAME or newest nova-live-frame*.jpg).
    rt_dir = os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()
    cands = []
    if os.environ.get("NOVA_LIVE_FRAME"):
        cands.append(os.environ["NOVA_LIVE_FRAME"])
    cands.extend(sorted(glob.glob(os.path.join(rt_dir, "nova-live-frame*.jpg")), key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0, reverse=True))
    for live_jpg in cands:
        try:
            st = os.stat(live_jpg)
            if st.st_size > 0 and (time.time() - st.st_mtime) < 6.0:
                shutil.copyfile(live_jpg, tmp_png)
                return True
        except Exception:
            pass
    is_wayland = bool(os.environ.get("WAYLAND_DISPLAY"))
    # 1. Silent Wayland compositor CLI tools (grim on wlroots/Hyprland/Sway, spectacle -b -n on KDE).
    if is_wayland:
        for cmd in (
            (["grim", tmp_png] if shutil.which("grim") else None),
            (["spectacle", "-b", "-n", "-o", tmp_png] if shutil.which("spectacle") else None),
        ):
            if not cmd:
                continue
            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, timeout=2.5)
                if os.path.isfile(tmp_png) and os.path.getsize(tmp_png) > 0:
                    return True
            except Exception:
                pass
        # Never fall through to XWayland root capture on Wayland: it returns black frames for native Wayland apps.
        return False
    # 2. X11 silent screenshot tools + GdkPixbuf root window.
    if os.environ.get("DISPLAY"):
        for cmd in (
            (["scrot", "-o", tmp_png] if shutil.which("scrot") else None),
            (["import", "-window", "root", tmp_png] if shutil.which("import") else None),
        ):
            if not cmd:
                continue
            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, timeout=2.5)
                if os.path.isfile(tmp_png) and os.path.getsize(tmp_png) > 0:
                    return True
            except Exception:
                pass
        try:
            import gi
            gi.require_version("Gdk", "3.0")
            from gi.repository import Gdk
            root = Gdk.get_default_root_window()
            if root:
                pb = Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height())
                if pb:
                    pb.savev(tmp_png, "png", [], [])
                    return os.path.isfile(tmp_png) and os.path.getsize(tmp_png) > 0
        except Exception:
            pass
    return False

def save_cropped_resized(src_path, out_file, crop_bounds, max_dim=1568, quality=85):
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    pb = GdkPixbuf.Pixbuf.new_from_file(src_path)
    W, H = pb.get_width(), pb.get_height()
    if crop_bounds:
        desk = screen_geometry()
        sx = float(W) / float(max(1, desk[2]))
        sy = float(H) / float(max(1, desk[3]))
        cx, cy, cw, ch = crop_bounds
        x0 = max(0, min(W - 1, int(round((cx - desk[0]) * sx))))
        y0 = max(0, min(H - 1, int(round((cy - desk[1]) * sy))))
        w0 = max(1, min(W - x0, int(round(cw * sx))))
        h0 = max(1, min(H - y0, int(round(ch * sy))))
        if w0 > 10 and h0 > 10 and (x0 > 0 or y0 > 0 or w0 < W or h0 < H):
            pb = pb.new_subpixbuf(x0, y0, w0, h0)
    w, h = pb.get_width(), pb.get_height()
    long_side = max(w, h)
    if max_dim and long_side > max_dim:
        scale = float(max_dim) / float(long_side)
        nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
        pb = pb.scale_simple(nw, nh, GdkPixbuf.InterpType.BILINEAR)
    fmt = "png" if out_file.lower().endswith(".png") else "jpeg"
    keys = ["quality"] if fmt == "jpeg" else []
    vals = [str(quality)] if fmt == "jpeg" else []
    pb.savev(out_file, fmt, keys, vals)
    return [int(pb.get_width()), int(pb.get_height())]

# ---------- Input Synthesis (Multi-Backend: AT-SPI + XTest + ydotool + xdotool + wtype) ----------

def focus_window(w):
    if not w:
        return
    # 1. Hyprland / Sway native focus
    if w.get("source") == "hyprland" and shutil.which("hyprctl") and w.get("pid"):
        subprocess.run(["hyprctl", "dispatch", "focuswindow", f"pid:{w['pid']}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif w.get("source") == "sway" and shutil.which("swaymsg") and w.get("id"):
        subprocess.run(["swaymsg", f"[con_id={w['id']}] focus"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # 2. X11 _NET_ACTIVE_WINDOW
    if os.environ.get("DISPLAY") and w.get("source") == "x11":
        try:
            from Xlib import X, display as xdisplay, protocol
            d = xdisplay.Display()
            root = d.screen().root
            atom = d.intern_atom("_NET_ACTIVE_WINDOW")
            win = d.create_resource_object("window", int(w["id"]))
            ev = protocol.event.ClientMessage(window=win, client_type=atom, data=(32, [2, 0, 0, 0, 0]))
            root.send_event(ev, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
            d.flush()
            d.close()
        except Exception:
            pass
    # 3. AT-SPI component focus
    aw = find_atspi_win(w)
    if aw:
        try:
            comp = aw.get_component_iface()
            if comp:
                comp.grab_focus()
        except Exception:
            pass
    time.sleep(0.03)

def portal_input(payload):
    sock_path = os.environ.get("NOVA_PORTAL_SOCK")
    if not sock_path or not os.path.exists(sock_path):
        return False
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(4.0)
        s.connect(sock_path)
        s.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        data = s.recv(4096).decode("utf-8", "ignore").strip()
        s.close()
        if not data:
            return False
        res = json.loads(data.splitlines()[0])
        return bool(res.get("ok"))
    except Exception:
        return False

def ydotool_ready():
    if not shutil.which("ydotool"):
        return False
    for sock in (os.environ.get("YDOTOOL_SOCKET"), f"/run/user/{os.getuid()}/.ydotool_socket", "/tmp/.ydotool_socket"):
        if sock and os.path.exists(sock) and os.access(sock, os.W_OK):
            return True
    return False

def physical_move(x, y):
    fx, fy = float(x), float(y)
    if os.environ.get("WAYLAND_DISPLAY") and portal_input({"op": "move", "x": fx, "y": fy}):
        return True
    px, py = to_phys(fx, fy)
    if ydotool_ready():
        r = subprocess.run(["ydotool", "mousemove", "--absolute", "-x", str(px), "-y", str(py)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
        if r.returncode == 0:
            return True
    if os.environ.get("DISPLAY"):
        try:
            from Xlib import display as xdisplay
            from Xlib.ext import xtest
            from Xlib import X
            d = xdisplay.Display()
            xtest.fake_input(d, X.MotionNotify, x=px, y=py)
            d.sync()
            d.close()
            return True
        except Exception:
            pass
    Atspi = get_atspi()
    if Atspi and hasattr(Atspi, "generate_mouse_event"):
        try:
            Atspi.generate_mouse_event(px, py, "abs")
            return True
        except Exception:
            pass
    return False

def get_pointer_pos():
    if os.environ.get("DISPLAY"):
        try:
            from Xlib import display as xdisplay
            d = xdisplay.Display()
            qp = d.screen().root.query_pointer()
            d.close()
            return (int(qp.root_x), int(qp.root_y))
        except Exception:
            pass
    if shutil.which("xdotool") and os.environ.get("DISPLAY"):
        try:
            r = subprocess.run(["xdotool", "getmouselocation"], capture_output=True, text=True, timeout=0.6)
            m = re.search(r"x:(\d+)\s+y:(\d+)", r.stdout or "")
            if m:
                return (int(m.group(1)), int(m.group(2)))
        except Exception:
            pass
    return None

def restore_pointer_pos(saved):
    if not saved:
        return
    ox, oy = saved
    if os.environ.get("DISPLAY"):
        try:
            from Xlib import display as xdisplay, X
            from Xlib.ext import xtest
            d = xdisplay.Display()
            xtest.fake_input(d, X.MotionNotify, x=ox, y=oy)
            d.sync()
            d.close()
            return
        except Exception:
            pass
    if shutil.which("xdotool") and os.environ.get("DISPLAY"):
        try:
            subprocess.run(["xdotool", "mousemove", str(ox), str(oy)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=0.6)
        except Exception:
            pass

def physical_click(x, y, button=1, count=1):
    fx, fy = float(x), float(y)
    saved = get_pointer_pos()
    try:
        if os.environ.get("WAYLAND_DISPLAY") and portal_input({"op": "click", "x": fx, "y": fy, "button": int(button), "count": int(count)}):
            return True
        px, py = to_phys(fx, fy)
        physical_move(fx, fy)
        time.sleep(0.02)
        if ydotool_ready():
            btn_code = {1: "0xC0", 2: "0xC2", 3: "0xC1"}.get(button, "0xC0")
            ok = True
            for _ in range(count):
                r = subprocess.run(["ydotool", "click", btn_code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                if r.returncode != 0:
                    ok = False
                    break
                time.sleep(0.03)
            if ok:
                return True
        if shutil.which("xdotool") and os.environ.get("DISPLAY"):
            r = subprocess.run(["xdotool", "mousemove", str(px), str(py), "click", "--repeat", str(count), str(button)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.2)
            if r.returncode == 0:
                return True
        if os.environ.get("DISPLAY"):
            try:
                from Xlib import display as xdisplay, X
                from Xlib.ext import xtest
                d = xdisplay.Display()
                xtest.fake_input(d, X.MotionNotify, x=px, y=py)
                for _ in range(count):
                    xtest.fake_input(d, X.ButtonPress, button)
                    d.sync()
                    time.sleep(0.025)
                    xtest.fake_input(d, X.ButtonRelease, button)
                    d.sync()
                    time.sleep(0.025)
                d.close()
                return True
            except Exception:
                pass
        Atspi = get_atspi()
        if Atspi and hasattr(Atspi, "generate_mouse_event"):
            try:
                ev = {1: "b1d" if count == 2 else "b1c", 3: "b3c"}.get(button, "b1c")
                Atspi.generate_mouse_event(px, py, ev)
                return True
            except Exception:
                pass
        return False
    finally:
        restore_pointer_pos(saved)

def physical_scroll(x, y, direction, amount=4):
    fx, fy = float(x), float(y)
    clicks = max(1, min(40, int(amount or 4)))
    saved = get_pointer_pos()
    try:
        if os.environ.get("WAYLAND_DISPLAY") and portal_input({"op": "scroll", "x": fx, "y": fy, "direction": direction, "amount": clicks}):
            return True
        px, py = to_phys(fx, fy)
        physical_move(fx, fy)
        btn = {"up": 4, "down": 5, "left": 6, "right": 7}.get(direction, 5)
        if os.environ.get("DISPLAY"):
            try:
                from Xlib import display as xdisplay, X
                from Xlib.ext import xtest
                d = xdisplay.Display()
                xtest.fake_input(d, X.MotionNotify, x=px, y=py)
                for _ in range(clicks):
                    xtest.fake_input(d, X.ButtonPress, btn)
                    xtest.fake_input(d, X.ButtonRelease, btn)
                d.sync()
                d.close()
                return True
            except Exception:
                pass
        # Fallback: Page_Down / Page_Up key
        press_combo([], "Next" if direction == "down" else "Prior" if direction == "up" else "Right" if direction == "right" else "Left")
        return True
    finally:
        restore_pointer_pos(saved)

def set_clipboard_text(text):
    if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
        try:
            subprocess.run(["wl-copy"], input=text.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True, timeout=1.0, check=True)
            return True
        except Exception:
            pass
    if os.environ.get("DISPLAY") and shutil.which("xclip"):
        try:
            subprocess.run(["xclip", "-selection", "clipboard"], input=text.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True, timeout=1.0, check=True)
            return True
        except Exception:
            pass
    try:
        import gi
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gtk, Gdk
        Gtk.init_check()
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        cb.set_text(text, -1)
        cb.store()
        while Gtk.events_pending():
            Gtk.main_iteration_do(False)
        return True
    except Exception:
        return False

def press_combo(mods, key_name):
    if os.environ.get("WAYLAND_DISPLAY") and portal_input({"op": "key", "mods": list(mods), "key": str(key_name)}):
        return True
    if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wtype"):
        args = ["wtype"]
        for m in mods:
            args += ["-M", {"ctrl": "ctrl", "alt": "alt", "shift": "shift", "super": "logo"}.get(m, m)]
        args += ["-k", key_name]
        for m in reversed(mods):
            args += ["-m", {"ctrl": "ctrl", "alt": "alt", "shift": "shift", "super": "logo"}.get(m, m)]
        r = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.2)
        if r.returncode == 0:
            return True
    if shutil.which("xdotool") and os.environ.get("DISPLAY"):
        chord = "+".join([{"ctrl": "ctrl", "alt": "alt", "shift": "shift", "super": "super"}[m] for m in mods] + [key_name])
        r = subprocess.run(["xdotool", "key", "--clearmodifiers", chord], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.2)
        if r.returncode == 0:
            return True
    if os.environ.get("DISPLAY"):
        try:
            from Xlib import display as xdisplay, X, XK
            from Xlib.ext import xtest
            d = xdisplay.Display()
            mod_syms = {"ctrl": "Control_L", "alt": "Alt_L", "shift": "Shift_L", "super": "Super_L"}
            mod_codes = [d.keysym_to_keycode(XK.string_to_keysym(mod_syms[m])) for m in mods if XK.string_to_keysym(mod_syms[m])]
            ks = XK.string_to_keysym(key_name)
            if not ks and len(key_name) == 1:
                ks = ord(key_name)
            kc = d.keysym_to_keycode(ks) if ks else 0
            if kc:
                for mc in mod_codes:
                    xtest.fake_input(d, X.KeyPress, mc)
                if len(key_name) == 1 and key_name.isupper() and "shift" not in mods:
                    sc = d.keysym_to_keycode(XK.string_to_keysym("Shift_L"))
                    xtest.fake_input(d, X.KeyPress, sc)
                    xtest.fake_input(d, X.KeyPress, kc)
                    xtest.fake_input(d, X.KeyRelease, kc)
                    xtest.fake_input(d, X.KeyRelease, sc)
                else:
                    xtest.fake_input(d, X.KeyPress, kc)
                    xtest.fake_input(d, X.KeyRelease, kc)
                for mc in reversed(mod_codes):
                    xtest.fake_input(d, X.KeyRelease, mc)
                d.sync()
                d.close()
                time.sleep(0.04)
                return True
            d.close()
        except Exception:
            pass
    return False

def type_string(text):
    if not text:
        return True
    if os.environ.get("WAYLAND_DISPLAY"):
        if set_clipboard_text(text) and portal_input({"op": "key", "mods": ["ctrl"], "key": "v"}):
            time.sleep(0.04)
            return True
        if portal_input({"op": "type", "text": str(text)}):
            return True
    if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wtype"):
        r = subprocess.run(["wtype", "--", text], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2.0)
        if r.returncode == 0:
            return True
    if shutil.which("xdotool") and os.environ.get("DISPLAY"):
        r = subprocess.run(["xdotool", "type", "--delay", "12", "--clearmodifiers", "--", text], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3.0)
        if r.returncode == 0:
            return True
    # Clipboard paste fallback handles any Unicode / layout cleanly
    if set_clipboard_text(text) and press_combo(["ctrl"], "v"):
        time.sleep(0.06)
        return True
    # Character-by-character XTest fallback
    for ch in text:
        if ch == "\n":
            press_combo([], "Return")
        elif ch == "\t":
            press_combo([], "Tab")
        elif ch == " ":
            press_combo([], "space")
        else:
            press_combo([], ch)
    return True

def atspi_do_click(node):
    if not node:
        return False
    try:
        comp = node.get_component_iface()
        if comp:
            comp.grab_focus()
    except Exception:
        pass
    try:
        act = node.get_action_iface()
        if act and act.get_n_actions() > 0:
            for i in range(act.get_n_actions()):
                an = fold(act.get_action_name(i))
                if an in ("click", "press", "activate", "jump", "open", "toggle"):
                    return bool(act.do_action(i))
            return bool(act.do_action(0))
    except Exception:
        pass
    return False

def atspi_set_text(node, text):
    if not node:
        return False
    try:
        et = node.get_editable_text_iface()
        if et:
            if et.set_text_contents(str(text)):
                return True
    except Exception:
        pass
    return False

def scroll_node_into_view(node):
    if not node:
        return False
    try:
        comp = node.get_component_iface()
        if comp and hasattr(comp, "scroll_to"):
            Atspi = get_atspi()
            if Atspi and hasattr(Atspi, "ScrollType"):
                comp.scroll_to(Atspi.ScrollType.ANYWHERE)
                time.sleep(0.08)
                return True
    except Exception:
        pass
    return False

def emit_step(bounds, borrowed):
    if not borrowed[0]:
        borrowed[0] = True
        sys.stderr.write('@{"ev":"borrow"}\n')
        sys.stderr.flush()
    if bounds and len(bounds) == 4:
        sys.stderr.write('@' + json.dumps({"ev": "step", "bounds": [int(round(v)) for v in bounds]}) + '\n')
        sys.stderr.flush()
        time.sleep(0.06)

def ocr_tsv(target, query, want_all=False):
    if not shutil.which("tesseract"):
        return []
    wins = all_windows()
    w = None if target == "screen" else resolve_window(target, wins)
    if target != "screen" and not w:
        return []
    fd, tmp_png = tempfile.mkstemp(prefix="nova-ocr-", suffix=".png")
    os.close(fd)
    try:
        if not capture_raw_screen(tmp_png):
            return []
        crop = w["bounds"] if w else None
        desk = screen_geometry()
        ox, oy = (crop[0], crop[1]) if crop else (desk[0], desk[1])
        ref_w = float(crop[2] if crop else desk[2])
        ref_h = float(crop[3] if crop else desk[3])
        img_w, img_h = ref_w, ref_h
        if crop:
            fd2, cropped = tempfile.mkstemp(prefix="nova-ocr-c-", suffix=".png")
            os.close(fd2)
            try:
                dims = save_cropped_resized(tmp_png, cropped, crop, max_dim=None)
                img_w, img_h = float(dims[0]), float(dims[1])
                os.replace(cropped, tmp_png)
            except Exception:
                try: os.unlink(cropped)
                except Exception: pass
                ox, oy = desk[0], desk[1]
                ref_w, ref_h = float(desk[2]), float(desk[3])
        else:
            try:
                import gi
                gi.require_version("GdkPixbuf", "2.0")
                from gi.repository import GdkPixbuf
                pb = GdkPixbuf.Pixbuf.new_from_file(tmp_png)
                img_w, img_h = float(pb.get_width()), float(pb.get_height())
            except Exception:
                pass
        inv_x = ref_w / max(1.0, img_w)
        inv_y = ref_h / max(1.0, img_h)
        r = subprocess.run(["tesseract", tmp_png, "stdout", "--psm", "6", "tsv"], capture_output=True, text=True, timeout=5.0)
        lines = {}
        for row in (r.stdout or "").splitlines()[1:]:
            cols = row.split("\t")
            if len(cols) < 12 or not cols[11].strip():
                continue
            try:
                conf = float(cols[10])
                if conf < 20:
                    continue
                key = (cols[2], cols[3], cols[4])
                x, y, bw, bh = int(cols[6]), int(cols[7]), int(cols[8]), int(cols[9])
                lines.setdefault(key, []).append((cols[11].strip(), x, y, bw, bh))
            except Exception:
                continue
        qf = fold(query)
        matches = []
        for words in lines.values():
            full = " ".join(w[0] for w in words)
            ff = fold(full)
            if qf not in ff:
                continue
            x0 = int(round(min(w[1] for w in words) * inv_x + ox))
            y0 = int(round(min(w[2] for w in words) * inv_y + oy))
            x1 = int(round(max(w[1] + w[3] for w in words) * inv_x + ox))
            y1 = int(round(max(w[2] + w[4] for w in words) * inv_y + oy))
            matches.append({"text": full, "bounds": [x0, y0, max(1, x1 - x0), max(1, y1 - y0)]})
            if not want_all and len(matches) >= 8:
                break
        return matches
    finally:
        try: os.unlink(tmp_png)
        except Exception: pass

def main():
    req = json.loads(sys.stdin.read() or "{}")
    cmd = req.get("cmd")
    args = req.get("args") or []

    if cmd == "windows":
        wins = [clean_win(w) for w in all_windows()[:30]]
        print(json.dumps({"ok": True, "windows": wins}))
        return

    if cmd == "front":
        wins = all_windows()
        if not wins:
            print(json.dumps({"ok": True}))
            return
        w = wins[0]
        res = {"ok": True, "app": w["app"], "exe": w.get("exe") or ""}
        if w.get("title"):
            res["title"] = w["title"]
        if match_app(w, "browser"):
            # Fast toolbar-only walk (depth <= 10, 0.25s budget) so front() never times out on giant pages.
            ctrls, _, _, _ = walk_ui(w, 24, max_depth=10, time_budget=0.25)
            u = browser_url_from_controls(ctrls)
            if u:
                res["url"] = u
        print(json.dumps(res))
        return

    if cmd == "locate":
        t = args[0] if args else "front"
        if t == "screen":
            print(json.dumps({"ok": True, "what": "screen", "bounds": screen_geometry()}))
            return
        w = resolve_window(t)
        if not w:
            print(json.dumps({"ok": False, "error": f"No matching window is open for {t}."}))
            return
        print(json.dumps({"ok": True, "window": clean_win(w)}))
        return

    if cmd == "capture":
        out_file = args[0]
        target = args[1] if len(args) > 1 else "screen"
        max_dim = int(args[2]) if len(args) > 2 and str(args[2]).isdigit() else 1568
        thumb = args[3] if len(args) > 3 and args[3] else None
        thumb_max = int(args[4]) if len(args) > 4 and str(args[4]).isdigit() else 900
        w = None if target == "screen" else resolve_window(target)
        if target != "screen" and not w:
            print(json.dumps({"ok": False, "error": f"No matching window is open for {target}."}))
            return
        # On Wayland without X11 window bounds, single-window crop may not isolate occluded windows;
        # still crop to front window bounds if target == front or X11.
        if w and os.environ.get("WAYLAND_DISPLAY") and w.get("source") != "x11" and not w.get("frontApp"):
            focus_window(w)
            time.sleep(0.12)
        fd, tmp_png = tempfile.mkstemp(prefix="nova-cap-", suffix=".png")
        os.close(fd)
        try:
            if not capture_raw_screen(tmp_png):
                print(json.dumps({"ok": False, "error": "Screen capture failed."}))
                return
            crop = w["bounds"] if w else None
            px = save_cropped_resized(tmp_png, out_file, crop, max_dim=max_dim, quality=85)
            if thumb:
                try: save_cropped_resized(tmp_png, thumb, crop, max_dim=thumb_max, quality=72)
                except Exception: pass
            if target == "screen":
                print(json.dumps({"ok": True, "file": out_file, "what": "screen", "bounds": screen_geometry(), "pixels": px}))
            else:
                print(json.dumps({"ok": True, "file": out_file, "window": clean_win(w), "pixels": px}))
        finally:
            try: os.unlink(tmp_png)
            except Exception: pass
        return

    if cmd == "ui":
        target = args[0] if args else "front"
        only_controls = (len(args) > 1 and args[1] == "controls")
        w = resolve_window(target)
        if not w:
            print(json.dumps({"ok": False, "error": "No matching window is open."}))
            return
        controls, on_t, off_t, _ = walk_ui(w, 260)
        if only_controls:
            print(json.dumps({"ok": True, "window": clean_win(w), "controls": controls}))
            return
        note = "" if controls else "This app exposes no accessibility controls yet; take_screenshot and click_at coordinates also work."
        print(json.dumps({
            "ok": True,
            "window": clean_win(w),
            "controls": controls,
            "texts": on_t[:80],
            "elsewhere": off_t[:40],
            "note": note,
        }))
        return

    if cmd == "locate-control":
        target = args[0] if args else "front"
        cid = int(args[1]) if len(args) > 1 else 0
        w = resolve_window(target)
        if not w:
            print(json.dumps({"ok": False, "error": "No matching window is open."}))
            return
        controls, _, _, _ = walk_ui(w, 260)
        if cid < 1 or cid > len(controls):
            print(json.dumps({"ok": False, "error": f"No control {cid} in {w['app']}. Read the window again."}))
            return
        print(json.dumps({"ok": True, "window": clean_win(w), "control": controls[cid - 1]}))
        return

    if cmd == "find-text":
        target = args[0] if args else "front"
        query = args[1] if len(args) > 1 else ""
        qf = fold(query)
        all_w = all_windows()
        if target == "screen":
            wins = all_w[:10]
        elif target == "front":
            wins = [w for w in all_w if all_w and w.get("pid") == all_w[0].get("pid")] or all_w[:1]
        elif target.startswith("app:"):
            qname = target.split(":", 1)[1]
            wins = [w for w in all_w if match_app(w, qname)]
        else:
            rw = resolve_window(target, all_w)
            wins = [rw] if rw else []
        if not wins:
            print(json.dumps({"ok": False, "error": "No matching window is open."}))
            return
        matches = []
        for z, w in enumerate(wins):
            controls, _, _, _ = walk_ui(w, 260)
            for idx, c in enumerate(controls):
                lbl = c.get("label") or c.get("value") or ""
                lf = fold(lbl)
                if qf and qf in lf and c.get("bounds"):
                    matches.append({
                        "text": lbl,
                        "match": query,
                        "role": c.get("role", "control"),
                        "bounds": c["bounds"],
                        "window": clean_win(w),
                        "rank": z * 100 + idx,
                    })
        matches.sort(key=lambda m: (fold(m["text"]) != qf, m["rank"]))
        print(json.dumps({"ok": True, "matches": matches[:8]}))
        return

    if cmd == "ocr-find":
        target = args[0] if args else "front"
        query = args[1] if len(args) > 1 else ""
        want_all = (len(args) > 2 and args[2] == "all")
        print(json.dumps({"ok": True, "matches": ocr_tsv(target, query, want_all)}))
        return

    if cmd == "refine":
        boxes = json.loads(args[0] or "[]") if args else []
        target = args[1] if len(args) > 1 else "front"
        w = resolve_window(target)
        controls = walk_ui(w, 260)[0] if w else []
        out_boxes = []
        for r in boxes:
            if not isinstance(r, list) or len(r) != 4:
                out_boxes.append(None)
                continue
            rx, ry, rw, rh = [float(v) for v in r]
            rcx, rcy = rx + rw / 2.0, ry + rh / 2.0
            best, best_d = None, 60.0
            for c in controls:
                cb = c.get("bounds")
                if not cb or c.get("offscreen"):
                    continue
                ccx, ccy = cb[0] + cb[2] / 2.0, cb[1] + cb[3] / 2.0
                d = ((rcx - ccx) ** 2 + (rcy - ccy) ** 2) ** 0.5
                if d < best_d:
                    best, best_d = cb, d
            out_boxes.append(best or [round(v, 1) for v in r])
        print(json.dumps({"ok": True, "boxes": out_boxes}))
        return

    if cmd == "act":
        plan = json.loads(args[0] or "{}")
        target = f"window:{plan['window']}" if plan.get("window") is not None else f"app:{plan['app']}" if plan.get("app") else "front"
        w = resolve_window(target)
        if not w:
            print(json.dumps({"ok": False, "error": f"No matching window is open for {target}."}))
            return
        focus_window(w)
        controls, _, _, nodes = walk_ui(w, 260)
        done = []
        borrowed = [False]
        dirty = [False]
        steps_list = plan.get("steps") or []

        def refresh_ui(include_popups=False):
            nonlocal controls, nodes
            time.sleep(0.06)
            extras = popup_roots_for(w) if include_popups else None
            controls, _, _, nodes = walk_ui(w, 260, extra_roots=extras)
            dirty[0] = False

        def ensure_fresh(include_popups=False):
            if dirty[0] or include_popups:
                refresh_ui(include_popups=include_popups)

        def click_control(c, node, button=1, count=1):
            b = c["bounds"]
            if c.get("offscreen") and scroll_node_into_view(node):
                nb = atspi_bounds(node, get_atspi())
                if nb:
                    b = nb
            emit_step(b, borrowed)
            cx, cy = b[0] + b[2] / 2.0, b[1] + b[3] / 2.0
            role = fold(c.get("role"))
            # Try semantic AT-SPI click first for native buttons/menuitems/tabs/checkboxes (zero OS cursor movement!).
            # Use pointer-preserving physical click for web/canvas/double/right clicks or if AT-SPI declines.
            native_semantic = button == 1 and count == 1 and role in ("button", "push button", "menu item", "menuitem", "tab", "page tab", "check box", "checkbox", "radio button", "toggle button", "switch")
            if native_semantic and not match_app(w, "browser") and atspi_do_click(node):
                return
            has_portal = bool(os.environ.get("WAYLAND_DISPLAY") and os.environ.get("NOVA_PORTAL_SOCK") and os.path.exists(os.environ.get("NOVA_PORTAL_SOCK") or ""))
            if not os.environ.get("WAYLAND_DISPLAY") or has_portal or ydotool_ready():
                if not physical_click(cx, cy, button=button, count=count):
                    atspi_do_click(node)
            else:
                if not atspi_do_click(node):
                    physical_click(cx, cy, button=button, count=count)

        def pick_by_text(q, near=None, roles=None):
            qf = fold(q)
            if not qf:
                return None
            cands = []
            for c in controls:
                if roles and c.get("role") not in roles:
                    continue
                b = c.get("bounds")
                if b and (b[2] < 2 or b[3] < 2):
                    continue
                lbl = fold(c.get("label"))
                val = fold(c.get("value"))
                if qf == lbl:
                    rank = 0
                elif lbl.startswith(qf):
                    rank = 1
                elif re.search(r"(?:^|\b)" + re.escape(qf) + r"(?:\b|$)", lbl):
                    rank = 2
                elif qf in lbl:
                    rank = 3
                elif val and (qf == val or qf in val):
                    rank = 4
                else:
                    continue
                cands.append((rank, 0 if not c.get("offscreen") else 1, len(lbl), c))
            if not cands:
                return None
            if near:
                nf = fold(near)
                anchors = [c for c in controls if nf in fold(c.get("label")) or nf in fold(c.get("value"))]
                if anchors and anchors[0].get("bounds"):
                    ax, ay = anchors[0]["bounds"][0], anchors[0]["bounds"][1]
                    cands.sort(key=lambda t: (t[0], abs((t[3]["bounds"][1] - ay)) + abs((t[3]["bounds"][0] - ax)) * 0.4))
                    return cands[0][3]
            cands.sort(key=lambda t: (t[0], t[1], t[2]))
            return cands[0][3]

        for idx, step in enumerate(steps_list):
            op = step.get("do")
            step_no = idx + 1
            if op == "wait":
                secs = max(0.05, min(15.0, float(step.get("seconds") or 0.5)))
                time.sleep(secs)
                done.append(f"waited {secs:g}s")
                dirty[0] = True
                continue

            if op in ("click", "focus"):
                cid = int(step.get("id") or 0)
                c = next((x for x in controls if x["id"] == cid), None)
                if not c:
                    print(json.dumps({"ok": False, "error": f"Step {step_no}: control {cid} is no longer there. Read the window again.", "done": done}))
                    return
                node = nodes.get(cid)
                if op == "focus":
                    emit_step(c["bounds"], borrowed)
                    if node and node.get_component_iface():
                        node.get_component_iface().grab_focus()
                    else:
                        physical_click(c["bounds"][0] + c["bounds"][2] / 2.0, c["bounds"][1] + c["bounds"][3] / 2.0)
                    done.append(f"focused \"{c.get('label') or c['role']}\"")
                else:
                    click_control(c, node)
                    done.append(f"clicked \"{c.get('label') or c['role']}\"")
                dirty[0] = True
                continue

            if op == "click_text":
                ensure_fresh()
                txt = str(step.get("text") or "").strip()
                c = pick_by_text(txt, near=step.get("near"))
                if not c:
                    print(json.dumps({"ok": False, "error": f"Step {step_no}: no visible text \"{txt}\" in {w['app']}.", "done": done}))
                    return
                click_control(c, nodes.get(c["id"]))
                done.append(f"clicked \"{c.get('label') or txt}\"")
                dirty[0] = True
                continue

            if op == "click_at":
                x, y = float(step.get("x") or 0), float(step.get("y") or 0)
                if not step.get("global") and w.get("bounds"):
                    x += w["bounds"][0]
                    y += w["bounds"][1]
                emit_step([x - 12, y - 12, 24, 24], borrowed)
                physical_click(x, y)
                done.append(f"clicked at ({int(round(x))}, {int(round(y))})")
                dirty[0] = True
                continue

            if op in ("fill", "set"):
                ensure_fresh()
                field_q = str(step.get("field") or "").strip()
                cid = step.get("id")
                val = str(step.get("text") or "")
                c = None
                if cid is not None:
                    c = next((x for x in controls if x["id"] == int(cid)), None)
                elif field_q.isdigit():
                    c = next((x for x in controls if x["id"] == int(field_q)), None)
                if not c and field_q:
                    c = pick_by_text(field_q, near=step.get("near"), roles={"textbox", "searchbox", "combobox", "spinbutton"}) or pick_by_text(field_q, near=step.get("near"))
                if not c:
                    print(json.dumps({"ok": False, "error": f"Step {step_no}: couldn't find field \"{field_q}\" in {w['app']}.", "done": done}))
                    return
                node = nodes.get(c["id"])
                click_control(c, node)
                time.sleep(0.04)
                press_combo(["ctrl"], "a")
                press_combo([], "BackSpace")
                type_string(val)
                time.sleep(0.06)
                after_val = node_text(node)
                if val and fold(val[:24]) not in fold(after_val):
                    atspi_set_text(node, val)
                    time.sleep(0.04)
                    after_val = node_text(node)
                confirmed = (not val) or (fold(val[:24]) in fold(after_val))
                done.append(f"filled \"{c.get('label') or field_q or c['role']}\"" + ("" if confirmed else " (couldn't confirm the field took it)"))
                dirty[0] = True
                continue

            if op == "choose":
                ensure_fresh()
                field_q = str(step.get("field") or "").strip()
                opt_q = str(step.get("option") or "").strip()
                cid = step.get("id")
                c = next((x for x in controls if x["id"] == int(cid)), None) if cid is not None else pick_by_text(field_q)
                if not c:
                    print(json.dumps({"ok": False, "error": f"Step {step_no}: couldn't find dropdown \"{field_q}\" in {w['app']}.", "done": done}))
                    return
                click_control(c, nodes.get(c["id"]))
                time.sleep(0.15)
                refresh_ui(include_popups=True)
                opt = pick_by_text(opt_q)
                if opt:
                    click_control(opt, nodes.get(opt["id"]))
                else:
                    type_string(opt_q)
                    press_combo([], "Return")
                dirty[0] = True
                done.append(f"chose \"{opt_q}\" in \"{c.get('label') or field_q}\"")
                continue

            if op == "type":
                val = str(step.get("text") or "")
                wb = w.get("bounds") or [200, 200, 400, 300]
                focused_c = next((x for x in controls if x.get("focused") and x.get("bounds")), None)
                emit_step(focused_c["bounds"] if focused_c else [wb[0] + wb[2] / 2 - 20, wb[1] + wb[3] / 2 - 12, 40, 24], borrowed)
                type_string(val)
                dirty[0] = True
                done.append(f"typed {len(val)} chars")
                continue

            if op == "key":
                key_val = step.get("key") or step.get("text")
                parsed = step.get("_parsed")
                if not parsed:
                    print(json.dumps({"ok": False, "error": f"Step {step_no}: unknown key \"{key_val}\".", "done": done}))
                    return
                if not borrowed[0]:
                    borrowed[0] = True
                    sys.stderr.write('@{"ev":"borrow"}\n')
                    sys.stderr.flush()
                press_combo(parsed["mods"], parsed["key"])
                dirty[0] = True
                done.append(f"pressed {key_val}")
                continue

            if op == "scroll":
                direction = step.get("direction") or "down"
                amount = int(step.get("amount") or 5)
                wb = w.get("bounds") or [100, 100, 800, 600]
                sx, sy = wb[0] + wb[2] / 2.0, wb[1] + wb[3] / 2.0
                if step.get("id"):
                    sc = next((x for x in controls if x["id"] == int(step["id"]) and x.get("bounds")), None)
                    if sc:
                        sx, sy = sc["bounds"][0] + sc["bounds"][2] / 2.0, sc["bounds"][1] + sc["bounds"][3] / 2.0
                emit_step([sx - 20, sy - 20, 40, 40], borrowed)
                loops = 10 if step.get("to_end") else 1
                prev_sig = None
                for _ in range(loops):
                    physical_scroll(sx, sy, direction, amount if not step.get("to_end") else 8)
                    time.sleep(0.14 if step.get("to_end") else 0.05)
                    if step.get("to_end"):
                        controls, on_t, _, nodes = walk_ui(w, 260)
                        sig = (len(controls), "\n".join(on_t[:25]))
                        if sig == prev_sig:
                            break
                        prev_sig = sig
                dirty[0] = True
                done.append(f"scrolled {direction}")
                continue

        if borrowed[0]:
            sys.stderr.write('@{"ev":"return"}\n')
            sys.stderr.flush()
        controls, on_t, _, _ = walk_ui(w, 260)
        print(json.dumps({
            "ok": True,
            "window": clean_win(w),
            "done": done,
            "controls": controls,
            "texts": on_t[:80],
        }))
        return

    print(json.dumps({"ok": False, "error": f"Unknown command {cmd}"}))

if __name__ == "__main__":
    main()
`;

function runPython(cmd, args, timeout = 18_000) {
  const py = process.env.NOVA_PYTHON || 'python3';
  const r = spawnSync(py, ['-c', PY_HELPER], {
    input: JSON.stringify({ cmd, args }),
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'], // inherit stderr so @{"ev":"step"...} streams live to tools.mjs!
  });
  if (r.error) fail(`Linux computer-use helper could not run ${py}: ${r.error.message}`);
  const line = String(r.stdout ?? '').trim().split('\n').pop() || '';
  try {
    return JSON.parse(line);
  } catch {
    fail(`Linux computer-use helper returned invalid output (exit ${r.status ?? '?'}).`);
  }
}

export function runSelfTest() {
  const checks = [
    ['fold normalizes whitespace and case', textFold('  Hello   WORLD ') === 'hello world'],
    ['parseKeyCombo maps Cmd to Ctrl on Linux', JSON.stringify(parseKeyCombo('cmd+shift+a')) === JSON.stringify({ mods: ['ctrl', 'shift'], key: 'a' })],
    ['parseKeyCombo handles Return and F5', parseKeyCombo('return')?.key === 'Return' && parseKeyCombo('f5')?.key === 'F5'],
    ['isRiskyLabel flags destructive/payment actions', isRiskyLabel('Delete Account') && isRiskyLabel('Pay $29') && !isRiskyLabel('Save Draft')],
    ['appMatches matches browser and terminal families', appMatches('Brave Browser', 'brave', 'browser') && appMatches('GNOME Ptyxis', 'ptyxis', 'terminal')],
  ];
  let bad = 0;
  for (const [name, ok] of checks) {
    process.stdout.write(`${ok ? 'ok' : 'FAIL'} ${name}\n`);
    if (!ok) bad++;
  }
  return bad === 0;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd) fail('no command');
  if (cmd === '--self-test') process.exit(runSelfTest() ? 0 : 1);
  if (cmd === 'trusted' || cmd === 'guide' || cmd === 'screencheck') {
    out({ ok: false, unsupported: true, error: 'Not needed on Linux.' });
  }
  if (cmd === 'select') {
    out({ ok: false, unsupported: true, error: 'Area selection is not supported on this Linux session.' });
  }
  if (cmd === 'act') {
    let plan;
    try { plan = JSON.parse(argv[1] || '{}'); } catch { fail('bad plan'); }
    for (const [i, s] of (plan.steps || []).entries()) {
      const label = s.do === 'click_text' ? s.text : s.do === 'choose' ? s.option : null;
      if (label && isRiskyLabel(label) && !s.confirmed) {
        fail(`Step ${i + 1}: refused unconfirmed click on "${label}".`);
      }
      if (s.do === 'key') {
        const keySpec = s.key ?? s.text;
        const parsed = parseKeyCombo(keySpec);
        if (!parsed) fail(`Step ${i + 1}: unknown key "${keySpec}".`);
        s.key = keySpec;
        s._parsed = parsed;
      }
    }
    out(runPython('act', [JSON.stringify(plan)], 35_000));
  }
  if (['windows', 'front', 'locate', 'capture', 'ui', 'locate-control', 'find-text', 'ocr-find', 'refine'].includes(cmd)) {
    out(runPython(cmd, argv.slice(1)));
  }
  fail(`unknown command ${cmd}`);
}

if (import.meta.url === `file://${process.argv[1]}` || path.basename(process.argv[1] || '') === 'hands-linux.mjs') {
  main();
}
