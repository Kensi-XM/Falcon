// The last known values of the live sections (CHARGER, AIR_MONITOR).
// Opening a section used to wait for its SignalR connection; over Tor that is several round trips
// before the first number. Now the section shows at once what this page has seen before (also on
// the DASHBOARD), asks for the current value with an ordinary request, which uses a connection
// that is already open, and connects for the live updates meanwhile.
const last = new Map();

export const remember = (id, value) => { last.set(id, value); return value; };

/**
 * onValue(value, fresh): fresh = false for a value remembered from before.
 * Resolves with the hub when the live connection is up; rejects when it fails.
 */
export function openLive(ctx, { id, url, hub, event, onValue }) {
  let live = false; // the connection has delivered: an answer still on its way is older
  if (last.has(id)) onValue(last.get(id), false);
  ctx.api(url).then(
    (value) => { if (value && !live) onValue(remember(id, value), true); },
    () => { /* the connection reports the trouble */ });
  return ctx.connectHub(hub, { [event]: (value) => { live = true; onValue(remember(id, value), true); } });
}
