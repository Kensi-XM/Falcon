// AIR_MONITOR: Qingping sensor readings pushed live via SignalR (/hubs/air, event "reading").
import { h, panel, fmtTime } from '../dom.js';

// Thresholds -> status color.
const level = (value, ok, warn) => (value < ok ? 'ok' : value < warn ? 'warn' : 'err');

export async function mount(view, ctx) {
  const { t } = ctx;
  const metrics = h('div', { class: 'metrics' }, h('p', { class: 'muted' }, t('air.waiting')));
  const updated = h('p', { class: 'muted', 'aria-live': 'polite' });
  const history = h('tbody');

  view.append(h('div', { class: 'grid' },
    h('div', { class: 'wide' }, panel('AIR_QUALITY', metrics, updated)),
    h('div', { class: 'wide' }, panel('SENSOR_HISTORY',
      h('table', null,
        h('thead', null, h('tr', null,
          [t('air.time'), 'CO2', 'PM2.5', 'PM10', t('air.temp'), t('air.rh')].map((x) => h('th', null, x)))),
        history))),
  ));

  const metric = (label, value, unit, cls) =>
    h('div', { class: 'metric' }, h('span', { class: 'muted' }, label), h('span', { class: `big ${cls}` }, value), h('span', { class: 'muted' }, unit));

  function onReading(r) {
    metrics.replaceChildren(
      metric('CO2', r.co2, 'ppm', level(r.co2, 800, 1200)),
      metric('PM2.5', r.pm25, 'µg/m³', level(r.pm25, 15, 35)),
      metric('PM10', r.pm10, 'µg/m³', level(r.pm10, 45, 100)),
      metric(t('air.temp'), r.temperature, '°C', 'info'),
      metric(t('air.humidity'), r.humidity, '%', r.humidity < 30 || r.humidity > 65 ? 'warn' : 'ok'));
    updated.textContent = t('air.updated', { time: fmtTime(r.time) });

    history.prepend(h('tr', null,
      [fmtTime(r.time), r.co2, r.pm25, r.pm10, r.temperature, r.humidity].map((v) => h('td', null, v))));
    while (history.children.length > 10) history.lastChild.remove();
  }

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/air', { reading: onReading });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `air: ${err.message}`);
    metrics.replaceChildren(h('p', { class: 'err' }, t('hub.failed', { msg: err.message })));
  }

  return () => hub?.stop();
}
