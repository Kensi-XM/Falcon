// The guest chat: a nickname, plain text, no login. Shown on the login page and as a tab in CHAT
// (panels/chat.js), where it is just as separate: it is given nothing of the inside. It talks only to
// /api/guest (Modules/Guest) and asks for news every few seconds - no connection is held open
// for strangers. Text goes in as text nodes (dom.js), links stay plain text.
import { api } from './api.js';
import { solve } from './guest-work.js';
import { h, panel } from './dom.js';
import { t } from './i18n.js';
import { fmtTime, fmtDateTime, dayKey } from './time.js';
import { loadLocal, saveLocal } from './prefs.js';

const NICK_KEY = 'falcon.guest.nick';
const POLL_MS = 3000;
const POLL_HIDDEN_MS = 30000;

/** `inside`: a tab of CHAT; the input then says that everybody can read it. Returns the clean-up. */
export function mountGuestChat(host, { inside = false } = {}) {
  let closed = false;
  let last = 0;
  let revision = 0;
  let me = null;
  let timer = 0;
  let busy = false;
  let again = false;

  const empty = h('p', { class: 'muted' }, t('guest.empty'));
  const list = h('div', { class: 'guest-list', role: 'log', 'aria-label': t('guest.title') }, empty);
  const status = h('p', { class: 'guest-status err', 'aria-live': 'polite' });
  const nick = h('input', { class: 'guest-nick', type: 'text', maxLength: 24, required: true, autocomplete: 'off',
    placeholder: t('guest.nick'), 'aria-label': t('guest.nick') });
  const text = h('input', { class: 'guest-text', type: 'text', maxLength: 1000, required: true, autocomplete: 'off',
    placeholder: t(inside ? 'guest.textInside' : 'guest.text'), 'aria-label': t('guest.text') });
  const send = h('button', { class: 'btn btn-primary', type: 'submit' }, t('guest.send'));
  nick.value = loadLocal(NICK_KEY) ?? '';

  const back = !inside && location.hash === '#guest'; // came from Falcon to look at the page
  const card = panel([t('guest.title'), back ? h('a', { class: 'guest-back', href: '/' }, `[${t('guest.back')}]`) : ''],
    list, status, h('form', { class: 'guest-form', onsubmit: submit }, nick, text, send));
  card.classList.add('guest-card');
  host.replaceChildren(card);

  function line(m) {
    const time = dayKey(m.time) === dayKey(Date.now()) ? fmtTime(m.time) : fmtDateTime(m.time);
    return h('div', { 'data-tag': m.tag, class: m.tag === me ? 'mine' : '' },
      h('span', { class: 'muted' }, `[${time}] `),
      h('span', { class: 'who' }, `~${m.nick}`), h('span', { class: 'muted' }, `#${m.tag} `), m.text);
  }

  async function load() {
    if (closed) return;
    if (busy) { again = true; return; }
    busy = true;
    clearTimeout(timer);
    let wait = document.hidden ? POLL_HIDDEN_MS : POLL_MS;
    try {
      const data = await api(`/api/guest/messages?after=${last}&revision=${revision}`, { redirectOn401: false });
      if (closed) return;
      const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
      if (data.revision !== revision) list.replaceChildren(empty); // something was deleted: the whole list came
      revision = data.revision;
      me = data.me;
      for (const m of data.messages) { list.append(line(m)); last = m.id; }
      while (list.children.length > 301) list.children[1].remove();
      empty.hidden = list.children.length > 1;
      if (atEnd && data.messages.length) list.scrollTop = list.scrollHeight;
      if (status.dataset.from === 'load') say('');
    } catch (err) {
      if (closed) return;
      say(err.message, 'load');
      wait = 10000;
    }
    busy = false;
    if (again) { again = false; load(); } else timer = setTimeout(load, wait);
  }

  function say(message, from = '') {
    status.textContent = message && `> ${message}`;
    status.dataset.from = from;
  }

  async function submit(e) {
    e.preventDefault();
    if (send.disabled || !text.value.trim()) return;
    send.disabled = true;
    try {
      const post = (extra) => api('/api/guest/messages', { method: 'POST', body: { nick: nick.value, text: text.value, ...extra }, redirectOn401: false });
      try {
        await post();
      } catch (err) {
        if (err.code !== 'GuestWork') throw err;
        say(t('guest.work')); // the first message from this browser
        const task = await api('/api/guest/work', { redirectOn401: false });
        await post({ work: task.token, answer: await solve(task.seed, task.bits) });
      }
      saveLocal(NICK_KEY, nick.value);
      text.value = '';
      say('');
      list.scrollTop = list.scrollHeight;
      load();
    } catch (err) {
      say(err.message);
    }
    send.disabled = false;
    if (!closed) text.focus();
  }

  const onShow = () => { if (!document.hidden) load(); };
  document.addEventListener('visibilitychange', onShow);
  load();
  return () => {
    closed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onShow);
    host.replaceChildren();
  };
}
