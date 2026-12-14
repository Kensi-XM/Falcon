// CHARGER: the Anker Prime Charger 250W over Bluetooth, live via SignalR (/hubs/charger).
// Events: "state" (connection status + the six ports), "minute" (a new point of the day chart).
// The first connection is confirmed on the charger itself: a banner counts down the seconds.
import { h, panel, fmtTime } from '../dom.js';

const MAX_WATTS = 250;   // the charger's total; also the top of a port bar
const PORT_MAX = { C1: 140, C2: 140, C3: 100, C4: 100, A1: 18, A2: 18 }; // rough per-port ceilings for the bars

export async function mount(view, ctx) {
  const { t } = ctx;
  const banner = h('div', { class: 'charger-banner', hidden: true, 'aria-live': 'polite' });
  const totalEl = h('span', { class: 'big' }, '--');
  const totalBar = h('i');
  const status = h('p', { class: 'muted', 'aria-live': 'polite' });
  const ports = h('div', { class: 'charger-ports' });
  const chart = h('div', { class: 'charger-chart' });
  const chartNote = h('p', { class: 'muted charger-chart-note' });

  view.append(h('div', { class: 'grid' },
    h('div', { class: 'wide' }, panel('ANKER_PRIME_250W',
      banner,
      h('div', { class: 'charger-total' },
        h('span', { class: 'muted' }, t('charger.total')), totalEl, h('span', { class: 'muted' }, `/ ${MAX_WATTS} W`),
        h('span', { class: 'charger-bar charger-bar-total' }, totalBar)),
      ports, status)),
    h('div', { class: 'wide' }, panel('POWER_24H', chart, chartNote)),
  ));

  let snapshot = null;
  let history = [];

  // ---------- banner: the charger is waiting for a press on its knob ----------
  const connectBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => reconnect() }, t('charger.connect'));
  async function reconnect() {
    connectBtn.disabled = true;
    try { await ctx.api('/api/charger/connect', { method: 'POST' }); } catch (err) { ctx.log('err', `charger: ${err.message}`); }
    setTimeout(() => { connectBtn.disabled = false; }, 3000);
  }

  function renderBanner() {
    const s = snapshot;
    if (!s || s.status !== 'pairing') { banner.hidden = true; return; }
    banner.hidden = false;
    if (s.message === 'missed') {
      banner.className = 'charger-banner warn';
      banner.replaceChildren(h('span', null, t('charger.missed')), connectBtn);
      return;
    }
    const left = s.pairingUntil ? Math.max(0, Math.round((new Date(s.pairingUntil) - Date.now()) / 1000)) : null;
    banner.className = 'charger-banner info';
    banner.replaceChildren(h('b', null, t('charger.pressKnob')), left != null ? h('span', { class: 'charger-count' }, ` ${left} s`) : null);
  }

  // ---------- ports: on / off ----------
  let busyPort = null;
  function portButton(port, on, online) {
    return h('button', {
      class: `msg-act${on ? '' : ' err'}`, type: 'button', disabled: !online || busyPort === port,
      title: t(on ? 'charger.portOn' : 'charger.portOff', { port: port === 'A' ? 'A1+A2' : port }),
      onclick: () => switchPort(port, on),
    }, t(on ? 'charger.on' : 'charger.off'));
  }

  async function switchPort(port, on) {
    busyPort = port;
    render();
    const label = port === 'A' ? 'A1+A2' : port;
    try {
      await ctx.api('/api/charger/port', { method: 'POST', body: { port, on } });
      ctx.log('ok', `charger: ${t(on ? 'charger.portOn' : 'charger.portOff', { port: label })}`);
    } catch (err) {
      ctx.log('err', `charger: ${label}: ${err.message}`);
      status.className = 'err';
      status.textContent = `> ${label}: ${err.message}`;
    } finally {
      // The next telemetry (every few seconds) shows the result; until then the buttons rest.
      setTimeout(() => { busyPort = null; render(); }, 1500);
    }
  }

  // ---------- ports ----------
  function render() {
    const s = snapshot;
    if (!s) return;
    const online = s.status === 'online';
    totalEl.textContent = online ? s.totalWatts.toFixed(1) : '--';
    totalEl.className = `big ${online ? 'ok' : 'muted'}`;
    totalBar.style.width = online ? `${Math.min(100, (s.totalWatts / MAX_WATTS) * 100)}%` : '0';

    const names = ['C1', 'C2', 'C3', 'C4', 'A1', 'A2'];
    ports.replaceChildren(...names.map((name) => {
      const p = s.ports?.find((x) => x.name === name);
      const active = online && p && (p.status === 1 || p.watts > 0.05);
      // A1 and A2 are switched together by the charger: their buttons say so.
      const target = name.startsWith('A') ? 'A' : name;
      return h('div', { class: `charger-port${active ? ' active' : ''}` },
        h('span', { class: 'charger-port-name' }, name),
        h('span', { class: 'charger-port-w' }, active ? `${p.watts.toFixed(1)} W` : '—'),
        h('span', { class: 'muted charger-port-va' }, active ? `${p.volts.toFixed(1)} V · ${p.amps.toFixed(2)} A` : t(online ? 'charger.free' : 'charger.unknown')),
        h('span', { class: 'charger-bar' }, h('i', { style: `width:${active ? Math.min(100, (p.watts / PORT_MAX[name]) * 100) : 0}%` })),
        h('span', { class: 'charger-port-btns' },
          portButton(target, true, online), portButton(target, false, online),
          target === 'A' ? h('span', { class: 'muted charger-port-pair' }, 'A1+A2') : null));
    }));

    const parts = [t(`charger.status.${s.status}`)];
    if (s.device) parts.push(s.device);
    if (s.updated && online) parts.push(t('charger.updated', { time: fmtTime(s.updated) }));
    if (s.status === 'error' && s.message) parts.push(s.message);
    status.className = s.status === 'error' ? 'err' : online ? 'muted' : 'warn';
    status.textContent = `> ${parts.join('  |  ')}`;
    renderBanner();
  }

  // ---------- the day: per-minute averages of the total, as bars ----------
  function renderChart() {
    if (!history.length) {
      chart.replaceChildren();
      chartNote.textContent = t('charger.noHistory');
      return;
    }
    const max = Math.max(5, ...history.map((x) => x.watts));
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${24 * 60} 100`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', t('charger.chartLabel'));
    const start = Date.now() - 24 * 3600 * 1000;
    const path = history.map((x) => {
      const minute = Math.round((new Date(x.time) - start) / 60000);
      return minute >= 0 ? `M${minute} 100V${100 - (x.watts / max) * 100}` : '';
    }).join('');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', path);
    p.setAttribute('class', 'charger-chart-line');
    svg.append(p);
    chart.replaceChildren(svg);
    const peak = history.reduce((a, b) => (b.watts > a.watts ? b : a));
    const avg = history.reduce((a, b) => a + b.watts, 0) / history.length;
    // Energy: each point is a one-minute average -> W·min / 60 = Wh.
    const wh = history.reduce((a, b) => a + b.watts, 0) / 60;
    chartNote.textContent = t('charger.chartNote', {
      peak: peak.watts.toFixed(1), at: fmtTime(peak.time).slice(0, 5), avg: avg.toFixed(1), wh: wh.toFixed(1), max: max.toFixed(0),
    });
  }

  const tick = setInterval(renderBanner, 1000);

  try { history = await ctx.api('/api/charger/history'); } catch { history = []; }
  renderChart();

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/charger', {
      state: (s) => { snapshot = s; render(); },
      minute: (m) => { history.push(m); history = history.slice(-24 * 60); renderChart(); },
    });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `charger: ${err.message}`);
    status.className = 'err';
    status.textContent = t('hub.failed', { msg: err.message });
  }

  return () => { clearInterval(tick); hub?.stop(); };
}
