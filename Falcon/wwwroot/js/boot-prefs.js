// Runs in <head> before the page is drawn: applies the theme and language saved
// in this browser, so the page never flashes in the wrong colors.
// (A classic script, not a module: modules run only after the page is parsed.)
(function () {
  try {
    var theme = localStorage.getItem('falcon.theme');
    if (theme) document.documentElement.dataset.theme = theme;
    var lang = localStorage.getItem('falcon.lang');
    if (lang) document.documentElement.lang = lang;
  } catch (e) {
    // Storage blocked (e.g. strict privacy mode): the defaults are fine.
  }
})();
