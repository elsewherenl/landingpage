/*
 * Browse a Spotlight series in place, without opening the lightbox.
 *
 * Any element with data-series="url url ..." (the hero first, then the rest of
 * the series, as raw Cloudinary URLs) becomes browsable:
 *   - touch: swipe left/right on the image (vertical scrolling is untouched)
 *   - trackpad: horizontal two-finger swipe while hovering (one image per gesture)
 *   - mouse: small arrows appear on hover
 * The image box keeps the hero's size while another image of the series is
 * shown (that image is fitted inside it, never cropped), so the layout never
 * moves. The series count (.grid-item-count / .entry-count / .home-card-count)
 * follows along, and data-series-pos holds the position, so a click can open
 * the lightbox on the image being shown.
 *
 * Used by index.html and spotlight.html; generate.js renders the attribute.
 * Call window.seriesBrowse.init(root) after re-rendering markup.
 */
(function () {
    'use strict';

    var COUNT_SEL = '.grid-item-count, .entry-count, .home-card-count';
    var finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    function optimizedUrl(url, width) {
        if (!url || url.indexOf('res.cloudinary.com') === -1) return url;
        return url.replace('/upload/', '/upload/w_' + width + ',q_auto,f_auto/');
    }

    var style = document.createElement('style');
    style.textContent =
        '.sb-frame{position:relative;display:block;touch-action:pan-y pinch-zoom}' +
        '.sb-frame.is-inline{display:inline-block;vertical-align:top}' +
        '.sb-frame img.sb-alt{object-fit:contain;background:transparent !important}' +
        // Thin chevrons, no background: white with a soft shadow so they read on
        // light and dark photographs alike. The hit area stays 32px.
        '.sb-arrow{position:absolute;top:50%;z-index:2;width:32px;height:32px;margin-top:-16px;' +
            'display:flex;align-items:center;justify-content:center;padding:0;border:0;background:none;' +
            'color:#fff;filter:drop-shadow(0 0 2px rgba(0,0,0,.45));' +
            'opacity:0;transition:opacity .25s ease;cursor:pointer}' +
        '.sb-arrow svg{width:12px;height:20px;fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round;stroke-linejoin:round}' +
        '.sb-prev{left:.35rem}.sb-next{right:.35rem}' +
        '.sb-frame:hover .sb-arrow{opacity:.85}.sb-frame .sb-arrow:hover,.sb-arrow:focus-visible{opacity:1}' +
        '.sb-arrow:focus-visible{outline:1px solid #fff;outline-offset:-4px}' +
        '@media (hover:none),(pointer:coarse){.sb-arrow{display:none}}' +
        // The homepage's phone carousels scroll sideways: leave horizontal
        // swipes on their images to the carousel (series browsing is off there)
        '@media (max-width:600px){.home-col-track .sb-frame{touch-action:auto}}';
    document.head.appendChild(style);

    // A horizontal scroller (the homepage's phone carousels) owns horizontal
    // gestures: browsing the series there would fight with it
    function inScroller(el) {
        var track = el.closest('.home-col-track');
        return !!track && track.scrollWidth > track.clientWidth + 1;
    }

    function setup(el) {
        if (el.__sb) return;
        var urls = (el.getAttribute('data-series') || '').split(/\s+/).filter(Boolean);
        var img = el.querySelector('img');
        if (urls.length < 2 || !img) return;

        // Wrap the image so the arrows centre on it (not on image + caption)
        var frame = document.createElement('span');
        frame.className = 'sb-frame' + (getComputedStyle(img).display === 'block' ? '' : ' is-inline');
        var parent = img.parentNode.tagName === 'PICTURE' ? img.parentNode : img;
        parent.parentNode.insertBefore(frame, parent);
        frame.appendChild(parent);

        var count = el.querySelector(COUNT_SEL);
        var original = { src: img.getAttribute('src'), srcset: img.getAttribute('srcset'), sizes: img.getAttribute('sizes') };
        var widths = original.srcset
            ? original.srcset.split(',').map(function (s) { return parseInt(s.trim().split(/\s+/)[1], 10); }).filter(Boolean)
            : [];
        var baseWidth = (original.src && (original.src.match(/\/w_(\d+)/) || [])[1]) || 800;
        // The image shown at first: the hero, or a later one when the page says so
        // (data-series-pos, e.g. a Spotlights Editorial entry with editorial_index)
        var start = Math.min(Math.max(parseInt(el.getAttribute('data-series-pos') || '0', 10) || 0, 0), urls.length - 1);
        var pos = start;
        var token = 0;

        function sourcesFor(k) {
            if (k === start) return original;
            return {
                src: optimizedUrl(urls[k], baseWidth),
                srcset: widths.length ? widths.map(function (w) { return optimizedUrl(urls[k], w) + ' ' + w + 'w'; }).join(', ') : null,
                sizes: original.sizes
            };
        }

        function apply(k, s) {
            // Layout size, not getBoundingClientRect(): that includes the hover
            // zoom (transform: scale) on tiles, which would lock them 4% too big
            // (computed size keeps the sub-pixel fraction; offsetWidth would round it)
            var cs = getComputedStyle(img), w = parseFloat(cs.width), h = parseFloat(cs.height);
            if (k !== start && !img.classList.contains('sb-alt') && w && h) {
                // Hold the first image's rendered size so nothing around it moves
                img.style.width = w + 'px';
                img.style.height = h + 'px';
                img.classList.add('sb-alt');
            }
            if (s.srcset) { img.setAttribute('srcset', s.srcset); if (s.sizes) img.setAttribute('sizes', s.sizes); }
            else img.removeAttribute('srcset');
            img.setAttribute('src', s.src);
            if (k === start) {
                img.classList.remove('sb-alt');
                img.style.width = '';
                img.style.height = '';
            }
        }

        function show(k) {
            k = (k + urls.length) % urls.length;
            pos = k;
            el.setAttribute('data-series-pos', String(k));
            if (count) count.textContent = (k + 1) + ' / ' + urls.length;
            var s = sourcesFor(k);
            var my = ++token;
            // Swap once the new image is ready, so the old one stays until then
            var pre = new Image();
            if (s.srcset) { pre.sizes = s.sizes || ''; pre.srcset = s.srcset; }
            pre.src = s.src;
            var done = function () { if (my === token) apply(k, s); };
            if (pre.decode) pre.decode().then(done, done); else { pre.onload = pre.onerror = done; }
            // Fetch the next one ahead
            if (k + 1 < urls.length) { var n = new Image(); var ns = sourcesFor(k + 1); if (ns.srcset) { n.sizes = ns.sizes || ''; n.srcset = ns.srcset; } n.src = ns.src; }
        }

        function step(d) { show(pos + d); }

        el.__sb = { reset: function () { if (pos !== start) { token++; pos = start; el.setAttribute('data-series-pos', String(start)); if (count) count.textContent = (start + 1) + ' / ' + urls.length; apply(start, original); } } };

        // Mouse: arrows on hover
        if (finePointer) {
            [['sb-prev', 'M9 2 2 10l7 8', -1, 'Previous image'], ['sb-next', 'M3 2l7 8-7 8', 1, 'Next image']].forEach(function (a) {
                var b = document.createElement('button');
                b.type = 'button';
                b.className = 'sb-arrow ' + a[0];
                b.innerHTML = '<svg viewBox="0 0 12 20" aria-hidden="true"><path d="' + a[1] + '"/></svg>';
                b.setAttribute('aria-label', a[3]);
                b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); step(a[2]); });
                b.addEventListener('keydown', function (e) { e.stopPropagation(); });
                frame.appendChild(b);
            });
        }

        // Trackpad: horizontal two-finger swipe, one image per gesture
        var acc = 0, locked = false, quiet = null;
        frame.addEventListener('wheel', function (e) {
            if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || inScroller(el)) return;
            e.preventDefault(); // also keeps the browser's swipe-back from firing here
            clearTimeout(quiet);
            quiet = setTimeout(function () { acc = 0; locked = false; }, 220);
            if (locked) return;
            acc += e.deltaX;
            if (Math.abs(acc) > 40) { step(acc > 0 ? 1 : -1); locked = true; acc = 0; }
        }, { passive: false });

        // Touch: horizontal swipe on the image (touch-action: pan-y keeps vertical scrolling)
        var sx = 0, sy = 0, tracking = false, swiped = 0;
        frame.addEventListener('touchstart', function (e) {
            if (e.touches.length !== 1 || inScroller(el)) { tracking = false; return; }
            tracking = true; sx = e.touches[0].clientX; sy = e.touches[0].clientY;
        }, { passive: true });
        frame.addEventListener('touchend', function (e) {
            if (!tracking) return;
            tracking = false;
            var t = e.changedTouches[0];
            var dx = t.clientX - sx, dy = t.clientY - sy;
            if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                step(dx < 0 ? 1 : -1);
                swiped = Date.now();
            }
        }, { passive: true });
        // A swipe isn't a tap: don't let it open the lightbox
        el.addEventListener('click', function (e) {
            if (Date.now() - swiped < 400) { e.stopImmediatePropagation(); e.preventDefault(); }
        }, true);
    }

    function init(root) {
        (root || document).querySelectorAll('[data-series]').forEach(setup);
    }

    // The held size is the hero's size at this width: on a resize, go back to it
    var lastW = window.innerWidth, rt;
    window.addEventListener('resize', function () {
        if (window.innerWidth === lastW) return;
        lastW = window.innerWidth;
        clearTimeout(rt);
        rt = setTimeout(function () {
            document.querySelectorAll('[data-series]').forEach(function (el) { if (el.__sb) el.__sb.reset(); });
        }, 100);
    });

    window.seriesBrowse = { init: init };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { init(); });
    else init();
})();
