// Swipe a message to the right to answer it - on touch screens, like the messengers do.
//
//   finger on a message, move right -> the message follows (with resistance), "↩" fades in on
//   its left; past the threshold the phone ticks once (where it can vibrate); let go -> reply.
//   Let go before the threshold, or move mostly up / down -> nothing (the list just scrolls).
//
// Touch events (not pointer events): the gesture is decided on the first moves - mostly
// horizontal and to the right = ours (the page does not scroll meanwhile), anything else
// belongs to the browser. Mouse users never see it: they tap a message and press REPLY.

const DECIDE_PX = 10;    // movement before the direction is decided
const THRESHOLD = 64;    // px of (damped) movement that means "reply"
const MAX = 96;          // the message never moves further than this

/**
 * container: the scrolling message list. Messages are found with `selector` (event delegation:
 * the list may be redrawn at any time). canReply(el) -> may this one be answered;
 * onReply(el) -> do it (el may already be gone from the page - use its data).
 */
export function swipeToReply(container, { selector, canReply = () => true, onReply }) {
  let g = null; // the running gesture: { el, x0, y0, dir, d, armed, icon }

  const ignore = (target) => target.closest('input, textarea, button, a, video, audio, pre, .vp-track, .video-card, .msg-actions, .mx-reactions');

  container.addEventListener('touchstart', (e) => {
    if (g || e.touches.length !== 1) return;
    const el = e.target.closest(selector);
    if (!el || !container.contains(el) || ignore(e.target) || !canReply(el)) return;
    const t = e.touches[0];
    g = { el, x0: t.clientX, y0: t.clientY, dir: null, d: 0, armed: false, icon: null };
  }, { passive: true });

  container.addEventListener('touchmove', (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x0;
    const dy = t.clientY - g.y0;
    if (g.dir === null) {
      if (Math.abs(dx) < DECIDE_PX && Math.abs(dy) < DECIDE_PX) return;
      g.dir = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.5 ? 'reply' : 'other';
      if (g.dir === 'other') { g = null; return; }
      g.icon = document.createElement('span');
      g.icon.className = 'swipe-reply-icon';
      g.icon.textContent = '↩';
      g.icon.setAttribute('aria-hidden', 'true');
      g.el.classList.add('swiping');
      g.el.append(g.icon);
      container.classList.add('swipe-active'); // no horizontal scrollbar while a message is moved
    }
    if (e.cancelable) e.preventDefault(); // ours now: the list does not scroll while swiping
    // Follows the finger 1:1 at first, then with growing resistance.
    const raw = Math.max(0, dx);
    g.d = Math.min(MAX, raw < THRESHOLD ? raw : THRESHOLD + (raw - THRESHOLD) * 0.35);
    g.el.style.transform = `translateX(${g.d}px)`;
    g.icon.style.opacity = String(Math.min(1, g.d / THRESHOLD));
    const armed = g.d >= THRESHOLD;
    if (armed !== g.armed) {
      g.armed = armed;
      g.icon.classList.toggle('armed', armed);
      if (armed) navigator.vibrate?.(10);
    }
  }, { passive: false });

  const end = (cancelled) => {
    if (!g) return;
    const { el, icon, armed, dir } = g;
    g = null;
    if (dir !== 'reply') return;
    // Slide back; the icon goes with it.
    el.classList.add('swipe-back');
    el.style.transform = '';
    setTimeout(() => {
      el.classList.remove('swiping', 'swipe-back');
      icon?.remove();
      container.classList.remove('swipe-active');
    }, 200);
    if (armed && !cancelled) onReply(el);
  };
  container.addEventListener('touchend', () => end(false));
  container.addEventListener('touchcancel', () => end(true));
}
