// Playback speed button with a small drop-down: 0.5× 0.75× 1× 1.25× 1.5× 1.75× 2×.
// Our own menu (not <select>), so it looks the same in every browser. Used by the audio cards in
// the chat, videos and the "now playing" bar. Each recording has a speed of its own, 1x at first:
// a card or a video passes its { get, set }; without them it is the track that is playing.
// Keyboard: Enter/Space opens, ↑/↓ move, Enter picks, Esc closes.

import * as player from './player.js';
import { h } from './dom.js';

const label = (speed) => `${speed}×`;
let open = null; // the one open menu: { btn, menu }

function closeMenu(focusButton = false) {
  if (!open) return;
  const { btn, menu } = open;
  open = null;
  menu.remove();
  btn.setAttribute('aria-expanded', 'false');
  if (focusButton) btn.focus();
}

document.addEventListener('click', () => closeMenu());
// Capture phase: Esc closes the menu before the chat's own Esc handling sees it.
document.addEventListener('keydown', (e) => {
  if (!open) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const options = [...open.menu.querySelectorAll('.speed-opt')];
  const i = options.indexOf(document.activeElement);
  const next = options[Math.max(0, Math.min(options.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
  e.preventDefault();
  e.stopPropagation();
  next?.focus();
}, true);

const ofPlayer = { get: () => player.state.speed, set: (speed) => player.setSpeed(speed) };

/** Returns { el, update }: call update() when the speed may have changed. */
export function speedButton(t, { get, set } = ofPlayer) {
  const btn = h('button', {
    class: 'vp-speed', type: 'button', title: t('player.speed'),
    'aria-haspopup': 'listbox', 'aria-expanded': 'false',
  });
  const wrap = h('span', { class: 'speed-wrap' }, btn);

  btn.addEventListener('click', (e) => {
    e.stopPropagation(); // not a click "outside" - and not a click on the chat message
    if (open?.btn === btn) { closeMenu(); return; }
    closeMenu();
    const menu = h('div', { class: 'speed-menu', role: 'listbox', 'aria-label': t('player.speed') },
      player.SPEEDS.map((speed) => h('button', {
        class: `speed-opt${speed === get() ? ' on' : ''}`, type: 'button', role: 'option',
        'aria-selected': String(speed === get()),
        onclick: (ev) => { ev.stopPropagation(); set(speed); closeMenu(true); },
      }, label(speed))));
    // Near the bottom of the window it opens upwards (the chat input is there).
    menu.classList.toggle('up', btn.getBoundingClientRect().bottom > window.innerHeight - 260);
    wrap.append(menu);
    btn.setAttribute('aria-expanded', 'true');
    open = { btn, menu };
    (menu.querySelector('.on') ?? menu.firstChild)?.focus();
  });

  const update = () => { btn.textContent = label(get()); };
  update();
  return { el: wrap, update };
}
