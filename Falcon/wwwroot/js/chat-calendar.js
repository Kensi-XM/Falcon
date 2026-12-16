// The chat calendar (like Telegram's): a click on a day separator opens a month; days with
// messages can be picked, and the chat jumps there. The days come from the server in one small
// request (GET /api/chat/days: just dates and counts), cached for a minute.
import { h } from './dom.js';
import { getZone } from './time.js';

const cacheKey = (room) => `${room} ${getZone()}`; // a day depends on the time zone
const cache = new Map(); // cacheKey -> { at, days: Map(day -> count) }

/**
 * Opens the calendar inside `host` (the chat card).
 *   load(room)   -> Promise<[{ day, count }]>
 *   onPick(day)  -> called with 'YYYY-MM-DD'
 * Returns a close() function.
 */
export function openCalendar({ host, room, day, today, t, lang, load, onPick, onClose }) {
  let shown = new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, 1);
  let days = null; // Map, once loaded

  const monthName = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' });
  const weekdayName = new Intl.DateTimeFormat(lang, { weekday: 'short' });
  const countText = (n) => t('chat.cal.count', { n });

  const title = h('span', { class: 'cal-title' });
  const prev = h('button', { class: 'btn btn-ghost cal-nav', type: 'button', 'aria-label': t('chat.cal.prev'), onclick: () => move(-1) }, '‹');
  const next = h('button', { class: 'btn btn-ghost cal-nav', type: 'button', 'aria-label': t('chat.cal.next'), onclick: () => move(1) }, '›');
  const grid = h('div', { class: 'cal-grid', role: 'grid' });
  const note = h('div', { class: 'cal-note muted' });
  const box = h('div', { class: 'chat-cal', role: 'dialog', 'aria-label': t('chat.cal.title') },
    h('div', { class: 'cal-head' }, prev, title, next,
      h('button', { class: 'btn btn-ghost cal-close', type: 'button', 'aria-label': t('chat.cal.close'), onclick: () => close() }, '×')),
    grid, note);

  // Monday first (1 January 2024 was a Monday); weekday names from the browser, in the page's language.
  const heads = Array.from({ length: 7 }, (_, i) =>
    h('span', { class: 'cal-wd muted' }, weekdayName.format(new Date(2024, 0, 1 + i)).replace('.', '')));
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  function render() {
    title.textContent = monthName.format(shown);
    const first = new Date(shown.getFullYear(), shown.getMonth(), 1);
    const offset = (first.getDay() + 6) % 7; // Monday = 0
    const count = new Date(shown.getFullYear(), shown.getMonth() + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < offset; i++) cells.push(h('span', { class: 'cal-empty' }));
    for (let d = 1; d <= count; d++) {
      const k = key(new Date(shown.getFullYear(), shown.getMonth(), d));
      const n = days?.get(k) ?? 0;
      cells.push(h('button', {
        class: `cal-day${n ? ' has' : ''}${k === today ? ' today' : ''}${k === day ? ' current' : ''}`,
        type: 'button', disabled: !n, title: n ? countText(n) : '', 'data-day': k,
        onclick: () => { close(); onPick(k); },
      }, String(d)));
    }
    grid.replaceChildren(...heads, ...cells);
    // No arrows past the first / last month with messages.
    const keys = days ? [...days.keys()] : [];
    prev.disabled = !keys.length || keys[0] >= key(first);
    next.disabled = !keys.length || keys[keys.length - 1] < key(new Date(shown.getFullYear(), shown.getMonth() + 1, 1));
    note.textContent = days ? '' : t('chat.cal.loading');
  }

  function move(step) {
    shown = new Date(shown.getFullYear(), shown.getMonth() + step, 1);
    render();
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
  }
  function onOutside(e) { if (!box.contains(e.target)) close(); }

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    box.remove();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onOutside, true);
    onClose?.();
  }

  host.append(box);
  render();
  document.addEventListener('keydown', onKey, true);
  setTimeout(() => document.addEventListener('pointerdown', onOutside, true)); // not the opening click

  const cached = cache.get(cacheKey(room));
  const ready = cached && Date.now() - cached.at < 60_000 ? Promise.resolve(cached.days)
    : load(room).then((list) => {
      const map = new Map(list.map((x) => [x.day, x.count]));
      cache.set(cacheKey(room), { at: Date.now(), days: map });
      return map;
    });
  ready.then((map) => {
    if (closed) return;
    days = map;
    render();
    box.querySelector('.cal-day.current:not([disabled]), .cal-day.has')?.focus({ preventScroll: true });
  }).catch((err) => { note.textContent = err.message; });

  return close;
}

/** New messages arrived: the counts of that room are stale. */
export function forgetDays(room) { cache.delete(cacheKey(room)); }
