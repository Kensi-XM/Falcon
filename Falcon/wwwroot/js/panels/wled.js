// LED_CONTROL: WLED strip - power, presets, color. All calls go through /api/wled/*.
// Hotkeys: O = power on, X = power off, C = apply the selected color.
import { h, panel, kv } from '../dom.js';

export function mount(view, ctx) {
  const { t } = ctx;
  const stateBox = h('div', null, h('p', { class: 'muted' }, t('wled.querying')));
  const presetsBox = h('div', { class: 'actions' }, h('span', { class: 'muted' }, t('wled.loading')));
  const color = h('input', { type: 'color', value: '#22d3ee', 'aria-label': 'color' });

  const powerOn = () => send('/power', { on: true }, t('wled.logPower', { state: t('wled.on') }));
  const powerOff = () => send('/power', { on: false }, t('wled.logPower', { state: t('wled.off') }));

  view.append(h('div', { class: 'grid' },
    panel('LED_STATE', stateBox,
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', onclick: powerOn }, t('wled.powerOn'), ' ', h('kbd', null, 'O')),
        h('button', { class: 'btn btn-ghost', onclick: powerOff }, t('wled.powerOff'), ' ', h('kbd', null, 'X')))),
    panel('COLOR', h('div', { class: 'actions' },
      color,
      h('button', { class: 'btn btn-primary', onclick: applyColor }, t('wled.apply'), ' ', h('kbd', null, 'C')))),
    h('div', { class: 'wide' }, panel('PRESETS', presetsBox)),
  ));

  ctx.hotkeys([
    { code: 'KeyO', label: 'O', desc: t('wled.keyOn'), run: powerOn },
    { code: 'KeyX', label: 'X', desc: t('wled.keyOff'), run: powerOff },
    { code: 'KeyC', label: 'C', desc: t('wled.keyColor'), run: applyColor },
  ]);

  function renderState(s) {
    stateBox.replaceChildren(kv([
      [t('wled.power'), h('span', { class: s.on ? 'ok' : 'muted' }, t(s.on ? 'wled.on' : 'wled.off'))],
      [t('wled.brightness'), `${Math.round((s.brightness / 255) * 100)}%`],
      [t('wled.preset'), s.preset > 0 ? `#${s.preset}` : '--'],
    ]));
  }

  function showError(err) {
    stateBox.replaceChildren(h('p', { class: 'err' }, `> ${err.message}`));
    ctx.log('err', `wled: ${err.message}`);
  }

  async function send(path, body, logText) {
    try {
      renderState(await ctx.api('/api/wled' + path, { method: 'POST', body }));
      ctx.log('ok', logText);
    } catch (err) {
      showError(err);
    }
  }

  function applyColor() {
    const hex = color.value; // "#rrggbb"
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    send('/color', { r, g, b }, t('wled.logColor', { hex }));
  }

  // Initial load.
  ctx.api('/api/wled/state').then(renderState, showError);
  ctx.api('/api/wled/presets').then(
    (presets) => presetsBox.replaceChildren(...(presets.length
      ? presets.map((p) => h('button', {
          class: 'btn btn-ghost',
          onclick: () => send('/preset', { id: p.id }, t('wled.logPreset', { name: p.name })),
        }, `${p.id}: ${p.name}`))
      : [h('span', { class: 'muted' }, t('wled.noPresets'))])),
    (err) => presetsBox.replaceChildren(h('span', { class: 'err' }, `> ${err.message}`)));
}
