/* Available works: Gallery / Grid view (styles in works-view.css).
   Needs, on the page: <section class="works-section" id="works"> with the
   works in .works-grid > .work-card, and the .works-toolbar markup (two
   .view-btn buttons, data-view "gallery" and "grid") just above the first
   .works-grid. Gallery, the page's own layout, is the default (or Grid, with
   data-default-view="grid" on #works); a choice
   the visitor makes is kept for the visit in sessionStorage (ec_works_view). In Grid a photo opens the lightbox as usual, and each work
   has three lines, left-aligned with the photo: title, price ("From €X" for several sizes) and
   "Sizes & editions +" (or "Details & edition +" for one size), which
   opens its sizes, editions and Enquire, one work at a time. Load with defer,
   so it runs after the page's own scripts have set up the Enquire links. */
(function () {
    var section = document.getElementById('works');
    if (!section) return;
    var buttons = section.querySelectorAll('.view-btn');
    if (!buttons.length) return;

    function text(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }
    function euros(s) {
        var m = s.replace(/,/g, '').match(/€\s*(\d+(?:\.\d+)?)/);
        return m ? parseFloat(m[1]) : NaN;
    }

    var cards = Array.prototype.slice.call(section.querySelectorAll('.works-grid .work-card'));

    // The link from each card to its work page, the card's main action:
    // "View & purchase" where the work can be bought online (data-purchase on
    // the card, set by generate.js from works.json), else "View work".
    var LINK_LABEL_BUY = 'View & purchase';
    var LINK_LABEL_VIEW = 'View work';

    function closeAll() {
        cards.forEach(function (c) {
            c.classList.remove('is-open');
            var b = c.querySelector('.sizes-toggle');
            if (b) { b.setAttribute('aria-expanded', 'false'); b.querySelector('.sizes-sign').textContent = '+'; }
        });
    }

    cards.forEach(function (card) {
        // The photo's shape, for fitting it into the square
        var img = card.querySelector('figure img');
        var w = img && +img.getAttribute('width'), h = img && +img.getAttribute('height');
        if (w && h) card.style.setProperty('--r', (w / h).toFixed(4));

        var caption = card.querySelector('.work-caption');
        var title = card.querySelector('.work-title');
        if (!caption || !title) return;
        var list = card.querySelector('.size-list');
        var rows = list ? list.querySelectorAll('.size-row') : [];

        var price = card.querySelector('.work-price');
        var single = rows.length <= 1;

        // The price line: "From €X" for several sizes, the price for one
        var priceLine = document.createElement('p');
        priceLine.className = 'work-from';
        if (!single) {
            var prices = Array.prototype.map.call(rows, function (r) { return r.querySelector('.size-price'); });
            var nums = prices.map(function (p) { return euros(text(p)); }).filter(function (n) { return !isNaN(n); });
            if (nums.length === prices.length) {
                priceLine.textContent = 'From €' + Math.min.apply(null, nums).toLocaleString('en-GB');
            } else {
                priceLine.innerHTML = 'From ' + (prices[0] ? prices[0].innerHTML : ''); // a price still to come
            }
        } else {
            var p1 = rows.length ? rows[0].querySelector('.size-price') : price;
            priceLine.innerHTML = p1 ? p1.innerHTML : '';
        }
        title.parentNode.insertBefore(priceLine, title.nextSibling);

        // One size given in the card's lines (materials, size, edition),
        // price and Enquire: made into a one-row size list for Grid
        if (single && !rows.length) {
            var meta = card.querySelector('.work-meta');
            var enquire = card.querySelector('.enquire-btn');
            var lines = meta ? meta.innerHTML.split(/<br\s*\/?>/i).map(function (l) {
                var d = document.createElement('div'); d.innerHTML = l; return text(d);
            }) : [];
            var size = '', edition = '';
            lines.forEach(function (l) {
                if (/^edition/i.test(l)) edition = l;
                else if (/×|\bcm\b|sizing/i.test(l)) {
                    // "Printed 2026 · 20 × 30 cm" → "20 × 30 cm"
                    size = l.split('·').map(function (x) { return x.trim(); })
                        .filter(function (x) { return /×|\bcm\b|sizing/i.test(x); })[0] || l;
                }
            });
            list = document.createElement('ul');
            list.className = 'size-list wv-sizes';
            list.setAttribute('aria-label', 'Size and price');
            var li = document.createElement('li');
            li.className = 'size-row';
            [['size-dim', size], ['size-edition', edition], ['size-price', text(price)]].forEach(function (p) {
                var sp = document.createElement('span'); sp.className = p[0]; sp.textContent = p[1]; li.appendChild(sp);
            });
            if (enquire) {
                // Hands the click to the card's own Enquire, which opens the form
                var a = document.createElement('a');
                a.className = 'size-enquire';
                a.href = enquire.getAttribute('href') || '#';
                a.textContent = 'Enquire';
                a.addEventListener('click', function (e) { e.preventDefault(); enquire.click(); });
                li.appendChild(a);
            }
            list.appendChild(li);
            caption.appendChild(list);
        }

        // The link to the work's own page (from the title's link), the card's
        // one action: the artist page is for choosing, the work page for
        // buying and enquiring, so the card's Enquire links are hidden
        // (works-view.css). In Gallery an outlined button where the Enquire
        // button was, under the sizes where there are several; in Grid a text
        // link, always shown, last.
        var workLink = title.querySelector('a[href^="/works/"]');
        if (workLink) {
            // The whole title is the link, year included, so it is underlined
            // as one (the page's markup links the name only)
            while (workLink.nextSibling) workLink.appendChild(workLink.nextSibling);
            while (title.firstChild !== workLink) workLink.insertBefore(title.firstChild, workLink.firstChild);
            var view = document.createElement('a');
            view.className = 'work-view-link';
            view.href = workLink.getAttribute('href');
            view.textContent = card.hasAttribute('data-purchase') ? LINK_LABEL_BUY : LINK_LABEL_VIEW;
            var btn = caption.querySelector(':scope > .enquire-btn');
            if (btn) caption.insertBefore(view, btn);
            else caption.appendChild(view);
        }
        if (!list) return;

        // "Sizes & editions +" (several sizes) or "Details & edition +" (one)
        if (!list.id) list.id = (card.id || 'work') + '-sizes';
        var t = document.createElement('button');
        t.type = 'button';
        t.className = 'sizes-toggle';
        t.setAttribute('aria-expanded', 'false');
        t.setAttribute('aria-controls', list.id);
        t.innerHTML = '<span class="sizes-label">' + (single ? 'Details &amp; edition' : 'Sizes &amp; editions') +
            '</span><span class="sizes-sign" aria-hidden="true">+</span>';
        priceLine.parentNode.insertBefore(t, priceLine.nextSibling);
        t.addEventListener('click', function () {
            var top = t.getBoundingClientRect().top;
            var open = !card.classList.contains('is-open');
            closeAll();
            if (open) {
                card.classList.add('is-open');
                t.setAttribute('aria-expanded', 'true');
                t.querySelector('.sizes-sign').textContent = '\u2212';
            }
            // Closing a work higher up would pull this one up the screen:
            // keep it where it was, without the page's smooth scrolling
            var shift = t.getBoundingClientRect().top - top;
            if (shift) {
                var html = document.documentElement;
                html.style.scrollBehavior = 'auto';
                window.scrollBy(0, shift);
                html.style.scrollBehavior = '';
            }
        });
    });

    // Justified rows: photos in a row share one height and fill its width,
    // each as wide as its shape; the last row isn't stretched. A row closes
    // once its height comes down to the target, and a photo that would end
    // up narrower than MIN_W starts the next row instead.
    function layout() {
        if (!section.classList.contains('is-grid')) return;
        var rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        var MIN_W = 7.5 * rem;
        var lastH = 0; // shared, so a later group's short row matches the rows above
        section.querySelectorAll('.works-grid').forEach(function (grid) {
            var W = grid.clientWidth - 1; // a pixel spare, so rounding never wraps a row
            if (W <= 0) return;
            var gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
            var target = window.innerWidth <= 700 ? W * 0.5 : W * 0.24;
            var items = Array.prototype.filter.call(grid.children, function (c) {
                return c.classList.contains('work-card');
            }).map(function (c) {
                return { el: c, r: parseFloat(c.style.getPropertyValue('--r')) || 1 };
            });
            if (!lastH) lastH = target;
            function place(row, h) {
                lastH = h;
                var used = gap * (row.length - 1);
                row.forEach(function (it) {
                    var w = Math.floor(it.r * h * 100) / 100;
                    used += w;
                    it.el.style.setProperty('--w', w + 'px');
                    it.el.style.removeProperty('--mr');
                });
                // A row that doesn't fill the width keeps the rest of it empty,
                // so the next row's first photo can't move up beside it
                var spare = W - used;
                if (spare > 1) row[row.length - 1].el.style.setProperty('--mr', spare.toFixed(2) + 'px');
            }
            function fullH(row) {
                var sum = row.reduce(function (a, it) { return a + it.r; }, 0);
                return (W - gap * (row.length - 1)) / sum;
            }
            var row = [];
            items.forEach(function (it) {
                row.push(it);
                var h = fullH(row);
                if (h > target) return;
                var narrowest = Math.min.apply(null, row.map(function (x) { return x.r; })) * h;
                if (narrowest < MIN_W && row.length > 1) {
                    row.pop();
                    place(row, Math.min(fullH(row), target * 1.35));
                    row = [it];
                    return;
                }
                place(row, h);
                row = [];
            });
            if (row.length) {
                // No taller than the row above, unless a narrow photo would
                // then be too small to read
                var minR = Math.min.apply(null, row.map(function (x) { return x.r; }));
                place(row, Math.min(fullH(row), Math.max(lastH, Math.min(MIN_W / minR, target * 1.35))));
            }
        });
    }
    if (window.ResizeObserver) new ResizeObserver(function () { layout(); }).observe(section);
    else window.addEventListener('resize', layout);

    function setView(view) {
        section.classList.toggle('is-grid', view === 'grid');
        layout();
        if (view !== 'grid') closeAll();
        buttons.forEach(function (b) {
            var on = b.getAttribute('data-view') === view;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
    }
    // The visitor's choice holds across artist pages for the visit (tab):
    // stored only once they press a view, removed when the tab closes
    var KEY = 'ec_works_view';
    // A page can open in Grid (data-default-view="grid" on #works); the
    // visitor's own choice, if any, wins
    var start = section.getAttribute('data-default-view') || 'gallery';
    try { start = sessionStorage.getItem(KEY) || start; } catch (e) {}
    setView(start === 'grid' ? 'grid' : 'gallery');
    buttons.forEach(function (b) {
        b.addEventListener('click', function () {
            var view = b.getAttribute('data-view');
            setView(view);
            try { sessionStorage.setItem(KEY, view); } catch (e) {}
        });
    });
})();
