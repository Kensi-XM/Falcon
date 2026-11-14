// Small DOM helpers. We build elements with h() instead of innerHTML so that
// user data (chat messages, names) can never inject HTML/JS.

/**
 * h('button', { class: 'btn', onclick: fn }, 'TEXT') -> <button class="btn">TEXT</button>
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (typeof value === 'boolean' || typeof value === 'number') el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

/** Terminal-style panel with a header, e.g. panel('RESOURCE_MONITOR', content). */
export function panel(title, ...body) {
  return h('section', { class: 'terminal-card panel' },
    h('header', null, title),
    h('div', { class: 'panel-body' }, ...body));
}

/** Key/value list: kv([['HOST', 'falcon'], ['OS', 'Linux']]). */
export function kv(rows) {
  return h('dl', { class: 'kv' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
}

export function fmtBytes(bytes) {
  if (bytes == null) return '--';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function fmtUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const hh = Math.floor((seconds % 86400) / 3600);
  const mm = Math.floor((seconds % 3600) / 60);
  return `${d}d ${String(hh).padStart(2, '0')}h ${String(mm).padStart(2, '0')}m`;
}

export function fmtTime(date) {
  return new Date(date).toLocaleTimeString([], { hour12: false });
}
