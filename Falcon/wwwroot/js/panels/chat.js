// CHAT: history via REST (/api/chat/history), live messages via SignalR (/hubs/chat).
// Keyboard: the input is focused on open; Enter sends; "/" returns to the input.
import { h, panel, fmtTime } from '../dom.js';
import { hubErrorText } from '../api.js';

export async function mount(view, ctx) {
  const { t } = ctx;
  const list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  const input = h('input', {
    type: 'text', maxlength: '500', autocomplete: 'off',
    placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder'),
  });
  const form = h('form', { class: 'chat-form', onsubmit: onSubmit },
    input, h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.send')));

  view.append(panel('CHAT', list, form));

  // textContent-based rendering: message text can never become HTML.
  function addMessage(m) {
    const mine = m.user === ctx.me.userName;
    list.append(h('div', null,
      h('span', { class: 'muted' }, `[${fmtTime(m.time)}] `),
      h('span', { class: mine ? 'ok' : 'who' }, `<${m.user}> `),
      m.text));
    list.scrollTop = list.scrollHeight;
  }

  try {
    (await ctx.api('/api/chat/history')).forEach(addMessage);
  } catch (err) {
    ctx.log('err', `chat: ${err.message}`);
  }

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/chat', { message: addMessage });
  } catch (err) {
    ctx.setLink('offline', 'err');
    list.append(h('p', { class: 'err' }, t('hub.failed', { msg: err.message })));
  }

  async function onSubmit(e) {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !hub) return;
    try {
      await hub.invoke('Send', text); // calls ChatHub.Send(string) on the server
      input.value = '';
    } catch (err) {
      ctx.log('err', `chat: ${hubErrorText(err)}`);
    }
    input.focus();
  }

  input.focus();
  return () => hub?.stop();
}
