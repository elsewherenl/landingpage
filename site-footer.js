// Shared footer: marks the information link for the current page. Cookie
// settings are reopened with the cookie icon at the bottom right of every page.
(function () {
    function init() {
        var here = location.pathname.replace(/\.html$/, '').replace(/\/$/, '');
        document.querySelectorAll('.footer-nav a').forEach(function (a) {
            if (a.getAttribute('href') === here) a.setAttribute('aria-current', 'page');
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
