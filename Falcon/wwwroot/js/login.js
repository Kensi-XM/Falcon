// Login page logic: send credentials to /api/auth/login and go to the dashboard.
// The page has no theme/language switches on purpose: it uses the last choice made
// in this browser (or the browser language); settings live in the app itself.
import { api } from './api.js';
import { t, applyStatic } from './i18n.js';

const form = document.getElementById('login-form');
const status = document.getElementById('login-status');
let statusKey = 'login.waiting';
let statusCls = 'muted';
let statusText = null; // raw text (server error), not a translation key

function setStatus(keyOrText, cls, isKey = true) {
  statusKey = isKey ? keyOrText : null;
  statusText = isKey ? null : keyOrText;
  statusCls = cls;
  renderStatus();
}

function renderStatus() {
  status.className = statusCls;
  status.textContent = '> ' + (statusKey ? t(statusKey) : statusText);
}

applyStatic();
renderStatus();

// The guest chat under the login (only when an admin opened it, see PageShell.cs).
if (document.body.classList.contains('front'))
  import('./guest.js').then((m) => m.mountGuestChat(document.getElementById('guest-zone')));

// Already logged in? Go straight to the dashboard (but "#guest" = came to look at the guest chat).
if (location.hash !== '#guest') api('/api/auth/me', { redirectOn401: false })
  .then(() => location.replace('/'))
  .catch(() => { /* not logged in - stay here */ });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  setStatus('login.checking', 'info');

  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: {
        userName: form.userName.value,
        password: form.password.value,
        rememberMe: document.getElementById('rememberMe').checked,
      },
      redirectOn401: false,
    });
    setStatus('login.granted', 'ok');
    location.replace('/');
  } catch (err) {
    setStatus(err.message, err.status === 429 || err.status === 423 ? 'warn' : 'err', false);
    form.password.value = '';
    form.password.focus();
  } finally {
    button.disabled = false;
  }
});
