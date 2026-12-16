// Time as the user sees it. Falcon does not trust the browser's time zone: Tor Browser hides the
// real one, so over Tor every clock, chart and day would be off. Each user has a zone saved on the
// server (the account menu); without a choice it is the zone of the Falcon machine.
//   'falcon' = the Falcon machine's zone, 'device' = the browser's, or a name like 'America/Toronto'.

const works = (id) => { try { new Intl.DateTimeFormat('en', { timeZone: id }); return true; } catch { return false; } };

// Browsers still give some zones their old names; a Linux server may know only the new ones.
const RENAMED = {
  'Africa/Asmera': 'Africa/Asmara', 'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca', 'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba', 'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis', 'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville', 'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Atlantic/Faeroe': 'Atlantic/Faroe', 'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton', 'Pacific/Ponape': 'Pacific/Pohnpei', 'Pacific/Truk': 'Pacific/Chuuk',
};
const modern = (id) => (RENAMED[id] && works(RENAMED[id]) ? RENAMED[id] : id);

export const deviceZone = () => modern(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');

/** All zones this browser knows, by name ([] in an old browser). */
export const allZones = () => (Intl.supportedValuesOf ? [...new Set(Intl.supportedValuesOf('timeZone').map(modern))].sort() : []);

let server = deviceZone(); // until app.js tells the real one
let choice = 'falcon';
let zone = server;
let parts = null;          // formatter behind offsetAt
const offsets = new Map(); // quarter of an hour -> offset: asking Intl is slow, a long chat asks a lot
const listeners = new Set();

/** Sets the machine's zone and the user's choice. Unknown to this browser: the machine's, then its own. */
export function setZone(next, machine = server) {
  if (machine && works(machine)) server = machine;
  choice = next || 'falcon';
  const wanted = choice === 'falcon' ? server : choice === 'device' ? deviceZone() : choice;
  const before = zone;
  zone = works(wanted) ? wanted : server;
  parts = null;
  offsets.clear();
  if (zone !== before) listeners.forEach((fn) => fn(zone));
}

export const getZone = () => zone;
export const getZoneChoice = () => choice;
export const serverZone = () => server;
export const onZoneChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** An Intl formatter in the user's zone. */
export const formatter = (lang, options) => new Intl.DateTimeFormat(lang, { ...options, timeZone: zone });

/** The zone's offset from UTC at a moment, in ms (east = +). */
export function offsetAt(time) {
  const ms = +time;
  const key = Math.floor(ms / 900e3);
  let offset = offsets.get(key);
  if (offset === undefined) {
    parts ??= formatter('en-US', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
    const p = Object.fromEntries(parts.formatToParts(key * 900e3).map((x) => [x.type, Number(x.value)]));
    offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - key * 900e3;
    offsets.set(key, offset);
  }
  return offset;
}

/** What the calendar and the clock on the wall show: { y, m (from 0), d, hh, mm, wd (0 = Monday) }. */
export function wall(time) {
  const ms = +new Date(time);
  const d = new Date(ms + offsetAt(ms));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), wd: (d.getUTCDay() + 6) % 7 };
}

/** The moment when the wall shows that; overflow is fine, as in new Date(y, m, d + 1). */
export function moment(y, m, d = 1, hh = 0, mm = 0) {
  const guess = Date.UTC(y, m, d, hh, mm);
  const first = guess - offsetAt(guess);
  if (first + offsetAt(first) === guess) return new Date(first);
  const second = guess - offsetAt(first);
  if (second + offsetAt(second) === guess) return new Date(second);
  return new Date(Math.max(first, second)); // skipped by the change to summer time: just after it
}

const two = (n) => String(n).padStart(2, '0');

/** "YYYY-MM-DD": the user's day a moment belongs to. */
export function dayKey(time) {
  const { y, m, d } = wall(time);
  return `${y}-${two(m + 1)}-${two(d)}`;
}

/** "21:05:09" */
export function fmtTime(time) {
  const { hh, mm } = wall(time);
  return `${two(hh)}:${two(mm)}:${two(new Date(time).getUTCSeconds())}`;
}

/** Short date and time, in the page's language. */
export const fmtDateTime = (time) =>
  formatter(document.documentElement.lang || undefined, { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(time));
