// Service worker - lets the browser install Falcon as an app (Edge/Chrome "Install Falcon")
// and shows chat notifications (notify.js).
// It caches NOTHING on purpose: the data is private, and the app's files are already cached
// by the browser (fingerprinted names). Besides that: when the board can't be reached, a page
// load shows a short "no connection" screen instead of the browser's error page.
// Not used over Tor (Tor Browser has no service workers) - Falcon works there as before.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>FALCON</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0e14;color:#c5cdd8;
font:16px ui-monospace,monospace}b{color:#22d3ee}button{margin-top:16px;background:none;border:1px solid #22d3ee;
color:#22d3ee;font:inherit;padding:6px 16px;cursor:pointer}</style></head><body><div>
<b>FALCON_</b><p>&gt; no connection to the server / нет связи с сервером</p>
<button onclick="location.reload()">RETRY / ПОВТОРИТЬ</button></div></body></html>`;

// A chat notification pushed by the server (Modules/Chat/ChatPush.cs) - arrives even when no
// Falcon page is open. The server already decided whether to send it (room settings, "do not
// disturb", someone using Falcon right now), so it is always shown (browsers require that).
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { /* not JSON: show a plain one */ }
  event.waitUntil(self.registration.showNotification(data.title || 'FALCON', {
    body: data.body || '',
    tag: data.tag || 'falcon',
    renotify: true,
    icon: '/icons/icon-192.png',
    data: { room: data.room || 0, section: data.section },
  }));
});

// A click on a chat notification (js/notify.js shows them through this worker): bring Falcon
// to the front and open that room; no Falcon window open: open one.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const room = event.notification.data?.room;
  const matrixRoom = event.notification.data?.matrixRoom; // a MATRIX message (panels/matrix.js)
  const section = event.notification.data?.section; // another section, e.g. CHARGER: "charged"
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find((c) => c.focused) ?? windows[0];
    if (client) {
      await client.focus();
      client.postMessage(section ? { type: 'falcon-open-section', section } : matrixRoom ? { type: 'falcon-open-matrix', room: matrixRoom } : { type: 'falcon-open-room', room });
    } else {
      await self.clients.openWindow(section ? `/#/${section}` : matrixRoom ? '/#/matrix' : '/#/chat');
    }
  })());
});

self.addEventListener('fetch', (event) => {
  // Only whole-page loads; everything else (API, files, hubs) goes to the network untouched.
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() =>
    new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
