// Shared footer: "Cookie Preferences" reopens the cookie settings (Silktide,
// or the fallback banner if Silktide didn't load), and the information link
// for the current page is marked as such.
(function () {
    function init() {
        var link = document.getElementById('cookiePreferencesLink');
        if (link) {
            link.addEventListener('click', function () {
                if (typeof silktideCookieBannerManager !== 'undefined' && silktideCookieBannerManager.showPreferences) {
                    silktideCookieBannerManager.showPreferences();
                } else {
                    var banner = document.querySelector('.cookie-banner');
                    if (banner) banner.classList.add('show');
                }
            });
        }
        var here = location.pathname.replace(/\.html$/, '').replace(/\/$/, '');
        document.querySelectorAll('.footer-nav a').forEach(function (a) {
            if (a.getAttribute('href') === here) a.setAttribute('aria-current', 'page');
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
