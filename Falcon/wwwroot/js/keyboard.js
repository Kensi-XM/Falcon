// Keyboard control.
//
// Global keys (ignored while typing in an input field):
//   1-9     open the n-th menu section
//   Alt+1-9 the same, but works even while typing
//   T       next theme
//   Ctrl+K  the theme window (theme-picker.js), even while typing. Ctrl+T too, as in VS Code, where the
//           browser lets the page have it: in the installed app, not in a tab (there it is "new tab")
//   L       switch language EN/RU
//   /       focus the first input field of the panel
//   ?       hotkey help (Shift+/ in EN layout, Shift+7 in RU layout)
//   Esc     leave the input field / close the help window
// Inside the menu: arrow Up/Down, Home/End move between items, Enter opens.
// Panels can add their own keys via ctx.hotkeys([...]).
//
// We compare KeyboardEvent.code (the PHYSICAL key, e.g. "KeyT"), not event.key
// (the typed character), so the keys work the same in the Russian layout.

import { h } from './dom.js';
import { t, applyStatic } from './i18n.js';

export function initKeyboard({ modules, navigate, panelHotkeys, globalHotkeys = () => [], nextTheme, chooseTheme, toggleLanguage, helpButton }) {
  const help = document.getElementById('help');
  const menu = document.getElementById('menu');

  helpButton.addEventListener('click', openHelp);
  help.addEventListener('click', (e) => { if (e.target === help) help.close(); }); // click on backdrop

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey) return;

    // Alt+1..9 opens a section from anywhere, even while typing in a field.
    // (Ctrl+Alt is AltGr on some layouts - leave it alone.)
    if (e.altKey && !e.ctrlKey && !e.shiftKey) {
      const altDigit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
      const module = altDigit && modules()[Number(altDigit[1]) - 1];
      if (module) { e.preventDefault(); navigate(module.id); }
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === 'KeyK' || e.code === 'KeyT')) {
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) chooseTheme();
      return;
    }
    if (e.ctrlKey || e.altKey) return;

    if (e.code === 'Escape') {
      if (isTyping(e.target)) e.target.blur();
      return; // an open <dialog> closes itself on Esc
    }
    if (isTyping(e.target) || help.open) return;

    // "?" and "/" are checked by the typed character first: in the Russian layout
    // "?" is Shift+7 and "/" is Shift+\, so their physical keys differ from EN.
    // The "/?" physical key (code Slash) also works in any layout.
    if (e.key === '?' || (e.code === 'Slash' && e.shiftKey)) {
      e.preventDefault();
      openHelp();
      return;
    }
    if (e.key === '/' || (e.code === 'Slash' && !e.shiftKey)) {
      e.preventDefault();
      focusFirstField();
      return;
    }

    if (e.shiftKey) return; // remaining keys are plain digits and letters

    const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
    if (digit) {
      const module = modules()[Number(digit[1]) - 1];
      if (module) { e.preventDefault(); navigate(module.id); }
      return;
    }

    if (e.code === 'KeyT') { e.preventDefault(); nextTheme(); return; }
    if (e.code === 'KeyL') { e.preventDefault(); toggleLanguage(); return; }

    // Keys that work in every section (the music player: K, [ ], , . - = M).
    const global = globalHotkeys().find((k) => k.code === e.code);
    if (global) { e.preventDefault(); global.run(); return; }

    // Enter on a focused button/link must keep its normal meaning (click).
    if (e.code === 'Enter' && e.target.closest?.('a, button, summary, select, [role="button"]')) return;

    const own = panelHotkeys().find((k) => k.code === e.code);
    if (own) { e.preventDefault(); own.run(); }
  });

  // Arrow navigation inside the menu (roving focus between the links).
  menu.addEventListener('keydown', (e) => {
    const links = [...menu.querySelectorAll('a')];
    const i = links.indexOf(document.activeElement);
    if (i < 0) return;
    const target = {
      ArrowDown: links[(i + 1) % links.length],
      ArrowUp: links[(i - 1 + links.length) % links.length],
      Home: links[0],
      End: links[links.length - 1],
    }[e.key];
    if (target) { e.preventDefault(); target.focus(); }
  });

  function openHelp() {
    const row = (keys, desc) => h('tr', null,
      h('td', null, keys.flatMap((k, i) => [i ? ' ' : null, h('kbd', null, k)])),
      h('td', null, desc));

    const rows = [
      row(['1', '…', '9'], t('help.sections')),
      row(['Alt', '+', '1…9'], t('help.altSections')),
      row(['↑', '↓'], t('help.menu')),
      row(['/'], t('help.focus')),
      row(['T'], t('help.theme')),
      row(['Ctrl', '+', 'K'], t('help.themes')),
      row(['L'], t('help.lang')),
      row(['\\'], t('app.keyMenu')),
      row(['?'], t('help.help')),
      row(['Esc'], t('help.escape')),
    ];

    const own = panelHotkeys();
    const everywhere = globalHotkeys().filter((k) => k.label);
    const body = document.getElementById('help-body');
    body.replaceChildren(
      h('table', null, h('tbody', null, rows)),
      everywhere.length ? h('p', { class: 'info' }, t('help.player')) : null,
      everywhere.length ? h('table', null, h('tbody', null, everywhere.map((k) => row(k.label.split(' '), k.desc)))) : null,
      own.length ? h('p', { class: 'info' }, t('help.panel')) : null,
      own.length ? h('table', null, h('tbody', null, own.filter((k) => k.label).map((k) => row([k.label], k.desc)))) : null,
      h('p', { class: 'muted' }, t('help.layoutNote')),
      h('form', { method: 'dialog' }, h('button', { class: 'btn btn-primary', autofocus: true }, t('help.close'))));

    applyStatic(help);
    help.showModal();
  }

  function focusFirstField() {
    const field = document.querySelector('#view input:not([type=checkbox]):not([type=color]), #view textarea, #view select');
    field?.focus();
  }
}

function isTyping(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'color', 'range'].includes(el.type);
}
