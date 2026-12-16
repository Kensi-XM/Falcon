// HISTORY: the measurements kept for good, the same block on CHARGER and AIR_MONITOR.
//   [HOUR] [DAY] [WEEK] [MONTH]   ‹ 14 December 2026 ›  [NOW]
//   [x] TOTAL [x] C1 ...                         December 2026
//   line charts (one per unit, a shared time axis)   calendar: the fuller the day, the brighter
//   table: average, maximum, energy of what is shown
// Data: GET /api/<module>/history/range and /history/days (HistoryStore.cs).
// Everything is computed in the browser's time zone.
import { h, panel, fmtBytes } from './dom.js';
import { getLang } from './i18n.js';
import { loadLocal, saveLocal } from './prefs.js';

const NS = 'http://www.w3.org/2000/svg';
const MARGIN = { left: 46, right: 14, top: 10, bottom: 22 };
const CACHE_MAX = 80;
const GAP_BUCKETS = 3; // shorter holes are bridged, longer ones are a gap: nothing was measured

// Answers already seen: going back to a section, a range or a month shows them at once, and what
// can still change is asked for again behind them. Only in memory: a reload starts empty.
const cache = new Map(); // url -> { value, at }
function cachePut(url, value) {
  cache.delete(url);
  cache.set(url, { value, at: Date.now() });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}
/** Asked for over an hour after its end: everything of that time is written, it stays as it is. */
const isFinal = (hit, end) => hit != null && hit.at > +end + 3600e3;

const s = (tag, attrs, text) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
};

/** First and last moment of the hour / day / week (from Monday) / month around a time. */
function period(range, at) {
  const d = new Date(at);
  const [y, m, day] = [d.getFullYear(), d.getMonth(), d.getDate()];
  if (range === 'hour') { const from = new Date(y, m, day, d.getHours()); return [from, new Date(+from + 3600e3)]; }
  if (range === 'day') return [new Date(y, m, day), new Date(y, m, day + 1)];
  if (range === 'week') { const mon = day - ((d.getDay() + 6) % 7); return [new Date(y, m, mon), new Date(y, m, mon + 7)]; }
  return [new Date(y, m, 1), new Date(y, m + 1, 1)];
}

/** Round axis steps: 1, 2 or 5 times a power of ten. */
function scale(min, max, zero) {
  if (zero) min = 0;
  if (max - min < 1e-6) { max += 1; if (!zero) min -= 1; }
  const raw = (max - min) / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find((k) => k * pow >= raw) * pow;
  const lo = Math.floor(min / step + 1e-9) * step;
  const hi = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(v);
  return { lo, hi: Math.max(hi, lo + step), ticks, digits: Math.max(0, -Math.floor(Math.log10(step) + 1e-9)) };
}

/**
 * opts:
 *   id       module id (also the key of the remembered choice)
 *   buckets  { hour?, day, week, month }: seconds per point; a range that is missing is not offered
 *   series   in the order of the server's columns:
 *            { key, label, unit, plot, slot, digits, zero, on }
 *            plot = series with the same one share a chart; slot = color, 0 = the text color
 *   heat     { key, field: 'sum' | 'avg' | 'max', format, label }: what the calendar shows
 * Returns { el, stop }.
 */
export function historyPanel(ctx, opts) {
  const { t } = ctx;
  const lang = getLang();
  const ranges = ['hour', 'day', 'week', 'month'].filter((r) => opts.buckets[r]);
  const saveKey = `falcon.history.${opts.id}`;
  let saved = {};
  try { saved = JSON.parse(loadLocal(saveKey) ?? '{}') ?? {}; } catch { /* broken value: defaults */ }

  let range = ranges.includes(saved.range) ? saved.range : 'day';
  let anchor = Date.now();
  let calendarMonth = period('month', anchor)[0];
  const shown = new Set(opts.series.filter((x) => (Array.isArray(saved.on) ? saved.on.includes(x.key) : x.on)).map((x) => x.key));
  if (!shown.size) shown.add(opts.series[0].key);
  let data = null;   // the server's answer for the period on screen
  let first = null;  // time of the first measurement, ms
  let hover = null;  // index of the point under the cursor
  let request = 0;
  let stopped = false;

  const fmt = (options) => new Intl.DateTimeFormat(lang, options);
  const time = fmt({ hour: '2-digit', minute: '2-digit', hour12: false });
  const timeSec = fmt({ hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dayTime = fmt({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const dayLong = fmt({ day: 'numeric', month: 'long', year: 'numeric' });
  const dayShort = fmt({ day: 'numeric', month: 'short' });
  const weekday = fmt({ weekday: 'short', day: 'numeric' });
  const monthName = fmt({ month: 'long', year: 'numeric' });
  const number = (v, digits) => v.toLocaleString(lang, { minimumFractionDigits: digits, maximumFractionDigits: digits });

  // ---------- controls ----------
  const rangeBtns = ranges.map((r) => h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setRange(r) }, t(`hist.${r}`)));
  const prev = h('button', { class: 'btn btn-ghost hist-step', type: 'button', 'aria-label': t('hist.prev'), onclick: () => step(-1) }, '‹');
  const next = h('button', { class: 'btn btn-ghost hist-step', type: 'button', 'aria-label': t('hist.next'), onclick: () => step(1) }, '›');
  const title = h('span', { class: 'hist-title', 'aria-live': 'polite' });
  const nowBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => go(Date.now()) }, t('hist.now'));
  const chips = h('div', { class: 'hist-chips', role: 'group', 'aria-label': t('hist.pick') });
  const plots = h('div', { class: 'hist-plots', tabindex: '0', role: 'group', 'aria-label': t('hist.chart') });
  const tip = h('div', { class: 'hist-tip', hidden: true });
  const chartBox = h('div', { class: 'hist-chart' }, plots, tip);
  const hint = h('p', { class: 'muted hist-hint' });
  const table = h('table', { class: 'hist-table' });
  const calTitle = h('span', { class: 'cal-title' });
  const calPrev = h('button', { class: 'btn btn-ghost hist-step', type: 'button', 'aria-label': t('chat.cal.prev'), onclick: () => moveCalendar(-1) }, '‹');
  const calNext = h('button', { class: 'btn btn-ghost hist-step', type: 'button', 'aria-label': t('chat.cal.next'), onclick: () => moveCalendar(1) }, '›');
  const calGrid = h('div', { class: 'hist-cal-grid' });
  const calNote = h('p', { class: 'muted hist-hint' });

  const el = panel('HISTORY',
    h('div', { class: 'hist-bar' },
      h('div', { class: 'hist-ranges' }, rangeBtns),
      h('div', { class: 'hist-nav' }, prev, title, next, nowBtn)),
    chips,
    h('div', { class: 'hist-body' },
      h('div', { class: 'hist-main' }, chartBox, hint, h('div', { class: 'hist-table-wrap' }, table)),
      h('div', { class: 'hist-cal' }, h('div', { class: 'hist-cal-head' }, calPrev, calTitle, calNext), calGrid, calNote)));
  el.classList.add('hist');

  const remember = () => saveLocal(saveKey, JSON.stringify({ range, on: [...shown] }));

  function setRange(r) {
    const [from, to] = period(range, anchor);
    const now = Date.now();
    // Zooming in on the current period lands on now, on an older one where the cursor was.
    if (now >= +from && now < +to) anchor = now;
    else if (hover != null && data) anchor = data.points[hover][0] * 1000;
    range = r;
    remember();
    load();
  }

  function go(at, r = range) {
    anchor = at;
    range = r;
    remember();
    const month = period('month', anchor)[0];
    if (+month !== +calendarMonth) { calendarMonth = month; loadCalendar(); }
    load();
  }

  function step(dir) {
    const [from, to] = period(range, anchor);
    go(dir > 0 ? +to : +from - 1);
  }

  function renderControls() {
    const [from, to] = period(range, anchor);
    rangeBtns.forEach((b, i) => {
      const active = ranges[i] === range;
      b.className = `btn ${active ? 'btn-primary' : 'btn-ghost'}`;
      b.setAttribute('aria-pressed', String(active));
    });
    title.textContent = range === 'hour' ? `${dayShort.format(from)}, ${time.format(from)}–${time.format(to)}`
      : range === 'day' ? dayLong.format(from)
        : range === 'week' ? `${dayShort.format(from)} – ${dayShort.format(+to - 1)}`
          : monthName.format(from);
    prev.disabled = first == null || +from <= first;
    next.disabled = +to > Date.now();
    nowBtn.disabled = Date.now() >= +from && Date.now() < +to;
    chips.replaceChildren(...opts.series.map((x) => {
      const on = shown.has(x.key);
      return h('button', {
        class: `hist-chip${on ? ' on' : ''}`, type: 'button', 'aria-pressed': String(on),
        onclick: () => {
          if (on && shown.size === 1) return; // an empty chart helps nobody
          if (on) shown.delete(x.key); else shown.add(x.key);
          remember();
          render();
          chips.children[opts.series.indexOf(x)]?.focus();
        },
      }, h('i', { class: `hist-key hist-c${x.slot}` }), x.label);
    }));
  }

  // ---------- data ----------
  async function load({ quiet = false } = {}) {
    const mine = ++request;
    const [from, to] = period(range, anchor);
    if (!quiet) { hover = null; renderTip(); }
    renderControls();
    renderCalendarMarks();
    const url = `/api/${opts.id}/history/range?from=${+from / 1000}&to=${+to / 1000}&bucket=${opts.buckets[range]}`;
    const hit = cache.get(url);
    if (hit && !quiet) { data = hit.value; render(); }
    plots.classList.toggle('loading', !hit);
    if (isFinal(hit, to)) return;
    try {
      const answer = await ctx.api(url);
      cachePut(url, answer);
      if (stopped || mine !== request) return;
      data = answer;
      render();
    } catch (err) {
      if (stopped || mine !== request) return;
      hint.textContent = `> ${err.message}`;
    } finally {
      if (mine === request) plots.classList.remove('loading');
    }
  }

  function render() {
    renderControls();
    if (!data) return;
    renderPlots();
    renderTable();
    renderTip();
  }

  // ---------- charts ----------
  let geometry = null; // { width, x(index), marks: [{ svg, y(series, value), series }] }

  function timeTicks(from, to, width) {
    const ticks = [];
    const d = new Date(from);
    const narrow = width < 460;
    const days = narrow ? 7 : 4;
    while (+d < +to) {
      ticks.push(new Date(d));
      if (range === 'hour') d.setMinutes(d.getMinutes() + (narrow ? 20 : 10));
      else if (range === 'day') d.setHours(d.getHours() + (narrow ? 6 : 3));
      else d.setDate(d.getDate() + (range === 'week' ? 1 : days));
    }
    const label = range === 'hour' || range === 'day' ? time : range === 'week' ? weekday : dayShort;
    return ticks.map((x) => ({ at: +x / 1000, text: range === 'week' && narrow ? String(x.getDate()) : label.format(x) }));
  }

  function renderPlots() {
    const width = Math.max(260, plots.clientWidth);
    const groups = [...new Set(opts.series.filter((x) => shown.has(x.key)).map((x) => x.plot))]
      .map((name) => opts.series.filter((x) => x.plot === name && shown.has(x.key)));
    const height = groups.length === 1 ? 240 : 150;
    const span = data.to - data.from;
    const inner = width - MARGIN.left - MARGIN.right;
    const xAt = (sec) => MARGIN.left + ((sec - data.from) / span) * inner;
    const x = (i) => xAt(Math.min(data.to, data.points[i][0] + data.bucket / 2));
    const marks = [];
    const column = (key) => opts.series.findIndex((q) => q.key === key) + 1;
    const ticks = timeTicks(data.from * 1000, data.to * 1000, width);
    const empty = !data.points.some((p) => p.slice(1).some((v) => v != null));

    plots.replaceChildren(...groups.map((series, gi) => {
      const last = gi === groups.length - 1;
      const bottom = last ? MARGIN.bottom : 8;
      const values = series.flatMap((q) => data.points.map((p) => p[column(q.key)]).filter((v) => v != null));
      const axis = scale(values.length ? Math.min(...values) : 0, values.length ? Math.max(...values) : 1, series[0].zero);
      const y = (v) => MARGIN.top + (1 - (v - axis.lo) / (axis.hi - axis.lo)) * (height - MARGIN.top - bottom);
      const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
      for (const v of axis.ticks) {
        svg.append(s('line', { class: v === axis.lo ? 'hist-base' : 'hist-gridline', x1: MARGIN.left, x2: width - MARGIN.right, y1: y(v), y2: y(v) }));
        svg.append(s('text', { class: 'hist-axis', x: MARGIN.left - 6, y: y(v) + 4, 'text-anchor': 'end' }, number(v, axis.digits)));
      }
      for (const tick of ticks) {
        const at = xAt(tick.at);
        if (tick.at > data.from) svg.append(s('line', { class: 'hist-gridline', x1: at, x2: at, y1: MARGIN.top, y2: height - bottom }));
        if (last) svg.append(s('text', { class: 'hist-axis', x: at, y: height - 6, 'text-anchor': tick.at === data.from ? 'start' : 'middle' }, tick.text));
      }
      for (const q of series) {
        const c = column(q.key);
        const runs = []; // stretches of measurements without a gap
        let missing = Infinity;
        data.points.forEach((p, i) => {
          if (p[c] == null) { missing++; return; }
          if (missing > GAP_BUCKETS) runs.push([]);
          missing = 0;
          runs.at(-1).push([x(i), y(p[c])]);
        });
        const line = (run) => `M${run.map(([a, b]) => `${a.toFixed(1)} ${b.toFixed(1)}`).join('L')}`;
        // The area only under the one main line: several of them would just hide each other.
        if (q.zero && (q.slot === 0 || series.length === 1)) {
          svg.append(s('path', {
            class: `hist-area hist-c${q.slot}`,
            d: runs.map((run) => `${line(run)}V${y(0).toFixed(1)}H${run[0][0].toFixed(1)}Z`).join(''),
          }));
        }
        svg.append(s('path', { class: `hist-line hist-c${q.slot}`, d: runs.map((run) => `${line(run)}${run.length === 1 ? 'h.01' : ''}`).join('') }));
      }
      const cross = s('g', { class: 'hist-cross' });
      svg.append(cross);
      marks.push({ cross, y, series, top: MARGIN.top, bottom: height - bottom, column });
      // One unit per chart, named in words above it: never two scales in one picture.
      return h('div', { class: 'hist-plot' }, h('div', { class: 'muted hist-plot-title' }, series[0].plotTitle ?? `${series[0].label}, ${series[0].unit}`), svg);
    }));
    if (empty) plots.append(h('p', { class: 'muted hist-empty' }, t('hist.empty')));
    geometry = { x, marks, inner, empty };
    hint.textContent = empty ? '' : t(range === 'hour' || (range === 'day' && !opts.buckets.hour) ? 'hist.hintMove' : range === 'day' ? 'hist.hintHour' : 'hist.hintDay');
  }

  // ---------- cursor ----------
  // The current period is not over: the cursor stops at now.
  const lastIndex = () => Math.min(data.points.length - 1, Math.max(0, Math.floor((Date.now() / 1000 - data.from) / data.bucket)));
  function indexAt(event) {
    if (!data || !geometry || geometry.empty) return null;
    const px = event.clientX - plots.getBoundingClientRect().left - MARGIN.left;
    if (px < -8 || px > geometry.inner + 8) return null;
    const i = Math.floor((px / geometry.inner) * ((data.to - data.from) / data.bucket));
    return Math.min(lastIndex(), Math.max(0, i));
  }

  function renderTip() {
    geometry?.marks.forEach((m) => m.cross.replaceChildren());
    const p = hover != null && data ? data.points[hover] : null;
    if (!p || !geometry) { tip.hidden = true; return; }
    const at = geometry.x(hover);
    const rows = [];
    for (const m of geometry.marks) {
      m.cross.append(s('line', { x1: at, x2: at, y1: m.top, y2: m.bottom }));
      for (const q of m.series) {
        const v = p[m.column(q.key)];
        if (v != null) m.cross.append(s('circle', { class: `hist-c${q.slot}`, cx: at, cy: m.y(v), r: 4 }));
        rows.push(h('div', { class: 'hist-tip-row' }, h('i', { class: `hist-key hist-c${q.slot}` }),
          h('b', null, v == null ? '—' : `${number(v, q.digits)} ${q.unit}`), h('span', { class: 'muted' }, q.label)));
      }
    }
    const start = new Date(p[0] * 1000);
    const when = range === 'hour' ? timeSec.format(start) : range === 'day' ? time.format(start) : dayTime.format(start);
    tip.replaceChildren(h('div', { class: 'muted' }, when), ...rows);
    tip.hidden = false;
    // Beside the line, on the side with more room.
    const width = plots.clientWidth;
    tip.style.left = at < width / 2 ? `${at + 12}px` : '';
    tip.style.right = at < width / 2 ? '' : `${width - at + 12}px`;
  }

  const setHover = (i) => { if (i !== hover) { hover = i; renderTip(); } };
  plots.addEventListener('pointermove', (e) => setHover(indexAt(e)));
  plots.addEventListener('pointerdown', (e) => setHover(indexAt(e)));
  plots.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') setHover(null); });
  plots.addEventListener('blur', () => setHover(null));
  // A click zooms in: month / week -> that day, day -> that hour. A finger only moves the cursor.
  plots.addEventListener('click', (e) => {
    const i = indexAt(e);
    if (i == null || (e.pointerType && e.pointerType !== 'mouse')) return;
    zoom(i);
  });
  function zoom(i) {
    const at = data.points[i][0] * 1000;
    if (range === 'week' || range === 'month') go(at, 'day');
    else if (range === 'day' && opts.buckets.hour) go(at, 'hour');
  }
  plots.addEventListener('keydown', (e) => {
    if (!data || e.ctrlKey || e.altKey || e.metaKey) return;
    const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (move) {
      setHover(Math.min(lastIndex(), Math.max(0, (hover ?? lastIndex()) + move * (e.shiftKey ? 10 : 1))));
    } else if (e.key === 'Enter' && hover != null) zoom(hover);
    else if (e.key === 'Escape' && hover != null) setHover(null);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  // ---------- table ----------
  function renderTable() {
    const list = opts.series.filter((x) => shown.has(x.key));
    const energy = list.some((x) => data.summary[x.key]?.sum != null);
    const cell = (v, q, unit = q.unit) => h('td', null, v == null ? '—' : `${number(v, q.digits)} ${unit}`);
    table.replaceChildren(
      h('thead', null, h('tr', null, ['', t('hist.avg'), ...(energy ? [] : [t('hist.min')]), t('hist.max'), ...(energy ? [t('hist.energy')] : [])]
        .map((x) => h('th', null, x)))),
      h('tbody', null, list.map((q) => {
        const sum = data.summary[q.key] ?? {};
        return h('tr', null, h('td', null, h('i', { class: `hist-key hist-c${q.slot}` }), q.label),
          cell(sum.avg, q), energy ? null : cell(sum.min, q), cell(sum.max, q),
          energy ? h('td', null, sum.sum == null ? '—' : opts.heat.format(sum.sum)) : null);
      })));
  }

  // ---------- calendar ----------
  let calendarRequest = 0;
  let days = new Map();
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  function moveCalendar(dir) {
    calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + dir, 1);
    loadCalendar();
  }

  async function loadCalendar({ quiet = false } = {}) {
    const mine = ++calendarRequest;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
    const url = `/api/${opts.id}/history/days?month=${dayKey(calendarMonth).slice(0, 7)}&tz=${encodeURIComponent(zone)}`;
    const show = (answer) => {
      first = answer.first == null ? null : answer.first * 1000;
      days = new Map(answer.days.map((d) => [d.day, d.values[opts.heat.key]?.[opts.heat.field]]));
      calNote.textContent = first == null ? t('hist.none')
        : `${opts.heat.label}. ${t('hist.kept', { date: dayLong.format(first), size: fmtBytes(answer.sizeBytes) })}`;
      renderCalendar();
      renderControls();
    };
    const hit = cache.get(url);
    if (hit) show(hit.value);
    else if (!quiet) { days = new Map(); renderCalendar(); }
    if (isFinal(hit, period('month', calendarMonth)[1])) return;
    try {
      const answer = await ctx.api(url);
      cachePut(url, answer);
      if (!stopped && mine === calendarRequest) show(answer);
    } catch (err) {
      if (!stopped && mine === calendarRequest) calNote.textContent = `> ${err.message}`;
    }
  }

  function renderCalendar() {
    calTitle.textContent = monthName.format(calendarMonth);
    const [y, m] = [calendarMonth.getFullYear(), calendarMonth.getMonth()];
    const offset = (calendarMonth.getDay() + 6) % 7;
    const count = new Date(y, m + 1, 0).getDate();
    const values = [...days.values()].filter((v) => v != null);
    const max = Math.max(...values, 0);
    const min = opts.heat.zero ? 0 : Math.min(...values, max);
    const name = fmt({ weekday: 'short' });
    const cells = Array.from({ length: 7 }, (_, i) => h('span', { class: 'muted hist-wd' }, name.format(new Date(2024, 0, 1 + i)).replace('.', '')));
    for (let i = 0; i < offset; i++) cells.push(h('span'));
    for (let d = 1; d <= count; d++) {
      const date = new Date(y, m, d);
      const v = days.get(dayKey(date));
      const has = v != null;
      const heat = has && max > min ? (v - min) / (max - min) : has && max > 0 ? 0.5 : 0;
      cells.push(h('button', {
        class: `hist-day${has ? ' has' : ''}`, type: 'button', disabled: !has, 'data-at': String(+date),
        style: has ? `--heat:${Math.round(8 + heat * 47)}%` : null,
        title: has ? `${dayLong.format(date)}: ${opts.heat.format(v)}` : null,
        onclick: () => go(+date, 'day'),
      }, h('span', null, String(d)), has ? h('small', null, opts.heat.short(v)) : null));
    }
    calGrid.replaceChildren(...cells);
    calPrev.disabled = first == null || +calendarMonth <= first;
    calNext.disabled = new Date(y, m + 1, 1) > Date.now();
    renderCalendarMarks();
  }

  function renderCalendarMarks() {
    const [from, to] = period(range, anchor);
    const today = +period('day', Date.now())[0];
    for (const cell of calGrid.querySelectorAll('.hist-day')) {
      const at = Number(cell.dataset.at);
      const end = new Date(at).setDate(new Date(at).getDate() + 1);
      const inside = at < +to && end > +from;
      cell.classList.toggle('current', inside && range !== 'month' && at <= Date.now());
      cell.classList.toggle('today', at === today);
    }
  }

  // ---------- life ----------
  const resize = new ResizeObserver(() => { if (data && plots.clientWidth) { renderPlots(); renderTip(); } });
  let lastRefresh = Date.now();
  const timer = setInterval(() => {
    const [from, to] = period(range, anchor);
    const every = range === 'hour' ? 10_000 : 60_000;
    if (document.hidden || Date.now() - lastRefresh < every) return;
    lastRefresh = Date.now();
    // Only the current period still changes; the page stays on an older one.
    if (Date.now() >= +from && +from <= Date.now() && Date.now() < +to + every) load({ quiet: true });
    if (range !== 'hour') loadCalendar({ quiet: true });
  }, 5000);

  resize.observe(plots);
  loadCalendar();
  load();
  return { el, stop() { stopped = true; clearInterval(timer); resize.disconnect(); } };
}
