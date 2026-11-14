// DASHBOARD: RESOURCE_MONITOR + QUICK_ACTIONS + KERNEL_LOG.
import { h, panel, kv, fmtBytes, fmtUptime, fmtTime } from '../dom.js';

export function mount(view, ctx) {
  const { t } = ctx;
  const monitor = h('div', null, h('p', { class: 'muted' }, t('dash.reading')));
  const logBox = h('pre', { class: 'log' });

  view.append(h('div', { class: 'grid' },
    panel('RESOURCE_MONITOR', monitor),
    panel('QUICK_ACTIONS', quickActions(ctx)),
    h('div', { class: 'wide' }, panel('KERNEL_LOG', logBox)),
  ));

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
  const timer = setInterval(refresh, 5000);

  // Cleanup when the user leaves the panel.
  return () => { clearInterval(timer); unsubscribe(); };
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
  const buttons = [];

  if (ctx.hasModule('wled')) {
    const power = (on) => async () => {
      try {
        await ctx.api('/api/wled/power', { method: 'POST', body: { on } });
        ctx.log('ok', t('wled.logPower', { state: t(on ? 'wled.on' : 'wled.off') }));
      } catch (err) {
        ctx.log('err', `wled: ${err.message}`);
      }
    };
    buttons.push(
      h('button', { class: 'btn btn-primary', onclick: power(true) }, t('dash.ledOn')),
      h('button', { class: 'btn btn-ghost', onclick: power(false) }, t('dash.ledOff')));
  }

  for (const m of ctx.me.modules.filter((m) => m.id !== 'dashboard')) {
    buttons.push(h('button', { class: 'btn btn-ghost', onclick: () => ctx.navigate(m.id) }, `> ${m.title}`));
  }

  return buttons.length
    ? h('div', { class: 'actions' }, buttons)
    : h('p', { class: 'muted' }, t('dash.noActions'));
}
