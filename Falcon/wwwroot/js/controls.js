// Theme selector, EN/RU switch and upload chunk size. Used in the sidebar account menu.
import { h } from './dom.js';
import { t, getLang, setLang, LANGUAGES, onLangChange } from './i18n.js';
import { THEMES, getTheme, setTheme } from './prefs.js';
import { uploadConfig, getChunkPref, setChunkPref, chunkSize, CHUNK_CHOICES_KB } from './upload.js';

/**
 * Builds the controls into `container`.
 * onChange({ theme }) / onChange({ language }) is called after the user changes something
 * (the app uses it to save the choice on the server).
 * Returns a refresh() function that syncs the controls with the current state
 * (needed when the theme/language is changed by a hotkey).
 */
// Name colours in the chat (the same ids as AuthEndpoints.NickColors; --nick-{id} in falcon.css).
const NICK_COLORS = ['default', 'red', 'orange', 'yellow', 'green', 'teal', 'cyan', 'blue', 'violet', 'pink'];

export function mountPrefControls(container, onChange = () => {}, { nickColor = () => null, hasChat = () => false } = {}) {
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
  const langLabel = h('span');

  // Upload chunk size: stored on this device only (a phone on Tor and a PC at home differ).
  let serverMax = 8 * 1024 * 1024; // until /api/uploads/config answers
  const chunkSelect = h('select', {
    onchange: () => { setChunkPref(chunkSelect.value === 'auto' ? 'auto' : Number(chunkSelect.value)); refresh(); },
  });
  const chunkLabel = h('span');
  // Ask the server for its maximum only when the settings are opened (no extra request at start).
  const loadServerMax = () => uploadConfig().then((c) => { serverMax = c.chunkSize; refresh(); }, () => {});
  const details = container.closest('details');
  if (details) details.addEventListener('toggle', () => { if (details.open) loadServerMax(); });
  else loadServerMax();

  container.replaceChildren(
    h('label', null, themeLabel, select),
    h('div', { class: 'pref-lang' }, langLabel, h('div', { class: 'seg', role: 'group' }, langButtons)),
    hasChat() ? nickRow : '',
    h('label', null, chunkLabel, chunkSelect));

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
    themeLabel.textContent = t('app.theme');
    langLabel.textContent = t('app.lang');
    langLabel.className = 'muted';
    select.setAttribute('aria-label', t('app.theme'));
    select.replaceChildren(...THEMES.map((id) => h('option', { value: id }, t('theme.' + id))));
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
