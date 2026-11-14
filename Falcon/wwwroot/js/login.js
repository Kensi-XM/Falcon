// Login page logic: send credentials to /api/auth/login and go to the dashboard.
// Theme and language picked here are stored in the browser and uploaded to the
// user's profile after the first login.
import { api } from './api.js';
import { t, applyStatic, onLangChange } from './i18n.js';
import { mountPrefControls } from './controls.js';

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
mountPrefControls(document.getElementById('prefs'));
onLangChange(renderStatus);

// Already logged in? Go straight to the dashboard.
api('/api/auth/me', { redirectOn401: false })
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
