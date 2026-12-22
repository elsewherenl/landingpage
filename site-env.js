// Decides whether Google Analytics may run in this browser at all, before
// cookie consent is even considered. Loaded synchronously in <head> on every
// page, directly before the consent script (not `defer`: that script reads
// the result straight away).
//
//   window.ecAnalyticsAllowed  true only on the live domain, and only if this
//                              browser hasn't been excluded (below)
//
// Consent is separate and still required: the consent scripts load GA only
// when ecAnalyticsAllowed AND the visitor has accepted. If this file fails to
// load, the value is undefined and GA stays off. Local servers, previews,
// other hosts and file:// never reach the production GA4 property.
//
// Excluding your own browser (works on any network, IP or VPN, whatever the
// cookie choice). Open once in each browser and profile:
//   https://elsewherecollective.nl/?ec-tracking=off     exclude this browser
//   https://elsewherecollective.nl/?ec-tracking=on      count it again
//   https://elsewherecollective.nl/?ec-tracking=status  show which it is
// It is remembered in localStorage (ec_no_tracking), written only by the
// `off` link, so nothing is stored for other visitors. Clearing site data or
// using a private window loses it; Safari drops it after 7 days of browsing
// without a visit to the site.
(function () {
    var LIVE_HOST = 'elsewherecollective.nl';
    var GA_ID = 'G-NZVK7P7J3D';
    var KEY = 'ec_no_tracking';
    var PARAM = 'ec-tracking';

    function excluded() {
        try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; }
    }

    var live = location.hostname === LIVE_HOST;
    var match = new RegExp('[?&]' + PARAM + '=(off|on|status)(?=&|$)').exec(location.search);
    var command = match && match[1];
    var saved = true;
    if (command === 'off' || command === 'on') {
        try {
            if (command === 'off') localStorage.setItem(KEY, '1');
            else localStorage.removeItem(KEY);
        } catch (e) { saved = false; }
    }

    // An `off` link never counts its own visit, even if it couldn't be saved.
    window.ecAnalyticsAllowed = live && !excluded() && command !== 'off';
    if (!window.ecAnalyticsAllowed) window['ga-disable-' + GA_ID] = true;

    // Excluded in another tab: stop GA in this one too, if it's already running.
    window.addEventListener('storage', function (e) {
        if (e.key === KEY && e.newValue === '1') {
            window.ecAnalyticsAllowed = false;
            window['ga-disable-' + GA_ID] = true;
        }
    });

    // One address for the homepage: /index.html (and /index) becomes / in the
    // address bar before GA reads it. No reload, so old links keep working and
    // the referrer, query and #anchor survive. The switch is taken out of the
    // address too, so it isn't copied or shared by accident.
    if (/^https?:$/.test(location.protocol)) {
        var path = /^\/index(\.html)?$/.test(location.pathname) ? '/' : location.pathname;
        var search = location.search;
        if (command) {
            search = search.slice(1).split('&').filter(function (p) {
                return p.split('=')[0] !== PARAM;
            }).join('&');
            if (search) search = '?' + search;
        }
        if (path !== location.pathname || search !== location.search) {
            try { history.replaceState(history.state, '', path + search + location.hash); } catch (e) {}
        }
    }

    // Confirmation, shown only when one of the links above was opened.
    if (command) {
        var text = !saved ? 'This browser blocked the setting, so it was not saved.'
            : excluded() ? 'This browser is excluded from analytics.'
            : 'This browser is not excluded: visits count if analytics cookies are accepted.';
        if (!live) text += ' (Analytics never runs on this address.)';
        document.addEventListener('DOMContentLoaded', function () {
            var note = document.createElement('div');
            note.id = 'ecTrackingNote';
            note.setAttribute('role', 'status');
            note.textContent = text;
            note.style.cssText = 'position:fixed;left:50%;top:1.5rem;transform:translateX(-50%);z-index:100001;'
                + 'max-width:90vw;padding:0.9rem 1.4rem;background:#2C2C2C;color:#FDFCF8;font-size:14px;line-height:1.5;';
            document.body.appendChild(note);
            setTimeout(function () { note.remove(); }, 8000);
        });
    }
})();
