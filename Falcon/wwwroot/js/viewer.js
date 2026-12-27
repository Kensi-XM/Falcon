// Image viewer: pictures from the chat and FILES open over the page instead of a new tab,
// at full quality (the original file, drawn at the real size of the zoom - no blurry upscale).
//   zoom: mouse wheel, pinch, double click / double tap, + / - / 0 / 1, the buttons;
//   move: drag when zoomed in;  next / previous: ← →, the side buttons, a swipe;
//   close: Esc, ×, the phone's Back, a click next to the picture.
// Ctrl / middle click on a picture still opens it in a new tab (the links stay links).
import { h } from './dom.js';
import { t } from './i18n.js';

const MAX_SCALE = 8;       // 800%
const STEP = 1.25;         // one press of + / -
const SWIPE_PX = 60;       // a horizontal drag this long (at "fit") goes to the next picture
const DOUBLE_TAP_MS = 300;

let current = null; // the viewer on screen

/** A plain left click (Ctrl / Shift / middle click keep the browser's new tab / window). */
export const isPlainClick = (e) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

/**
 * Shows pictures over the page.
 * @param {{ url: string, name: string, download?: string }[]} items
 * @param {number} index the one to show first
 */
export function viewImages(items, index = 0) {
  if (!items.length || current) return;
  current = createViewer(items, Math.max(0, Math.min(index, items.length - 1)));
}

function createViewer(items, start) {
  let index = start;
  let img = null;
  let natW = 0, natH = 0;          // the picture's own size in pixels
  let fit = 1, scale = 1, x = 0, y = 0; // shown at x, y (stage pixels) with this zoom
  let closed = false;
  const pointers = new Map();      // pointerId -> { x, y } (stage coordinates)
  let gesture = null;
  let lastTap = null;
  const returnFocus = document.activeElement;

  const button = (label, title, onclick, cls = '') => h('button', {
    type: 'button', class: `btn btn-ghost iv-btn ${cls}`, title, 'aria-label': title, onclick,
  }, label);

  const name = h('span', { class: 'iv-name' });
  const counter = h('span', { class: 'muted iv-count' });
  const zoomLabel = h('span', { class: 'muted iv-zoom', 'aria-live': 'polite' });
  const download = h('a', { class: 'btn btn-ghost iv-btn', title: t('viewer.download'), 'aria-label': t('viewer.download') }, '⬇');
  const newTab = h('a', {
    class: 'btn btn-ghost iv-btn', target: '_blank', rel: 'noopener',
    title: t('viewer.newTab'), 'aria-label': t('viewer.newTab'),
  }, '↗');
  const closeBtn = button('×', t('viewer.close'), () => close(), 'iv-close');
  const prevBtn = button('‹', t('viewer.prev'), () => go(-1), 'iv-nav iv-prev');
  const nextBtn = button('›', t('viewer.next'), () => go(1), 'iv-nav iv-next');
  const status = h('div', { class: 'iv-status muted' });
  const stage = h('div', { class: 'iv-stage' });

  const dialog = h('dialog', { class: 'img-viewer', 'aria-label': t('viewer.title') },
    h('div', { class: 'iv-bar' },
      h('div', { class: 'iv-title' }, name, counter),
      h('div', { class: 'iv-tools' },
        button('−', t('viewer.zoomOut'), () => zoomBy(1 / STEP)),
        zoomLabel,
        button('+', t('viewer.zoomIn'), () => zoomBy(STEP)),
        button('⤢', t('viewer.fit'), () => reset()),
        button('1:1', t('viewer.actual'), () => zoomAt(1)),
        download, newTab, closeBtn)),
    stage);

  // ---------- geometry ----------
  const W = () => stage.clientWidth;
  const H = () => stage.clientHeight;
  const atFit = () => scale <= fit * 1.001;

  function apply() {
    if (!img || !natW) return;
    // Real width/height instead of transform: scale(): the browser draws the picture anew at
    // every zoom, so it stays sharp (a scaled layer can be a blurry enlarged bitmap).
    img.style.width = `${natW * scale}px`;
    img.style.height = `${natH * scale}px`;
    img.style.transform = `translate(${x}px, ${y}px)`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    stage.classList.toggle('iv-zoomed', !atFit());
  }

  // Smaller than the screen: centred. Larger: no empty space at the edges.
  function clamp() {
    const w = natW * scale, hh = natH * scale;
    x = w <= W() ? (W() - w) / 2 : Math.min(0, Math.max(W() - w, x));
    y = hh <= H() ? (H() - hh) / 2 : Math.min(0, Math.max(H() - hh, y));
  }

  /** The whole picture on screen; small pictures stay at 100% (never blown up). */
  function reset() {
    if (!natW) return;
    fit = Math.min(1, W() / natW, H() / natH);
    scale = fit;
    clamp();
    apply();
  }

  /** New zoom, keeping the point (cx, cy) of the stage where it is (default: the centre). */
  function zoomAt(next, cx = W() / 2, cy = H() / 2) {
    if (!natW) return;
    next = Math.min(Math.max(next, fit), Math.max(MAX_SCALE, fit));
    x = cx - (cx - x) * (next / scale);
    y = cy - (cy - y) * (next / scale);
    scale = next;
    clamp();
    apply();
  }

  const zoomBy = (factor, cx, cy) => zoomAt(scale * factor, cx, cy);

  // Double click / tap: in to 100% (or 2x the fit for small pictures), again: back to fit.
  function toggleZoom(cx, cy) {
    if (!atFit()) reset();
    else zoomAt(Math.max(1, fit * 2), cx, cy);
  }

  // ---------- pictures ----------
  function show(i) {
    index = (i + items.length) % items.length;
    const item = items[index];
    name.textContent = item.name;
    name.title = item.name;
    counter.textContent = items.length > 1 ? ` ${index + 1} / ${items.length}` : '';
    download.href = item.download ?? `${item.url}?download=true`;
    download.setAttribute('download', item.name);
    newTab.href = item.url;
    prevBtn.hidden = nextBtn.hidden = items.length < 2;
    zoomLabel.textContent = '';
    natW = natH = 0;

    status.textContent = t('viewer.loading');
    status.hidden = false;
    const next = h('img', { class: 'iv-img', alt: item.name, draggable: 'false', hidden: true });
    next.addEventListener('load', () => {
      if (closed || img !== next) return;
      natW = next.naturalWidth;
      natH = next.naturalHeight;
      status.hidden = true;
      next.hidden = false;
      reset();
    });
    next.addEventListener('error', () => {
      if (closed || img !== next) return;
      // A dropped Tor circuit: try again instead of a broken picture.
      status.replaceChildren(`✗ ${t('viewer.error')} `, button(t('viewer.retry'), t('viewer.retry'), () => show(index)));
    });
    img = next;
    stage.replaceChildren(next, status, prevBtn, nextBtn);
    next.src = item.url; // the chat already loaded it: comes from the browser cache
  }

  const go = (step) => { if (items.length > 1) show(index + step); };

  // ---------- mouse, touch, pen ----------
  const local = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = local(e);
    const lines = e.deltaMode === 1 ? 40 : 1; // Firefox scrolls in lines
    zoomBy(Math.exp(-e.deltaY * lines * 0.0015), p.x, p.y);
  }, { passive: false });

  let lastPointerType = 'mouse';
  stage.addEventListener('dblclick', (e) => {
    // Touch double taps are handled in pointerEnd (some phones send a dblclick too).
    if (e.target.closest('button') || lastPointerType !== 'mouse') return;
    const p = local(e);
    toggleZoom(p.x, p.y);
  });

  function startGesture() {
    const pts = [...pointers.values()];
    if (pts.length >= 2) {
      const [a, b] = pts;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      gesture = {
        type: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale,
        // the picture's point under the fingers (in picture pixels) stays under them
        px: (mid.x - x) / scale, py: (mid.y - y) / scale,
      };
    } else if (pts.length === 1) {
      gesture = { type: 'pan', sx: pts[0].x, sy: pts[0].y, x, y, moved: false, pinched: gesture?.type === 'pinch' };
    } else gesture = null;
  }

  stage.addEventListener('pointerdown', (e) => {
    lastPointerType = e.pointerType;
    if (e.target.closest('button, a') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    try { stage.setPointerCapture(e.pointerId); } catch { /* pointer already gone: still track it */ }
    pointers.set(e.pointerId, local(e));
    startGesture();
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId) || !gesture) return;
    pointers.set(e.pointerId, local(e));
    if (gesture.type === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const next = Math.min(Math.max(gesture.scale * Math.hypot(a.x - b.x, a.y - b.y) / gesture.dist, fit), Math.max(MAX_SCALE, fit));
      scale = next;
      x = mid.x - gesture.px * next;
      y = mid.y - gesture.py * next;
      clamp();
      apply();
    } else if (gesture.type === 'pan') {
      const p = pointers.get(e.pointerId);
      const dx = p.x - gesture.sx, dy = p.y - gesture.sy;
      if (Math.abs(dx) + Math.abs(dy) > 6) gesture.moved = true;
      if (!atFit()) {
        x = gesture.x + dx;
        y = gesture.y + dy;
        clamp();
        apply();
        stage.classList.add('iv-dragging');
      }
    }
  });

  function pointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e);
    const g = gesture;
    pointers.delete(e.pointerId);
    stage.classList.remove('iv-dragging');

    if (g?.type === 'pan' && pointers.size === 0 && e.type === 'pointerup') {
      const dx = p.x - g.sx, dy = p.y - g.sy;
      if (g.moved && !g.pinched && atFit() && Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
        go(dx < 0 ? 1 : -1); // swipe left = next
      } else if (!g.moved && !g.pinched) {
        const now = performance.now();
        const onPicture = e.target === img;
        if (e.pointerType !== 'mouse' && lastTap && now - lastTap.time < DOUBLE_TAP_MS &&
            Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
          clearTimeout(lastTap.timer);
          lastTap = null;
          toggleZoom(p.x, p.y);
        } else if (!onPicture) {
          // A tap next to the picture closes - after a moment on touch, it may be a double tap.
          if (e.pointerType === 'mouse') close();
          else lastTap = { time: now, x: p.x, y: p.y, timer: setTimeout(() => { lastTap = null; close(); }, DOUBLE_TAP_MS) };
        } else if (e.pointerType !== 'mouse') {
          lastTap = { time: now, x: p.x, y: p.y };
        }
      }
    }
    startGesture(); // a pinch that lost one finger goes on as a drag
  }
  stage.addEventListener('pointerup', pointerEnd);
  stage.addEventListener('pointercancel', pointerEnd);

  // ---------- keyboard ----------
  // Captured before the page's own shortcuts (sections, music, chat): while the viewer is
  // open, keys belong to it. Tab, Enter and Space still work on its buttons.
  function onKey(e) {
    const k = e.key;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey; // Ctrl+= etc. stay the browser's page zoom
    let action = null;
    if (k === 'Escape') action = () => close();
    else if (plain) {
      if (k === 'ArrowLeft') action = () => go(-1);
      else if (k === 'ArrowRight') action = () => go(1);
      else if (k === '+' || k === '=' || e.code === 'NumpadAdd') action = () => zoomBy(STEP);
      else if (k === '-' || k === '_' || e.code === 'NumpadSubtract') action = () => zoomBy(1 / STEP);
      else if (k === '0' || e.code === 'Numpad0') action = () => reset();
      else if (k === '1' || e.code === 'Numpad1') action = () => zoomAt(1);
    }
    if (action) { e.preventDefault(); action(); }
    // No page shortcut sees the key (Enter would focus the chat box, Alt+1 switch sections...).
    // Default actions stay: Tab moves between the buttons, Enter / Space press them.
    e.stopImmediatePropagation();
  }

  // ---------- opening and closing ----------
  // The phone's Back closes the viewer instead of leaving the page: one history step for it.
  function onPop() {
    if (!history.state?.falconViewer) close(true);
  }

  const onResize = () => { if (atFit()) reset(); else { clamp(); apply(); } };

  function close(fromHistory = false) {
    if (closed) return;
    closed = true;
    clearTimeout(lastTap?.timer);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('popstate', onPop);
    window.removeEventListener('resize', onResize);
    if (dialog.open) dialog.close();
    dialog.remove();
    current = null;
    if (!fromHistory && history.state?.falconViewer) history.back();
    // Not into a text box on a phone: that would open the keyboard.
    const typing = returnFocus?.matches?.('input, textarea') && matchMedia('(hover: none)').matches;
    if (typing) returnFocus.blur(); // the closed dialog has put the focus back there itself
    else if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('popstate', onPop);
  window.addEventListener('resize', onResize);
  try { history.pushState({ ...(history.state ?? {}), falconViewer: true }, ''); } catch { /* no history: Back just leaves */ }

  document.body.append(dialog);
  dialog.showModal();
  closeBtn.focus({ preventScroll: true });
  show(start);
  return { close };
}
