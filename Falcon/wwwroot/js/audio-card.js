// The one look for every piece of audio in Falcon (voice messages, audio files, a recording
// before sending):  [▶] ━━━━━━─────── 0:07 / 0:42 [1.5×]
// Drawn by us, not by the browser, so it is the same in Edge, Firefox, Chrome and on phones.
// It does not play anything itself: it drives the page-wide player (player.js), so playback
// survives switching sections and only one track plays at a time. Nothing is downloaded
// before ▶ is pressed (saves traffic on Tor).

import * as player from './player.js';
import { h } from './dom.js';
import { fmtDuration } from './voice.js';

const cards = new Set(); // cards on screen; the gone ones are dropped on the next update

player.subscribe(() => {
  for (const card of cards) {
    if (card.el.isConnected) card.update();
    else if (card.mounted) cards.delete(card);
  }
});

/**
 * meta: { title, subtitle, seconds (known length, e.g. voice messages), section (menu id
 * the "now playing" bar opens) }. Returns { el, toggle }.
 */
export function audioCard(src, meta, t) {
  const playBtn = h('button', { class: 'vp-play', type: 'button', 'aria-label': t('player.play') }, '▶');
  const fill = h('i');
  const track = h('div', { class: 'vp-track', role: 'slider', 'aria-label': t('player.seek') }, fill);
  const time = h('span', { class: 'vp-time muted' });
  const speedBtn = h('button', { class: 'vp-speed', type: 'button', title: t('player.speed') });
  const el = h('div', { class: 'voice-player' }, playBtn, track, time, speedBtn);

  const current = () => player.state.src === src;
  const length = (seconds) => (seconds ? fmtDuration(Math.round(seconds)) : '');

  function update() {
    if (el.isConnected) card.mounted = true;
    const mine = current();
    el.classList.toggle('current', mine);
    playBtn.textContent = mine && player.state.playing ? '❚❚' : '▶';
    speedBtn.textContent = `${player.state.speed}×`;
    if (!mine) {
      fill.style.width = '0%';
      time.textContent = length(meta.seconds);
      return;
    }
    const { time: at, duration } = player.position();
    fill.style.width = duration ? `${Math.min(100, (at / duration) * 100)}%` : '0%';
    time.textContent = player.state.error ? `✗ ${t('chat.media.retry')}`
      : at > 0 ? `${fmtDuration(at)} / ${length(duration)}` : length(duration);
  }

  const toggle = () => player.play(src, meta);
  playBtn.addEventListener('click', toggle);
  track.addEventListener('click', (e) => {
    const r = track.getBoundingClientRect();
    const fraction = (e.clientX - r.left) / r.width;
    if (current()) player.seekFraction(fraction); else player.play(src, meta, fraction);
  });
  speedBtn.addEventListener('click', () => player.cycleSpeed());

  const card = { el, update, mounted: false };
  cards.add(card);
  update();
  return { el, toggle };
}
