// The theme window: a search line and all themes under it, each row in its own colours.
// The page behind shows the theme under the cursor at once; it is saved only when it is taken.
//   ↑ ↓ (or the mouse) try on, Enter / click takes, Esc, Ctrl+K or a click outside: as it was.
import { h } from './dom.js';
import { t } from './i18n.js';
import { DARK_THEMES, LIGHT_THEMES, getTheme, previewTheme } from './prefs.js';

let open = false;

/** onPick(id) is called when a theme is taken. */
export function openThemePicker(onPick) {
  if (open) return;
  open = true;
  const before = getTheme();
  const returnFocus = document.activeElement;
  let current = before;
  let taken = null;

  const row = (id) => h('button', {
    class: 'tp-row', type: 'button', role: 'option', id: `tp-${id}`, tabindex: '-1', 'data-theme': id, 'data-id': id, onclick: () => take(id),
  }, h('span', { class: 'tp-name' }, t(`theme.${id}`)),
  h('span', { class: 'tp-dots', 'aria-hidden': 'true' },
    ['primary-color', 'ok', 'warn', 'err', 'secondary-color'].map((c) => h('i', { style: `background: var(--${c})` }))));

  const groups = [['themes.dark', DARK_THEMES], ['themes.light', LIGHT_THEMES]].map(([title, ids]) => ({
    title: h('div', { class: 'tp-group muted' }, t(title)), rows: ids.map(row),
  }));
  const rows = groups.flatMap((g) => g.rows);
  const none = h('div', { class: 'tp-group muted', hidden: true }, t('themes.none'));
  const list = h('div', { class: 'tp-list', role: 'listbox', id: 'tp-list', 'aria-label': t('themes.title') },
    groups.map((g) => [g.title, ...g.rows]).flat(), none);
  const find = h('input', {
    class: 'tp-find', type: 'text', placeholder: t('themes.find'), autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'tp-list', 'aria-label': t('themes.find'), oninput: filter,
  });
  const dialog = h('dialog', { class: 'theme-picker', 'aria-label': t('themes.title') }, find, list,
    h('div', { class: 'tp-hint muted' }, h('span', { class: 'tp-keys' }, t('themes.keys')), h('span', { class: 'tp-tap' }, t('themes.hint'))));

  const shown = () => rows.filter((r) => !r.hidden);

  function show(id, scroll = true) {
    current = id;
    previewTheme(id);
    for (const r of rows) r.setAttribute('aria-selected', String(r.dataset.id === id));
    find.setAttribute('aria-activedescendant', `tp-${id}`);
    if (scroll) document.getElementById(`tp-${id}`)?.scrollIntoView({ block: 'nearest' });
  }

  function filter() {
    const words = find.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const r of rows) {
      const text = `${r.textContent} ${r.dataset.id}`.toLowerCase();
      r.hidden = !words.every((w) => text.includes(w));
    }
    for (const g of groups) g.title.hidden = g.rows.every((r) => r.hidden);
    const left = shown();
    none.hidden = left.length > 0;
    if (left.length && !left.some((r) => r.dataset.id === current)) show(left[0].dataset.id);
  }

  function take(id) {
    taken = id;
    close();
  }

  // Keys belong to this window while it is open (as in viewer.js).
  function onKey(e) {
    e.stopImmediatePropagation();
    const left = shown();
    const i = left.findIndex((r) => r.dataset.id === current);
    const go = (n) => { if (left.length) show(left[(n + left.length) % left.length].dataset.id); };
    const ctrl = e.ctrlKey && !e.altKey;
    const action = e.key === 'Escape' || (ctrl && e.code === 'KeyK') ? close
      : ctrl && e.code === 'KeyT' ? () => {} // the second half of VS Code's Ctrl+K Ctrl+T: open already
      : e.key === 'ArrowDown' ? () => go(i + 1)
      : e.key === 'ArrowUp' ? () => go(i - 1)
      : e.key === 'PageDown' ? () => go(Math.min(left.length - 1, i + 6))
      : e.key === 'PageUp' ? () => go(Math.max(0, i - 6))
      : e.key === 'Enter' && !e.isComposing ? () => { if (i >= 0) take(current); }
      : e.key === 'Tab' ? () => {} // one field, nothing to walk to
      : null;
    if (action) { e.preventDefault(); action(); }
  }

  // The mouse tries on too - when it moves, not when the list scrolls under it.
  list.addEventListener('pointermove', (e) => {
    const r = e.pointerType === 'mouse' && e.target.closest('.tp-row');
    if (r && r.dataset.id !== current) show(r.dataset.id, false);
  });

  // The phone's Back closes it instead of leaving the page.
  const onPop = () => { if (!history.state?.falconViewer) close(true); };

  function close(fromHistory = false) {
    if (!open) return;
    open = false;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('popstate', onPop);
    dialog.close();
    dialog.remove();
    if (fromHistory !== true && history.state?.falconViewer) history.back();
    if (taken && taken !== before) onPick(taken); else previewTheme(before);
    // Not into a text box on a phone: that would open the keyboard.
    if (returnFocus?.isConnected && !matchMedia('(hover: none)').matches) returnFocus.focus({ preventScroll: true });
    else document.activeElement?.blur();
  }

  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); }); // outside
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('popstate', onPop);
  try { history.pushState({ ...(history.state ?? {}), falconViewer: true }, ''); } catch { /* no history: Back just leaves */ }
  document.body.append(dialog);
  dialog.showModal();
  // On a phone the keyboard would cover the list: it opens only when the search line is touched.
  if (matchMedia('(hover: none)').matches) find.blur(); else find.focus();
  show(before);
}
