/*
 * Image protection (a deterrent, not real protection).
 *
 * Turns off the browser's "Save image as…" route on photographs: no right-click
 * menu, no drag-to-desktop, and no long-press "Save to Photos" callout on phones.
 * Right-click still works everywhere else (text, links, form fields), so copying
 * text and opening links in a new tab are untouched.
 *
 * Anyone determined can still take a screenshot or find the file in the browser's
 * developer tools: an image that is shown on screen has already been downloaded.
 * Loaded on every public page (and work pages, via generate.js).
 */
(function () {
    // Things that hold a photograph: images, and the background-image frames
    // some pages use, plus the series-browse / lightbox wrappers around them
    var SEL = 'img, picture, svg image, .sb-frame, [style*="background-image"]';

    function onImage(target) {
        return target && target.closest && !!target.closest(SEL);
    }

    document.addEventListener('contextmenu', function (e) {
        if (onImage(e.target)) e.preventDefault();
    });

    document.addEventListener('dragstart', function (e) {
        if (onImage(e.target)) e.preventDefault();
    });

    // iOS Safari ignores contextmenu for its long-press menu: CSS turns it off
    var style = document.createElement('style');
    style.textContent =
        'img { -webkit-touch-callout: none; -webkit-user-drag: none; user-drag: none; }';
    (document.head || document.documentElement).appendChild(style);
})();
