// AI search referrals in GA4, only with analytics consent.
//
// When a visitor arrives from an AI assistant (ChatGPT, Perplexity, Gemini,
// Copilot, Claude and others: by the referring site, or by utm_source, which
// ChatGPT adds to its links), this sends an `ai_referral` event with
// `ai_platform`, and sets `ai_platform` on every later event in the visit
// (enquire_click, enquiry_sent, newsletter_signup...), so enquiries can be
// traced back to AI search.
//
// Nothing is read into storage or sent before consent: it runs only once
// analytics has been accepted (localStorage.analyticsConsent and dataLayer,
// which the consent script creates only then), either on load or when the
// visitor accepts mid-visit (the consent scripts call window.ecAnalyticsReady
// after loading GA). The platform is kept in sessionStorage for the rest of
// the visit, after consent only. A visitor who arrives from an AI assistant
// and accepts on a later page is counted as GA sees them (usually direct).
(function () {
    var PLATFORMS = [
        [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$|^chatgpt$|^openai$/, 'chatgpt'],
        [/(^|\.)perplexity\.ai$|^perplexity$/, 'perplexity'],
        [/^gemini\.google\.com$|^bard\.google\.com$|^gemini$/, 'gemini'],
        [/^copilot\.microsoft\.com$|(^|\.)copilot\.cloud\.microsoft$|^copilot$/, 'copilot'],
        [/(^|\.)claude\.ai$|^claude$/, 'claude'],
        [/(^|\.)meta\.ai$/, 'meta_ai'],
        [/(^|\.)grok\.com$|^grok$/, 'grok'],
        [/(^|\.)deepseek\.com$|^deepseek$/, 'deepseek'],
        [/(^|\.)you\.com$/, 'you'],
        [/(^|\.)phind\.com$/, 'phind']
    ];
    var KEY = 'ec_ai_platform';
    var done = false;

    function match(value) {
        value = (value || '').toLowerCase();
        for (var i = 0; i < PLATFORMS.length; i++) {
            if (PLATFORMS[i][0].test(value)) return PLATFORMS[i][1];
        }
        return null;
    }

    function detect() {
        var host = '';
        try {
            var ref = new URL(document.referrer);
            if (ref.hostname !== location.hostname) host = ref.hostname;
        } catch (e) {}
        var utm = '';
        try { utm = new URLSearchParams(location.search).get('utm_source') || ''; } catch (e) {}
        var platform = match(host) || match(utm);
        return platform ? { platform: platform, source: host || utm } : null;
    }

    function consented() {
        try { return localStorage.getItem('analyticsConsent') === 'true'; } catch (e) { return false; }
    }

    function ready() {
        if (done || !window.dataLayer || !consented()) return;
        done = true;
        function g() { window.dataLayer.push(arguments); }
        var found = detect();
        var stored = null;
        try { stored = sessionStorage.getItem(KEY); } catch (e) {}
        if (found) {
            try { sessionStorage.setItem(KEY, found.platform); } catch (e) {}
            g('set', { ai_platform: found.platform });
            g('event', 'ai_referral', { ai_platform: found.platform, ai_source: found.source });
        } else if (stored) {
            g('set', { ai_platform: stored });
        }
    }

    window.ecAnalyticsReady = ready;
    try { ready(); } catch (e) {}
})();
