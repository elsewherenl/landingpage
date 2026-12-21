// Shared footer: marks the information link for the current page, and adds
// "Cookie settings", which reopens the cookie Settings panel so a visitor can
// change their choice at any time.
(function () {
    function init() {
        var here = location.pathname.replace(/\.html$/, '').replace(/\/$/, '');
        document.querySelectorAll('.footer-nav a').forEach(function (a) {
            if (a.getAttribute('href') === here) a.setAttribute('aria-current', 'page');
        });
        document.querySelectorAll('.footer-nav ul').forEach(function (ul) {
            if (ul.querySelector('.footer-cookie-settings')) return;
            var li = document.createElement('li');
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'footer-cookie-settings';
            btn.textContent = 'Cookie settings';
            btn.addEventListener('click', openCookieSettings);
            li.appendChild(btn);
            ul.appendChild(li);
        });
    }
    function openCookieSettings() {
        var m = window.silktideCookieBannerManager;
        if (m && typeof m.showPreferences === 'function') {
            m.showPreferences();
            return;
        }
        // The cookie script didn't load, so the page shows its own simple
        // banner instead: forget the choice and reload to ask again.
        try {
            localStorage.removeItem('cookieConsent');
        } catch (e) {}
        location.reload();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
