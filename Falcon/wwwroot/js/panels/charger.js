// CHARGER: the Anker Prime Charger 250W over Bluetooth, live via SignalR (/hubs/charger).
// Event: "state" (connection status + the six ports). Under it HISTORY (history.js): the power of
// every port, kept for good.
// The first connection is confirmed on the charger itself: a banner counts down the seconds.
import { h, panel, fmtTime } from '../dom.js';
import { getLang } from '../i18n.js';
import { historyPanel } from '../history.js';

const MAX_WATTS = 250;   // the charger's total; also the top of a port bar
const PORT_MAX = { C1: 140, C2: 140, C3: 100, C4: 100, A1: 18, A2: 18 }; // rough per-port ceilings for the bars

export async function mount(view, ctx) {
  const { t } = ctx;
  const banner = h('div', { class: 'charger-banner', hidden: true, 'aria-live': 'polite' });
  const totalEl = h('span', { class: 'big' }, '--');
  const totalBar = h('i');
  const status = h('p', { class: 'muted', 'aria-live': 'polite' });
  const ports = h('div', { class: 'charger-ports' });

  // Energy: Wh, from 1000 on kWh. In the calendar's small cells without the unit (k = kWh).
  const num = (v, digits) => v.toLocaleString(getLang(), { maximumFractionDigits: digits });
  const energy = (wh) => (wh >= 1000 ? `${num(wh / 1000, 2)} ${t('hist.kwh')}` : `${num(wh, wh < 10 ? 1 : 0)} ${t('hist.wh')}`);
  const port = (key, slot) => ({ key, label: key.toUpperCase(), unit: t('hist.w'), plot: 'w', plotTitle: t('charger.power'), slot, digits: 1, zero: true });
  const history = historyPanel(ctx, {
    id: 'charger',
    buckets: { hour: 10, day: 120, week: 900, month: 3600 },
    series: [
      { ...port('total', 0), label: t('charger.total'), on: true },
      ...['c1', 'c2', 'c3', 'c4', 'a1', 'a2'].map((key, i) => port(key, i + 1)),
    ],
    heat: {
      key: 'total', field: 'sum', zero: true, label: t('charger.heat'), format: energy,
      short: (wh) => (wh >= 1000 ? `${num(wh / 1000, 1)}k` : num(wh, 0)),
    },
  });

  view.append(h('div', { class: 'grid' },
    h('div', { class: 'wide' }, panel('ANKER_PRIME_250W',
      banner,
      h('div', { class: 'charger-total' },
        h('span', { class: 'muted' }, t('charger.total')), totalEl, h('span', { class: 'muted' }, `/ ${MAX_WATTS} W`),
        h('span', { class: 'charger-bar charger-bar-total' }, totalBar)),
      ports, status)),
    h('div', { class: 'wide' }, history.el),
  ));

  let snapshot = null;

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

  const tick = setInterval(renderBanner, 1000);

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/charger', {
      state: (s) => { snapshot = s; render(); },
    });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `charger: ${err.message}`);
    status.className = 'err';
    status.textContent = t('hub.failed', { msg: err.message });
  }

  return () => { clearInterval(tick); history.stop(); hub?.stop(); };
}
