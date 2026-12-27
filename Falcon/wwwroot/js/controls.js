// Theme selector, EN/RU switch, time zone and upload chunk size. Used in the sidebar account menu.
import { h } from './dom.js';
import { t, getLang, setLang, LANGUAGES, onLangChange } from './i18n.js';
import { DARK_THEMES, LIGHT_THEMES, getTheme, setTheme } from './prefs.js';
import { allZones, deviceZone, fmtTime, getZone, getZoneChoice, serverZone } from './time.js';
import { uploadConfig, getChunkPref, setChunkPref, chunkSize, CHUNK_CHOICES_KB } from './upload.js';

/**
 * Builds the controls into `container`.
 * onChange({ theme }) / onChange({ language }) / onChange({ timeZone }) is called after the user changes something
 * (the app uses it to save the choice on the server).
 * Returns a refresh() function that syncs the controls with the current state
 * (needed when the theme/language is changed by a hotkey).
 */
// Name colours in the chat (the same ids as AuthEndpoints.NickColors; --nick-{id} in falcon.css).
const NICK_COLORS = ['default', 'red', 'orange', 'yellow', 'green', 'teal', 'cyan', 'blue', 'violet', 'pink'];

export function mountPrefControls(container, onChange = () => {}, { nickColor = () => null, hasChat = () => false, chooseTheme = null } = {}) {
  // Name colour: a row of swatches; the choice is saved on the server and everyone in the
  // chat sees it at once. Only for users with the chat.
  const nickLabel = h('span');
  const swatches = NICK_COLORS.map((id) => h('button', {
    type: 'button', class: `nick-swatch nick-bg-${id}`, 'data-color': id,
    onclick: () => { onChange({ nickColor: id }); refresh(); },
  }, id === 'default' ? '∅' : ''));
  const nickRow = h('div', { class: 'pref-nick' }, nickLabel, h('div', { class: 'swatches', role: 'radiogroup' }, swatches));
  const select = h('select', {
    onchange: () => onChange({ theme: setTheme(select.value) }),
  });

  const langButtons = LANGUAGES.map((code) =>
    h('button', {
      type: 'button',
      'data-lang': code,
      onclick: () => {
        if (code === getLang()) return;
        setLang(code);
        onChange({ language: code });
      },
    }, code.toUpperCase()));

  const themeLabel = h('span');
  const themesBtn = h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => chooseTheme() }, '◧');
  const langLabel = h('span');

  // Time zone: saved on the server, because over Tor the browser does not tell the real one.
  // The long list is built only when the settings are opened.
  const zoneLabel = h('span');
  const zoneSelect = h('select', { onchange: () => { onChange({ timeZone: zoneSelect.value }); refresh(); } });
  let zonesListed = false;
  const zoneName = (id) => id.split('/').pop().replaceAll('_', ' ');
  function refreshZone() {
    const open = !details || details.open;
    zoneLabel.textContent = `${t('app.zone')}${open ? ` · ${fmtTime(Date.now()).slice(0, 5)}` : ''}`;
    zoneSelect.title = `${getZone()}. ${t('app.zoneHint')}`;
    zoneSelect.setAttribute('aria-label', t('app.zone'));
    const choice = getZoneChoice();
    const options = [
      h('option', { value: 'falcon' }, t('app.zoneFalcon', { zone: zoneName(serverZone()) })),
      h('option', { value: 'device' }, t('app.zoneDevice', { zone: zoneName(deviceZone()) })),
    ];
    const ids = zonesListed ? allZones() : [];
    if (choice !== 'falcon' && choice !== 'device' && !ids.includes(choice)) options.push(h('option', { value: choice }, choice));
    const groups = new Map();
    for (const id of ids) {
      const region = id.includes('/') ? id.split('/')[0] : '…';
      if (!groups.has(region)) groups.set(region, []);
      groups.get(region).push(h('option', { value: id }, id.slice(id.indexOf('/') + 1).replaceAll('_', ' ')));
    }
    zoneSelect.replaceChildren(...options, ...[...groups].map(([label, list]) => h('optgroup', { label }, list)));
    zoneSelect.value = choice;
  }

  // Upload chunk size: stored on this device only (a phone on Tor and a PC at home differ).
  let serverMax = 8 * 1024 * 1024; // until /api/uploads/config answers
  const chunkSelect = h('select', {
    onchange: () => { setChunkPref(chunkSelect.value === 'auto' ? 'auto' : Number(chunkSelect.value)); refresh(); },
  });
  const chunkLabel = h('span');
  // Ask the server for its maximum only when the settings are opened (no extra request at start).
  const loadServerMax = () => uploadConfig().then((c) => { serverMax = c.chunkSize; refresh(); }, () => {});
  const details = container.closest('details');
  if (details) details.addEventListener('toggle', () => { if (details.open) { zonesListed = true; refreshZone(); loadServerMax(); } });
  else { zonesListed = true; loadServerMax(); }

  // Falcon as an app (its own window and icon). Not offered where it is one already, nor in
  // browsers that cannot do it at all (Tor Browser).
  const installHint = h('p', { class: 'muted pref-hint', hidden: true });
  const installBtn = h('button', {
    type: 'button', class: 'btn btn-ghost',
    onclick: async () => {
      const offer = window.falconInstall;
      if (!offer) { installHint.hidden = !installHint.hidden; return; } // the browser's menu does it
      window.falconInstall = null; // an offer works once
      await offer.prompt();
      refreshInstall();
    },
  });
  const installRow = h('div', { class: 'pref-install' }, installBtn, installHint);
  function refreshInstall() {
    installBtn.textContent = t('app.install');
    installHint.textContent = t('app.installHint');
    installRow.hidden = !('serviceWorker' in navigator) || !window.isSecureContext || window.falconInstalled === true ||
      matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  }
  window.addEventListener('falcon-install', refreshInstall);

  container.replaceChildren(
    h('label', null, themeLabel, h('div', { class: 'pref-theme' }, select, chooseTheme ? themesBtn : '')),
    h('div', { class: 'pref-lang' }, langLabel, h('div', { class: 'seg', role: 'group' }, langButtons)),
    h('label', null, zoneLabel, zoneSelect),
    hasChat() ? nickRow : '',
    h('label', null, chunkLabel, chunkSelect),
    installRow);

  const sizeText = (bytes) => bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`;

  function refreshChunk() {
    chunkLabel.textContent = t('app.chunk');
    chunkLabel.title = t('app.chunkHint');
    chunkSelect.title = t('app.chunkHint');
    chunkSelect.setAttribute('aria-label', t('app.chunk'));
    const choices = CHUNK_CHOICES_KB.filter((kb) => kb * 1024 <= serverMax);
    chunkSelect.replaceChildren(
      h('option', { value: 'auto' }, `${t('app.chunkAuto')} (${sizeText(chunkSize(serverMax, 'auto'))})`),
      ...choices.map((kb) => h('option', { value: String(kb) }, sizeText(kb * 1024))));
    const pref = getChunkPref();
    chunkSelect.value = pref === 'auto' || !choices.includes(pref) ? 'auto' : String(pref);
  }

  function refresh() {
    refreshChunk();
    refreshZone();
    refreshInstall();
    themeLabel.textContent = t('app.theme');
    langLabel.textContent = t('app.lang');
    langLabel.className = 'muted';
    select.setAttribute('aria-label', t('app.theme'));
    const group = (label, ids) => h('optgroup', { label }, ids.map((id) => h('option', { value: id }, t('theme.' + id))));
    select.replaceChildren(group(t('themes.dark'), DARK_THEMES), group(t('themes.light'), LIGHT_THEMES));
    themesBtn.title = `${t('help.themes')} (Ctrl+K)`;
    themesBtn.setAttribute('aria-label', t('help.themes'));
    select.value = getTheme();
    langButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === getLang())));
    nickLabel.textContent = t('app.nickColor');
    nickLabel.className = 'muted';
    const current = nickColor() ?? 'default';
    for (const b of swatches) {
      const id = b.dataset.color;
      b.title = t(`color.${id}`);
      b.setAttribute('aria-label', t(`color.${id}`));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(id === current));
    }
  }

  refresh();
  onLangChange(refresh);
  return refresh;
}
