// Runs in <head> before the page is drawn: applies the theme and language saved
// in this browser, so the page never flashes in the wrong colors.
// (A classic script, not a module: modules run only after the page is parsed.)
(function () {
  try {
    var theme = localStorage.getItem('falcon.theme');
    if (theme) document.documentElement.dataset.theme = theme;
    var lang = localStorage.getItem('falcon.lang');
    if (lang) document.documentElement.lang = lang;
    // The menu hidden on a computer (app.js, button in the top bar): set before drawing, no flash.
    if (localStorage.getItem('falcon.sidebar') === 'hidden') document.documentElement.dataset.sidebar = 'hidden';
  } catch (e) {
    // Storage blocked (e.g. strict privacy mode): the defaults are fine.
  }

  // Installable app (Edge/Chrome: "Install Falcon"): manifest.webmanifest + this service
  // worker. Only on secure pages (https); Tor Browser has no service workers - nothing changes there.
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () { /* not supported here */ });
    });
    // The browser's offer to install comes once, maybe before the app has started: kept for the
    // INSTALL button in the account menu (controls.js).
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      window.falconInstall = e;
      window.dispatchEvent(new Event('falcon-install'));
    });
    window.addEventListener('appinstalled', function () {
      window.falconInstall = null;
      window.falconInstalled = true;
      window.dispatchEvent(new Event('falcon-install'));
    });
  }
})();
