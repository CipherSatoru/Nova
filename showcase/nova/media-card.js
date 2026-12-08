// Floating inline Media Card (images & playable videos right on screen, without opening a full browser).
// Styled in Nova's stepped dark-glass palette, draggable by header, closable with Esc/button, and wired into
// overlay hit-testing (Nova.mediaRect / Nova.mediaHit) so clicks work on macOS, Windows, and Linux Wayland/X11.
(() => {
  const R = window.Nova;
  if (!R || typeof document === 'undefined') return;

  const css = `
.nmc { --ink: #e8fffa; --ink-2: #a8d4cc; --accent: #78ffe2; --line: #39a896; --s: 2px;
  --notch: polygon(
    calc(var(--s) * 2) 0, calc(100% - var(--s) * 2) 0, calc(100% - var(--s) * 2) var(--s), calc(100% - var(--s)) var(--s),
    calc(100% - var(--s)) calc(var(--s) * 2), 100% calc(var(--s) * 2), 100% calc(100% - var(--s) * 2),
    calc(100% - var(--s)) calc(100% - var(--s) * 2), calc(100% - var(--s)) calc(100% - var(--s)),
    calc(100% - var(--s) * 2) calc(100% - var(--s)), calc(100% - var(--s) * 2) 100%, calc(var(--s) * 2) 100%,
    calc(var(--s) * 2) calc(100% - var(--s)), var(--s) calc(100% - var(--s)), var(--s) calc(100% - var(--s) * 2),
    0 calc(100% - var(--s) * 2), 0 calc(var(--s) * 2), var(--s) calc(var(--s) * 2), var(--s) var(--s), calc(var(--s) * 2) var(--s));
  position: fixed; left: 0; top: 0; z-index: 8; max-width: min(560px, calc(100vw - 32px));
  box-sizing: border-box; padding: 2px; background: var(--line); clip-path: var(--notch);
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.55); will-change: transform;
  opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .16s ease, visibility 0s .16s; }
.nmc.on { opacity: 1; visibility: visible; pointer-events: auto; transition: opacity .16s ease; }
.nmc-in { background: rgba(6, 19, 22, 0.96); color: var(--ink); clip-path: var(--notch); overflow: hidden;
  font: 500 12px/1.4 "Martian Mono", ui-monospace, Menlo, monospace; }
.nmc-head { display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px 7px 12px; border-bottom: 1px solid rgba(120, 255, 226, 0.18); cursor: grab; user-select: none; }
.nmc-head:active { cursor: grabbing; }
.nmc-title { font: 700 12.5px/1.2 "Doto", "Martian Mono", monospace; color: var(--accent);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nmc-btns { display: flex; align-items: center; gap: 6px; flex: none; }
.nmc-btn { border: 1px solid rgba(120, 255, 226, 0.32); background: rgba(120, 255, 226, 0.08); color: var(--ink);
  font: 600 11px/1 "Martian Mono", monospace; padding: 4px 8px; cursor: pointer; border-radius: 3px; }
.nmc-btn:hover { background: rgba(120, 255, 226, 0.2); border-color: var(--accent); }
.nmc-body { padding: 10px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.nmc-img { display: block; max-width: min(532px, calc(100vw - 56px)); max-height: min(420px, calc(100vh - 150px));
  width: auto; height: auto; border-radius: 6px; background: rgba(0,0,0,0.35); object-fit: contain; }
.nmc-vid { display: block; width: min(520px, calc(100vw - 56px)); max-height: min(380px, calc(100vh - 160px));
  border-radius: 6px; background: #000; }
.nmc-frame { display: block; width: min(520px, calc(100vw - 56px)); height: min(296px, calc(100vh - 170px));
  border: 0; border-radius: 6px; background: #000; }
.nmc-foot { width: 100%; display: flex; justify-content: space-between; align-items: baseline; gap: 10px;
  font-size: 11px; color: var(--ink-2); }
.nmc-cap { overflow-wrap: anywhere; }
.nmc-cred { flex: none; opacity: 0.72; font-size: 10px; }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let el = null, body = null, titleEl = null, openBtn = null;
  let on = false, at = [48, 48], drag = null, openHref = null, onOpen = null;

  const clampPos = (x, y) => {
    const w = el?.offsetWidth || 420, h = el?.offsetHeight || 320;
    const S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
    const mx = Math.max(S.left + 12, Math.min(x, innerWidth - S.right - w - 12));
    const my = Math.max(S.top + 12, Math.min(y, innerHeight - S.bottom - h - 12));
    return [Math.round(mx), Math.round(my)];
  };
  const place = (p) => { at = p; if (el) el.style.transform = `translate(${p[0]}px, ${p[1]}px)`; };

  const build = () => {
    if (el) return;
    el = document.createElement('div');
    el.className = 'nmc';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Nova media viewer');
    const inner = document.createElement('div');
    inner.className = 'nmc-in';
    const head = document.createElement('div');
    head.className = 'nmc-head';
    titleEl = document.createElement('span');
    titleEl.className = 'nmc-title';
    const btns = document.createElement('span');
    btns.className = 'nmc-btns';
    openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'nmc-btn';
    openBtn.textContent = 'Open';
    openBtn.addEventListener('click', (e) => { e.stopPropagation(); if (openHref) onOpen?.(openHref); });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'nmc-btn';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'Close media viewer');
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); api.close(); });
    btns.append(openBtn, closeBtn);
    head.append(titleEl, btns);
    body = document.createElement('div');
    body.className = 'nmc-body';
    inner.append(head, body);
    el.appendChild(inner);
    document.body.appendChild(el);

    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      drag = { dx: e.clientX - at[0], dy: e.clientY - at[1] };
      head.setPointerCapture?.(e.pointerId);
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      place(clampPos(e.clientX - drag.dx, e.clientY - drag.dy));
    });
    head.addEventListener('pointerup', () => { drag = null; });
    head.addEventListener('pointercancel', () => { drag = null; });
  };

  const api = {
    get isOpen() { return on; },
    show(m, opts = {}) {
      build();
      onOpen = opts.onOpen || null;
      openHref = m.openUrl || null;
      openBtn.style.display = openHref ? '' : 'none';
      titleEl.textContent = m.title || (m.media === 'video' ? 'Video' : 'Image');
      body.innerHTML = '';

      if (m.media === 'embed' && m.src) {
        const fr = document.createElement('iframe');
        fr.className = 'nmc-frame';
        fr.src = m.src;
        fr.allow = 'autoplay; encrypted-media; picture-in-picture';
        fr.allowFullscreen = true;
        fr.referrerPolicy = 'strict-origin-when-cross-origin';
        body.appendChild(fr);
      } else if (m.media === 'video' && m.src) {
        const vid = document.createElement('video');
        vid.className = 'nmc-vid';
        vid.src = m.src;
        vid.controls = true;
        vid.autoplay = m.autoplay !== false;
        vid.playsInline = true;
        vid.loop = !!m.loop;
        body.appendChild(vid);
      } else if (m.src) {
        const img = document.createElement('img');
        img.className = 'nmc-img';
        img.src = m.src;
        img.alt = m.caption || m.title || 'Image';
        img.addEventListener('load', () => { if (on) place(clampPos(at[0], at[1])); });
        body.appendChild(img);
      }

      if (m.caption || m.credit) {
        const foot = document.createElement('div');
        foot.className = 'nmc-foot';
        const cap = document.createElement('span');
        cap.className = 'nmc-cap';
        cap.textContent = m.caption || '';
        const cred = document.createElement('span');
        cred.className = 'nmc-cred';
        cred.textContent = m.credit || '';
        foot.append(cap, cred);
        body.appendChild(foot);
      }

      on = true;
      el.classList.add('on');
      // Place gently on the right side of the screen (clear of the user's cursor / center work).
      const w = el.offsetWidth || 440, h = el.offsetHeight || 340;
      const S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
      const initX = Math.max(S.left + 24, innerWidth - S.right - w - 32);
      const initY = Math.max(S.top + 32, Math.round((innerHeight - h) * 0.25));
      place(clampPos(initX, initY));
    },
    close() {
      if (!on || !el) return;
      on = false;
      el.classList.remove('on');
      // Stop audio/video immediately when dismissed.
      if (body) body.innerHTML = '';
    },
  };

  R.mediaCard = api;
  R.mediaRect = () => {
    if (!on || !el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? [r.left, r.top, r.width, r.height] : null;
  };
  R.mediaHit = (x, y) => {
    const r = R.mediaRect();
    return !!r && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
  };
})();
