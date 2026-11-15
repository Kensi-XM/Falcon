// AIR_MONITOR: Qingping sensor readings pushed live via SignalR (/hubs/air, event "reading").
// Shows "offline" when no packet arrived for Air:StaleAfterSeconds (default 2 min).
import { h, panel, fmtTime } from '../dom.js';

// Thresholds -> status color.
const level = (value, ok, warn) => (value == null ? 'muted' : value < ok ? 'ok' : value < warn ? 'warn' : 'err');
const show = (v) => (v == null ? '--' : v);

// BLE signal strength (dBm) -> rough quality.
function signal(rssi) {
  if (rssi == null) return null;
  const bars = rssi >= -60 ? '▂▄▆█' : rssi >= -70 ? '▂▄▆_' : rssi >= -80 ? '▂▄__' : '▂___';
  return `${bars} ${rssi} dBm`;
}

export async function mount(view, ctx) {
  const { t } = ctx;
  const metrics = h('div', { class: 'metrics' }, h('p', { class: 'muted' }, t('air.waiting')));
  const status = h('p', { class: 'muted', 'aria-live': 'polite' });
  const history = h('tbody');

  view.append(h('div', { class: 'grid' },
    h('div', { class: 'wide' }, panel('AIR_QUALITY', metrics, status)),
    h('div', { class: 'wide' }, panel('SENSOR_HISTORY',
      h('table', null,
        h('thead', null, h('tr', null,
          [t('air.time'), 'CO2', 'PM2.5', 'PM10', t('air.temp'), t('air.rh')].map((x) => h('th', null, x)))),
        history))),
  ));

  const config = await ctx.api('/api/air/config').catch(() => ({ source: 'ble', staleAfterSeconds: 120 }));
  let last = null;

  const metric = (label, value, unit, cls) =>
    h('div', { class: 'metric' }, h('span', { class: 'muted' }, label), h('span', { class: `big ${cls}` }, show(value)), h('span', { class: 'muted' }, unit));

  // Status line: last update, signal, demo/offline marker. Re-checked every few seconds.
  function renderStatus() {
    if (!last) return;
    const ageSec = (Date.now() - new Date(last.time).getTime()) / 1000;
    const offline = ageSec > config.staleAfterSeconds;
    const parts = [t('air.updated', { time: fmtTime(last.time) })];
    if (signal(last.rssi)) parts.push(t('air.signal', { value: signal(last.rssi) }));
    if (config.source === 'demo') parts.push(t('air.demo'));
    if (offline) parts.push(t('air.offline'));
    status.className = offline ? 'warn' : 'muted';
    status.textContent = parts.join('  |  ');
    metrics.classList.toggle('stale', offline);
  }

  function onReading(r) {
    const changed = !last || ['co2', 'pm25', 'pm10', 'temperature', 'humidity'].some((k) => last[k] !== r[k]);
    last = r;

    metrics.replaceChildren(
      metric('CO2', r.co2, 'ppm', level(r.co2, 800, 1200)),
      metric('PM2.5', r.pm25, 'µg/m³', level(r.pm25, 15, 35)),
      metric('PM10', r.pm10, 'µg/m³', level(r.pm10, 45, 100)),
      metric(t('air.temp'), r.temperature, '°C', 'info'),
      metric(t('air.humidity'), r.humidity, '%', r.humidity == null ? 'muted' : r.humidity < 30 || r.humidity > 65 ? 'warn' : 'ok'),
      r.battery != null ? metric(t('air.battery'), r.battery, '%', level(100 - r.battery, 80, 90)) : null);
    renderStatus();

    // History: only when values changed (keepalive packets repeat the same numbers).
    if (changed) {
      history.prepend(h('tr', null,
        [fmtTime(r.time), r.co2, r.pm25, r.pm10, r.temperature, r.humidity].map((v) => h('td', null, show(v)))));
      while (history.children.length > 10) history.lastChild.remove();
    }
  }

  const timer = setInterval(renderStatus, 5000);

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/air', { reading: onReading });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `air: ${err.message}`);
    metrics.replaceChildren(h('p', { class: 'err' }, t('hub.failed', { msg: err.message })));
  }

  return () => { clearInterval(timer); hub?.stop(); };
}
