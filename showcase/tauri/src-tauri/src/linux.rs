// Linux: which kind of session this is, and the parts of the shell that are GTK, X11 or D-Bus underneath.
//
// Every window is an X11 window, also on Wayland (through XWayland): a Wayland app can't place a window, keep it
// on top or see the cursor over other apps, and the overlay needs all three. So on a Wayland session GTK is told to
// use X11 before it starts, and the code that places windows is the same everywhere. What Wayland still takes away
// (the cursor over other apps, global shortcuts, grabbing the screen) is handled per feature below.

use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Session {
    X11,
    Wayland,
}

impl Session {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Session::X11 => "x11",
            Session::Wayland => "wayland",
        }
    }
}

/// Wayland when the session says so or a Wayland display is set (XWayland's DISPLAY is set there too, so it can't
/// decide). The voice helper uses the same rule (voice-win/src/keys.rs).
fn session_from(session_type: Option<&str>, wayland_display: Option<&str>) -> Session {
    let wayland = session_type.is_some_and(|s| s.eq_ignore_ascii_case("wayland")) || wayland_display.is_some_and(|s| !s.is_empty());
    if wayland { Session::Wayland } else { Session::X11 }
}

static SESSION: OnceLock<Session> = OnceLock::new();

pub(crate) fn session() -> Session {
    *SESSION.get().unwrap_or(&Session::X11)
}

/// First thing in main, before GTK starts and before any other thread exists.
pub(crate) fn init() {
    let env = |k: &str| std::env::var(k).ok();
    let s = session_from(env("XDG_SESSION_TYPE").as_deref(), env("WAYLAND_DISPLAY").as_deref());
    let _ = SESSION.set(s);
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // Avoid WebKit2GTK DMABUF GPU freezes/memory leaks on Linux XWayland (NVIDIA/Intel/AMD).
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    if s == Session::Wayland {
        if env("DISPLAY").is_some_and(|d| !d.is_empty()) {
            std::env::set_var("GDK_BACKEND", "x11");
        } else {
            eprintln!("Nova needs XWayland on a Wayland session (no DISPLAY is set): windows can't be placed or kept on top without it");
        }
    }
}

/// Marks the transparent overlay as a Notification-type GTK window so GNOME extensions (e.g. Blur My Shell)
/// never attach a desktop-wide window blur behind Nova's transparent canvas while keeping it floating above apps.
pub(crate) fn configure_overlay(window: &tauri::WebviewWindow) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        use gtk::prelude::GtkWindowExt;
        if let Ok(gw) = w.gtk_window() {
            gw.set_type_hint(gtk::gdk::WindowTypeHint::Notification);
            gw.set_skip_taskbar_hint(true);
            gw.set_skip_pager_hint(true);
        }
    });
}

fn trace() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("NOVA_TRACE").is_some())
}

// ---------- click-through by region ----------

/// The page's click areas ([x, y, w, h, …] in CSS px) as whole-pixel rectangles: bad numbers and empty ones are
/// dropped, and a runaway list is cut off (a shape with thousands of pieces helps nobody).
fn hit_rects(flat: &[f64]) -> Vec<(i32, i32, i32, i32)> {
    const MAX: usize = 600;
    const LIMIT: f64 = 100_000.0;
    flat.chunks_exact(4)
        .filter(|r| r.iter().all(|v| v.is_finite() && v.abs() < LIMIT) && r[2] >= 1.0 && r[3] >= 1.0)
        .map(|r| (r[0].floor() as i32, r[1].floor() as i32, r[2].ceil() as i32, r[3].ceil() as i32))
        .take(MAX)
        .collect()
}

/// Makes the rectangles the overlay's input shape: clicks land on them and pass through everywhere else. No cursor
/// tracking is involved, so it works on Wayland too, where the cursor can't be seen over other apps.
pub(crate) fn set_hit_rects(window: &tauri::WebviewWindow, flat: &[f64]) {
    use gtk::cairo::{RectangleInt, Region};
    use gtk::prelude::WidgetExt;
    let rects = hit_rects(flat);
    // NOVA_TRACE=1: the shape goes to stderr, for checking click-through from outside (and for bug reports).
    if trace() {
        eprintln!("hit rects: {rects:?}");
    }
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Some(win) = w.gtk_window().ok().and_then(|g| g.window()) else { return };
        // GDK works in the same logical pixels as the page.
        let list: Vec<RectangleInt> = rects.iter().map(|&(x, y, w, h)| RectangleInt::new(x, y, w, h)).collect();
        let region = Region::create_rectangles(&list);
        win.input_shape_combine_region(&region, 0, 0);
        // keep_on_top handles z-order periodically and on modal changes; calling set_keep_above here 8x/sec
        // while moving can flicker XWayland overlays under Mutter.
        // No compositor (a bare X11 window manager): the transparent parts would draw black over the whole screen,
        // so the window is cut down to the same rectangles.
        if !win.screen().is_composited() {
            win.shape_combine_region(Some(&region), 0, 0);
        }
    });
}

// ---------- COSMIC: an overlay no window manager touches ----------

/// COSMIC files every X11 window it manages with the apps: it ignores "keep above" (_NET_WM_STATE_ABOVE), so app
/// windows cover the overlay, and it rounds and tints it like an app. It draws override-redirect windows (ones no
/// window manager manages, like menus) above every app window, untouched. NOVA_UNMANAGED=1 or 0 forces it.
fn unmanaged_for(desktop: Option<&str>, force: Option<&str>) -> bool {
    match force {
        Some("1") => true,
        Some("0") => false,
        _ => desktop.is_some_and(|d| d.split(':').any(|p| p.eq_ignore_ascii_case("cosmic"))),
    }
}

pub(crate) fn unmanaged_overlay() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        let env = |k: &str| std::env::var(k).ok();
        // XDG_CURRENT_DESKTOP can be missing when the app starts from a launcher or autostart, so the session's
        // own names are read too (unmanaged_for looks for "cosmic" in any of them).
        let desktop = ["XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION"].iter().filter_map(|k| env(k)).collect::<Vec<_>>().join(":");
        unmanaged_for(Some(&desktop), env("NOVA_UNMANAGED").as_deref())
    })
}

/// Puts the overlay back on top. Some window managers drop an always-on-top window beneath another app after a
/// focus change, so this runs every few seconds (main.rs watch_screens): managed windows ask for "keep above"
/// again, an unmanaged (COSMIC) one is raised (skipped while the panel or guide is open so it doesn't cover them).
pub(crate) fn keep_on_top(window: &tauri::WebviewWindow, raise_above: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        use gtk::prelude::WidgetExt;
        let Some(win) = w.gtk_window().ok().and_then(|g| g.window()) else { return };
        if unmanaged_overlay() {
            if raise_above {
                win.raise();
            }
        } else {
            win.set_keep_above(!crate::modal_open());
            // GNOME (Mutter) can leave the overlay under a focused app even with "above" set: restack it too.
            if raise_above {
                win.raise();
            }
        }
    });
}

/// Makes the overlay override-redirect (on) or an ordinary window again, and shows it. The flag is read when the
/// window is mapped, so it's taken down and put back up around the change. Only a managed window gets the keyboard
/// on COSMIC, so typing turns it back into one for the while: `focus` then asks for the keyboard once it's up.
pub(crate) fn set_unmanaged(window: &tauri::WebviewWindow, on: bool, focus: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        use gtk::prelude::{GtkWindowExt, WidgetExt};
        let Ok(gw) = w.gtk_window() else { return };
        gw.realize();
        let Some(win) = gw.window() else { return };
        if trace() {
            eprintln!("overlay unmanaged: {on}");
        }
        let (x, y) = gw.position();
        if gw.is_visible() {
            gw.hide();
        }
        win.set_override_redirect(on);
        gw.move_(x, y);
        gw.show_all();
        if focus {
            gw.present();
            activate_on_main(&w);
        }
    });
}

// ---------- keyboard focus ----------

/// _NET_ACTIVE_WINDOW's data for a request from a pager or taskbar (source 2), with no timestamp. GTK sends one
/// from the app (source 1), which KWin's focus-stealing prevention turns down once another app has had a keypress,
/// such as the shortcut that ran `nova --ask`: the field shows but its keys go to the other app.
fn activation_request() -> [u32; 5] {
    [2, 0, 0, 0, 0]
}

/// Ask the window manager to give the window the keyboard, as a taskbar click would. Dispatches onto the GTK
/// main thread so `gtk_window()` always succeeds even when called from a Tauri command worker thread.
pub(crate) fn activate(window: &tauri::WebviewWindow) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || activate_on_main(&w));
}

fn focus_webview(widget: &gtk::Widget) -> bool {
    use gtk::prelude::{Cast, ContainerExt, ObjectExt, WidgetExt};
    let ty = widget.type_().name();
    if ty.contains("WebView") {
        widget.set_can_focus(true);
        widget.grab_focus();
        return true;
    }
    if let Ok(container) = widget.clone().downcast::<gtk::Container>() {
        for child in container.children() {
            if focus_webview(&child) {
                return true;
            }
        }
    }
    false
}

/// Grants or releases keyboard focus on an overlay (for `nova --ask` and input bubbles) on the GTK main thread,
/// focusing the inner WebKitWebView widget so keystrokes reach HTML inputs rather than being dropped by GtkWindow.
pub(crate) fn set_typing_focus(window: &tauri::WebviewWindow, on: bool, overlay: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        use gtk::prelude::{Cast, GtkWindowExt, WidgetExt};
        let Ok(gw) = w.gtk_window() else { return };
        gw.set_accept_focus(on);
        gw.set_focus_on_map(on);
        if on {
            if overlay {
                gw.set_skip_taskbar_hint(false);
            }
            let _ = focus_webview(gw.upcast_ref::<gtk::Widget>());
            gw.present();
            if let Some(gdk_win) = gw.window() {
                gdk_win.raise();
                gdk_win.focus(0);
            }
            activate_on_main(&w);
        } else if overlay {
            gw.set_skip_taskbar_hint(true);
        }
    });
}

fn configure_webview_widget(widget: &gtk::Widget) {
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::{Cast, ContainerExt, ObjectExt};
    extern "C" {
        fn webkit_web_view_get_settings(web_view: *mut gtk::ffi::GtkWidget) -> *mut std::ffi::c_void;
        fn webkit_settings_set_media_playback_requires_user_gesture(settings: *mut std::ffi::c_void, enabled: i32);
        fn webkit_settings_set_enable_webaudio(settings: *mut std::ffi::c_void, enabled: i32);
    }
    if widget.type_().name().contains("WebView") {
        unsafe {
            let settings = webkit_web_view_get_settings(widget.to_glib_none().0);
            if !settings.is_null() {
                webkit_settings_set_media_playback_requires_user_gesture(settings, 0);
                webkit_settings_set_enable_webaudio(settings, 1);
            }
        }
        return;
    }
    if let Ok(container) = widget.clone().downcast::<gtk::Container>() {
        for child in container.children() {
            configure_webview_widget(&child);
        }
    }
}

/// Ensures WebAudio playback in focusless overlays and panels never stalls waiting for a user gesture on KDE/Arch/Wayland.
pub(crate) fn configure_webview(window: &tauri::WebviewWindow) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        use gtk::prelude::Cast;
        let Ok(gw) = w.gtk_window() else { return };
        configure_webview_widget(gw.upcast_ref::<gtk::Widget>());
    });
}

fn activate_on_main(window: &tauri::WebviewWindow) {
    use gtk::glib::prelude::ObjectExt;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::{GtkWindowExt, WidgetExt};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ClientMessageEvent, ConnectionExt, EventMask, InputFocus};
    extern "C" {
        fn gdk_x11_window_get_xid(window: *mut gtk::gdk::ffi::GdkWindow) -> std::os::raw::c_ulong;
    }
    static CONN: OnceLock<Option<(x11rb::rust_connection::RustConnection, u32, u32)>> = OnceLock::new();
    let Ok(gw) = window.gtk_window() else { return };
    gw.present();
    let Some(win) = gw.window() else { return };
    if win.display().type_().name() != "GdkX11Display" {
        return;
    }
    // SAFETY: an X11 GdkWindow (checked above), alive for the call.
    let xid = unsafe { gdk_x11_window_get_xid(win.to_glib_none().0) };
    let Some((conn, root, atom)) = CONN
        .get_or_init(|| {
            let (conn, screen) = x11rb::connect(None).ok()?;
            let root = conn.setup().roots.get(screen)?.root;
            let atom = conn.intern_atom(false, b"_NET_ACTIVE_WINDOW").ok()?.reply().ok()?.atom;
            Some((conn, root, atom))
        })
        .as_ref()
    else {
        return;
    };
    // GTK's connection must have told the server the window now takes focus before ours asks for it.
    if let Some(d) = gtk::gdk::Display::default() {
        d.sync();
    }
    let ev = ClientMessageEvent::new(32, xid as u32, *atom, activation_request());
    let _ = conn.send_event(false, *root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, ev);
    let _ = conn.set_input_focus(InputFocus::PARENT, xid as u32, x11rb::CURRENT_TIME);
    let _ = conn.flush();
}

// ---------- the pointer (X11 sessions) ----------

/// One X connection for the pointer and the keys: its root window and the keycodes of the modifier keys. None on
/// Wayland, where neither can be seen over other apps (the sidecar asks for no click waits and no tap shortcut there).
struct X {
    conn: x11rb::rust_connection::RustConnection,
    root: u32,
    modifiers: Vec<u8>,
}

fn x() -> Option<&'static X> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt;
    static X11: OnceLock<Option<X>> = OnceLock::new();
    if session() != Session::X11 {
        return None;
    }
    X11.get_or_init(|| {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let modifiers = conn.get_modifier_mapping().ok().and_then(|c| c.reply().ok()).map(|r| r.keycodes).unwrap_or_default();
        Some(X { conn, root, modifiers })
    })
    .as_ref()
}

/// The pointer's button and modifier state, whichever window has the keyboard (0 when it can't be read).
fn pointer_mask() -> u16 {
    use x11rb::protocol::xproto::ConnectionExt;
    x().and_then(|x| x.conn.query_pointer(x.root).ok()?.reply().ok()).map_or(0, |r| u16::from(r.mask))
}

/// Whether the left mouse button is down right now, anywhere on screen: a drawing waiting for a click polls it.
/// X11 sessions only. On Wayland the pointer can't be seen over other apps, and the sidecar asks for no such waits.
pub(crate) fn left_button_down() -> bool {
    // Button1 in the pointer's button and modifier state.
    pointer_mask() & 0x100 != 0
}

/// X11's modifier state (Shift 1, Control 4, Mod1 = Alt 8, Mod4 = Super 64) as tap.rs bits. Mod5 (AltGr) is a
/// modifier no pair uses; Lock and Num Lock (Mod2) are states, not keys held.
fn mods_from_x11(mask: u16) -> u8 {
    use crate::tap::{COMMAND, CONTROL, OPTION, OTHER_MOD, SHIFT};
    [(0x04, CONTROL), (0x08, OPTION), (0x01, SHIFT), (0x40, COMMAND), (0x80, OTHER_MOD)]
        .iter()
        .filter(|(bit, _)| mask & bit != 0)
        .fold(0, |m, (_, b)| m | b)
}

/// Any key held that isn't a modifier: X11's key bitmap (one bit per keycode), less the keycodes in its modifier map.
fn other_key(keymap: &[u8], modifiers: &[u8]) -> bool {
    (8..keymap.len() * 8).any(|k| keymap[k / 8] & (1 << (k % 8)) != 0 && !modifiers.contains(&(k as u8)))
}

/// For the type-to-ask tap (tap.rs): the modifiers held, and whether a mouse button is down or, when `keys` is
/// set (one more round trip, so only while a tap is under way), any other key. X11 sessions only.
pub(crate) fn keys_state(keys: bool) -> (u8, bool) {
    use x11rb::protocol::xproto::ConnectionExt;
    let mask = pointer_mask();
    // Buttons 1 to 5 are bits 8 to 12 of the state.
    let other = mask & 0x1f00 != 0
        || (keys && x().is_some_and(|x| x.conn.query_keymap().ok().and_then(|c| c.reply().ok()).is_some_and(|r| other_key(&r.keys, &x.modifiers))));
    (mods_from_x11(mask), other)
}

// ---------- screenshots ----------

/// Claude's own cap on a picture's long side: a bigger one is shrunk again on its way and its coordinates drift.
const SHOT_MAX: i32 = 1568;

/// A picture's size shrunk to fit `max` on its long side (never enlarged).
fn fit(w: i32, h: i32, max: i32) -> (i32, i32) {
    let long = w.max(h);
    if long <= max || long <= 0 {
        return (w, h);
    }
    let k = max as f64 / long as f64;
    (((w as f64 * k).round() as i32).max(1), ((h as f64 * k).round() as i32).max(1))
}

/// The rectangle round every screen, from each one's [x, y, w, h].
fn union_bounds(screens: &[[f64; 4]]) -> [f64; 4] {
    let Some(first) = screens.first() else { return [0.0; 4] };
    let (mut x0, mut y0, mut x1, mut y1) = (first[0], first[1], first[0] + first[2], first[1] + first[3]);
    for s in &screens[1..] {
        x0 = x0.min(s[0]);
        y0 = y0.min(s[1]);
        x1 = x1.max(s[0] + s[2]);
        y1 = y1.max(s[1] + s[3]);
    }
    [x0, y0, x1 - x0, y1 - y0]
}

/// The whole desktop in the overlay's points (the units of safe_js's origin): what a screenshot covers, so the
/// sidecar can turn a pixel of the picture into a place on screen.
fn desktop_bounds(app: &AppHandle) -> [f64; 4] {
    let screens: Vec<[f64; 4]> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            [m.position().x as f64 / s, m.position().y as f64 / s, m.size().width as f64 / s, m.size().height as f64 / s]
        })
        .collect();
    union_bounds(&screens)
}

/// Where the desktop portal will answer a request made with this token: the caller's bus name (":1.42") without
/// its colon and with dots as underscores, then the token.
fn portal_request_path(unique_name: &str, token: &str) -> String {
    format!("/org/freedesktop/portal/desktop/request/{}/{token}", unique_name.trim_start_matches(':').replace('.', "_"))
}

/// The file a file:// link names (the portal answers with one), percent-escapes undone. None for anything else.
fn file_uri_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    // An empty host or "localhost", then an absolute path.
    let path = rest.strip_prefix("localhost").unwrap_or(rest);
    if !path.starts_with('/') {
        return None;
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(a), Some(b)) => {
                out.push((a * 16 + b) as u8);
                i += 3;
            }
            (c, _, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok().map(PathBuf::from)
}

/// Shrinks the picture to Claude's cap and writes it as a JPEG. Returns its final size in pixels.
fn save_fitted(shot: &gtk::gdk_pixbuf::Pixbuf, file: &str) -> Result<(i32, i32), String> {
    let (w, h) = fit(shot.width(), shot.height(), SHOT_MAX);
    let out = if (w, h) == (shot.width(), shot.height()) { Some(shot.clone()) } else { shot.scale_simple(w, h, gtk::gdk_pixbuf::InterpType::Bilinear) };
    let out = out.ok_or("the screenshot couldn't be resized")?;
    out.savev(file, "jpeg", &[("quality", "85")]).map_err(|e| e.to_string())?;
    Ok((w, h))
}

/// X11: the root window holds the whole screen as the user sees it. Main thread only.
fn grab_root() -> Result<gtk::gdk_pixbuf::Pixbuf, String> {
    use gtk::gdk::prelude::WindowExtManual;
    let root = gtk::gdk::Window::default_root_window();
    root.pixbuf(0, 0, root.width(), root.height()).ok_or_else(|| "the X server didn't hand over the screen".to_string())
}

/// Silent desktop screenshot on Wayland: prefers GNOME Shell D-Bus, grim/spectacle, non-interactive Screenshot portal,
/// and persistent XDG ScreenCast stream (with restore_token so after a single grant there are zero popups).
/// Never invokes `interactive: true` automatically during screen viewing or Gemini Live streaming.
fn portal_screenshot() -> Result<PathBuf, String> {
    if is_screencast_alive() {
        let live = live_frame_path();
        if live.is_file() {
            return Ok(live);
        }
    }
    if let Some(p) = zbus::block_on(gnome_shell_screenshot_async()) {
        return Ok(p);
    }
    if let Some(p) = cli_wayland_screenshot() {
        return Ok(p);
    }
    if let Ok(p) = zbus::block_on(portal_screenshot_mode(false, Duration::from_millis(2200))) {
        return Ok(p);
    }
    start_screencast(true)
}

async fn gnome_shell_screenshot_async() -> Option<PathBuf> {
    use zbus::{Connection, Proxy};
    let conn = within(Duration::from_millis(800), Connection::session()).await?.ok()?;
    let proxy = within(
        Duration::from_millis(800),
        Proxy::new(&conn, "org.gnome.Shell.Screenshot", "/org/gnome/Shell/Screenshot", "org.gnome.Shell.Screenshot"),
    )
    .await?
    .ok()?;
    let tmp = std::env::temp_dir().join(format!("nova-gnome-shot-{}.png", std::process::id()));
    let tmp_str = tmp.to_string_lossy().into_owned();
    let res: Result<(bool, String), zbus::Error> =
        within(Duration::from_millis(1800), proxy.call("Screenshot", &(false, false, tmp_str.as_str()))).await?;
    let res = res.ok()?;
    let out = PathBuf::from(if res.1.is_empty() { tmp_str } else { res.1 });
    (res.0 && out.is_file()).then_some(out)
}

fn cli_wayland_screenshot() -> Option<PathBuf> {
    let tmp = std::env::temp_dir().join(format!("nova-cli-shot-{}.png", std::process::id()));
    let s = tmp.to_string_lossy().into_owned();
    let candidates: [(&str, &[&str]); 2] = [
        ("grim", &[s.as_str()]),
        ("spectacle", &["-b", "-n", "-o", s.as_str()]),
    ];
    for (bin, args) in candidates {
        let _ = std::fs::remove_file(&tmp);
        let Ok(mut child) = std::process::Command::new(bin)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        else {
            continue;
        };
        let deadline = std::time::Instant::now() + Duration::from_millis(2200);
        loop {
            match child.try_wait() {
                Ok(Some(st)) => {
                    if st.success() && tmp.is_file() {
                        return Some(tmp);
                    }
                    break;
                }
                Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(40)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
        }
    }
    None
}

// ---------- persistent Wayland ScreenCast streaming (PipeWire + GStreamer, zero repeated prompts) ----------

struct ScreencastWorker {
    child: Option<std::process::Child>,
    keepalive: Option<std::sync::mpsc::Sender<()>>,
}

static SCREENCAST: OnceLock<std::sync::Mutex<ScreencastWorker>> = OnceLock::new();

fn screencast_lock() -> &'static std::sync::Mutex<ScreencastWorker> {
    SCREENCAST.get_or_init(|| std::sync::Mutex::new(ScreencastWorker { child: None, keepalive: None }))
}

fn screencast_token_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    Some(crate::data_root(&home).join("Data").join("screencast-token.txt"))
}

fn read_screencast_token() -> Option<String> {
    let p = screencast_token_path()?;
    let s = std::fs::read_to_string(p).ok()?;
    let t = s.trim().to_owned();
    (!t.is_empty()).then_some(t)
}

fn save_screencast_token(token: &str) {
    let Some(p) = screencast_token_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&p, token).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
    }
}

pub(crate) fn live_frame_path() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir)
        .join(format!("nova-live-frame-{}.jpg", std::process::id()))
}

fn is_screencast_alive() -> bool {
    let Ok(mut g) = screencast_lock().lock() else { return false };
    let Some(ref mut ch) = g.child else { return false };
    match ch.try_wait() {
        Ok(None) => true,
        _ => {
            g.child = None;
            g.keepalive = None;
            false
        }
    }
}

pub(crate) fn stop_screencast() {
    if let Ok(mut g) = screencast_lock().lock() {
        g.keepalive.take();
        if let Some(mut ch) = g.child.take() {
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }
    let p = live_frame_path();
    let _ = std::fs::remove_file(&p);
}

pub(crate) fn portal_sock_path() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir)
        .join(format!("nova-portal-{}.sock", std::process::id()))
}

fn rd_token_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    Some(crate::data_root(&home).join("Data").join("portal-rd-token.txt"))
}

fn read_rd_token() -> Option<String> {
    let p = rd_token_path()?;
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn save_rd_token(token: &str) {
    if token.trim().is_empty() {
        return;
    }
    let Some(p) = rd_token_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&p, token).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
    }
}

struct RemoteDesktopState {
    conn: zbus::Connection,
    session_path: String,
    stream_id: u32,
}

fn keysym_for_name(name: &str) -> Option<i32> {
    match name {
        "Return" | "Enter" => Some(0xff0d),
        "Tab" => Some(0xff09),
        "Escape" => Some(0xff1b),
        "BackSpace" => Some(0xff08),
        "Delete" => Some(0xffff),
        "space" | " " => Some(0x0020),
        "Up" => Some(0xff52),
        "Down" => Some(0xff54),
        "Left" => Some(0xff51),
        "Right" => Some(0xff53),
        "Home" => Some(0xff50),
        "End" => Some(0xff57),
        "Prior" | "Page_Up" => Some(0xff55),
        "Next" | "Page_Down" => Some(0xff56),
        "Control_L" | "ctrl" => Some(0xffe3),
        "Shift_L" | "shift" => Some(0xffe1),
        "Alt_L" | "alt" => Some(0xffe9),
        "Super_L" | "super" => Some(0xffeb),
        "F1" => Some(0xffbe), "F2" => Some(0xffbf), "F3" => Some(0xffc0), "F4" => Some(0xffc1),
        "F5" => Some(0xffc2), "F6" => Some(0xffc3), "F7" => Some(0xffc4), "F8" => Some(0xffc5),
        "F9" => Some(0xffc6), "F10" => Some(0xffc7), "F11" => Some(0xffc8), "F12" => Some(0xffc9),
        "plus" => Some(0x002b), "minus" => Some(0x002d), "slash" => Some(0x002f),
        "period" => Some(0x002e), "comma" => Some(0x002c),
        s if s.chars().count() == 1 => {
            let c = s.chars().next().unwrap() as u32;
            if (0x20..=0x7e).contains(&c) { Some(c as i32) } else { Some((0x0100_0000 | c) as i32) }
        }
        _ => None,
    }
}

async fn open_remotedesktop_session() -> Result<RemoteDesktopState, String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use futures_core::Stream;
    use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant as V};
    static N: AtomicU32 = AtomicU32::new(0);
    let err = |e: zbus::Error| e.to_string();
    let conn = Connection::session().await.map_err(err)?;
    let me = conn.unique_name().map(|n| n.to_string()).ok_or("no session bus name")?;
    let rd = Proxy::new(&conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.RemoteDesktop").await.map_err(err)?;
    let sc = Proxy::new(&conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.ScreenCast").await.map_err(err)?;
    let next_req = |tag: &str| {
        let tok = format!("nova_rd_{}_{}_{}", tag, std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let path = portal_request_path(&me, &tok);
        (tok, path)
    };

    // 1. RemoteDesktop.CreateSession
    let (tok1, req1_path) = next_req("create");
    let req1 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req1_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans1 = std::pin::pin!(req1.receive_signal("Response").await.map_err(err)?);
    let sess_tok = format!("nova_rdsess_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let mut opts1: HashMap<&str, V> = HashMap::new();
    opts1.insert("handle_token", V::from(tok1.as_str()));
    opts1.insert("session_handle_token", V::from(sess_tok.as_str()));
    let _: OwnedObjectPath = rd.call("CreateSession", &(opts1,)).await.map_err(|e| format!("RemoteDesktop unavailable ({e})"))?;
    let m1 = within(Duration::from_secs(5), std::future::poll_fn(|cx| ans1.as_mut().poll_next(cx)))
        .await.ok_or("RemoteDesktop CreateSession timed out")?.ok_or("RemoteDesktop CreateSession closed")?;
    let (c1, r1): (u32, HashMap<String, OwnedVariant>) = m1.body().deserialize().map_err(err)?;
    if c1 != 0 { return Err("RemoteDesktop session denied".into()); }
    let session_path = r1.get("session_handle")
        .and_then(|v| v.downcast_ref::<&str>().ok().map(str::to_owned).or_else(|| v.downcast_ref::<&zbus::wire::ObjectPath<'_>>().ok().map(|o| o.to_string())))
        .ok_or("no RemoteDesktop session_handle")?;
    let sess_obj = zbus::wire::ObjectPath::try_from(session_path.as_str()).map_err(|_| "bad session path".to_string())?;

    // 2. RemoteDesktop.SelectDevices (KEYBOARD=1 | POINTER=2, persist_mode=2)
    let (tok2, req2_path) = next_req("dev");
    let req2 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req2_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans2 = std::pin::pin!(req2.receive_signal("Response").await.map_err(err)?);
    let mut opts2: HashMap<&str, V> = HashMap::new();
    let saved = read_rd_token();
    opts2.insert("handle_token", V::from(tok2.as_str()));
    opts2.insert("types", V::from(3u32));
    opts2.insert("persist_mode", V::from(2u32));
    if let Some(ref rt) = saved { opts2.insert("restore_token", V::from(rt.as_str())); }
    let _: OwnedObjectPath = rd.call("SelectDevices", &(&sess_obj, opts2)).await.map_err(err)?;
    let m2 = within(Duration::from_secs(5), std::future::poll_fn(|cx| ans2.as_mut().poll_next(cx)))
        .await.ok_or("SelectDevices timed out")?.ok_or("SelectDevices closed")?;
    let (c2, _): (u32, HashMap<String, OwnedVariant>) = m2.body().deserialize().map_err(err)?;
    if c2 != 0 { return Err("SelectDevices denied".into()); }

    // 3. ScreenCast.SelectSources on the same session so absolute pointer coordinates map 1:1 to the monitor stream.
    let (tok3, req3_path) = next_req("src");
    let req3 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req3_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans3 = std::pin::pin!(req3.receive_signal("Response").await.map_err(err)?);
    let mut opts3: HashMap<&str, V> = HashMap::new();
    opts3.insert("handle_token", V::from(tok3.as_str()));
    opts3.insert("types", V::from(1u32));
    opts3.insert("multiple", V::from(false));
    opts3.insert("cursor_mode", V::from(2u32));
    let _: OwnedObjectPath = sc.call("SelectSources", &(&sess_obj, opts3)).await.map_err(err)?;
    let _ = within(Duration::from_secs(5), std::future::poll_fn(|cx| ans3.as_mut().poll_next(cx))).await;

    // 4. RemoteDesktop.Start (silent once restore_token is saved; one-time permission grant otherwise)
    let (tok4, req4_path) = next_req("start");
    let req4 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req4_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans4 = std::pin::pin!(req4.receive_signal("Response").await.map_err(err)?);
    let mut opts4: HashMap<&str, V> = HashMap::new();
    opts4.insert("handle_token", V::from(tok4.as_str()));
    let _: OwnedObjectPath = rd.call("Start", &(&sess_obj, "", opts4)).await.map_err(err)?;
    let m4 = within(Duration::from_secs(45), std::future::poll_fn(|cx| ans4.as_mut().poll_next(cx)))
        .await.ok_or("RemoteDesktop Start timed out")?.ok_or("RemoteDesktop Start cancelled")?;
    let (c4, r4): (u32, HashMap<String, OwnedVariant>) = m4.body().deserialize().map_err(err)?;
    if c4 != 0 { return Err("RemoteDesktop permission denied".into()); }
    if let Some(rt) = r4.get("restore_token").and_then(|v| v.downcast_ref::<&str>().ok()) {
        save_rd_token(rt);
    }
    let stream_id = r4.get("streams")
        .and_then(|v| v.downcast_ref::<&zbus::wire::Array<'_>>().ok())
        .and_then(|arr| arr.iter().next())
        .and_then(|el| el.downcast_ref::<&zbus::wire::Structure<'_>>().ok())
        .and_then(|st| st.fields().first())
        .and_then(|f| f.downcast_ref::<u32>().ok())
        .unwrap_or(0);
    Ok(RemoteDesktopState { conn, session_path, stream_id })
}

async fn run_portal_op(rd_state: &RemoteDesktopState, req: &Value) -> Result<(), String> {
    use std::collections::HashMap;
    use zbus::{Proxy, Variant as V};
    let err = |e: zbus::Error| e.to_string();
    let rd = Proxy::new(&rd_state.conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.RemoteDesktop").await.map_err(err)?;
    let sess = zbus::wire::ObjectPath::try_from(rd_state.session_path.as_str()).map_err(|_| "bad session".to_string())?;
    let empty: HashMap<&str, V> = HashMap::new();
    match req.get("op").and_then(Value::as_str).unwrap_or("") {
        "move" => {
            if rd_state.stream_id == 0 { return Err("no stream".into()); }
            let x = req.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = req.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let _: () = rd.call("NotifyPointerMotionAbsolute", &(&sess, &empty, rd_state.stream_id, x, y)).await.map_err(err)?;
        }
        "click" => {
            if rd_state.stream_id == 0 { return Err("no stream".into()); }
            let x = req.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = req.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let btn = match req.get("button").and_then(Value::as_i64).unwrap_or(1) { 2 => 274i32, 3 => 273i32, _ => 272i32 };
            let count = req.get("count").and_then(Value::as_u64).unwrap_or(1).clamp(1, 3);
            let _: () = rd.call("NotifyPointerMotionAbsolute", &(&sess, &empty, rd_state.stream_id, x, y)).await.map_err(err)?;
            std::thread::sleep(Duration::from_millis(18));
            for _ in 0..count {
                let _: () = rd.call("NotifyPointerButton", &(&sess, &empty, btn, 1u32)).await.map_err(err)?;
                std::thread::sleep(Duration::from_millis(22));
                let _: () = rd.call("NotifyPointerButton", &(&sess, &empty, btn, 0u32)).await.map_err(err)?;
                std::thread::sleep(Duration::from_millis(22));
            }
        }
        "scroll" => {
            if rd_state.stream_id != 0 {
                let x = req.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = req.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let _: Result<(), _> = rd.call("NotifyPointerMotionAbsolute", &(&sess, &empty, rd_state.stream_id, x, y)).await;
            }
            let dir = req.get("direction").and_then(Value::as_str).unwrap_or("down");
            let amt = req.get("amount").and_then(Value::as_i64).unwrap_or(4).clamp(1, 30) as i32;
            let (axis, steps) = match dir {
                "up" => (0u32, -amt),
                "left" => (1u32, -amt),
                "right" => (1u32, amt),
                _ => (0u32, amt),
            };
            let _: () = rd.call("NotifyPointerAxisDiscrete", &(&sess, &empty, axis, steps)).await.map_err(err)?;
        }
        "key" => {
            let mods: Vec<i32> = req.get("mods").and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().and_then(keysym_for_name)).collect())
                .unwrap_or_default();
            let ks = req.get("key").and_then(Value::as_str).and_then(keysym_for_name).ok_or("unknown keysym")?;
            for m in &mods { let _: Result<(), _> = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, *m, 1u32)).await; }
            let _: () = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, ks, 1u32)).await.map_err(err)?;
            std::thread::sleep(Duration::from_millis(16));
            let _: () = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, ks, 0u32)).await.map_err(err)?;
            for m in mods.iter().rev() { let _: Result<(), _> = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, *m, 0u32)).await; }
        }
        "type" => {
            let text = req.get("text").and_then(Value::as_str).unwrap_or("");
            for ch in text.chars() {
                let name = if ch == '\n' { "Return".to_string() } else if ch == '\t' { "Tab".to_string() } else { ch.to_string() };
                if let Some(ks) = keysym_for_name(&name) {
                    let _: Result<(), _> = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, ks, 1u32)).await;
                    let _: Result<(), _> = rd.call("NotifyKeyboardKeysym", &(&sess, &empty, ks, 0u32)).await;
                }
            }
        }
        _ => return Err("unknown op".into()),
    }
    Ok(())
}

/// Starts a private Unix socket server (`0o600`) that lets `hands-linux.mjs` inject compositor-native
/// Wayland mouse & keyboard input via XDG `RemoteDesktop` portal on GNOME (Mutter) and KDE (KWin).
pub(crate) fn start_portal_input_server() {
    if session() != Session::Wayland {
        return;
    }
    let sock = portal_sock_path();
    let _ = std::fs::remove_file(&sock);
    let Ok(listener) = std::os::unix::net::UnixListener::bind(&sock) else { return };
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600));
    }
    std::thread::spawn(move || {
        use std::io::{BufRead, Write};
        let mut rd_state: Option<RemoteDesktopState> = None;
        let mut rd_blocked_until: Option<std::time::Instant> = None;
        for stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let mut reader = std::io::BufReader::new(&stream);
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
                continue;
            }
            let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
            if rd_state.is_none() {
                if rd_blocked_until.is_some_and(|t| std::time::Instant::now() < t) {
                    let _ = (&stream).write_all(b"{\"ok\":false}\n");
                    continue;
                }
                match zbus::block_on(open_remotedesktop_session()) {
                    Ok(s) => rd_state = Some(s),
                    Err(e) => {
                        eprintln!("RemoteDesktop portal: {e}");
                        rd_blocked_until = Some(std::time::Instant::now() + Duration::from_secs(60));
                        let _ = (&stream).write_all(b"{\"ok\":false}\n");
                        continue;
                    }
                }
            }
            let ok = if let Some(ref st) = rd_state {
                match zbus::block_on(run_portal_op(st, &req)) {
                    Ok(()) => true,
                    Err(_) => {
                        rd_state = None;
                        false
                    }
                }
            } else {
                false
            };
            let _ = (&stream).write_all(if ok { b"{\"ok\":true}\n" } else { b"{\"ok\":false}\n" });
        }
    });
}

fn to_gnome_binding(accel: &str) -> Option<String> {
    let parts: Vec<&str> = accel.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() { return None; }
    let mut out = String::new();
    for p in &parts[..parts.len() - 1] {
        match *p {
            "Control" => out.push_str("<Control>"),
            "Alt" => out.push_str("<Alt>"),
            "Shift" => out.push_str("<Shift>"),
            "Command" | "Super" => out.push_str("<Super>"),
            _ => return None,
        }
    }
    let last = *parts.last().unwrap();
    let key = if let Some(c) = last.strip_prefix("Key") {
        c.to_ascii_lowercase()
    } else if let Some(d) = last.strip_prefix("Digit") {
        d.to_owned()
    } else {
        match last {
            "Space" => "space".to_owned(),
            "Backquote" => "grave".to_owned(),
            "Minus" => "minus".to_owned(),
            "Equal" => "equal".to_owned(),
            "BracketLeft" => "bracketleft".to_owned(),
            "BracketRight" => "bracketright".to_owned(),
            "Backslash" => "backslash".to_owned(),
            "Semicolon" => "semicolon".to_owned(),
            "Quote" => "apostrophe".to_owned(),
            "Comma" => "comma".to_owned(),
            "Period" => "period".to_owned(),
            "Slash" => "slash".to_owned(),
            other => other.to_owned(),
        }
    };
    out.push_str(&key);
    Some(out)
}

/// Syncs Nova's customizable shortcuts into GNOME's native custom-keybindings (`gsettings`) on Wayland,
/// preserving any existing user custom keybindings.
pub(crate) fn sync_wayland_shortcuts(msg: &Value) {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_ascii_lowercase();
    if !desktop.contains("gnome") {
        return;
    }
    let launch = launch_command();
    let entries: [(&str, &str, &str); 5] = [
        ("summon", "Nova: Show or hide", "--summon"),
        ("ask", "Nova: Type to ask", "--ask"),
        ("talkKey", "Nova: Talk / Live call", "--talk"),
        ("list", "Nova: Reminders list", "--list"),
        ("panel", "Nova: Open Settings", "--panel"),
    ];
    let msg = msg.clone();
    std::thread::spawn(move || {
        let base_schema = "org.gnome.settings-daemon.plugins.media-keys";
        let item_schema = "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding";
        let Ok(cur) = std::process::Command::new("gsettings").args(["get", base_schema, "custom-keybindings"]).output() else { return };
        if !cur.status.success() { return; }
        let raw = String::from_utf8_lossy(&cur.stdout);
        let mut paths: Vec<String> = raw.split('\'')
            .enumerate()
            .filter_map(|(i, s)| if i % 2 == 1 && !s.is_empty() { Some(s.to_owned()) } else { None })
            .collect();
        let mut changed = false;
        for (field, label, flag) in entries {
            let Some(accel) = msg.get(field).and_then(Value::as_str) else { continue };
            let slot_path = format!("/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/nova-{}/", field.to_ascii_lowercase());
            if accel.trim().is_empty() {
                let before = paths.len();
                paths.retain(|p| p != &slot_path);
                if paths.len() != before { changed = true; }
                continue;
            }
            let Some(binding) = to_gnome_binding(accel) else { continue };
            if !paths.iter().any(|p| p == &slot_path) {
                paths.push(slot_path.clone());
                changed = true;
            }
            let target = format!("{item_schema}:{slot_path}");
            let cmd = format!("{launch} {flag}");
            let _ = std::process::Command::new("gsettings").args(["set", &target, "name", label]).status();
            let _ = std::process::Command::new("gsettings").args(["set", &target, "command", &cmd]).status();
            let _ = std::process::Command::new("gsettings").args(["set", &target, "binding", &binding]).status();
        }
        if changed {
            let arr = if paths.is_empty() {
                "@as []".to_owned()
            } else {
                format!("[{}]", paths.iter().map(|p| format!("'{p}'")).collect::<Vec<_>>().join(", "))
            };
            let _ = std::process::Command::new("gsettings").args(["set", base_schema, "custom-keybindings", &arr]).status();
        }
    });
}

const PY_PIPEWIRE_WORKER: &str = r#"
import gi, os, sys, time
gi.require_version("Gst", "1.0")
from gi.repository import Gst
Gst.init(None)
node_id, out_path = sys.argv[1], sys.argv[2]
pipe_desc = f'pipewiresrc fd=0 path={node_id} do-timestamp=true ! videorate ! video/x-raw,framerate=2/1 ! videoconvert ! videoscale ! video/x-raw,width=[1,1568] ! jpegenc quality=82 ! appsink name=sink max-buffers=1 drop=true sync=false'
pipe = Gst.parse_launch(pipe_desc)
sink = pipe.get_by_name("sink")
pipe.set_state(Gst.State.PLAYING)
tmp = out_path + ".tmp"
last_w = 0.0
wrote_first = False
try:
    bus = pipe.get_bus()
    while True:
        sample = sink.emit("try-pull-sample", 600_000_000)
        if sample:
            now = time.monotonic()
            if not wrote_first or (now - last_w) >= 0.25:
                buf = sample.get_buffer()
                ok, info = buf.map(Gst.MapFlags.READ)
                if ok:
                    try:
                        with open(tmp, "wb") as f:
                            f.write(info.data)
                        os.replace(tmp, out_path)
                        last_w = now
                        if not wrote_first:
                            wrote_first = True
                            sys.stdout.write("READY\n")
                            sys.stdout.flush()
                    finally:
                        buf.unmap(info)
        msg = bus.pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.EOS)
        if msg:
            break
finally:
    pipe.set_state(Gst.State.NULL)
"#;

async fn open_screencast_portal() -> Result<(zbus::Connection, String, u32, zbus::OwnedFd), String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use futures_core::Stream;
    use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant as V};
    static N: AtomicU32 = AtomicU32::new(0);
    let err = |e: zbus::Error| e.to_string();
    let conn = Connection::session().await.map_err(err)?;
    let me = conn.unique_name().map(|n| n.to_string()).ok_or("no session bus name")?;
    let portal = Proxy::new(&conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.ScreenCast").await.map_err(err)?;

    let next_req = |tag: &str| {
        let tok = format!("nova_sc_{}_{}_{}", tag, std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let path = portal_request_path(&me, &tok);
        (tok, path)
    };

    // 1. CreateSession
    let (tok1, req1_path) = next_req("create");
    let req1 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req1_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans1 = std::pin::pin!(req1.receive_signal("Response").await.map_err(err)?);
    let sess_tok = format!("nova_sess_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let mut opts1: HashMap<&str, V> = HashMap::new();
    opts1.insert("handle_token", V::from(tok1.as_str()));
    opts1.insert("session_handle_token", V::from(sess_tok.as_str()));
    let _: OwnedObjectPath = portal.call("CreateSession", &(opts1,)).await.map_err(|e| format!("ScreenCast unavailable ({e})"))?;
    let m1 = within(Duration::from_secs(5), std::future::poll_fn(|cx| ans1.as_mut().poll_next(cx)))
        .await.ok_or("ScreenCast CreateSession timed out")?.ok_or("ScreenCast CreateSession closed")?;
    let (c1, r1): (u32, HashMap<String, OwnedVariant>) = m1.body().deserialize().map_err(err)?;
    if c1 != 0 {
        return Err("Couldn't start Wayland screen sharing.".into());
    }
    let session_path = r1.get("session_handle")
        .and_then(|v| v.downcast_ref::<&str>().ok().map(str::to_owned).or_else(|| v.downcast_ref::<&zbus::wire::ObjectPath<'_>>().ok().map(|o| o.to_string())))
        .ok_or("portal gave no ScreenCast session handle")?;

    // 2. SelectSources (MONITOR + EMBEDDED cursor + persist_mode=2 across restarts)
    let (tok2, req2_path) = next_req("select");
    let req2 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req2_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans2 = std::pin::pin!(req2.receive_signal("Response").await.map_err(err)?);
    let mut opts2: HashMap<&str, V> = HashMap::new();
    let saved_tok = read_screencast_token();
    opts2.insert("handle_token", V::from(tok2.as_str()));
    opts2.insert("types", V::from(1u32));
    opts2.insert("multiple", V::from(false));
    opts2.insert("cursor_mode", V::from(2u32));
    opts2.insert("persist_mode", V::from(2u32));
    if let Some(ref rt) = saved_tok {
        opts2.insert("restore_token", V::from(rt.as_str()));
    }
    let sess_obj = zbus::wire::ObjectPath::try_from(session_path.as_str()).map_err(|_| "bad session path".to_string())?;
    let _: OwnedObjectPath = portal.call("SelectSources", &(&sess_obj, opts2)).await.map_err(err)?;
    let m2 = within(Duration::from_secs(5), std::future::poll_fn(|cx| ans2.as_mut().poll_next(cx)))
        .await.ok_or("ScreenCast SelectSources timed out")?.ok_or("ScreenCast SelectSources closed")?;
    let (c2, _): (u32, HashMap<String, OwnedVariant>) = m2.body().deserialize().map_err(err)?;
    if c2 != 0 {
        return Err("Couldn't select display for screen sharing.".into());
    }

    // 3. Start (silent if restore_token is valid; otherwise one-time share permission dialog)
    let (tok3, req3_path) = next_req("start");
    let req3 = Proxy::new(&conn, "org.freedesktop.portal.Desktop", req3_path, "org.freedesktop.portal.Request").await.map_err(err)?;
    let mut ans3 = std::pin::pin!(req3.receive_signal("Response").await.map_err(err)?);
    let mut opts3: HashMap<&str, V> = HashMap::new();
    opts3.insert("handle_token", V::from(tok3.as_str()));
    let _: OwnedObjectPath = portal.call("Start", &(&sess_obj, "", opts3)).await.map_err(err)?;
    let m3 = within(Duration::from_secs(45), std::future::poll_fn(|cx| ans3.as_mut().poll_next(cx)))
        .await.ok_or("Screen sharing confirmation timed out.")?.ok_or("Screen sharing confirmation cancelled.")?;
    let (c3, r3): (u32, HashMap<String, OwnedVariant>) = m3.body().deserialize().map_err(err)?;
    if c3 != 0 {
        return Err("Screen sharing wasn't allowed (share dialog cancelled or denied).".into());
    }
    if let Some(rt) = r3.get("restore_token").and_then(|v| v.downcast_ref::<&str>().ok()) {
        save_screencast_token(rt);
    }
    let node_id = r3.get("streams")
        .and_then(|v| v.downcast_ref::<&zbus::wire::Array<'_>>().ok())
        .and_then(|arr| arr.iter().next())
        .and_then(|el| el.downcast_ref::<&zbus::wire::Structure<'_>>().ok())
        .and_then(|st| st.fields().first())
        .and_then(|f| f.downcast_ref::<u32>().ok())
        .ok_or("ScreenCast portal returned no PipeWire stream")?;

    // 4. OpenPipeWireRemote
    let empty: HashMap<&str, V> = HashMap::new();
    let pw_fd: zbus::OwnedFd = portal.call("OpenPipeWireRemote", &(&sess_obj, empty)).await.map_err(err)?;
    Ok((conn, session_path, node_id, pw_fd))
}

fn start_screencast(allow_prompt: bool) -> Result<PathBuf, String> {
    if is_screencast_alive() {
        let p = live_frame_path();
        if p.is_file() {
            return Ok(p);
        }
    }
    if !allow_prompt && read_screencast_token().is_none() {
        return Err("no saved screencast permission yet".into());
    }
    let (conn, _sess_path, node_id, pw_fd) = zbus::block_on(open_screencast_portal())?;
    let out = live_frame_path();
    let _ = std::fs::remove_file(&out);
    let std_fd: std::os::fd::OwnedFd = pw_fd.into();
    let mut child = std::process::Command::new("python3")
        .arg("-c")
        .arg(PY_PIPEWIRE_WORKER)
        .arg(node_id.to_string())
        .arg(out.to_string_lossy().as_ref())
        .stdin(std::process::Stdio::from(std_fd))
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("ScreenCast pipeline couldn't start (needs python3 + GStreamer pipewiresrc): {e}"))?;

    // Wait up to 4s for READY from worker
    if let Some(stdout) = child.stdout.take() {
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        let mut reader = std::io::BufReader::new(stdout);
        let mut line = String::new();
        while std::time::Instant::now() < deadline {
            if out.is_file() && std::fs::metadata(&out).is_ok_and(|m| m.len() > 0) {
                break;
            }
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        let _ = reader.read_line(&mut line);
    }
    if !out.is_file() || std::fs::metadata(&out).is_ok_and(|m| m.len() == 0) {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Wayland screen stream failed to capture a frame (make sure gstreamer1.0-pipewire and python3-gi are installed).".into());
    }
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let _keep = conn;
        let _ = rx.recv();
    });
    if let Ok(mut g) = screencast_lock().lock() {
        if let Some(mut old) = g.child.take() {
            let _ = old.kill();
            let _ = old.wait();
        }
        g.keepalive = Some(tx);
        g.child = Some(child);
    }
    Ok(out)
}

pub(crate) fn set_live_stream(on: bool) {
    if !on {
        stop_screencast();
        return;
    }
    if session() == Session::Wayland && !is_screencast_alive() && read_screencast_token().is_some() {
        std::thread::spawn(|| {
            let _ = start_screencast(false);
        });
    }
}

fn b64_encode(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let b0 = c[0] as usize;
        let b1 = *c.get(1).unwrap_or(&0) as usize;
        let b2 = *c.get(2).unwrap_or(&0) as usize;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[(n >> 18) & 63] as char);
        out.push(T[(n >> 12) & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n & 63] as char } else { '=' });
    }
    out
}

pub(crate) fn live_frame(app: &AppHandle, id: Value) {
    let app2 = app.clone();
    if session() == Session::X11 {
        let _ = app.run_on_main_thread(move || {
            let b64 = grab_root().and_then(|shot| {
                let (w, h) = fit(shot.width(), shot.height(), 1280);
                let out = if (w, h) == (shot.width(), shot.height()) { Some(shot) } else { shot.scale_simple(w, h, gtk::gdk_pixbuf::InterpType::Bilinear) };
                let out = out.ok_or_else(|| "resize failed".to_string())?;
                out.save_to_bufferv("jpeg", &[("quality", "75")]).map_err(|e| e.to_string())
            }).map(|buf| b64_encode(&buf));
            let msg = match b64 {
                Ok(data) => json!({ "type": "live_frame_done", "id": id, "ok": true, "data": data }),
                Err(e) => json!({ "type": "live_frame_done", "id": id, "ok": false, "error": e }),
            };
            crate::to_sidecar(&app2, &msg);
        });
        return;
    }
    std::thread::spawn(move || {
        let path = if is_screencast_alive() && live_frame_path().is_file() {
            Ok(live_frame_path())
        } else if let Some(p) = cli_wayland_screenshot() {
            Ok(p)
        } else {
            Err("no silent capture active".to_string())
        };
        let b64 = path.and_then(|p| {
            let bytes = if p == live_frame_path() {
                std::fs::read(&p).map_err(|e| e.to_string())
            } else {
                let pb = gtk::gdk_pixbuf::Pixbuf::from_file(&p).map_err(|e| e.to_string())?;
                remove_portal_file(&p);
                let (w, h) = fit(pb.width(), pb.height(), 1280);
                let out = if (w, h) == (pb.width(), pb.height()) { Some(pb) } else { pb.scale_simple(w, h, gtk::gdk_pixbuf::InterpType::Bilinear) };
                out.ok_or_else(|| "resize failed".to_string())?.save_to_bufferv("jpeg", &[("quality", "75")]).map_err(|e| e.to_string())
            }?;
            Ok(b64_encode(&bytes))
        });
        let msg = match b64 {
            Ok(data) => json!({ "type": "live_frame_done", "id": id, "ok": true, "data": data }),
            Err(e) => json!({ "type": "live_frame_done", "id": id, "ok": false, "error": e }),
        };
        crate::to_sidecar(&app2, &msg);
    });
}

async fn portal_screenshot_mode(interactive: bool, limit: Duration) -> Result<PathBuf, String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use futures_core::Stream;
    use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant as V};
    static N: AtomicU32 = AtomicU32::new(0);
    const NO_PORTAL: &str = "This desktop has no screenshot portal (install xdg-desktop-portal and the one for your desktop, e.g. xdg-desktop-portal-gnome, -kde or -wlr).";
    let err = |e: zbus::Error| e.to_string();
    let conn = Connection::session().await.map_err(err)?;
    let token = format!("nova_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let me = conn.unique_name().map(|n| n.to_string()).ok_or("no session bus name")?;
    // Listen for the answer before asking, so a quick one isn't missed.
    let request = Proxy::new(&conn, "org.freedesktop.portal.Desktop", portal_request_path(&me, &token), "org.freedesktop.portal.Request").await.map_err(err)?;
    let answers = request.receive_signal("Response").await.map_err(err)?;
    let mut answers = std::pin::pin!(answers);
    let portal = Proxy::new(&conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Screenshot").await.map_err(err)?;
    let mut options: HashMap<&str, V> = HashMap::new();
    options.insert("handle_token", V::from(token.as_str()));
    options.insert("interactive", V::from(interactive));
    options.insert("modal", V::from(false));
    let handle_res: Result<OwnedObjectPath, zbus::Error> = within(limit, portal.call("Screenshot", &("", options)))
        .await
        .ok_or("The desktop didn't answer the screenshot request.")?;
    let _handle = handle_res.map_err(|e| match e {
        zbus::Error::MethodError(..) | zbus::Error::InterfaceNotFound => NO_PORTAL.to_string(),
        e => format!("{NO_PORTAL} ({e})"),
    })?;
    let next = std::future::poll_fn(|cx| answers.as_mut().poll_next(cx));
    let msg = within(limit, next).await.ok_or("The desktop didn't answer the screenshot request.")?.ok_or("The screenshot request was dropped.")?;
    let (code, results): (u32, HashMap<String, OwnedVariant>) = msg.body().deserialize().map_err(err)?;
    if code != 0 {
        return Err(if code == 1 { "The screenshot wasn't allowed (the desktop asked, and the answer was no).".into() } else { "The desktop couldn't take the screenshot.".into() });
    }
    let uri = results.get("uri").and_then(|v| v.downcast_ref::<&str>().ok()).ok_or("the portal sent no picture")?;
    file_uri_path(uri).ok_or_else(|| "the portal sent a link that isn't a file".to_string())
}

/// Awaits `fut`, or gives up (None) once `limit` has passed. A plain thread keeps the time, as zbus's runtime
/// timer isn't public.
async fn within<T>(limit: Duration, fut: impl std::future::Future<Output = T>) -> Option<T> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::task::{Poll, Waker};
    let alarm = Arc::new((AtomicBool::new(false), Mutex::new(None::<Waker>)));
    let timer = alarm.clone();
    std::thread::spawn(move || {
        std::thread::sleep(limit);
        timer.0.store(true, Ordering::Release);
        if let Some(w) = timer.1.lock().unwrap_or_else(|e| e.into_inner()).take() {
            w.wake();
        }
    });
    let mut fut = std::pin::pin!(fut);
    std::future::poll_fn(|cx| {
        if let Poll::Ready(v) = fut.as_mut().poll(cx) {
            return Poll::Ready(Some(v));
        }
        // The waker goes in before the flag is read, so a timer that fires in between still wakes this.
        *alarm.1.lock().unwrap_or_else(|e| e.into_inner()) = Some(cx.waker().clone());
        if alarm.0.load(Ordering::Acquire) { Poll::Ready(None) } else { Poll::Pending }
    })
    .await
}

/// Overlays go clear for a moment so Nova isn't in its own screenshot (macOS and Windows leave them out of
/// captures instead). Main thread only.
fn fade_overlays(app: &AppHandle, opacity: f64) {
    use gtk::prelude::WidgetExt;
    for (label, w) in app.webview_windows() {
        if crate::is_overlay(&label) {
            if let Ok(g) = w.gtk_window() {
                g.set_opacity(opacity);
            }
        }
    }
}

/// The sidecar's take_screenshot: the whole desktop into `file` (a JPEG, shrunk to Claude's cap). Replies
/// screenshot_done with the picture's size in pixels and the part of the desktop it covers (in the overlay's
/// points), or with what went wrong. Main thread only.
pub(crate) fn screenshot(app: &AppHandle, id: Value, file: String) {
    let done = |app: &AppHandle, id: &Value, r: Result<(i32, i32), String>| {
        let msg = match r {
            Ok((w, h)) => json!({ "type": "screenshot_done", "id": id, "ok": true, "pixels": [w, h], "bounds": desktop_bounds(app) }),
            Err(e) => json!({ "type": "screenshot_done", "id": id, "ok": false, "error": e }),
        };
        crate::to_sidecar(app, &msg);
    };
    // Long enough for the compositor to draw a frame without the overlays.
    const CLEAR: Duration = Duration::from_millis(150);
    fade_overlays(app, 0.0);
    let app = app.clone();
    if session() == Session::X11 {
        gtk::glib::timeout_add_local_once(CLEAR, move || {
            let shot = grab_root();
            fade_overlays(&app, 1.0);
            done(&app, &id, shot.and_then(|p| save_fitted(&p, &file)));
        });
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(CLEAR);
        let shot = portal_screenshot();
        let r = shot.and_then(|path| {
            let loaded = gtk::gdk_pixbuf::Pixbuf::from_file(&path).map_err(|e| e.to_string());
            // The portal keeps its picture (in Pictures, on most desktops): this one was only for the question asked.
            remove_portal_file(&path);
            loaded.and_then(|p| save_fitted(&p, &file))
        });
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            let final_r = match r {
                Ok(px) => Ok(px),
                Err(e) => grab_root().and_then(|p| save_fitted(&p, &file)).map_err(|_| e),
            };
            fade_overlays(&app2, 1.0);
            done(&app2, &id, final_r);
        });
    });
}

fn remove_portal_file(path: &Path) {
    if path != live_frame_path() && path.is_file() {
        let _ = std::fs::remove_file(path);
    }
}

// ---------- clipboard ----------

/// Copies text through GTK (no xclip or wl-copy needed; XWayland hands it on to Wayland apps). Main thread only.
pub(crate) fn set_clipboard(text: &str) {
    let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    clipboard.set_text(text);
    clipboard.store();
}

// ---------- Open at Login, updates ----------

/// The AppImage this copy runs from (the AppImage runtime sets APPIMAGE to the file), if it is one.
pub(crate) fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file())
}

/// A program path as one quoted argument of a desktop entry's Exec line. Inside the quotes, `"`, `` ` ``, `$` and
/// `\` take a backslash, and every backslash is doubled again because Exec is a string value; `%` starts a field
/// code, so it's doubled too. None for a path a desktop entry can't hold (a line break).
fn exec_quoted(path: &str) -> Option<String> {
    if path.is_empty() || path.contains(['\n', '\r']) {
        return None;
    }
    let mut out = String::from("\"");
    for c in path.chars() {
        match c {
            '"' | '`' | '$' => {
                out.push_str("\\\\");
                out.push(c);
            }
            '\\' => out.push_str("\\\\\\\\"),
            '%' => out.push_str("%%"),
            c => out.push(c),
        }
    }
    out.push('"');
    Some(out)
}

/// The XDG autostart entry that starts Nova when the user logs in.
fn autostart_entry(program: &str) -> Option<String> {
    let exec = exec_quoted(program)?;
    Some(format!("[Desktop Entry]\nType=Application\nName=Nova\nComment=AI desktop companion\nExec={exec}\nIcon=nova\nStartupWMClass=nova\nTerminal=false\nX-GNOME-Autostart-enabled=true\nX-GNOME-Autostart-Delay=8\n"))
}

/// Whether an autostart entry is switched on: desktops' own "startup apps" settings switch one off by adding
/// Hidden=true (or GNOME's own key) rather than deleting it.
fn autostart_on(entry: &str) -> bool {
    !entry.lines().map(|l| l.trim().to_ascii_lowercase().replace(' ', "")).any(|l| l == "hidden=true" || l == "x-gnome-autostart-enabled=false")
}

fn autostart_dir() -> Option<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p| p.is_absolute()).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(config.join("autostart"))
}

fn autostart_file() -> Option<PathBuf> {
    Some(autostart_dir()?.join("nova.desktop"))
}

/// Before the rename the entry was roamies.desktop, starting the old roamies binary: it's replaced by nova.desktop
/// (switched on only if the old one was, and only when there's no new one yet) and removed, so login never starts the
/// old file. Returns whether the new entry should be written.
fn replace_old_autostart(dir: &std::path::Path) -> bool {
    let old = dir.join("roamies.desktop");
    let Ok(entry) = std::fs::read_to_string(&old) else { return false };
    let _ = std::fs::remove_file(&old);
    autostart_on(&entry) && !dir.join("nova.desktop").exists()
}

/// Open at Login: an entry in ~/.config/autostart, which GNOME, KDE and the other XDG desktops all run. It starts
/// the AppImage file when this is one (its inner binary lives in a mount that's gone after it quits), else this
/// binary. `set`: None just reports. Returns (supported, on).
pub(crate) fn login_item(set: Option<bool>, installed: bool) -> (bool, bool) {
    let program = appimage().or_else(|| std::env::current_exe().ok());
    let (Some(file), Some(entry)) = (autostart_file(), program.and_then(|p| autostart_entry(&p.to_string_lossy()))) else { return (false, false) };
    if !installed {
        return (false, false);
    }
    let set = match (set, autostart_dir().is_some_and(|d| replace_old_autostart(&d))) {
        (None, true) => Some(true),
        (set, _) => set,
    };
    match set {
        Some(true) => {
            if let Some(dir) = file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(e) = std::fs::write(&file, entry) {
                eprintln!("open at login: {e}");
            }
        }
        Some(false) => {
            let _ = std::fs::remove_file(&file);
        }
        None => {}
    }
    (true, std::fs::read_to_string(&file).is_ok_and(|e| autostart_on(&e)))
}

/// The program as a shell word, for commands people bind to keys (`<this> --talk`): plain `nova` when that's
/// what the package installed on PATH, else the AppImage or binary's full path, single-quoted if it needs it.
fn launch_word(program: &str) -> String {
    if program == "/usr/bin/nova" || program == "/usr/local/bin/nova" {
        return "nova".into();
    }
    if program.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c)) {
        return program.into();
    }
    format!("'{}'", program.replace('\'', "'\\''"))
}

pub(crate) fn launch_command() -> String {
    let program = appimage().or_else(|| std::env::current_exe().ok()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "nova".into());
    launch_word(&program)
}

/// Where a copy installed from a .deb or .rpm gets its update: the package manager owns those files, so the app
/// can't swap itself as an AppImage can.
pub(crate) fn open_releases_page() {
    let _ = std::process::Command::new("xdg-open").arg("https://github.com/CipherSatoru/Nova/releases/latest").stdin(std::process::Stdio::null()).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_old_autostart_entry_is_replaced() {
        let dir = std::env::temp_dir().join(format!("nova-autostart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!replace_old_autostart(&dir), "no old entry: nothing to do");
        std::fs::write(dir.join("roamies.desktop"), "[Desktop Entry]\nExec=roamies\n").unwrap();
        assert!(replace_old_autostart(&dir), "an old entry that was on: write the new one");
        assert!(!dir.join("roamies.desktop").exists(), "and the old one is gone");
        std::fs::write(dir.join("roamies.desktop"), "[Desktop Entry]\nExec=roamies\nHidden=true\n").unwrap();
        assert!(!replace_old_autostart(&dir), "switched off stays off");
        assert!(!dir.join("roamies.desktop").exists());
        std::fs::write(dir.join("roamies.desktop"), "[Desktop Entry]\nExec=roamies\n").unwrap();
        std::fs::write(dir.join("nova.desktop"), "[Desktop Entry]\nExec=nova\nHidden=true\n").unwrap();
        assert!(!replace_old_autostart(&dir), "an existing new entry is kept as it is");
        assert!(!dir.join("roamies.desktop").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_overlay_is_unmanaged_on_cosmic_only() {
        assert!(unmanaged_for(Some("COSMIC"), None));
        assert!(unmanaged_for(Some("pop:COSMIC"), None), "a desktop list");
        assert!(!unmanaged_for(Some("GNOME"), None));
        assert!(!unmanaged_for(Some("KDE"), None));
        assert!(!unmanaged_for(None, None));
        assert!(!unmanaged_for(Some("COSMIC"), Some("0")), "switched off by hand");
        assert!(unmanaged_for(Some("KDE"), Some("1")), "switched on by hand");
    }

    #[test]
    fn x11_key_state_maps_to_the_tap_bits() {
        use crate::tap::{COMMAND, CONTROL, OPTION, OTHER_MOD, SHIFT};
        assert_eq!(mods_from_x11(0x04 | 0x01), CONTROL | SHIFT);
        assert_eq!(mods_from_x11(0x08 | 0x40), OPTION | COMMAND);
        assert_eq!(mods_from_x11(0x04 | 0x80), CONTROL | OTHER_MOD, "AltGr is a modifier no pair uses");
        // Caps Lock (2), Num Lock (16) and the mouse buttons (0x100 and up) are not modifiers held.
        assert_eq!(mods_from_x11(0x02 | 0x10 | 0x100), 0);
        // Keycode 37 (left Control) is in the modifier map; keycode 38 ("a") is not.
        let mut keymap = [0u8; 32];
        keymap[37 / 8] |= 1 << (37 % 8);
        assert!(!other_key(&keymap, &[37, 50]));
        keymap[38 / 8] |= 1 << (38 % 8);
        assert!(other_key(&keymap, &[37, 50]));
    }

    #[test]
    fn the_autostart_entry_quotes_the_program() {
        let e = autostart_entry("/home/kai/Apps/Nova 0.1.33.AppImage").expect("an entry");
        assert!(e.starts_with("[Desktop Entry]\nType=Application\nName=Nova\n"));
        assert!(e.contains("\nExec=\"/home/kai/Apps/Nova 0.1.33.AppImage\"\n"), "{e}");
        assert_eq!(exec_quoted("/usr/bin/nova").as_deref(), Some("\"/usr/bin/nova\""));
        // Characters a shell or the desktop would act on stay literal.
        assert_eq!(exec_quoted("/opt/a$b/50%/q\"t/b`t").as_deref(), Some("\"/opt/a\\\\$b/50%%/q\\\\\"t/b\\\\`t\""));
        assert_eq!(exec_quoted("/opt/back\\slash").as_deref(), Some("\"/opt/back\\\\\\\\slash\""));
        assert_eq!(exec_quoted("/opt/two\nlines"), None);
        assert_eq!(autostart_entry(""), None);
    }

    #[test]
    fn the_command_to_bind_names_this_copy() {
        assert_eq!(launch_word("/usr/bin/nova"), "nova", "the package's own command");
        assert_eq!(launch_word("/home/kai/Apps/Nova_0.1.33_amd64.AppImage"), "/home/kai/Apps/Nova_0.1.33_amd64.AppImage");
        assert_eq!(launch_word("/home/kai/My Apps/Nova.AppImage"), "'/home/kai/My Apps/Nova.AppImage'");
        assert_eq!(launch_word("/home/kai/it's/Nova"), "'/home/kai/it'\\''s/Nova'");
    }

    #[test]
    fn an_entry_the_desktop_switched_off_counts_as_off() {
        assert!(autostart_on(&autostart_entry("/usr/bin/nova").unwrap()));
        assert!(!autostart_on("[Desktop Entry]\nExec=nova\nHidden=true\n"));
        assert!(!autostart_on("[Desktop Entry]\nExec=nova\nX-GNOME-Autostart-enabled=false\n"));
        assert!(!autostart_on("[Desktop Entry]\nHidden = True\n"));
        assert!(autostart_on("[Desktop Entry]\nHidden=false\n"));
    }

    #[test]
    fn screenshots_shrink_to_the_cap_and_never_grow() {
        assert_eq!(fit(1920, 1080, 1568), (1568, 882));
        assert_eq!(fit(3840, 2160, 1568), (1568, 882));
        assert_eq!(fit(1080, 2400, 1568), (706, 1568), "a tall one is capped by its height");
        assert_eq!(fit(1568, 900, 1568), (1568, 900));
        assert_eq!(fit(800, 600, 1568), (800, 600), "small ones stay as they are");
        assert_eq!(fit(5000, 1, 1568), (1568, 1), "never down to nothing");
        assert_eq!(fit(0, 0, 1568), (0, 0));
    }

    #[test]
    fn the_desktop_is_the_rectangle_round_every_screen() {
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0]]), [0.0, 0.0, 1920.0, 1080.0]);
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0], [1920.0, 0.0, 2560.0, 1440.0]]), [0.0, 0.0, 4480.0, 1440.0]);
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0], [-1280.0, 56.0, 1280.0, 1024.0]]), [-1280.0, 0.0, 3200.0, 1080.0], "a screen to the left");
        assert_eq!(union_bounds(&[]), [0.0; 4]);
    }

    #[test]
    fn the_portal_answers_on_a_path_made_from_the_bus_name_and_token() {
        assert_eq!(portal_request_path(":1.42", "nova_7_0"), "/org/freedesktop/portal/desktop/request/1_42/nova_7_0");
        assert_eq!(portal_request_path(":1.1024", "t"), "/org/freedesktop/portal/desktop/request/1_1024/t");
    }

    #[test]
    fn only_file_links_become_paths() {
        assert_eq!(file_uri_path("file:///home/kai/Pictures/Screenshot%20from%202026.png"), Some(PathBuf::from("/home/kai/Pictures/Screenshot from 2026.png")));
        assert_eq!(file_uri_path("file://localhost/tmp/a.png"), Some(PathBuf::from("/tmp/a.png")));
        assert_eq!(file_uri_path("file:///tmp/100%.png"), Some(PathBuf::from("/tmp/100%.png")), "a stray percent sign stays");
        assert_eq!(file_uri_path("file:///tmp/caf%C3%A9.png"), Some(PathBuf::from("/tmp/café.png")));
        assert_eq!(file_uri_path("https://example.com/a.png"), None);
        assert_eq!(file_uri_path("file://otherhost/tmp/a.png"), None);
        assert_eq!(file_uri_path("/tmp/a.png"), None);
    }

    #[test]
    fn click_areas_become_whole_pixel_rectangles() {
        assert_eq!(hit_rects(&[10.4, 20.6, 30.2, 40.0, 0.0, 0.0, 5.0, 5.0]), vec![(10, 20, 31, 40), (0, 0, 5, 5)]);
        assert_eq!(hit_rects(&[]), vec![]);
        // A trailing partial rectangle, an empty one and bad numbers are dropped.
        assert_eq!(hit_rects(&[1.0, 2.0, 3.0, 4.0, 9.0, 9.0]), vec![(1, 2, 3, 4)]);
        assert_eq!(hit_rects(&[1.0, 2.0, 0.0, 4.0, f64::NAN, 0.0, 5.0, 5.0, 0.0, 0.0, f64::INFINITY, 5.0, 0.0, 0.0, 1e9, 5.0]), vec![]);
        assert_eq!(hit_rects(&[-8.0, -8.0, 40.0, 40.0]), vec![(-8, -8, 40, 40)], "a pad can reach past the edge");
        assert_eq!(hit_rects(&[1.0; 4 * 1000]).len(), 600);
    }

    #[test]
    fn focus_is_asked_for_as_a_taskbar_would() {
        assert_eq!(activation_request()[0], 2, "source 2 (pager), which focus-stealing prevention lets through");
        assert_eq!(activation_request()[1], 0, "no timestamp");
    }

    #[test]
    fn the_session_is_wayland_when_either_sign_says_so() {
        assert_eq!(session_from(Some("x11"), None), Session::X11);
        assert_eq!(session_from(None, None), Session::X11, "Xvfb and bare X servers set nothing");
        assert_eq!(session_from(Some("x11"), Some("")), Session::X11);
        assert_eq!(session_from(Some("wayland"), Some("wayland-0")), Session::Wayland);
        assert_eq!(session_from(None, Some("wayland-1")), Session::Wayland);
        assert_eq!(session_from(Some("Wayland"), None), Session::Wayland);
        assert_eq!(session_from(Some("tty"), Some("wayland-0")), Session::Wayland, "a compositor started from a console");
    }
}
