// CHARGER: the Anker Prime Charger 250W over Bluetooth, live via SignalR (/hubs/charger).
// Event: "state" (connection status, the six ports, switches, timers, rules). Under it HISTORY (history.js): the power of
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
  const faults = h('div', { class: 'charger-banner err', role: 'alert', hidden: true });
  const settings = h('section', { class: 'charger-settings', hidden: true });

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
      banner, faults,
      h('div', { class: 'charger-total' },
        h('span', { class: 'muted' }, t('charger.total')), totalEl, h('span', { class: 'muted' }, `/ ${MAX_WATTS} W`),
        h('span', { class: 'charger-bar charger-bar-total' }, totalBar)),
      ports, settings, status)),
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

  // ---------- ports ----------
  // The cards are built once and only updated (a reading comes every 2-3 s): a button under the
  // finger or the keyboard focus stays where it is.
  const PORTS = ['C1', 'C2', 'C3', 'C4', 'A1', 'A2'];
  const targetOf = (name) => (name.startsWith('A') ? 'A' : name); // A1 and A2 are switched together
  const labelOf = (target) => (target === 'A' ? 'A1+A2' : target);
  const pending = new Map(); // target -> { on, until }: asked for, the charger has not confirmed yet
  const asked = new Map();   // target -> on: the last wish, for a firmware that does not tell the switches
  let opened = null;         // the target whose settings are open

  const switchOf = (target) => snapshot?.switches?.find((x) => x.port === target);
  const timeLeft = (ends) => {
    const s = Math.max(0, Math.round((new Date(ends) - Date.now()) / 1000));
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${mm}:${String(s % 60).padStart(2, '0')}`;
  };

  const cards = PORTS.map((name) => {
    const target = targetOf(name);
    const toggle = h('button', { class: 'charger-switch', type: 'button', role: 'switch', onclick: () => switchPort(target, toggle.getAttribute('aria-checked') !== 'true') }, h('i'));
    const watts = h('span', { class: 'charger-port-w' }, '—');
    const va = h('span', { class: 'muted charger-port-va' });
    const bar = h('i');
    const device = h('span', { class: 'muted charger-port-dev' });
    const info = h('span', { class: 'charger-port-info' });
    const more = h('button', { class: 'msg-act charger-more', type: 'button', 'aria-expanded': 'false', onclick: () => openSettings(target) }, t('charger.more'));
    const el = h('div', { class: 'charger-port' },
      h('span', { class: 'charger-port-top' }, h('span', { class: 'charger-port-name' }, name), toggle),
      watts, va, h('span', { class: 'charger-bar' }, bar), device, info, more);
    return { name, target, toggle, watts, va, bar, device, info, more, el };
  });
  ports.append(...cards.map((c) => c.el));

  async function send(target, path, method, body) {
    try {
      await ctx.api(`/api/charger/${path}`, { method, body: { port: target, ...body } });
      return true;
    } catch (err) {
      ctx.log('err', `charger: ${labelOf(target)}: ${err.message}`);
      return false;
    }
  }

  async function switchPort(target, on) {
    pending.set(target, { on, until: Date.now() + 6000 });
    render();
    if (await send(target, 'port', 'POST', { on })) ctx.log('ok', `charger: ${t(on ? 'charger.portOn' : 'charger.portOff', { port: labelOf(target) })}`);
    else { pending.delete(target); render(); }
  }

  function render() {
    const s = snapshot;
    if (!s) return;
    const online = s.status === 'online';
    totalEl.textContent = online ? s.totalWatts.toFixed(1) : '--';
    totalEl.className = `big ${online ? 'ok' : 'muted'}`;
    totalBar.style.width = online ? `${Math.min(100, (s.totalWatts / MAX_WATTS) * 100)}%` : '0';

    for (const [target, p] of pending) {
      if (switchOf(target)?.on === p.on) pending.delete(target);
      else if (Date.now() > p.until) {
        pending.delete(target);
        if (!switchOf(target)) asked.set(target, p.on);
        else ctx.log('warn', `charger: ${t('charger.notSwitched', { port: labelOf(target) })}`);
      }
    }

    for (const c of cards) {
      const p = s.ports?.find((x) => x.name === c.name);
      const sw = switchOf(c.target);
      const wait = pending.get(c.target);
      const active = online && p && (p.status === 1 || p.watts > 0.05);
      const on = wait ? wait.on : sw ? sw.on : asked.get(c.target) ?? true;
      c.el.classList.toggle('active', Boolean(active));
      c.el.classList.toggle('off', online && !on);
      c.toggle.setAttribute('aria-checked', String(on));
      c.toggle.setAttribute('aria-label', t('charger.switch', { port: labelOf(c.target) }));
      c.toggle.title = t('charger.switch', { port: labelOf(c.target) });
      c.toggle.disabled = !online || Boolean(wait);
      c.watts.textContent = active ? `${p.watts.toFixed(1)} W` : '—';
      c.va.textContent = active ? `${p.volts.toFixed(1)} V · ${p.amps.toFixed(2)} A`
        : t(!online ? 'charger.unknown' : !on ? 'charger.isOff' : 'charger.free');
      c.bar.style.width = `${active ? Math.min(100, (p.watts / PORT_MAX[c.name]) * 100) : 0}%`;
      const device = online ? s.devices?.[c.name] : null;
      c.device.textContent = device?.name ?? '';
      c.device.title = device ? t('charger.device', { code: device.code }) : '';
      c.more.disabled = !online || !sw;
      c.more.setAttribute('aria-expanded', String(opened === c.target));
    }
    renderTimes();

    faults.hidden = !online || !s.faults?.length;
    faults.textContent = (s.faults ?? []).map((f) => t(f === 'heat' ? 'charger.heatFault' : 'charger.portFault', { port: labelOf(f) })).join(' · ');

    const parts = [t(`charger.status.${s.status}`)];
    if (s.device) parts.push(s.device);
    if (s.firmware) parts.push(t('charger.firmware', { v: s.firmware }));
    if (s.updated && online) parts.push(t('charger.updated', { time: fmtTime(s.updated) }));
    if (s.status === 'error' && s.message) parts.push(s.message);
    status.className = s.status === 'error' ? 'err' : online ? 'muted' : 'warn';
    status.textContent = `> ${parts.join('  |  ')}`;
    renderBanner();
  }

  // What runs on its own: the countdown, "charged at", what will happen when charged.
  function renderTimes() {
    const online = snapshot?.status === 'online';
    for (const c of cards) {
      const ends = online ? switchOf(c.target)?.timerEnds : null;
      const done = snapshot?.charged?.[c.target];
      const mode = snapshot?.rules?.[c.target]?.mode ?? 'none';
      c.info.className = `charger-port-info ${ends ? 'warn' : done ? 'ok' : 'muted'}`;
      c.info.textContent = ends ? t('charger.offIn', { time: timeLeft(ends) })
        : done ? t('charger.chargedAt', { time: fmtTime(done.time).slice(0, 5) })
          : online && mode !== 'none' ? t(`charger.will.${mode}`) : '';
    }
    if (opened) {
      const ends = switchOf(opened)?.timerEnds;
      timerState.textContent = ends ? t('charger.offIn', { time: timeLeft(ends) }) : t('charger.noTimer');
      timerState.className = ends ? 'warn' : 'muted';
      timerCancel.hidden = !ends;
    }
  }

  // ---------- settings of one port, under the cards ----------
  const minutes = h('input', { type: 'number', min: 1, max: 1440, value: '45', class: 'charger-num', 'aria-label': t('charger.minutes') });
  const timerState = h('span', { class: 'muted', 'aria-live': 'off' });
  const timerCancel = h('button', { class: 'btn btn-ghost', type: 'button', hidden: true, onclick: () => setTimer(0) }, t('charger.cancel'));
  const ruleWatts = h('input', { type: 'number', min: 0.5, max: 100, step: 0.5, class: 'charger-num', 'aria-label': t('charger.watts'), onchange: () => setRule() });
  const ruleMinutes = h('input', { type: 'number', min: 1, max: 120, class: 'charger-num', 'aria-label': t('charger.minutes'), onchange: () => setRule() });
  const modes = ['none', 'notify', 'off'].map((mode) => h('button', { class: 'btn btn-ghost', type: 'button', 'data-mode': mode, onclick: () => setRule(mode) }, t(`charger.mode.${mode}`)));
  const ruleLimits = h('div', { class: 'charger-set-row' },
    t('charger.chargedWhen'), ruleWatts, t('charger.forMinutes'), ruleMinutes, t('charger.min'));
  const ruleHint = h('p', { class: 'muted hist-hint' });
  const settingsTitle = h('b', { class: 'info' });

  async function setTimer(value) {
    const n = Math.round(Number(value));
    if (!(n >= 0 && n <= 1440)) { minutes.focus(); return; }
    if (await send(opened, 'timer', 'POST', { minutes: n })) {
      ctx.log('ok', `charger: ${labelOf(opened)}: ${n ? t('charger.timerSet', { n }) : t('charger.timerOff')}`);
    }
  }

  async function setRule(mode = snapshot.rules[opened].mode) {
    const rule = { mode, watts: Number(ruleWatts.value), minutes: Math.round(Number(ruleMinutes.value)) };
    if (!(await send(opened, 'rule', 'PUT', rule))) fillRule();
  }

  function fillRule() {
    const rule = snapshot.rules[opened];
    for (const b of modes) {
      const on = b.dataset.mode === rule.mode;
      b.className = `btn ${on ? 'btn-primary' : 'btn-ghost'}`;
      b.setAttribute('aria-pressed', String(on));
    }
    if (document.activeElement !== ruleWatts) ruleWatts.value = rule.watts;
    if (document.activeElement !== ruleMinutes) ruleMinutes.value = rule.minutes;
    ruleLimits.hidden = rule.mode === 'none';
    ruleHint.textContent = t(`charger.hint.${rule.mode}`);
  }

  settings.append(
    h('div', { class: 'charger-set-head' }, settingsTitle,
      h('button', { class: 'msg-act muted', type: 'button', 'aria-label': t('charger.close'), onclick: () => openSettings(opened) }, '×')),
    h('div', { class: 'charger-set-title' }, t('charger.timer')),
    h('div', { class: 'charger-set-row' },
      [30, 60, 120, 240].map((n) => h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setTimer(n) }, n < 60 ? `${n} ${t('charger.min')}` : `${n / 60} ${t('charger.h')}`)),
      h('span', { class: 'charger-set-own' }, minutes, t('charger.min'), h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setTimer(minutes.value || NaN) }, t('charger.start')))),
    h('div', { class: 'charger-set-row' }, timerState, timerCancel),
    h('div', { class: 'charger-set-title' }, t('charger.whenCharged')),
    h('div', { class: 'charger-set-row' }, modes),
    ruleLimits, ruleHint);

  function openSettings(target) {
    const was = opened;
    opened = was === target ? null : target;
    settings.hidden = !opened;
    if (opened) {
      settingsTitle.textContent = `${t('charger.port')} ${labelOf(opened)}`;
      fillRule();
    }
    render();
    // Closed: the focus goes back to the button that had opened it.
    if (!opened) cards.find((c) => c.target === was)?.more.focus();
  }

  const tick = setInterval(() => { renderBanner(); renderTimes(); }, 1000);

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/charger', {
      state: (s) => { snapshot = s; render(); if (opened) fillRule(); },
    });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `charger: ${err.message}`);
    status.className = 'err';
    status.textContent = t('hub.failed', { msg: err.message });
  }

  return () => { clearInterval(tick); history.stop(); hub?.stop(); };
}
