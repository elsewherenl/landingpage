/*
 * A fresh order each visit, and rotating opening images.
 *
 * Loaded synchronously (no defer) straight after the pre-rendered Spotlights
 * markup, on spotlight.html and index.html, so it runs before the page is first
 * drawn: nothing visibly reorders or swaps.
 *
 * - One random seed per browsing session (sessionStorage), so the order stays put
 *   while someone browses and toggles Grid / Editorial, and a new visit gets a
 *   new one. Crawlers and no-JS visitors see the build order from generate.js.
 * - shuffle(items, key): a seeded shuffle; spotlight.html uses it for the Grid
 *   and the Editorial rail (different keys, so the two views differ).
 * - rotate(root): posts with "rotate": true in instagram-feed.json are rendered
 *   with data-rotate and data-series-ratios (generate.js seriesAttr). Each visit
 *   picks one image of the series to show first; the tile takes that image's
 *   shape, data-series-pos and the count follow (series-browse.js and the
 *   lightboxes already start from data-series-pos).
 */
(function () {
    var KEY = 'ec_order_seed';
    var seed;
    try {
        seed = parseInt(sessionStorage.getItem(KEY), 10);
        if (!seed) {
            seed = Math.floor(Math.random() * 4294967294) + 1;
            sessionStorage.setItem(KEY, String(seed));
        }
    } catch (e) {
        seed = Math.floor(Math.random() * 4294967294) + 1;
    }

    function hash(str) {
        var h = 5381;
        for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
        return h;
    }

    function mulberry32(a) {
        return function () {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            var t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function rand(key) { return mulberry32((seed ^ hash(key)) >>> 0); }

    function shuffle(items, key) {
        var r = rand(key), a = items.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(r() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    // Which image of a rotating series this visit opens on (the same everywhere)
    function choice(urls) {
        return urls.length > 1 ? Math.floor(rand('rotate:' + urls[0])() * urls.length) : 0;
    }

    function rotate(root) {
        (root || document).querySelectorAll('[data-rotate][data-series]').forEach(function (el) {
            if (el.__rotated) return;
            el.__rotated = true;
            var urls = (el.getAttribute('data-series') || '').split(/\s+/).filter(Boolean);
            var k = choice(urls);
            var img = el.querySelector('img');
            if (!k || !img) return;
            var from = (urls[0].split('/upload/')[1] || urls[0]);
            var to = (urls[k].split('/upload/')[1] || urls[k]);
            ['src', 'srcset'].forEach(function (a) {
                var v = img.getAttribute(a);
                if (v && v.indexOf(from) !== -1) img.setAttribute(a, v.split(from).join(to));
            });
            var ratios = (el.getAttribute('data-series-ratios') || '').split(/\s+/).map(parseFloat);
            var w = parseInt(img.getAttribute('width'), 10);
            if (w && ratios[k]) img.setAttribute('height', String(Math.round(w / ratios[k])));
            el.setAttribute('data-series-pos', String(k));
            var count = el.querySelector('.grid-item-count, .entry-count, .home-card-count');
            if (count) count.textContent = (k + 1) + ' / ' + urls.length;
        });
    }

    window.ecOrder = { shuffle: shuffle, rotate: rotate, choice: choice };
})();
