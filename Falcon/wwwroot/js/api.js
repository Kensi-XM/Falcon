// Thin wrappers around fetch() and the SignalR client.
// Every server call goes through api(), so error handling lives in one place.

import { t, has } from './i18n.js';

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Calls a JSON API endpoint.
 *   await api('/api/wled/state')
 *   await api('/api/wled/power', { method: 'POST', body: { on: true } })
 * On 401 (session expired) the browser is sent to the login page.
 * Error messages are translated into the current UI language.
 */
export async function api(path, { method = 'GET', body, redirectOn401 = true } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, t('err.network'), 'network'); // server down / Tor circuit lost
  }

  if (res.status === 401 && redirectOn401) {
    location.href = '/login.html';
    throw new ApiError(401, 'Unauthorized');
  }

  if (!res.ok) {
    const { message, code } = await readError(res);
    throw new ApiError(res.status, message, code);
  }

  if (res.status === 204) return null;
  const type = res.headers.get('content-type') || '';
  return type.includes('json') ? res.json() : res.text();
}

// The server returns errors as ProblemDetails JSON:
//   { detail, code }                        - our own errors (see ApiErrors.cs)
//   { errors: { errors: [...] }, codes }    - validation errors from Identity
// Known codes are translated; unknown ones fall back to the server's English text.
async function readError(res) {
  let p = null;
  try { p = await res.json(); } catch { /* empty body */ }
  return messageFromProblem(p, res.status, res.statusText);
}

/** Turns a parsed error body into a translated message (also used by upload.js). */
export function messageFromProblem(p, status, statusText = '') {
  const res = { status, statusText };
  if (p?.codes?.length) {
    const details = Object.values(p.errors ?? {}).flat();
    const message = p.codes.map((c, i) => (has('err.' + c) ? t('err.' + c) : details[i] ?? c)).join('; ');
    return { message, code: p.codes[0] };
  }
  if (p?.code) {
    return { message: has('err.' + p.code) ? t('err.' + p.code) : p.detail ?? p.code, code: p.code };
  }
  if (has('err.http' + res.status)) return { message: t('err.http' + res.status) };
  if (p?.errors) return { message: Object.values(p.errors).flat().join('; ') };
  return { message: p?.detail || p?.title || `HTTP ${res.status} ${res.statusText}` };
}

/**
 * SignalR wraps server errors as "... HubException: MessageLength".
 * Extracts that code and translates it.
 */
export function hubErrorText(err) {
  const code = /HubException: (\w+)/.exec(err?.message ?? '')?.[1];
  return code && has('err.' + code) ? t('err.' + code) : err?.message ?? String(err);
}

/**
 * Creates a SignalR connection to a hub (e.g. '/hubs/chat').
 * The auth cookie is sent automatically, so no token handling is needed.
 * Reconnects automatically when the network (or Tor circuit) drops.
 */
export function createHub(path) {
  return new signalR.HubConnectionBuilder()
    // Straight to WebSocket without the extra "negotiate" request (one round trip less,
    // about a second over Tor). Every supported browser and Tor have WebSockets.
    .withUrl(path, { skipNegotiation: true, transport: signalR.HttpTransportType.WebSockets })
    .withAutomaticReconnect([0, 2000, 5000, 10000, 30000])
    .configureLogging(signalR.LogLevel.Warning)
    .build();
}
