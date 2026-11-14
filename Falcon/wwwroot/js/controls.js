// Theme selector and EN/RU switch. Used in the sidebar and on the login page.
import { h } from './dom.js';
import { t, getLang, setLang, LANGUAGES, onLangChange } from './i18n.js';
import { THEMES, getTheme, setTheme } from './prefs.js';

/**
 * Builds the controls into `container`.
 * onChange({ theme }) / onChange({ language }) is called after the user changes something
 * (the app uses it to save the choice on the server).
 * Returns a refresh() function that syncs the controls with the current state
 * (needed when the theme/language is changed by a hotkey).
 */
export function mountPrefControls(container, onChange = () => {}) {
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

  container.replaceChildren(
    h('label', null, themeLabel, select),
    h('div', { class: 'pref-lang' }, langLabel, h('div', { class: 'seg', role: 'group' }, langButtons)));

  function refresh() {
    themeLabel.textContent = t('app.theme');
    langLabel.textContent = t('app.lang');
    langLabel.className = 'muted';
    select.setAttribute('aria-label', t('app.theme'));
    select.replaceChildren(...THEMES.map((id) => h('option', { value: id }, t('theme.' + id))));
    select.value = getTheme();
    langButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === getLang())));
  }

  refresh();
  onLangChange(refresh);
  return refresh;
}
