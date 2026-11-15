// LED_CONTROL: WLED strip - power, brightness, color, effects, palettes, presets, nightlight.
// Every change goes through PATCH /api/wled/state and the answer (new state) redraws the panel.
// Sliders send while dragging, at most every 250 ms (keeps Tor traffic low).
// Hotkeys: O on, X off, C apply color, - / = brightness, N nightlight.
import { h, panel } from '../dom.js';

// Quick colors. On RGBW strips: rgbw = exact value incl. the white LEDs (W channel);
// plain RGB strips use rgb. Colored swatches switch W off so the color stays saturated.
const SWATCHES = [
  { key: 'white', rgbw: [255, 255, 255, 255], rgb: [255, 255, 255], show: '#ffffff' },   // RGB + W: brightest white
  { key: 'warm', rgbw: [0, 0, 0, 255], rgb: [255, 180, 100], show: '#ffd49a' },          // white LEDs only
  { key: 'cold', rgbw: [255, 255, 255, 0], rgb: [255, 255, 255], show: '#e6efff' },      // RGB mixed white
  { key: 'red', rgb: [255, 0, 0] },
  { key: 'orange', rgb: [255, 80, 0] },
  { key: 'yellow', rgb: [255, 190, 0] },
  { key: 'green', rgb: [0, 255, 0] },
  { key: 'cyan', rgb: [0, 255, 190] },
  { key: 'blue', rgb: [0, 40, 255] },
  { key: 'purple', rgb: [140, 0, 255] },
  { key: 'pink', rgb: [255, 0, 110] },
];

const toHex = (rgb) => '#' + rgb.slice(0, 3).map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const pct = (v) => `${Math.round((v / 255) * 100)}%`;

export async function mount(view, ctx) {
  const { t } = ctx;
  let state = null;
  let info = null;
  let busy = false;          // a request is in flight
  let dragging = false;      // user is moving a slider - don't overwrite it from polling

  // ---------- elements ----------
  const banner = h('p', { class: 'err wled-banner', 'aria-live': 'polite' });
  const powerBtn = h('button', { class: 'power-btn', type: 'button', onclick: () => apply({ on: !state?.on }) });
  const infoLine = h('div', { class: 'muted wled-info' }, t('wled.querying'));
  const swatchNow = h('span', { class: 'swatch-now', 'aria-hidden': 'true' });

  const briValue = h('span', { class: 'slider-value' }, '--');
  const bri = slider(1, 255, (v) => { briValue.textContent = pct(v); return { brightness: v }; });

  const nlBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleNightlight() }, t('wled.nightlight'));
  const nlMinutes = h('select', { 'aria-label': t('wled.nightlightMinutes') },
    [15, 30, 60, 120].map((m) => h('option', { value: String(m) }, t('wled.minutes', { n: m }))));

  const colorInput = h('input', { type: 'color', value: '#ffb000', 'aria-label': t('wled.custom') });
  const swatches = h('div', { class: 'swatches' }, SWATCHES.map((s) => {
    const b = h('button', { class: 'swatch', type: 'button', title: t('wled.color.' + s.key), 'aria-label': t('wled.color.' + s.key),
      onclick: () => applyColor(info?.rgbw ? (s.rgbw ?? [...s.rgb, 0]) : s.rgb) });
    b.style.background = s.show ?? toHex(s.rgb);
    return b;
  }));

  // White LEDs of RGBW strips: brightness of the W channel on top of the current RGB color.
  const whiteValue = h('span', { class: 'slider-value' }, '--');
  const white = slider(0, 255, (v) => {
    whiteValue.textContent = pct(v);
    const [r = 0, g = 0, b = 0] = state?.color ?? [];
    return { color: [r, g, b, v] };
  });
  const whiteRow = h('div', { class: 'ctl-row', hidden: true },
    h('div', { class: 'ctl-label' }, h('span', { class: 'muted' }, t('wled.white')), whiteValue), white);

  const fxFilter = h('input', { type: 'search', placeholder: t('wled.search'), 'aria-label': t('wled.search') });
  const fxSelect = h('select', { 'aria-label': t('wled.effect'), onchange: () => apply({ effect: Number(fxSelect.value) }) });
  const palSelect = h('select', { 'aria-label': t('wled.palette'), onchange: () => apply({ palette: Number(palSelect.value) }) });
  const speedValue = h('span', { class: 'slider-value' }, '--');
  const speed = slider(0, 255, (v) => { speedValue.textContent = pct(v); return { speed: v }; });
  const intValue = h('span', { class: 'slider-value' }, '--');
  const intensity = slider(0, 255, (v) => { intValue.textContent = pct(v); return { intensity: v }; });

  const presetsBox = h('div', { class: 'preset-grid' }, h('span', { class: 'muted' }, t('wled.loading')));

  const row = (label, value, control) => h('div', { class: 'ctl-row' },
    h('div', { class: 'ctl-label' }, h('span', { class: 'muted' }, label), value), control);

  view.append(h('div', { class: 'grid wled' },
    h('div', { class: 'wide' }, banner),
    panel('LED_STATE',
      h('div', { class: 'wled-head' }, powerBtn, h('div', null, infoLine, h('div', { class: 'wled-now' }, swatchNow, h('span', { class: 'muted', id: 'wled-mode' })))),
      row(t('wled.brightness'), briValue, bri),
      h('div', { class: 'actions nl-row' }, nlBtn, nlMinutes)),
    panel('COLOR',
      swatches,
      whiteRow,
      h('div', { class: 'actions custom-color' },
        colorInput,
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => applyColor(fromHex(colorInput.value), { keepWhite: true }) },
          t('wled.apply'), h('kbd', null, 'C')))),
    panel('EFFECTS',
      row(t('wled.effect'), null, h('div', { class: 'fx-pick' }, fxFilter, fxSelect)),
      row(t('wled.palette'), null, palSelect),
      row(t('wled.speed'), speedValue, speed),
      row(t('wled.intensity'), intValue, intensity)),
    h('div', { class: 'wide' }, panel('PRESETS', presetsBox)),
  ));

  ctx.hotkeys([
    { code: 'KeyO', label: 'O', desc: t('wled.keyOn'), run: () => apply({ on: true }) },
    { code: 'KeyX', label: 'X', desc: t('wled.keyOff'), run: () => apply({ on: false }) },
    { code: 'KeyC', label: 'C', desc: t('wled.keyColor'), run: () => applyColor(fromHex(colorInput.value), { keepWhite: true }) },
    { code: 'Minus', label: '-', desc: t('wled.keyDimmer'), run: () => state && apply({ brightness: Math.max(1, state.brightness - 25) }) },
    { code: 'Equal', label: '=', desc: t('wled.keyBrighter'), run: () => state && apply({ brightness: Math.min(255, state.brightness + 25) }) },
    { code: 'KeyN', label: 'N', desc: t('wled.nightlight'), run: () => toggleNightlight() },
  ]);

  // ---------- slider helper: live updates while dragging, throttled ----------
  function slider(min, max, toPatch) {
    const input = h('input', { type: 'range', min: String(min), max: String(max), step: '1' });
    let timer = null;
    let pending = null;
    const flush = () => { timer = null; if (pending) { apply(pending, { quiet: true }); pending = null; } };
    input.addEventListener('input', () => {
      dragging = true;
      pending = toPatch(Number(input.value));
      if (!timer) timer = setTimeout(flush, 250);
    });
    input.addEventListener('change', () => {
      pending = toPatch(Number(input.value));
      clearTimeout(timer);
      flush();
      dragging = false;
    });
    return input;
  }

  // ---------- talking to the server ----------
  async function apply(patch, { quiet = false } = {}) {
    if (busy && !quiet) return;
    busy = true;
    try {
      render(await ctx.api('/api/wled/state', { method: 'PATCH', body: patch }));
      banner.textContent = '';
      if (!quiet && Object.keys(patch).length === 1 && 'on' in patch) ctx.log('ok', t('wled.logPower', { state: t(patch.on ? 'wled.on' : 'wled.off') }));
    } catch (err) {
      showError(err);
    } finally {
      busy = false;
    }
  }

  // color: [r, g, b] or [r, g, b, w]. For the custom color on an RGBW strip the W slider
  // value is kept, so "custom color + some white" works; plain RGB strips get 3 values.
  function applyColor(color, { keepWhite = false } = {}) {
    let value = color.slice(0, 3);
    if (info?.rgbw) value = [...value, color[3] ?? (keepWhite ? Number(white.value) : 0)];
    if (color.slice(0, 3).some((x) => x > 0)) colorInput.value = toHex(color);
    apply({ color: value, on: true });
  }

  function toggleNightlight() {
    if (!state) return;
    const on = !state.nightlightOn;
    apply({ nightlightOn: on, nightlightMinutes: Number(nlMinutes.value) });
    ctx.log('info', on ? t('wled.nightlightStarted', { n: nlMinutes.value }) : t('wled.nightlightStopped'));
  }

  function showError(err) {
    banner.textContent = '> ' + err.message;
    ctx.log('err', `wled: ${err.message}`);
    powerBtn.classList.add('unknown');
  }

  // ---------- drawing ----------
  function render(s) {
    state = s;
    powerBtn.classList.remove('unknown');
    powerBtn.classList.toggle('on', s.on);
    powerBtn.textContent = s.on ? t('wled.on') : t('wled.off');
    powerBtn.setAttribute('aria-pressed', String(s.on));
    powerBtn.title = s.on ? t('wled.keyOff') : t('wled.keyOn');

    if (!dragging) {
      bri.value = String(s.brightness);
      speed.value = String(s.speed);
      intensity.value = String(s.intensity);
    }
    briValue.textContent = pct(s.brightness);
    speedValue.textContent = pct(s.speed);
    intValue.textContent = pct(s.intensity);

    const [r = 0, g = 0, b = 0, w = 0] = s.color;
    // Preview: mix the white LEDs (warm tint) into the RGB color.
    const mix = (c, warm) => Math.min(255, Math.round(c + (w / 255) * (warm - c) * 0.85));
    swatchNow.style.background = toHex([mix(r, 255), mix(g, 222), mix(b, 175)]);
    swatchNow.title = info?.rgbw ? `RGB ${r},${g},${b} · W ${w}` : `RGB ${r},${g},${b}`;
    if (r + g + b > 0) colorInput.value = toHex([r, g, b]);
    if (!dragging) white.value = String(w);
    whiteValue.textContent = pct(w);

    if (fxSelect.options.length) fxSelect.value = String(s.effect);
    if (palSelect.options.length) palSelect.value = String(s.palette);
    const fxName = fxSelect.selectedOptions[0]?.textContent ?? '';
    view.querySelector('#wled-mode').textContent = fxName ? `${fxName}${s.preset > 0 ? ` · #${s.preset}` : ''}` : '';

    nlBtn.classList.toggle('btn-primary', s.nightlightOn);
    nlBtn.classList.toggle('btn-ghost', !s.nightlightOn);
    nlBtn.textContent = s.nightlightOn ? t('wled.nightlightOn') : t('wled.nightlight');
    if (!s.nightlightOn) nlMinutes.value = String([15, 30, 60, 120].includes(s.nightlightMinutes) ? s.nightlightMinutes : 30);

    presetsBox.querySelectorAll('button').forEach((btn) =>
      btn.classList.toggle('active', Number(btn.dataset.id) === s.preset));
  }

  function renderInfo(i) {
    info = i;
    whiteRow.hidden = !i.rgbw; // W slider only for strips with white LEDs
    const parts = [i.name, t('wled.leds', { n: i.ledCount })];
    if (i.wifiSignal != null) parts.push(t('wled.wifi', { n: i.wifiSignal }));
    if (i.powerMilliamps) parts.push(`${(i.powerMilliamps / 1000).toFixed(1)} A`);
    infoLine.textContent = parts.join(' · ');
  }

  function fillSelect(select, items) {
    select.replaceChildren(...items.map((x) => h('option', { value: String(x.id) }, x.name)));
  }

  // Effect search: hide non-matching options (220 effects is a long list on a phone).
  let effects = [];
  fxFilter.addEventListener('input', () => {
    const q = fxFilter.value.trim().toLowerCase();
    const shown = q ? effects.filter((e) => e.name.toLowerCase().includes(q)) : effects;
    fillSelect(fxSelect, shown);
    if (state && shown.some((e) => e.id === state.effect)) fxSelect.value = String(state.effect);
    else if (shown.length === 1) apply({ effect: shown[0].id });
  });

  // ---------- initial load ----------
  const load = async () => {
    try {
      const [s, i, fx, pals, presets] = await Promise.all([
        ctx.api('/api/wled/state'), ctx.api('/api/wled/info'), ctx.api('/api/wled/effects'),
        ctx.api('/api/wled/palettes'), ctx.api('/api/wled/presets')]);
      renderInfo(i);
      effects = fx;
      fillSelect(fxSelect, fx);
      fillSelect(palSelect, pals);
      presetsBox.replaceChildren(...(presets.length
        ? presets.map((p) => h('button', { class: 'btn btn-ghost', type: 'button', 'data-id': String(p.id),
            onclick: () => { apply({ preset: p.id }); ctx.log('ok', t('wled.logPreset', { name: p.name })); } }, p.name))
        : [h('span', { class: 'muted' }, t('wled.noPresets'))]));
      render(s);
    } catch (err) {
      showError(err);
      infoLine.textContent = '';
    }
  };
  await load();

  // Keep in sync with changes made elsewhere (WLED app, other users), but not while dragging.
  const poll = setInterval(async () => {
    if (busy || dragging || document.hidden) return;
    try { render(await ctx.api('/api/wled/state')); banner.textContent = ''; } catch (err) { showError(err); }
  }, 10000);

  return () => clearInterval(poll);
}
