// DASHBOARD: QUICK_ACTIONS (live LED + air tiles, shortcuts) + RESOURCE_MONITOR + KERNEL_LOG.
import { h, panel, kv, fmtBytes, fmtUptime, fmtTime } from '../dom.js';

export function mount(view, ctx) {
  const { t } = ctx;
  const monitor = h('div', null, h('p', { class: 'muted' }, t('dash.reading')));
  const logBox = h('pre', { class: 'log' });
  const quick = quickActions(ctx);

  // Quick actions first: on a phone they are the most useful thing on the screen.
  view.append(h('div', { class: 'grid' },
    panel('QUICK_ACTIONS', quick.el),
    panel('RESOURCE_MONITOR', monitor),
    h('div', { class: 'wide' }, panel('KERNEL_LOG', logBox)),
  ));
  quick.refresh();
  const quickTimer = setInterval(() => { if (!document.hidden) quick.refresh(); }, 10000);

  // --- KERNEL_LOG ---
  const addLine = (line) => {
    logBox.append(h('div', { class: line.level },
      h('span', { class: 't' }, `[${fmtTime(line.time)}] `), line.text));
    logBox.scrollTop = logBox.scrollHeight;
  };
  ctx.logLines().forEach(addLine);
  const unsubscribe = ctx.onLog(addLine);

  // --- RESOURCE_MONITOR: poll the API every 5 seconds ---
  let failed = false;
  async function refresh() {
    try {
      const s = await ctx.api('/api/dashboard/status');
      monitor.replaceChildren(renderStatus(s, t));
      if (failed) ctx.log('ok', t('dash.backOnline'));
      failed = false;
    } catch (err) {
      if (!failed) ctx.log('err', `status: ${err.message}`);
      failed = true;
    }
  }
  refresh();
  // Background tab: don't poll (saves traffic, especially over Tor).
  const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);

  // Cleanup when the user leaves the panel.
  return () => { clearInterval(timer); clearInterval(quickTimer); unsubscribe(); };
}

function renderStatus(s, t) {
  const used = s.memoryAvailableBytes != null ? s.memoryTotalBytes - s.memoryAvailableBytes : null;
  const pct = used != null ? Math.round((used / s.memoryTotalBytes) * 100) : null;

  const temp = s.cpuTemperatureC;
  const tempCls = temp == null ? 'muted' : temp < 60 ? 'ok' : temp < 75 ? 'warn' : 'err';
  const memCls = pct == null ? 'muted' : pct < 70 ? 'ok' : pct < 90 ? 'warn' : 'err';

  const bar = h('div', { class: 'progress-bar progress-bar-no-arrow' },
    h('div', { class: 'progress-bar-filled' }));
  bar.firstChild.style.width = `${pct ?? 0}%`;

  return h('div', null,
    kv([
      [t('dash.host'), s.host],
      [t('dash.os'), `${s.os} (${s.architecture})`],
      [t('dash.runtime'), s.runtime],
      [t('dash.cpu'), t('dash.cores', { n: s.cpuCount })],
      [t('dash.temp'), h('span', { class: tempCls }, temp != null ? `${temp} °C` : t('dash.na'))],
      [t('dash.load'), s.loadAverage ? s.loadAverage.join('  ') : t('dash.na')],
      [t('dash.mem'), h('span', { class: memCls },
        used != null ? `${fmtBytes(used)} / ${fmtBytes(s.memoryTotalBytes)} (${pct}%)` : fmtBytes(s.memoryTotalBytes))],
      [t('dash.app'), fmtBytes(s.processMemoryBytes)],
      [t('dash.uptime'), t('dash.uptimeValue', { sys: fmtUptime(s.systemUptimeSeconds), app: fmtUptime(s.appUptimeSeconds) })],
    ]),
    pct != null ? bar : null,
  );
}

function quickActions(ctx) {
  const { t } = ctx;
  const tiles = [];
  const refreshers = [];

  // --- LED tile: current state + one toggle button with immediate feedback ---
  if (ctx.hasModule('wled')) {
    let led = null;
    let busy = false;
    const state = h('span', { class: 'qa-value muted' }, '--');
    const toggle = h('button', { class: 'btn btn-ghost qa-btn', type: 'button', disabled: true, onclick: onToggle }, '...');

    const render = (s) => {
      led = s;
      state.className = `qa-value ${s.on ? 'ok' : 'muted'}`;
      state.textContent = s.on ? `${t('wled.on')} · ${Math.round((s.brightness / 255) * 100)}%` : t('wled.off');
      toggle.textContent = s.on ? t('dash.turnOff') : t('dash.turnOn');
      toggle.className = `btn qa-btn ${s.on ? 'btn-ghost' : 'btn-primary'}`;
      toggle.disabled = false;
    };
    const fail = (err) => {
      state.className = 'qa-value err';
      state.textContent = t('dash.unavailable');
      state.title = err.message;
      toggle.disabled = led == null;
    };

    async function onToggle() {
      if (busy || !led) return;
      busy = true;
      toggle.disabled = true;
      toggle.textContent = '...';
      const on = !led.on;
      try {
        render(await ctx.api('/api/wled/power', { method: 'POST', body: { on } }));
        ctx.log('ok', t('wled.logPower', { state: t(on ? 'wled.on' : 'wled.off') }));
      } catch (err) {
        fail(err);
        ctx.log('err', `wled: ${err.message}`);
      } finally {
        busy = false;
        if (led) toggle.disabled = false;
      }
    }

    tiles.push(h('div', { class: 'qa-tile' },
      h('a', { class: 'qa-label', href: '#/wled' }, 'LED_CONTROL'), state, toggle));
    refreshers.push(async () => {
      if (busy) return;
      try { render(await ctx.api('/api/wled/state')); } catch (err) { fail(err); }
    });
  }

  // --- AIR tile: CO2 + temperature / humidity ---
  if (ctx.hasModule('air')) {
    const co2 = h('span', { class: 'qa-value muted' }, '--');
    const extra = h('span', { class: 'muted qa-sub' });
    tiles.push(h('div', { class: 'qa-tile' },
      h('a', { class: 'qa-label', href: '#/air' }, 'AIR_MONITOR'), co2, extra));
    refreshers.push(async () => {
      try {
        const r = await ctx.api('/api/air/latest');
        if (!r) return;
        co2.className = `qa-value ${r.co2 == null ? 'muted' : r.co2 < 800 ? 'ok' : r.co2 < 1200 ? 'warn' : 'err'}`;
        co2.textContent = r.co2 != null ? `CO2 ${r.co2} ppm` : '--';
        extra.textContent = [r.temperature != null ? `${r.temperature} °C` : null, r.humidity != null ? `${r.humidity} %` : null]
          .filter(Boolean).join(' · ');
      } catch {
        co2.className = 'qa-value err';
        co2.textContent = t('dash.unavailable');
      }
    });
  }

  // --- shortcuts to the other sections ---
  const nav = ctx.me.modules
    .filter((m) => m.id !== 'dashboard')
    .map((m) => h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => ctx.navigate(m.id) }, `> ${m.title}`));

  const el = tiles.length || nav.length
    ? h('div', null,
        tiles.length ? h('div', { class: 'qa-tiles' }, tiles) : null,
        nav.length ? h('div', { class: 'qa-nav' }, nav) : null)
    : h('p', { class: 'muted' }, t('dash.noActions'));

  return { el, refresh: () => Promise.all(refreshers.map((r) => r())) };
}
