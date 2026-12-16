// DASHBOARD: QUICK_ACTIONS (live LED + air tiles, shortcuts) + RESOURCE_MONITOR + KERNEL_LOG.
import { h, panel, kv, fmtBytes, fmtUptime, fmtTime } from '../dom.js';
import { remember } from '../live.js';

export function mount(view, ctx) {
  const { t } = ctx;
  const monitor = h('div', null, h('p', { class: 'muted' }, t('dash.reading')));
  const logBox = h('pre', { class: 'log' });
  const quick = quickActions(ctx);

  // RESOURCE_MONITOR only for admins and users with the "dashboard.monitor" right (USERS);
  // the server checks the same right (DashboardModule.cs).
  const canMonitor = ctx.me.isAdmin || (ctx.me.perms ?? []).includes('dashboard.monitor');

  // Quick actions first: on a phone they are the most useful thing on the screen.
  // What the rows mean sits behind a "?" in the corner, not under every value.
  const monitorHelp = h('div', { class: 'dash-help', hidden: true },
    ['cpu', 'load', 'temp', 'mem', 'disk'].map((k) => h('p', { class: 'muted' }, t(`dash.help.${k}`))));
  const helpBtn = h('button', {
    class: 'dash-help-btn', type: 'button', 'aria-expanded': 'false', title: t('set.help'), 'aria-label': t('set.help'),
    onclick: () => {
      monitorHelp.hidden = !monitorHelp.hidden;
      helpBtn.setAttribute('aria-expanded', String(!monitorHelp.hidden));
    },
  }, '?');
  const monitorPanel = panel('RESOURCE_MONITOR', monitorHelp, monitor);
  monitorPanel.querySelector('header').append(helpBtn);
  monitorPanel.classList.add('has-help');

  view.append(h('div', { class: 'grid' },
    canMonitor ? panel('QUICK_ACTIONS', quick.el) : h('div', { class: 'wide' }, panel('QUICK_ACTIONS', quick.el)),
    canMonitor ? monitorPanel : null,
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
  let timer = 0;
  async function refresh() {
    try {
      const s = await ctx.api('/api/dashboard/status');
      monitor.replaceChildren(renderStatus(s, t));
      if (failed) ctx.log('ok', t('dash.backOnline'));
      failed = false;
    } catch (err) {
      // The right was taken away while the page was open: stop asking.
      if (err.status === 403) {
        clearInterval(timer);
        monitor.replaceChildren(h('p', { class: 'muted' }, t('dash.noMonitor')));
        return;
      }
      if (!failed) ctx.log('err', `status: ${err.message}`);
      failed = true;
    }
  }
  if (canMonitor) {
    refresh();
    // Background tab: don't poll (saves traffic, especially over Tor).
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  }

  // Cleanup when the user leaves the panel.
  return () => { clearInterval(timer); clearInterval(quickTimer); unsubscribe(); };
}

// Green / yellow / red by how full something is (CPU, memory, disk).
const level = (pct, warn = 70, bad = 90) => (pct == null ? 'muted' : pct < warn ? 'ok' : pct < bad ? 'warn' : 'err');

/** A thin bar under a value: how full (0..100), coloured like the value. */
function meter(pct, cls) {
  const fill = h('i');
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return h('span', { class: `dash-meter ${cls}`, 'aria-hidden': 'true' }, fill);
}

/** Value + an optional bar under it. */
const cell = (value, pct, cls) => h('div', { class: 'dash-cell' },
  h('span', { class: cls }, value),
  pct != null ? meter(pct, cls) : null);

function renderStatus(s, t) {
  const rows = [
    [t('dash.host'), s.host],
    [t('dash.os'), `${s.os} (${s.architecture})`],
    [t('dash.runtime'), s.runtime],
  ];

  // CPU: how busy all cores together were over the last seconds.
  const cpu = s.cpuUsagePercent;
  rows.push([t('dash.cpu'), cell(
    cpu != null ? `${Math.round(cpu)}% · ${t('dash.cores', { n: s.cpuCount })}` : `... · ${t('dash.cores', { n: s.cpuCount })}`,
    cpu, level(cpu))]);

  // LOAD (Linux): how many tasks wanted a core, averaged over 1 / 5 / 15 minutes. Shown next
  // to the number of cores - "1.0 on 4 cores" is a quarter of the machine, not "100%".
  if (s.loadAverage) {
    const [m1, m5, m15] = s.loadAverage;
    const share = Math.round((m1 / s.cpuCount) * 100);
    rows.push([t('dash.load'), cell(
      `${m1.toFixed(2)} · ${m5.toFixed(2)} · ${m15.toFixed(2)}  (${share}%)`,
      null, level(share, 70, 100))]);
  }

  if (s.cpuTemperatureC != null) {
    const temp = s.cpuTemperatureC;
    rows.push([t('dash.temp'), cell(`${temp} °C`, null, temp < 60 ? 'ok' : temp < 75 ? 'warn' : 'err')]);
  }

  // Memory of the whole system (what other programs use too) and of Falcon itself.
  const used = s.memoryAvailableBytes != null ? s.memoryTotalBytes - s.memoryAvailableBytes : null;
  const memPct = used != null ? Math.round((used / s.memoryTotalBytes) * 100) : null;
  rows.push([t('dash.mem'), used != null
    ? cell(`${fmtBytes(used)} / ${fmtBytes(s.memoryTotalBytes)} (${memPct}%)`, memPct, level(memPct))
    : fmtBytes(s.memoryTotalBytes)]);
  rows.push([t('dash.app'), fmtBytes(s.processMemoryBytes)]);

  // The disk the uploaded files are on (FILES, chat attachments).
  if (s.diskTotalBytes) {
    const diskUsed = s.diskTotalBytes - s.diskFreeBytes;
    const diskPct = Math.round((diskUsed / s.diskTotalBytes) * 100);
    rows.push([t('dash.disk'), cell(
      t('dash.diskValue', { used: fmtBytes(diskUsed), total: fmtBytes(s.diskTotalBytes), pct: diskPct, free: fmtBytes(s.diskFreeBytes) }),
      diskPct, level(diskPct, 80, 95))]);
  }

  rows.push([t('dash.uptime'), t('dash.uptimeValue', { sys: fmtUptime(s.systemUptimeSeconds), app: fmtUptime(s.appUptimeSeconds) })]);
  return kv(rows);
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
        remember('air', r); // AIR_MONITOR opens with it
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

  // --- CHARGER tile: total power and how many ports are in use ---
  if (ctx.hasModule('charger')) {
    const total = h('span', { class: 'qa-value muted' }, '--');
    const extra = h('span', { class: 'muted qa-sub' });
    tiles.push(h('div', { class: 'qa-tile' },
      h('a', { class: 'qa-label', href: '#/charger' }, 'CHARGER'), total, extra));
    refreshers.push(async () => {
      try {
        const s = remember('charger', await ctx.api('/api/charger/state')); // CHARGER opens with it
        const online = s.status === 'online';
        total.className = `qa-value ${online ? 'ok' : s.status === 'error' ? 'err' : 'muted'}`;
        total.textContent = online ? `${s.totalWatts.toFixed(1)} W` : t(`charger.status.${s.status}`);
        const used = (s.ports ?? []).filter((p) => p.status === 1 || p.watts > 0.05);
        extra.textContent = online ? (used.length ? used.map((p) => `${p.name} ${p.watts.toFixed(1)} W`).join(' · ') : t('charger.idle')) : '';
      } catch {
        total.className = 'qa-value err';
        total.textContent = t('dash.unavailable');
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
