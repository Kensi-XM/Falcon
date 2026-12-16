// CHARGER: the Anker Prime Charger 250W over Bluetooth, live via SignalR (/hubs/charger).
// Event: "state" (connection status, the six ports, switches, timers, rules, settings). Under it
// HISTORY (history.js): the power of every port, kept for good.
// Settings: tabs by what one wants to do (timer, schedule, when charged, mode, screen); the first
// three list all ports, so nothing has to be opened port by port.
// The first connection is confirmed on the charger itself: a banner counts down the seconds.
import { h, panel, fmtTime } from '../dom.js';
import { getLang } from '../i18n.js';
import { historyPanel } from '../history.js';
import { openLive } from '../live.js';
import { loadLocal, saveLocal } from '../prefs.js';
import { getZone, serverZone } from '../time.js';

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
  const setup = h('div', { class: 'charger-setup', hidden: true });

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
      ports, setup, status)),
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
  const waiting = [];        // other commands on their way: { what, done(), until }
  const TARGETS = ['C1', 'C2', 'C3', 'C4', 'A'];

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
    const star = h('span', { class: 'charger-star', hidden: true, title: t('charger.first') }, '★');
    const el = h('div', { class: 'charger-port' },
      h('span', { class: 'charger-port-top' }, h('span', { class: 'charger-port-name' }, name, star), toggle),
      watts, va, h('span', { class: 'charger-bar' }, bar), device, info);
    return { name, target, toggle, watts, va, bar, device, info, star, el };
  });
  ports.append(...cards.map((c) => c.el));

  // Sends a command. done(): the charger reports it as carried out; the log tells how it ended.
  async function send(what, path, method, body, done = null) {
    try {
      await ctx.api(`/api/charger/${path}`, { method, body });
      if (done) waiting.push({ what, done, until: Date.now() + 12000 });
      return true;
    } catch (err) {
      ctx.log('err', `charger: ${what}: ${err.message}`);
      return false;
    }
  }

  function checkWaiting() {
    for (let i = waiting.length - 1; i >= 0; i--) {
      const { what, done, until } = waiting[i];
      const ok = done();
      if (!ok && Date.now() < until) continue;
      waiting.splice(i, 1);
      ctx.log(ok ? 'ok' : 'warn', `charger: ${what}: ${t(ok ? 'charger.done' : 'charger.notTaken')}`);
    }
  }

  async function switchPort(target, on) {
    pending.set(target, { on, until: Date.now() + 6000 });
    render();
    if (await send(labelOf(target), 'port', 'POST', { port: target, on })) ctx.log('ok', `charger: ${t(on ? 'charger.portOn' : 'charger.portOff', { port: labelOf(target) })}`);
    else { pending.delete(target); render(); }
  }

  function render() {
    const s = snapshot;
    if (!s) return;
    const online = s.status === 'online';
    checkWaiting();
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
      c.star.hidden = !(online && s.options?.mode === 2 && sw?.priority);
    }
    renderTimes();
    renderSetup();

    faults.hidden = !online || !s.faults?.length;
    faults.textContent = (s.faults ?? []).map((f) => t(f === 'heat' ? 'charger.heatFault' : 'charger.portFault', { port: labelOf(f) })).join(' · ');

    const parts = [t(`charger.status.${s.status}`)];
    if (s.device) parts.push(s.device);
    if (s.firmware) parts.push(t('charger.firmware', { v: s.firmware }));
    if (online && s.options?.mode != null) parts.push(modeText(s.options.mode));
    if (s.options?.updating != null) parts.push(t('charger.updating', { n: s.options.updating }));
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
          : !online ? '' : mode !== 'none' ? t(`charger.will.${mode}`) : scheduleText(switchOf(c.target));
    }
    for (const r of timerRows) {
      const ends = online ? switchOf(r.target)?.timerEnds : null;
      r.state.textContent = ends ? t('charger.offIn', { time: timeLeft(ends) }) : '';
      r.running.hidden = !ends;
      r.pick.hidden = Boolean(ends);
    }
  }

  // ---------- one line per port, the same on the first three tabs ----------
  function portLine(target, ...content) {
    const star = h('span', { class: 'charger-star', hidden: true, title: t('charger.first') }, '★');
    const device = h('span', { class: 'muted charger-line-dev' });
    const el = h('div', { class: 'charger-line', role: 'group', 'aria-label': `${t('charger.port')} ${labelOf(target)}` },
      h('div', { class: 'charger-line-name' }, h('b', null, labelOf(target)), star, device),
      h('div', { class: 'charger-line-body' }, content));
    return { target, el, star, device };
  }

  // ---------- tab: timers ----------
  const timerRows = TARGETS.map((target) => {
    const minutes = h('input', { type: 'number', min: 1, max: 1440, value: '45', class: 'charger-num', 'aria-label': t('charger.minutes') });
    const own = h('span', { class: 'charger-set-own', hidden: true }, minutes, t('charger.min'),
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setTimer(target, minutes.value || NaN, minutes) }, t('charger.start')));
    const other = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { other.hidden = true; own.hidden = false; minutes.select(); } }, t('charger.other'));
    const pick = h('div', { class: 'charger-set-row' },
      [30, 60, 120, 240].map((n) => h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setTimer(target, n) }, n < 60 ? `${n} ${t('charger.min')}` : `${n / 60} ${t('charger.h')}`)),
      other, own);
    const state = h('span', { class: 'warn' });
    const running = h('div', { class: 'charger-set-row', hidden: true }, state,
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => setTimer(target, 0) }, t('charger.cancel')));
    return { ...portLine(target, running, pick), state, running, pick };
  });

  async function setTimer(target, value, input) {
    const n = Math.round(Number(value));
    if (!(n >= 0 && n <= 1440)) { input?.focus(); return; }
    await send(`${labelOf(target)}: ${n ? t('charger.timerSet', { n }) : t('charger.timerOff')}`, 'timer', 'POST', { port: target, minutes: n },
      () => Boolean(switchOf(target)?.timerEnds) === n > 0);
  }

  // ---------- tab: what happens when a port's device is charged ----------
  const ruleRows = TARGETS.map((target) => {
    const watts = h('input', { type: 'number', min: 0.5, max: 100, step: 0.5, class: 'charger-num', 'aria-label': t('charger.watts'), onchange: () => save() });
    const minutes = h('input', { type: 'number', min: 1, max: 120, class: 'charger-num', 'aria-label': t('charger.minutes'), onchange: () => save() });
    const modes = choice(['none', 'notify', 'off'].map((mode) => [mode, t(`charger.mode.${mode}`)]), (mode) => save(mode));
    const limits = h('div', { class: 'charger-set-row' }, t('charger.chargedWhen'), watts, t('charger.forMinutes'), minutes, t('charger.min'));
    const ruleOf = () => snapshot?.rules?.[target];
    async function save(mode = ruleOf()?.mode) {
      const rule = { port: target, mode, watts: Number(watts.value), minutes: Math.round(Number(minutes.value)) };
      if (!(await send(`${labelOf(target)}: ${t('charger.whenCharged')}`, 'rule', 'PUT', rule))) fill();
    }
    function fill() {
      const rule = ruleOf();
      if (!rule) return;
      modes.set(rule.mode);
      if (document.activeElement !== watts) watts.value = rule.watts;
      if (document.activeElement !== minutes) minutes.value = rule.minutes;
      limits.hidden = rule.mode === 'none';
    }
    return { ...portLine(target, h('div', { class: 'charger-set-row' }, modes.el), limits), fill };
  });

  // ---------- parts shared by the schedules and the settings of the charger ----------
  const clock = (minute) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  const minuteOf = (value) => { const [hh, mm] = value.split(':').map(Number); return hh * 60 + mm; };
  const dayName = new Intl.DateTimeFormat(getLang(), { weekday: 'short' });
  const DAYS = Array.from({ length: 7 }, (_, i) => dayName.format(new Date(2024, 0, 1 + i)).replace('.', '')); // from Monday

  function dayPicker(onchange) {
    let mask = 0; // bit 0 = Monday
    const set = (value) => {
      mask = value;
      buttons.forEach((b, i) => { const on = Boolean(mask & (1 << i)); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    };
    const buttons = DAYS.map((name, i) => h('button', { class: 'hist-chip', type: 'button', onclick: () => { set(mask ^ (1 << i)); onchange(); } }, name));
    set(0);
    return { el: h('span', { class: 'charger-days' }, buttons), set, get: () => mask };
  }

  // Buttons of which one is chosen: items = [[value, label], ...].
  function choice(items, onpick) {
    const el = items.map(([value, label]) => h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => onpick(value) }, label));
    const set = (value) => el.forEach((b, i) => {
      const on = items[i][0] === value;
      b.className = `btn ${on ? 'btn-primary' : 'btn-ghost'}`;
      b.setAttribute('aria-pressed', String(on));
    });
    return { el, set };
  }

  // ---------- tab: schedules, kept and carried out by the charger ----------
  // Each line tells the port's schedule; CHANGE opens the editor in that line (one at a time).
  let opened = null;         // the target whose schedule is being edited
  let scheduleDirty = false; // being edited: a reading must not overwrite it
  const scheduleSave = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => saveSchedule() }, t('charger.save'));
  const scheduleTouched = () => { scheduleDirty = true; scheduleSave.className = 'btn btn-primary'; };
  function half(label) {
    const on = h('input', { type: 'checkbox', onchange: scheduleTouched });
    const edited = () => { on.checked = true; scheduleTouched(); };
    const time = h('input', { type: 'time', class: 'charger-time', 'aria-label': label, onfocus: () => { scheduleDirty = true; }, onchange: edited });
    const days = dayPicker(edited);
    return {
      el: h('div', { class: 'charger-set-row' }, h('label', { class: 'charger-half' }, on, label), time, days.el),
      fill: (x) => { on.checked = x.on; time.value = clock(x.minute); days.set(x.days); },
      read: () => ({ on: on.checked, minute: minuteOf(time.value || '12:00'), days: days.get() }),
    };
  }
  const turnOn = half(t('charger.turnOn'));
  const turnOff = half(t('charger.turnOff'));

  function fillSchedule() {
    const sw = opened && switchOf(opened);
    if (!sw || scheduleDirty) return;
    turnOn.fill(sw.turnOn);
    turnOff.fill(sw.turnOff);
    scheduleSave.className = 'btn btn-ghost';
  }

  async function saveSchedule() {
    const target = opened;
    const wish = { turnOn: turnOn.read(), turnOff: turnOff.read() };
    const same = (a, b) => a.on === b.on && (!b.on || (a.minute === b.minute && a.days === b.days));
    scheduleSave.className = 'btn btn-ghost';
    await send(`${labelOf(target)}: ${t('charger.schedule')}`, 'schedule', 'PUT', { port: target, ...wish }, () => {
      const sw = switchOf(target);
      const ok = Boolean(sw) && same(sw.turnOn, wish.turnOn) && same(sw.turnOff, wish.turnOff);
      if (ok && opened === target) editSchedule(target); // taken: fold the editor
      return ok;
    });
  }

  const daysText = (mask) => (mask === 0 ? t('charger.once') : mask === 127 ? t('charger.daily')
    : mask === 31 ? `${DAYS[0]}–${DAYS[4]}` : DAYS.filter((_, i) => mask & (1 << i)).join(' '));
  const editor = h('div', { class: 'charger-editor' }, turnOn.el, turnOff.el, h('div', { class: 'charger-set-row' }, scheduleSave));
  const scheduleRows = TARGETS.map((target) => {
    const text = h('span');
    const change = h('button', { class: 'btn btn-ghost', type: 'button', 'aria-expanded': 'false', onclick: () => editSchedule(target) }, t('charger.change'));
    return { ...portLine(target, h('div', { class: 'charger-set-row charger-line-sum' }, text, change)), text, change };
  });

  function editSchedule(target) {
    opened = opened === target ? null : target;
    scheduleDirty = false;
    if (opened) scheduleRows.find((r) => r.target === opened).el.querySelector('.charger-line-body').append(editor);
    else editor.remove();
    fillSchedule();
    renderSetup();
  }

  function fillScheduleRows() {
    for (const r of scheduleRows) {
      const sw = switchOf(r.target);
      const halves = !sw ? [] : [['turnOn', 'charger.onAt'], ['turnOff', 'charger.offAt']].filter(([key]) => sw[key].on)
        .map(([key, word]) => h('span', { class: 'charger-when' }, `${t(word)} `, h('b', null, clock(sw[key].minute)), h('span', { class: 'muted' }, ` ${daysText(sw[key].days)}`)));
      r.text.className = halves.length ? 'charger-whens' : 'muted';
      r.text.replaceChildren(...(halves.length ? halves : [t('charger.noSchedule')]));
      const open = opened === r.target;
      r.change.textContent = t(open ? 'charger.close' : 'charger.change');
      r.change.setAttribute('aria-expanded', String(open));
    }
    fillSchedule();
  }

  const scheduleText = (sw) => (!sw ? '' : [
    sw.turnOn.on ? `${t('charger.onAt')} ${clock(sw.turnOn.minute)}` : '',
    sw.turnOff.on ? `${t('charger.offAt')} ${clock(sw.turnOff.minute)}` : '',
  ].filter(Boolean).join(' · '));

  // ---------- tabs of the whole charger: how it shares the power, its screen ----------
  let modeDraft = null;     // { mode, ports }: chosen, not applied yet
  const option = (name) => snapshot?.options?.[name];
  const setOption = (name, value, what = t(`charger.opt.${name}`)) =>
    send(what, 'option', 'PUT', { name, value }, () => option(name) === value);
  const priorityPorts = () => (snapshot?.switches ?? []).filter((x) => x.priority).map((x) => x.port);
  const samePorts = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

  const modeText = (mode) => `${t('charger.modeIs')} ${t(`charger.power.${mode}`)}${mode === 2 ? ` ${priorityPorts().join(', ')}` : ''}`;

  const modeChoice = choice([1, 2, 3, 4].map((m) => [m, t(`charger.power.${m}`)]), (mode) => {
    modeDraft = { mode, ports: modeDraft?.ports ?? priorityPorts() };
    renderGeneral();
  });
  const portChips = ['C1', 'C2', 'C3', 'C4'].map((name) => h('button', {
    class: 'hist-chip', type: 'button',
    onclick: () => {
      const list = modeDraft?.ports ?? priorityPorts();
      // Two at most: a third one takes the place of the one chosen first.
      modeDraft = { mode: 2, ports: list.includes(name) ? list.filter((x) => x !== name) : [...list, name].slice(-2) };
      renderGeneral();
    },
  }, name));
  const portRow = h('div', { class: 'charger-set-row' }, t('charger.serveFirst'), portChips);
  const modeHint = h('p', { class: 'muted hist-hint' });
  const modeApply = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => applyMode() }, t('charger.apply'));
  const modeRow = h('div', { class: 'charger-set-row' }, modeApply, h('span', { class: 'warn' }, t('charger.pause')));

  async function applyMode() {
    const { mode, ports: list } = modeDraft;
    modeDraft = null;
    if (mode !== 2) await setOption('mode', mode, t('charger.mode'));
    else await send(t('charger.mode'), 'priority', 'PUT', { ports: list }, () => option('mode') === 2 && samePorts(priorityPorts(), list));
    renderGeneral();
  }

  const flag = (name) => choice([[1, t('charger.yes')], [0, t('charger.no')]], (v) => setOption(name, v));
  const picks = {
    identify: flag('identify'),
    compatibility: flag('compatibility'),
    timeout: choice([1, 2, 3, 4, 0].map((v) => [v, t(`charger.timeout.${v}`)]), (v) => setOption('timeout', v)),
    clock: choice([[0, t('charger.no')], ...[1, 2, 3].map((v) => [v, t('charger.theme', { n: v })])], (v) => setOption('clock', v)),
    clock24: choice([[1, '24'], [0, '12']], (v) => setOption('clock24', v)),
    knob: choice([[0, t('charger.knob.0')], [1, t('charger.knob.1')]], (v) => setOption('knob', v)),
  };
  const brightnessValue = h('span', { class: 'muted' });
  const brightness = h('input', {
    type: 'range', min: 0, max: 100, step: 5, 'aria-label': t('charger.opt.brightness'),
    oninput: () => { brightnessValue.textContent = `${brightness.value} %`; },
    onchange: () => setOption('brightness', Number(brightness.value)),
  });

  let hoursDirty = false;
  const hoursSave = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => saveHours() }, t('charger.save'));
  const hoursTouched = () => { hoursDirty = true; hoursSave.className = 'btn btn-primary'; };
  const hourInput = (label) => h('input', { type: 'time', class: 'charger-time', 'aria-label': label, onfocus: () => { hoursDirty = true; }, onchange: hoursTouched });
  const hoursFrom = hourInput(t('charger.from'));
  const hoursTo = hourInput(t('charger.to'));
  const hoursDays = dayPicker(hoursTouched);
  async function saveHours() {
    if (!hoursFrom.value || !hoursTo.value) return;
    const wish = { from: minuteOf(hoursFrom.value), to: minuteOf(hoursTo.value), days: hoursDays.get() };
    hoursSave.className = 'btn btn-ghost';
    await send(t('charger.opt.hours'), 'hours', 'PUT', wish, () => {
      const x = option('hours');
      const ok = Boolean(x) && x.from === wish.from && x.to === wish.to && x.days === wish.days;
      if (ok) hoursDirty = false;
      return ok;
    });
  }

  const optionRows = {};
  const optionRow = (name, controls, hint) => (optionRows[name] = h('div', { class: 'charger-opt' },
    h('span', { class: 'charger-opt-name' }, t(`charger.opt.${name}`)),
    h('div', { class: 'charger-set-row' }, controls),
    hint ? h('p', { class: 'muted hist-hint' }, t(`charger.hint.${name}`)) : null));
  const clockHint = getZone() === serverZone() ? null
    : () => h('p', { class: 'warn hist-hint' }, t('charger.clockZone', { zone: serverZone() }));

  // ---------- the tabs ----------
  const TABS = {
    timer: [h('p', { class: 'muted hist-hint' }, t('charger.hint.timer')), timerRows.map((r) => r.el)],
    schedule: [h('p', { class: 'muted hist-hint' }, t('charger.hint.schedule')), clockHint?.(), scheduleRows.map((r) => r.el)],
    rule: [h('p', { class: 'muted hist-hint' }, t('charger.hint.rule')), ruleRows.map((r) => r.el)],
    mode: [h('div', { class: 'charger-set-row' }, modeChoice.el), portRow, modeHint, modeRow,
      optionRow('identify', picks.identify.el, true),
      optionRow('compatibility', picks.compatibility.el, true)],
    screen: [optionRow('brightness', [brightness, brightnessValue]),
      optionRow('timeout', picks.timeout.el),
      optionRow('clock', picks.clock.el, true),
      optionRow('hours', [hoursFrom, '–', hoursTo, hoursDays.el, hoursSave], true), clockHint?.(),
      optionRow('clock24', picks.clock24.el),
      optionRow('knob', picks.knob.el)],
  };
  const TAB_KEY = 'falcon.charger.tab';
  let tab = loadLocal(TAB_KEY); // null = all folded
  const tabs = Object.entries(TABS).map(([id, content]) => ({
    id,
    btn: h('button', { class: 'btn btn-ghost', type: 'button', 'aria-controls': `charger-tab-${id}`, onclick: () => openTab(id) }, t(`charger.tab.${id}`)),
    box: h('section', { class: 'charger-settings', id: `charger-tab-${id}`, hidden: true, 'aria-label': t(`charger.tab.${id}`) }, content.flat()),
  }));
  setup.append(h('div', { class: 'charger-set-title' }, t('charger.setup')),
    h('div', { class: 'charger-tabs' }, tabs.map((x) => x.btn)), ...tabs.map((x) => x.box));

  // A click on the open tab folds it.
  function openTab(id) {
    tab = tab === id ? null : id;
    saveLocal(TAB_KEY, tab ?? '');
    modeDraft = null;
    hoursDirty = false;
    if (opened) editSchedule(opened);
    renderSetup();
  }

  function renderSetup() {
    const s = snapshot;
    const online = s?.status === 'online';
    const has = (id) => Boolean(id === 'mode' || id === 'screen' ? s?.options : s?.switches?.length); // an older firmware tells less
    setup.hidden = !tabs.some((x) => has(x.id));
    for (const { id, btn, box } of tabs) {
      const open = tab === id && has(id);
      btn.hidden = !has(id);
      btn.className = `btn ${open ? 'btn-primary' : 'btn-ghost'}`;
      btn.setAttribute('aria-expanded', String(open));
      box.hidden = !open;
      box.inert = !online; // nothing can be sent now
    }
    for (const r of [...timerRows, ...scheduleRows, ...ruleRows]) {
      r.star.hidden = !(s?.options?.mode === 2 && switchOf(r.target)?.priority);
      const names = (r.target === 'A' ? ['A1', 'A2'] : [r.target]).map((name) => s?.devices?.[name]?.name).filter(Boolean);
      r.device.textContent = online ? names.join(', ') : '';
    }
    fillScheduleRows();
    ruleRows.forEach((r) => r.fill());
    renderGeneral();
  }

  function renderGeneral() {
    const o = snapshot?.options;
    if (!o) return;
    const draft = modeDraft ?? { mode: o.mode, ports: priorityPorts() };
    modeChoice.set(draft.mode);
    portRow.hidden = draft.mode !== 2;
    portChips.forEach((b) => { const on = draft.ports.includes(b.textContent); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    modeHint.textContent = draft.mode == null ? '' : t(`charger.powerHint.${draft.mode}`);
    modeRow.hidden = !modeDraft || (draft.mode === o.mode && (draft.mode !== 2 || samePorts(draft.ports, priorityPorts())));
    modeApply.disabled = draft.mode === 2 && !draft.ports.length;
    for (const [name, row] of Object.entries(optionRows)) row.hidden = o[name] == null;
    for (const [name, pick] of Object.entries(picks)) pick.set(o[name]);
    if (document.activeElement !== brightness) brightness.value = o.brightness ?? 0;
    brightnessValue.textContent = `${brightness.value} %`;
    if (o.hours && !hoursDirty) {
      hoursFrom.value = clock(o.hours.from);
      hoursTo.value = clock(o.hours.to);
      hoursDays.set(o.hours.days);
      hoursSave.className = 'btn btn-ghost';
    }
  }

  const tick = setInterval(() => { renderBanner(); renderTimes(); checkWaiting(); }, 1000);

  let hub;
  try {
    hub = await openLive(ctx, {
      id: 'charger', url: '/api/charger/state', hub: '/hubs/charger', event: 'state',
      onValue: (s, fresh) => {
        snapshot = s;
        ports.classList.toggle('stale', !fresh);
        render();
      },
    });
  } catch (err) {
    ctx.setLink('offline', 'err');
    ctx.log('err', `charger: ${err.message}`);
    status.className = 'err';
    status.textContent = t('hub.failed', { msg: err.message });
  }

  return () => { clearInterval(tick); history.stop(); hub?.stop(); };
}
