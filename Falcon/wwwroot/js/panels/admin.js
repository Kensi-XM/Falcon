// USERS (admin only): create accounts and grant section access with checkboxes.
// Hotkey: N = jump to the "new user" form.
import { h, panel } from '../dom.js';
import { fmtDateTime } from '../time.js';

export async function mount(view, ctx) {
  const { t } = ctx;
  const modules = await ctx.api('/api/admin/modules'); // [{ id, title }]
  // Extra rights inside sections, e.g. "CHAT: MODERATE" (delete other people's messages, never an admin's; manage room members).
  const perms = await ctx.api('/api/admin/permissions'); // [{ id, title }]
  const tbody = h('tbody');
  const status = h('p', { class: 'muted', 'aria-live': 'polite' });

  const say = (text, cls) => { status.className = cls; status.textContent = '> ' + text; };
  const fail = (err) => { say(err.message, 'err'); ctx.log('err', `admin: ${err.message}`); };

  // ---------- user list ----------
  async function load() {
    const users = await ctx.api('/api/admin/users');
    tbody.replaceChildren(...users.map(userRow));
  }

  function userRow(u) {
    const checks = modules.map((m) => {
      const box = h('input', { type: 'checkbox', checked: u.modules.includes(m.id), disabled: u.isAdmin });
      box.addEventListener('change', async () => {
        const selected = modules.filter((_, i) => checks[i].querySelector('input').checked).map((x) => x.id);
        try {
          await ctx.api(`/api/admin/users/${u.id}/modules`, { method: 'PUT', body: { modules: selected } });
          say(t('admin.updated', { user: u.userName }), 'ok');
          ctx.log('ok', `admin: ${u.userName} -> [${selected.join(', ')}]`);
        } catch (err) { box.checked = !box.checked; fail(err); }
      });
      return h('label', null, box, m.title);
    });

    const permChecks = perms.map((p) => {
      const box = h('input', { type: 'checkbox', checked: u.perms.includes(p.id) });
      box.addEventListener('change', async () => {
        const selected = perms.filter((_, i) => permChecks[i].querySelector('input').checked).map((x) => x.id);
        try {
          await ctx.api(`/api/admin/users/${u.id}/perms`, { method: 'PUT', body: { perms: selected } });
          say(t('admin.updated', { user: u.userName }), 'ok');
          ctx.log('ok', `admin: ${u.userName} rights -> [${selected.join(', ')}]`);
        } catch (err) { box.checked = !box.checked; fail(err); }
      });
      return h('label', { class: 'perm', title: t(`admin.perm.${p.id}`) }, box, p.title);
    });

    return h('tr', null,
      h('td', null, u.userName, u.isAdmin ? h('span', { class: 'warn' }, t('admin.tagAdmin')) : null,
        u.isLockedOut ? h('span', { class: 'err' }, t('admin.tagLocked')) : null),
      h('td', null, u.displayName ?? ''),
      h('td', null, u.isAdmin ? h('span', { class: 'muted' }, t('admin.all'))
        : [h('div', { class: 'checks' }, checks), h('div', { class: 'checks perms' }, permChecks)]),
      h('td', null, h('div', { class: 'actions' },
        h('button', { class: 'btn btn-ghost', onclick: () => resetPassword(u) }, t('admin.passwd')),
        u.userName === ctx.me.userName ? null
          : h('button', { class: 'btn btn-error', onclick: () => removeUser(u) }, t('admin.delete')))));
  }

  async function resetPassword(u) {
    const password = prompt(t('admin.promptPassword', { user: u.userName }));
    if (!password) return;
    try {
      await ctx.api(`/api/admin/users/${u.id}/password`, { method: 'PUT', body: { password } });
      say(t('admin.passwordChanged', { user: u.userName }), 'ok');
      await load();
    } catch (err) { fail(err); }
  }

  async function removeUser(u) {
    if (!confirm(t('admin.confirmDelete', { user: u.userName }))) return;
    try {
      await ctx.api(`/api/admin/users/${u.id}`, { method: 'DELETE' });
      say(t('admin.deleted', { user: u.userName }), 'warn');
      ctx.log('warn', t('admin.deleted', { user: u.userName }));
      await load();
    } catch (err) { fail(err); }
  }

  // ---------- create form ----------
  const f = {
    userName: h('input', { type: 'text', id: 'new-user', required: true, autocomplete: 'off' }),
    displayName: h('input', { type: 'text', id: 'new-name', autocomplete: 'off' }),
    password: h('input', { type: 'password', id: 'new-pass', required: true, autocomplete: 'new-password' }),
  };
  const newChecks = modules.map((m) => ({ id: m.id, box: h('input', { type: 'checkbox' }), title: m.title }));

  const form = h('form', { onsubmit: create },
    h('div', { class: 'form-group' }, h('label', { for: 'new-user' }, t('admin.formLogin')), f.userName),
    h('div', { class: 'form-group' }, h('label', { for: 'new-name' }, t('admin.formName')), f.displayName),
    h('div', { class: 'form-group' }, h('label', { for: 'new-pass' }, t('admin.formPassword')), f.password),
    h('div', { class: 'form-group checks' }, newChecks.map((c) => h('label', null, c.box, c.title))),
    h('button', { class: 'btn btn-primary', type: 'submit' }, t('admin.create')));

  async function create(e) {
    e.preventDefault();
    try {
      await ctx.api('/api/admin/users', {
        method: 'POST',
        body: {
          userName: f.userName.value,
          displayName: f.displayName.value,
          password: f.password.value,
          modules: newChecks.filter((c) => c.box.checked).map((c) => c.id),
        },
      });
      say(t('admin.created', { user: f.userName.value }), 'ok');
      ctx.log('ok', t('admin.created', { user: f.userName.value }));
      form.reset();
      await load();
    } catch (err) { fail(err); }
  }

  // ---------- SERVER: switches for the whole server (ServerSettings.cs) ----------
  // Push: chat notifications through Google / Microsoft / Mozilla / Apple. Off = the board never
  // contacts them; open pages still notify (sound, system notification while Falcon is open).
  const pushBtn = h('button', { class: 'btn btn-ghost set-switch', type: 'button', disabled: true, onclick: togglePush });
  const pushInfo = h('span', { class: 'muted' });
  const serverNote = h('p', { class: 'muted', 'aria-live': 'polite' });
  let server = null;

  function renderServer() {
    guestBtn.disabled = !server;
    guestLink.hidden = !server?.guestChat;
    guestBtn.setAttribute('aria-pressed', String(Boolean(server?.guestChat)));
    guestBtn.textContent = server ? t(server.guestChat ? 'set.on' : 'set.off') : '...';
    pushBtn.disabled = !server;
    pushBtn.setAttribute('aria-pressed', String(Boolean(server?.pushEnabled)));
    pushBtn.textContent = server ? t(server.pushEnabled ? 'set.on' : 'set.off') : '...';
    pushInfo.textContent = server?.pushEnabled ? t('admin.pushDevices', { n: server.pushDevices }) : '';
  }

  async function togglePush() {
    const on = !server.pushEnabled;
    if (!on && !confirm(t('admin.pushOffAsk', { n: server.pushDevices }))) return;
    pushBtn.disabled = true;
    try {
      server = await ctx.api('/api/admin/server', { method: 'PUT', body: { pushEnabled: on } });
      serverNote.className = 'ok';
      serverNote.textContent = '> ' + t(on ? 'admin.pushOnDone' : 'admin.pushOffDone');
      ctx.log('ok', `admin: push ${on ? 'on' : 'off'}`);
    } catch (err) { fail(err); }
    renderServer();
  }

  // The guest chat on the login page (Modules/Guest): open / closed, and tidying it up.
  const guestBtn = h('button', { class: 'btn btn-ghost set-switch', type: 'button', disabled: true, onclick: toggleGuest });
  const guestLink = h('a', { href: '/login.html#guest', target: '_blank', rel: 'noopener', hidden: true }, t('admin.guestOpen'));
  const guestList = h('div', { class: 'guest-admin' });
  const guestClear = h('button', { class: 'btn btn-ghost', type: 'button', onclick: clearGuest }, t('admin.guestClear'));

  function renderGuest(messages) {
    guestClear.hidden = messages.length === 0;
    guestList.replaceChildren(...messages.toReversed().map((m) => h('div', { class: 'guest-admin-row' },
      h('button', {
        class: 'btn btn-ghost', type: 'button', title: t('admin.guestDelete'), 'aria-label': t('admin.guestDelete'),
        onclick: () => ctx.api(`/api/admin/guest/${m.id}`, { method: 'DELETE' }).then(loadGuest).catch(fail),
      }, '✕'),
      h('button', {
        class: 'btn btn-ghost', type: 'button', title: t('admin.guestBan'),
        onclick: () => confirm(t('admin.guestBanAsk', { who: `~${m.nick}#${m.tag}` })) &&
          ctx.api(`/api/admin/guest/ban/${m.tag}`, { method: 'POST' }).then(loadGuest).catch(fail),
      }, 'BAN'),
      h('span', { class: 'muted' }, fmtDateTime(m.time)),
      h('b', null, `~${m.nick}#${m.tag}`), h('span', null, m.text))));
  }
  const loadGuest = () => ctx.api('/api/admin/guest').then(renderGuest).catch(fail);

  async function toggleGuest() {
    const on = !server.guestChat;
    if (on && !confirm(t('admin.guestAsk'))) return;
    guestBtn.disabled = true;
    try {
      server = await ctx.api('/api/admin/server', { method: 'PUT', body: { guestChat: on } });
      ctx.me.guestChat = server.guestChat; // the GUEST tab in CHAT, without a reload
      ctx.log('ok', `admin: guest chat ${on ? 'open' : 'closed'}`);
    } catch (err) { fail(err); }
    renderServer();
  }

  function clearGuest() {
    if (confirm(t('admin.guestClearAsk'))) ctx.api('/api/admin/guest', { method: 'DELETE' }).then(loadGuest).catch(fail);
  }

  const serverPanel = panel('SERVER',
    h('div', { class: 'server-row' }, h('span', null, t('admin.guest')), guestBtn,
      guestLink, guestClear),
    h('p', { class: 'muted set-hint' }, t('admin.guestHint')),
    guestList,
    h('div', { class: 'server-row' }, h('span', null, t('admin.push')), pushBtn, pushInfo),
    h('p', { class: 'muted set-hint' }, t('admin.pushHint')),
    serverNote);
  ctx.api('/api/admin/server').then((s) => { server = s; renderServer(); }).catch(fail);
  loadGuest();
  renderServer();

  ctx.hotkeys([{ code: 'KeyN', label: 'N', desc: t('admin.keyNew'), run: () => f.userName.focus() }]);

  view.append(h('div', { class: 'grid' },
    h('div', { class: 'wide' }, panel('USER_TABLE',
      h('table', { class: 'user-table' },
        h('thead', null, h('tr', null,
          [t('admin.login'), t('admin.name'), t('admin.access'), ''].map((x) => h('th', null, x)))),
        tbody),
      status)),
    panel('CREATE_USER', form),
    serverPanel,
  ));

  await load().catch(fail);
}
