// Service worker - lets the browser install Falcon as an app (Edge/Chrome "Install Falcon").
// It caches NOTHING on purpose: the data is private, and the app's files are already cached
// by the browser (fingerprinted names). Its only job: when the board can't be reached, a page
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

self.addEventListener('fetch', (event) => {
  // Only whole-page loads; everything else (API, files, hubs) goes to the network untouched.
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() =>
    new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
