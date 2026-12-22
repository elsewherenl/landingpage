#!/usr/bin/env node
// Pre-renders the Instagram feed gallery into index.html and spotlight.html so the
// content (image, title, artist, caption) is present in the raw HTML for crawlers
// that don't execute JavaScript, instead of only appearing after a client-side
// fetch() of instagram-feed.json. Run this before every deploy that changes
// instagram-feed.json.
//
// Output markup/classes intentionally match what the existing client-side JS in
// index.html / spotlight.html already renders (grid-item, entry, entry-title, ...),
// so visual output is unchanged — the client JS re-fetches the same JSON to wire up
// the lightbox and resize-driven re-pack, but no longer builds this DOM from scratch.

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const FEED_PATH = path.join(ROOT, 'instagram-feed.json');

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function optimizedUrl(url, width) {
    if (!url || !url.includes('res.cloudinary.com')) return url;
    return url.replace('/upload/', `/upload/w_${width},q_auto,f_auto/`);
}

// Builds a srcset string offering the same image at several Cloudinary-resized
// widths, so the browser can pick the smallest one that still covers its actual
// rendered size (accounting for pixel density) instead of always downloading the
// single largest variant. Returns '' for non-Cloudinary URLs since there's nothing
// to rewrite (the plain src/image_url fallback already covers that case).
function srcsetUrls(url, widths) {
    if (!url || !url.includes('res.cloudinary.com')) return '';
    return widths.map(w => `${optimizedUrl(url, w)} ${w}w`).join(', ');
}

// Alt text convention: "[Title] — photograph by [Artist]", falling back to
// "Photograph by [Artist]" when the title is missing/empty (null, "", whitespace-only).
// A literal "Untitled" title is treated as a deliberate, real title — not a gap — so it
// is not caught by this fallback. Every post in instagram-feed.json has a non-empty
// artist, so no artist-side fallback is needed here.
function altText(post) {
    const title = (post.title || '').trim();
    const artist = (post.artist || '').trim();
    return title ? `${title}, by ${artist}` : `Photograph by ${artist}`;
}

// Reads width/height from raw image bytes (JPEG SOF marker or PNG IHDR chunk) so we
// don't need an image-processing dependency just to compute an aspect ratio.
function readDimensions(buf) {
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let offset = 2;
        while (offset < buf.length - 8) {
            if (buf[offset] !== 0xff) { offset++; continue; }
            const marker = buf[offset + 1];
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2;
                continue;
            }
            const segLength = buf.readUInt16BE(offset + 2);
            const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
            if (isSOF) {
                return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
            }
            offset += 2 + segLength;
        }
    }
    return null;
}

// Fetches a small (w_50) transform of each image — a few hundred bytes to ~1KB — just
// to read its aspect ratio, mirroring what probeAspectRatio() used to do client-side
// with a full <img> load. f_auto is intentionally omitted here (kept only in the real
// <img> src) and f_jpg forced, so the probe always gets JPEG bytes our tiny parser
// understands, even for a .webp source (Cloudinary otherwise keeps the extension's format).
// Returns the aspect ratio (width/height) as a float — the probe's own 50px-wide
// pixel dimensions aren't meaningful on their own, only their ratio is; callers that
// need <img width/height> attributes scale this ratio up to the real serving size.
async function fetchAspectRatio(cloudinaryUrl) {
    if (!cloudinaryUrl || !cloudinaryUrl.includes('res.cloudinary.com')) return 1;
    const probeUrl = cloudinaryUrl.replace('/upload/', '/upload/w_50,q_auto,f_jpg/');
    const fallback = (why) => {
        console.warn(`  ! aspect ratio unknown (${why}), using square: ${cloudinaryUrl}`);
        return 1;
    };
    try {
        const res = await fetch(probeUrl);
        if (!res.ok) return fallback(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const dims = readDimensions(buf);
        if (!dims || !dims.width || !dims.height) return fallback('unreadable image');
        return dims.width / dims.height;
    } catch (err) {
        return fallback(err.message);
    }
}

// Derives the <img width/height> attribute pair for a grid image at its real serving
// width, from just the aspect ratio — preserves the true ratio (what matters for CLS)
// without pretending the low-res probe's own pixel dimensions are the real image size.
function dimensionsForRatio(ratio, servingWidth) {
    return { width: servingWidth, height: Math.round(servingWidth / ratio) };
}

// Deterministic string hash (djb2) used to seed the rail's shuffle — stable across
// builds as long as post ids don't change, so re-running generate.js with the same
// instagram-feed.json produces byte-identical output (writeIfChanged stays a no-op).
function seedFromString(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
    }
    return hash;
}

// Mulberry32: a small deterministic PRNG. Given the same seed it produces the same
// sequence every time, unlike Math.random() — required so the rail's shuffled order
// doesn't change on every generate.js run and defeat writeIfChanged's diffing.
function mulberry32(seed) {
    let a = seed;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Returns a shuffled copy of items (Fisher-Yates) using a PRNG seeded from the ids of
// all items combined, so the editorial rail reads in a different, deliberately varied
// order from the grid's fixed JSON order — but the same different order every build,
// not a fresh shuffle on every page load or generate.js run.
function seededShuffle(items, seedKey) {
    const rand = mulberry32(seedFromString(seedKey));
    const result = items.slice();
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

// Mirrors packIntoColumns() in spotlight.html's client JS (used when the theme
// filter re-packs the grid): shortest-column masonry using each post's aspect
// ratio, so a filtered re-pack lays posts out the same way the build does.
function packIntoColumns(items, columnCount) {
    const columns = Array.from({ length: columnCount }, () => []);
    const heights = new Array(columnCount).fill(0);
    items.forEach(item => {
        let shortest = 0;
        for (let i = 1; i < columnCount; i++) {
            if (heights[i] < heights[shortest]) shortest = i;
        }
        columns[shortest].push(item);
        heights[shortest] += 1 / item.aspectRatio;
    });
    return columns;
}

// posts, aspectRatios, and dimensions must all be in the same (possibly shuffled)
// display order — dims/aspectRatio are looked up positionally within that order,
// since that's what's actually being packed and rendered at each grid position.
// originalIndexOf maps a post back to its index in the client's fetched
// instagram-feed.json array; data-index uses that mapping (not the display
// position) since openFullscreen() looks posts up client-side as posts[index].
// Defaults to the identity mapping (posts[i] -> i) when the display order already
// matches the fetch order, e.g. index.html's #gridData is built from this same
// shuffled array, so no remapping is needed there.
//
// The grid is rendered twice, packed for 4 columns and for 2: CSS shows the
// layout that matches the viewport (.grid-layout--2 at <= mobileBreakpoint), so
// the page never re-packs on load or resize and nothing shifts once painted.
// Both copies use identical image URLs, so each image only downloads once.
// data-series for series-browse.js: every image of a series (hero first), so a
// tile can step through it in place. Empty for a single image. Mirrored by
// seriesAttr() in spotlight.html (client-side re-render of the grid).
// Posts with "rotate": true open on a different image of their series each visit
// (series-rotate.js): every image's aspect ratio goes in data-series-ratios so the
// tile can take the chosen image's shape. Filled in main() before rendering.
const rotateRatiosByPost = new Map();

function seriesAttr(post) {
    const images = seriesImages(post);
    if (images.length < 2) return '';
    const ratios = rotateRatiosByPost.get(post);
    return ` data-series="${escapeHtml(images.join(' '))}"` +
        (post.rotate && ratios ? ` data-rotate data-series-ratios="${ratios.map(r => r.toFixed(4)).join(' ')}"` : '');
}

function renderGridHtml(posts, aspectRatios, dimensions, { imageWidth, mobileBreakpoint }, originalIndexOf) {
    const indexOf = originalIndexOf || ((post, i) => i);
    const items = posts.map((post, i) => ({
        post,
        dataIndex: indexOf(post, i),
        isEarly: i < 4,
        isFirst: i === 0,
        dims: dimensions[i] || null,
        aspectRatio: aspectRatios[i] || 1
    }));
    return [4, 2].map(columnCount => `
                <div class="grid-layout grid-layout--${columnCount}">${packIntoColumns(items, columnCount).map(col => `
                <div class="grid-col">
                    ${col.map(({ post, dataIndex, isEarly, isFirst, dims }) => `
                        <article class="grid-item" data-index="${dataIndex}" data-theme="${escapeHtml(post.theme || '')}"${seriesAttr(post)}>
                            <figure>
                                <img src="${escapeHtml(optimizedUrl(post.cloudinary_cropped_url, imageWidth) || post.image_url)}"${srcsetUrls(post.cloudinary_cropped_url, [250, 375, 500, 750]) ? ` srcset="${escapeHtml(srcsetUrls(post.cloudinary_cropped_url, [250, 375, 500, 750]))}" sizes="(max-width: ${mobileBreakpoint}px) 45vw, 22vw"` : ''} alt="${escapeHtml(altText(post))}" width="${dims ? dims.width : ''}" height="${dims ? dims.height : ''}" loading="${isEarly ? 'eager' : 'lazy'}"${isFirst ? ' fetchpriority="high"' : ''}>
                                <figcaption class="grid-item-label">${seriesImages(post).length > 1 ? `
                                    <span class="grid-item-count" aria-hidden="true">1 / ${seriesImages(post).length}</span>` : ''}
                                    <h3 class="t">${escapeHtml(post.title || 'Untitled')}</h3>
                                    <p class="a">${escapeHtml(post.artist || '')}</p>
                                </figcaption>
                            </figure>
                        </article>
                    `).join('')}
                </div>`).join('')}
                </div>`).join('');
}

// posts may be in a different order from the client's fetched instagram-feed.json
// array (see seededShuffle) — originalIndexOf maps each post back to its index in
// that array, since data-index is what openFullscreen() uses to look the post up
// client-side (posts[index]) and must stay correct regardless of display order.
// Anchor id for a Spotlight entry, from the artist's name ("Jésula Toussaint
// Visser" -> "jesula-toussaint-visser"), so artist pages can link to
// /spotlight#<id>. A second post by the same artist gets "-2", and so on.
function slugify(str) {
    return String(str).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function entryIds(posts) {
    const seen = {};
    const idByPost = new Map();
    for (const post of posts) {
        const base = slugify(post.artist || post.title || 'spotlight') || 'spotlight';
        seen[base] = (seen[base] || 0) + 1;
        idByPost.set(post, seen[base] === 1 ? base : `${base}-${seen[base]}`);
    }
    return idByPost;
}

// dimsOf(post) gives the 800px image's width/height, so the browser reserves
// each image's space before it loads (keeps a /spotlight#<id> jump on target)
// A post's images in viewing order: the hero, then any further images of the
// series (optional "series" array of Cloudinary URLs in instagram-feed.json).
// Mirrors seriesImages() in spotlight.html.
function seriesImages(post) {
    return [post.cloudinary_cropped_url || post.image_url, ...(Array.isArray(post.series) ? post.series : [])].filter(Boolean);
}

// Homepage Spotlights column: one card per post (image, then title and artist).
// The card is a grid-item with data-index so index.html's lightbox opens it;
// the image keeps its own shape (never cropped). These are the no-JS fallback:
// index.html's inline script renders its own pick of four with the same markup
// (keep the two in step), and with the works cards it renders from
// #homeWorksData (same .home-card markup).
function renderHomeSpotlightsHtml(posts, dimensions) {
    return posts.map((post, i) => {
        const dims = dimensions[i];
        const count = seriesImages(post).length;
        const title = post.title || 'Untitled';
        const srcset = srcsetUrls(post.cloudinary_cropped_url, [400, 600, 800, 1000]);
        return `
                <article class="home-card grid-item" data-index="${i}"${seriesAttr(post)} tabindex="0" role="button" aria-label="${escapeHtml(`View ${title} by ${post.artist || ''}`)}">
                    <div class="home-card-media">
                        <span class="home-card-frame">
                            <img src="${escapeHtml(optimizedUrl(post.cloudinary_cropped_url, 800) || post.image_url)}"${srcset ? ` srcset="${escapeHtml(srcset)}" sizes="(max-width: 600px) 78vw, (max-width: 960px) 45vw, (max-width: 1600px) 22vw, 360px"` : ''} alt="${escapeHtml(altText(post))}" width="${dims.width}" height="${dims.height}" loading="lazy" decoding="async">${count > 1 ? `
                            <span class="home-card-count" aria-hidden="true">1 / ${count}</span>` : ''}
                        </span>
                    </div>
                    <div class="home-card-caption">
                        <h3 class="home-card-title">${escapeHtml(title)}</h3>
                        <p class="home-card-artist">${escapeHtml(post.artist || '')}</p>
                    </div>
                </article>`;
    }).join('');
}

// The image a post's Editorial entry shows: the hero, unless the feed gives
// "editorial_index" (a later image of its series). Grid and homepage keep the hero.
function editorialIndex(post) {
    const k = Number(post.editorial_index) || 0;
    return k > 0 && k < seriesImages(post).length ? k : 0;
}

function renderRailHtml(posts, originalIndexOf, idByPost, dimsOf) {
    return posts.map((post, i) => {
        const dims = dimsOf(post);
        const count = seriesImages(post).length;
        const start = editorialIndex(post);
        return `
                    <article class="entry ${i % 2 === 1 ? 'is-reversed' : ''}" id="${escapeHtml(idByPost.get(post))}" data-theme="${escapeHtml(post.theme || '')}">
                        <figure class="entry-figure" data-index="${originalIndexOf(post)}"${seriesAttr(post)}${start ? ` data-series-pos="${start}"` : ''}>
                            <img src="${escapeHtml(start ? optimizedUrl(seriesImages(post)[start], 800) : (optimizedUrl(post.cloudinary_cropped_url, 800) || post.image_url))}" alt="${escapeHtml(altText(post))}" width="${dims.width}" height="${dims.height}" loading="lazy">${count > 1 ? `
                            <span class="entry-count" aria-hidden="true">${start + 1} / ${count}</span>` : ''}
                        </figure>
                        <div class="entry-meta">
                            <h2 class="entry-title">${escapeHtml(post.title || 'Untitled')}</h2>
                            <p class="entry-artist">${escapeHtml(post.artist || '')}</p>
                            <p class="entry-caption">${escapeHtml(post.caption || '')}</p>${count > 1 ? `
                            <button type="button" class="entry-series" data-index="${originalIndexOf(post)}">View series (${count} images) &rarr;</button>` : ''}${post.artist_page ? `
                            <a class="entry-link" href="${escapeHtml(post.artist_page)}">Explore available works &rarr;</a>` : ''}
                        </div>
                    </article>`;
    }).join('');
}

// Builds the Spotlight page's full JSON-LD graph (CollectionPage > ItemList of
// Photographs, plus the shared Organization entity) from instagram-feed.json, in the
// same fixed order as the pre-rendered rail/grid HTML, so the structured data never
// drifts from what's actually visible on the page.
function buildSpotlightJsonLd(posts) {
    // Each post's Editorial anchor (/spotlight#<id>), as rendered by renderRailHtml
    const idByPost = entryIds(posts);
    const creatorOf = post => post.artist_page
        // Represented artists: the same Person as on their own page
        ? { "@type": "Person", "@id": `${SITE}${post.artist_page}#person`, "name": post.artist, "url": SITE + post.artist_page }
        : {
            "@type": "Person",
            "name": post.artist || "Unknown",
            ...(post.artist_handle ? { "sameAs": post.artist_handle } : {})
        };
    return {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "CollectionPage",
                "@id": "https://elsewherecollective.nl/spotlight#webpage",
                "url": "https://elsewherecollective.nl/spotlight",
                "name": "Spotlights",
                "description": "A running edit of photographic work curated by elsewhere collective.",
                "isPartOf": { "@id": "https://elsewherecollective.nl/#website" },
                "about": { "@id": "https://elsewherecollective.nl/#organization" },
                "mainEntity": {
                    "@type": "ItemList",
                    "numberOfItems": posts.length,
                    "itemListElement": posts.map((post, i) => ({
                        "@type": "ListItem",
                        "position": i + 1,
                        "item": {
                            "@type": "Photograph",
                            "name": post.title || "Untitled",
                            "url": `${SITE}/spotlight#${idByPost.get(post)}`,
                            "creator": creatorOf(post),
                            "image": seriesImages(post).length > 1
                                ? seriesImages(post).map(url => optimizedUrl(url, 1600) || url)
                                : optimizedUrl(post.cloudinary_cropped_url, 1600) || post.image_url,
                            "description": post.caption || ""
                        }
                    }))
                }
            },
            ORGANIZATION
        ]
    };
}

function replaceJsonLdScript(html, scriptId, data) {
    const openTagPattern = new RegExp(`(<script type="application/ld\\+json" id="${scriptId}">)([\\s\\S]*?)(</script>)`);
    if (!openTagPattern.test(html)) {
        throw new Error(`Could not find <script id="${scriptId}"> for JSON-LD injection`);
    }
    // Escape "<" so text like "</script>" can't end the element; a replacer
    // function so "$" in captions isn't read as a substitution pattern.
    const json = JSON.stringify(data, null, 4).replace(/</g, '\\u003c');
    return html.replace(openTagPattern, (m, open, body, close) => `${open}\n    ${json}\n    ${close}`);
}

// Injects data into a static <script type="application/json" id="..."> anchor already
// present in the HTML (added by hand once), same pattern as replaceJsonLdScript but for
// plain JSON the client JS reads via JSON.parse(el.textContent) instead of JSON-LD.
function replaceJsonScript(html, scriptId, data) {
    const openTagPattern = new RegExp(`(<script type="application/json" id="${scriptId}">)([\\s\\S]*?)(</script>)`);
    if (!openTagPattern.test(html)) {
        throw new Error(`Could not find <script id="${scriptId}"> for JSON injection`);
    }
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    return html.replace(openTagPattern, (m, open, body, close) => `${open}${json}${close}`);
}

function replaceBlock(html, markerName, innerHtml) {
    const startTag = `<!-- GENERATED:${markerName}:START (generated by generate.js from instagram-feed.json — do not edit by hand) -->`;
    const endTag = `<!-- GENERATED:${markerName}:END -->`;
    const start = html.indexOf(startTag);
    const end = html.indexOf(endTag);
    if (start === -1 || end === -1 || end < start) {
        throw new Error(`Could not find GENERATED:${markerName} markers`);
    }
    const before = html.slice(0, start + startTag.length);
    const after = html.slice(end);
    return `${before}\n                ${innerHtml}\n                ${after}`;
}

// Only writes when content actually changed, so the file's mtime — which sitemap.xml's
// lastmod is derived from — reflects a genuine content change rather than bumping to
// "now" on every build regardless of whether anything differs.
function writeIfChanged(filePath, content) {
    const previous = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    if (previous === content) return false;
    fs.writeFileSync(filePath, content);
    return true;
}

function isoDate(date) {
    return date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Artwork pages: one page per work on sale, from works.json, at
// /works/<slug> (GitHub Pages serves works/<slug>.html there with a 200).
// works.json is the single source of truth for these pages; the page template,
// meta tags, JSON-LD and sitemap entry all come from it. Shared CSS/JS live in
// works/work.css and works/work.js. Paths are root-absolute (/images/...) since
// the pages sit one folder down.
// ---------------------------------------------------------------------------
const WORKS_PATH = path.join(ROOT, 'works.json');
// Works not public yet (same shape as works.json; gitignored, may not exist): see writeDraftPages
const DRAFT_WORKS_PATH = path.join(ROOT, 'works-drafts.json');
const WORKS_DIR = path.join(ROOT, 'works');
const SITE = 'https://elsewherecollective.nl';
const DEFAULT_COLLECTING_NOTE = 'All works are offered in limited editions and accompanied by a certificate of authenticity. Professional framing is available on request.';
// Online purchase: the destination whose Stripe links the work pages use (stripe-sync.js
// DESTINATIONS; Netherlands only at launch), and the line under Purchase and Enquire.
const PURCHASE_DESTINATION = 'nl';
const PURCHASE_NOTE = 'For delivery outside the Netherlands, or for framing, please use the enquire link above.';
// The delivery price shown before checkout: the same rates stripe-sync.js puts on the payment links
const { DESTINATIONS, bandFor } = require('./stripe-sync.js');
function deliveryPrice(size) {
    const band = bandFor(size);
    const rate = band && DESTINATIONS.find(d => d.id === PURCHASE_DESTINATION).rates[band.id];
    if (!rate) throw new Error(`No delivery rate for ${size.dimensions}, which has a payment link`);
    return `€${rate}`;
}
// With Purchase on the page, framing is in PURCHASE_NOTE, so the collecting note drops its own framing sentence
const withoutFraming = note => note.replace(/\s*Professional framing is available on request\.?/i, '').trim();

function readWorks(file = WORKS_PATH) {
    if (!fs.existsSync(file)) return { artists: {}, works: [] };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const seen = new Set();
    for (const work of data.works) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(work.slug)) throw new Error(`works.json: bad slug "${work.slug}"`);
        if (seen.has(work.slug)) throw new Error(`works.json: duplicate slug "${work.slug}"`);
        seen.add(work.slug);
        if (!data.artists[work.artist]) throw new Error(`works.json: unknown artist "${work.artist}" for ${work.slug}`);
        if (!work.sizes || !work.sizes.length) throw new Error(`works.json: ${work.slug} has no sizes`);
    }
    return data;
}

function workUrl(work) {
    return `${SITE}/works/${work.slug}`;
}

function formatPrice(price) {
    return '€' + Number(price).toLocaleString('en-GB');
}

function mailtoHref(subject, body) {
    return 'mailto:hello@elsewherecollective.nl?subject=' + encodeURIComponent(subject) +
        '&body=' + encodeURIComponent(body);
}

function enquiryBody(title, artistName, size) {
    return `Hi, I'd like to enquire about ${title}${size ? ` (${size})` : ''} by ${artistName}.\n\n` +
        'Please could you provide more details about availability, purchase, delivery and timings?\n\nThanks,';
}

// Facts first, as on the artist pages: who, what, size, edition, price, where
function workMetaDescription(work, artist) {
    const sizes = work.sizes;
    const lead = `${work.title}${work.year ? ` (${work.year})` : ''} by ${artist.name}: ${printPhrase(work)}`;
    let facts;
    if (sizes.length === 1) {
        const s = sizes[0];
        // A work without a fixed size ("Sizing available on request" on the card) leaves the dimensions out
        facts = `${lead}, ${s.dimensions ? `${s.dimensions}, ` : ''}${s.edition.charAt(0).toLowerCase()}${s.edition.slice(1)}, ${formatPrice(s.price)}.`;
    } else {
        facts = `${lead} in ${sizes.length} sizes, from ${formatPrice(Math.min(...sizes.map(s => s.price)))}.`;
    }
    // The gallery and city when they fit within Google's ~155 characters
    const full = `${facts} From elsewhere, Amsterdam.`;
    return full.length <= 155 ? full : facts;
}

// "limited-edition Hahnemühle FineArt Baryta print", "limited-edition silver
// gelatin print on fibre-based paper", or just "limited-edition print"
function printPhrase(work) {
    const m = work.art_medium || work.medium;
    if (!m) return 'limited-edition print';
    const lower = /^[A-Z][a-z]/.test(m) && /print/i.test(m) ? m.charAt(0).toLowerCase() + m.slice(1) : m;
    return /print/i.test(m) ? `limited-edition ${lower}` : `limited-edition ${m} print`;
}

function workPageTitle(work, artist) {
    return `${work.title} by ${artist.name} | Limited Edition Photography Print | elsewhere`;
}

function buildWorkJsonLd(work, artist, artistKey, pageTitle, description) {
    const url = workUrl(work);
    const image = SITE + work.image.src;
    const personId = `${SITE}${artist.page}#person`;
    const sizes = work.sizes;
    const offerFor = s => ({
        '@type': 'Offer',
        ...(sizes.length > 1 ? { name: `${s.dimensions}, ${s.edition.charAt(0).toLowerCase()}${s.edition.slice(1)}` } : {}),
        price: String(s.price),
        priceCurrency: 'EUR',
        availability: `https://schema.org/${work.availability || 'InStock'}`,
        itemCondition: 'https://schema.org/NewCondition',
        url,
        seller: { '@id': `${SITE}/#organization` }
    });
    const single = sizes.length === 1 ? sizes[0] : null;
    const artwork = {
        '@type': ['VisualArtwork', 'Product'],
        '@id': `${url}#artwork`,
        name: work.title,
        ...(work.card_title ? { alternateName: work.card_title } : {}),
        description: work.description ||
            `${printPhrase(work).replace(/^l/, 'L')} of ${work.title} by ${artist.name}` +
            (single ? `, ${single.edition.charAt(0).toLowerCase()}${single.edition.slice(1)}.` : `, in ${sizes.length} sizes.`),
        image,
        url,
        brand: { '@type': 'Brand', name: artist.name },
        artform: 'Photograph',
        ...(work.art_medium || work.medium ? { artMedium: work.art_medium || work.medium } : {}),
        // Seasonal years ("Spring 2024") give just the year
        ...(work.year && /\d{4}/.test(work.year) ? { dateCreated: work.year.match(/\d{4}/)[0] } : {}),
        ...(single && single.edition_size ? { artEdition: String(single.edition_size) } : {}),
        ...(single && single.width_cm ? { width: { '@type': 'Distance', name: `${single.width_cm} cm` } } : {}),
        ...(single && single.height_cm ? { height: { '@type': 'Distance', name: `${single.height_cm} cm` } } : {}),
        creator: { '@type': 'Person', '@id': personId, name: artist.name, url: SITE + artist.page },
        // Edition with artist proofs, certificate and framing: the page's note states the last two
        additionalProperty: artworkProperties(work, work.collecting_note || artist.collecting_note || DEFAULT_COLLECTING_NOTE),
        offers: single ? offerFor(single) : sizes.map(offerFor)
    };
    return {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'ItemPage',
                '@id': `${url}#webpage`,
                url,
                name: pageTitle,
                description,
                isPartOf: { '@id': `${SITE}/#website` },
                primaryImageOfPage: image,
                mainEntity: { '@id': `${url}#artwork` },
                breadcrumb: { '@id': `${url}#breadcrumb` }
            },
            artwork,
            {
                '@type': 'BreadcrumbList',
                '@id': `${url}#breadcrumb`,
                itemListElement: [
                    { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` },
                    { '@type': 'ListItem', position: 2, name: 'Artists & Works', item: `${SITE}/artists` },
                    { '@type': 'ListItem', position: 3, name: artist.name, item: SITE + artist.page },
                    { '@type': 'ListItem', position: 4, name: work.title, item: url }
                ]
            },
            ORGANIZATION
        ]
    };
}

// "More works by <artist>" under the work: up to three others, the ones that follow it
// in works.json (wrapping round), so every work is linked from others. Shown at one
// shared height, each as wide as its own shape (--r), never cropped.
function renderMoreWorks(work, artist, allWorks) {
    const e = escapeHtml;
    const own = allWorks.filter(w => w.artist === work.artist);
    const at = own.indexOf(work);
    const others = own.slice(at + 1).concat(own.slice(0, at)).filter(w => w.availability === 'InStock').slice(0, 3);
    if (!others.length) return '';
    const ratio = w => w.image.width / w.image.height;
    const total = others.reduce((n, w) => n + ratio(w), 0);
    const cards = others.map(w => {
        const img = w.image;
        const href = `/works/${w.slug}`;
        const prices = w.sizes.map(s => s.price);
        const price = (prices.length > 1 ? 'From ' : '') + formatPrice(Math.min(...prices));
        const tag = `<img src="${e(img.src)}" alt="${e(w.alt)}" width="${img.width}" height="${img.height}" loading="lazy" decoding="async">`;
        const source = img.webp ? `<source type="image/webp" srcset="${e(img.webp_widths.map(n => `${img.webp}-${n}.webp ${n}w`).join(', '))}" sizes="(max-width: 700px) 78vw, 33vw">` : '';
        return `            <article class="more-work" style="--r: ${ratio(w).toFixed(4)}">
                <a href="${e(href)}" class="more-work-media" tabindex="-1" aria-hidden="true"><picture>${source}${tag}</picture></a>
                <h3 class="more-work-title"><a href="${e(href)}">${e(w.title)}</a></h3>
                <p class="more-work-price">${e(price)}</p>
            </article>`;
    }).join('\n');
    return `
    <section class="more-works" aria-labelledby="moreWorksTitle">
        <h2 class="more-works-heading" id="moreWorksTitle">More works by ${e(artist.name)}</h2>
        <div class="more-works-row" style="--total: ${total.toFixed(4)}; --n: ${others.length}">
${cards}
        </div>
        <p class="work-collecting-link more-works-all"><a href="${e(artist.page)}#works">View all works by ${e(artist.name)}</a></p>
    </section>`;
}

function renderWorkPage(work, artist, artistKey, allWorks) {
    const e = escapeHtml;
    const url = workUrl(work);
    const pageTitle = workPageTitle(work, artist);
    const description = workMetaDescription(work, artist);
    const jsonLd = JSON.stringify(buildWorkJsonLd(work, artist, artistKey, pageTitle, description), null, 4)
        .replace(/</g, '\\u003c');
    const img = work.image;
    const srcset = img.webp ? img.webp_widths.map(w => `${img.webp}-${w}.webp ${w}w`).join(', ') : '';
    const sizes = work.sizes;
    const single = sizes.length === 1 ? sizes[0] : null;

    // Same format as the artist page cards: medium, then printed year and size, then edition
    const printedLine = [work.printed ? `Printed ${e(work.printed)}` : '', single ? (single.dimensions ? e(single.dimensions) : 'Sizing available on request') : '']
        .filter(Boolean).join(' &middot; ');
    const metaLines = [work.medium ? e(work.medium) : '', printedLine, single ? e(single.edition) : ''].filter(Boolean).join('<br>');

    // Online purchase (Stripe Payment Links, written into works.json by stripe-sync.js
    // with --live): a size can be bought online when it has a live link for the one
    // destination at launch (Netherlands) and isn't sold out. With no such size, the
    // page is exactly as before: price and Enquire only.
    const purchaseUrl = s => (s.purchase_urls && s.purchase_urls[PURCHASE_DESTINATION] && !s.sold_out)
        ? s.purchase_urls[PURCHASE_DESTINATION] : null;
    const canPurchase = sizes.some(purchaseUrl);
    const purchaseAttrs = s => `href="${e(purchaseUrl(s))}" data-size="${e(s.dimensions || '')}" data-price="${e(formatPrice(s.price))}" data-value="${s.price}"`;
    const enquireLink = `
                <a href="${e(mailtoHref(`Enquiry - ${work.title}`, enquiryBody(work.title, artist.name)))}" class="enquire-link">Enquire about this work</a>
                <p class="purchase-note"><span class="delivery-line">Tracked delivery within the Netherlands: <span id="deliveryPrice">${canPurchase ? e(deliveryPrice(sizes.find(purchaseUrl))) : ''}</span>.</span> ${e(PURCHASE_NOTE)}</p>`;

    // Several sizes with online purchase: a size selector (one row per size, the
    // whole row clickable) and one Purchase button that follows the chosen size
    // (works/work.js). The first size that can be bought starts selected; a sold-out
    // size can't be chosen. Without JavaScript the button couldn't follow the choice,
    // so it's hidden (<noscript>) and Enquire remains: no one can buy the wrong size.
    const firstBuyable = sizes.find(purchaseUrl);
    const sizeSelectHtml = () => `
                <fieldset class="size-select">
                    <legend>Select size</legend>
${sizes.map(s => {
        const url = purchaseUrl(s);
        return `                    <label class="size-option${url ? '' : ' is-soldout'}">
                        <input type="radio" name="size" value="${e(s.dimensions)}"${url ? ` data-url="${e(url)}" data-price="${e(formatPrice(s.price))}" data-value="${s.price}" data-delivery="${e(deliveryPrice(s))}" data-edition="${e(s.edition)}"` : ' disabled'}${s === firstBuyable ? ' checked' : ''}>
                        <span class="opt-dim">${e(s.dimensions)}</span><span class="opt-price">${url ? e(formatPrice(s.price)) : (s.sold_out ? 'Sold out' : 'On request')}</span>
                        <span class="opt-edition">${e(s.edition)}</span>
                    </label>`;
    }).join('\n')}
                </fieldset>
                <noscript><style>#purchaseBtn, .delivery-line { display: none; }</style></noscript>
                <a ${purchaseAttrs(firstBuyable)} class="purchase-btn" id="purchaseBtn">Purchase — ${e(formatPrice(firstBuyable.price))}</a>${enquireLink}`;

    const sizeListHtml = single ? '' : canPurchase ? sizeSelectHtml() : `
                <ul class="size-list" aria-label="Sizes and prices">
${sizes.map(s => `                    <li class="size-row">
                        <span class="size-dim">${e(s.dimensions)}</span>
                        <span class="size-edition">${e(s.edition)}</span>
                        <span class="size-price">${e(formatPrice(s.price))}</span>
                        <a href="${e(mailtoHref(`Enquiry - ${work.title}, ${s.dimensions}`, enquiryBody(work.title, artist.name, s.dimensions)))}" class="size-enquire">Enquire</a>
                    </li>`).join('\n')}
                </ul>`;

    const sizeNote = work.other_sizes_on_request ? '                <p class="work-size-note">Other sizes available on request.</p>\n' : '';
    const priceAndEnquire = !single ? '' : canPurchase ? `
${sizeNote}                <a ${purchaseAttrs(single)} class="purchase-btn">Purchase — ${e(formatPrice(single.price))}</a>${enquireLink}` : `
                <p class="work-price">${e(formatPrice(single.price))}</p>
${sizeNote}                <a href="${e(mailtoHref(`Enquiry - ${work.title}`, enquiryBody(work.title, artist.name)))}" class="enquire-btn">Enquire</a>`;

    const wallHtml = work.wall ? `
                    <img id="wallImage" data-src="${e(work.wall.src)}" alt="${e(work.title)}, by ${e(artist.name)}, shown framed on a wall" width="${work.wall.width}" height="${work.wall.height}" decoding="async" hidden>` : '';
    const toggleHtml = work.wall ? `
                <div class="view-toggle" id="viewToggle" role="group" aria-label="View">
                    <button type="button" data-view="print" aria-pressed="true">Print</button>
                    <button type="button" data-view="wall" aria-pressed="false">On wall</button>
                </div>` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<!-- Generated by generate.js from works.json; do not edit by hand -->
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<title>${e(pageTitle)}</title>
<meta name="description" content="${e(description)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${e(url)}">

<meta property="og:type" content="website">
<meta property="og:url" content="${e(url)}">
<meta property="og:title" content="${e(pageTitle)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:image" content="${e(SITE + img.src)}">
<meta property="og:image:width" content="${img.width}">
<meta property="og:image:height" content="${img.height}">
<meta property="og:image:alt" content="${e(work.alt)}">
<meta property="og:site_name" content="elsewhere collective">

<meta property="twitter:card" content="summary_large_image">
<meta property="twitter:url" content="${e(url)}">
<meta property="twitter:title" content="${e(pageTitle)}">
<meta property="twitter:description" content="${e(description)}">
<meta property="twitter:image" content="${e(SITE + img.src)}">
<meta property="twitter:image:alt" content="${e(work.alt)}">

<script type="application/ld+json">
${jsonLd}
</script>

<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/favicon.png">
<link rel="preload" href="/fonts/SuisseIntl-Light.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/SuisseIntl-Regular.woff2" as="font" type="font/woff2" crossorigin>

<!-- Google Analytics, only with consent (same as every page) -->
<script src="/site-env.js"></script>
<script>
    if (window.ecAnalyticsAllowed && localStorage.getItem('analyticsConsent') === 'true') {
        window.dataLayer = window.dataLayer || [];
        function gtag(){dataLayer.push(arguments);}
        gtag('js', new Date());
        gtag('config', 'G-NZVK7P7J3D'); if (window.ecAnalyticsReady) window.ecAnalyticsReady();
        const script = document.createElement('script');
        script.async = true;
        script.src = 'https://www.googletagmanager.com/gtag/js?id=G-NZVK7P7J3D';
        document.head.appendChild(script);
    }
</script>

<link rel="stylesheet" href="/works/work.css">
<link rel="stylesheet" href="/site-nav.css">
<link rel="stylesheet" href="/site-footer.css">
<script src="/site-nav.js" defer></script>
<script src="/site-footer.js" defer></script>
<script src="/image-protect.js" defer></script>
<script src="/ai-referral.js" defer></script>
<link rel="stylesheet" id="silktide-consent-manager-css" href="/cookie-banner/silktide-consent-manager.css" media="print" onload="this.media='all'">
<script src="/cookie-banner/silktide-consent-manager.js" defer></script>
<!-- No newsletter pop-up on artwork pages: the page is about the work -->
<script src="/works/work.js" defer></script>
</head>
<body>

<div class="cursor-dot" id="cursorDot"></div>
<header class="header">
    <div class="header-container">
        <a href="/" class="logo">elsewhere</a>
        <button type="button" class="nav-toggle" aria-expanded="false" aria-controls="siteNav">Menu</button>
        <nav id="siteNav" aria-label="Main">
            <ul class="nav-menu">
                <li><a href="/artists">Artists &amp; Works</a></li>
                <li><a href="/spotlight">Spotlights</a></li>
                <li><a href="/exhibitions">Exhibitions</a></li>
                <li><a href="/art-sourcing">Art Sourcing</a></li>
                <li><a href="/about">About</a></li>
            </ul>
        </nav>
    </div>
</header>

<main class="page">
    <a href="${e(artist.page)}#works" class="back-link">&larr; ${e(artist.name)}</a>

    <article class="work-view" data-artist="${e(artist.name)}" data-title="${e(work.title)}">
        <div class="work-image-col">
            <div class="work-image-inner">
            <figure class="work-figure lightbox-trigger" data-full="${e(img.src)}"${work.wall ? ` data-wall="${e(work.wall.src)}"` : ''} data-title="${e(work.title)}" tabindex="0" role="button" aria-label="View ${e(work.title)} fullscreen">
                ${srcset ? `<picture><source type="image/webp" srcset="${e(srcset)}" sizes="(max-width: 700px) calc(100vw - 48px), (max-width: 900px) calc(100vw - 96px), 66vw">` : ''}<img id="workImage" src="${e(img.src)}" alt="${e(work.alt)}" width="${img.width}" height="${img.height}" fetchpriority="high" decoding="async">${srcset ? '</picture>' : ''}${wallHtml}
            </figure>${toggleHtml}
            </div>
        </div>

        <div class="work-details">
            <p class="work-artist"><a href="${e(artist.page)}">${e(artist.name)}</a></p>
            <h1 class="work-title">${e(work.title)}${work.year ? ` <span class="work-year">(${e(work.year)})</span>` : ''}</h1>
${work.description ? `            <p class="work-description">${e(work.description)}</p>\n` : ''}${metaLines ? `            <p class="work-meta">${metaLines}</p>` : ''}${sizeListHtml}${priceAndEnquire}
            <p class="work-note">${e(canPurchase ? withoutFraming(artist.collecting_note || DEFAULT_COLLECTING_NOTE) : (artist.collecting_note || DEFAULT_COLLECTING_NOTE))}</p>
            <p class="work-collecting-link"><a href="/collecting">Information on editions, purchasing and delivery</a></p>
        </div>
    </article>${renderMoreWorks(work, artist, allWorks)}
</main>
    <footer class="footer">

        <div class="footer-bottom">
            <nav class="footer-nav" aria-label="Information">
                <ul>
                    <li><a href="/collecting">Collecting</a></li>
                    <li><a href="/terms">Terms of Sale</a></li>
                    <li><a href="/privacy">Privacy &amp; Cookies</a></li>
                </ul>
            </nav>
            <div class="footer-bottom-row">
                <p>© 2026</p>
            </div>
            <p class="footer-registration">KvK: 42175784 · VAT: NL005557594B68</p>
        </div>
    </footer>

<div class="lightbox" id="lightbox">
    <button class="lightbox-close" id="lightboxClose" aria-label="Close">&times;</button>
    <button class="lightbox-nav lightbox-prev" id="lightboxPrev" aria-label="Previous work">&#8249;</button>
    <button class="lightbox-nav lightbox-next" id="lightboxNext" aria-label="Next work">&#8250;</button>
    <div class="lightbox-stage">
        <img id="lightboxImage" src="" alt="">
        <div class="lightbox-meta">
            <p class="lightbox-caption" id="lightboxCaption"></p>
            <div class="lightbox-view-toggle" id="lightboxViewToggle" role="group" aria-label="View" hidden>
                <button type="button" data-view="print" aria-pressed="true">Print</button>
                <button type="button" data-view="wall" aria-pressed="false">On wall</button>
            </div>
        </div>
    </div>
</div>

<div class="enquiry" id="enquiry" role="dialog" aria-modal="true" aria-labelledby="enquiryTitle" aria-hidden="true">
    <div class="enquiry-panel">
        <button type="button" class="enquiry-close" aria-label="Close">&times;</button>
        <p class="enquiry-kicker">Enquire</p>
        <div class="enquiry-work">
            <img id="enquiryImg" src="" alt="">
            <div>
                <h2 class="enquiry-title" id="enquiryTitle"></h2>
                <p class="enquiry-spec" id="enquirySpec"></p>
            </div>
        </div>

        <form id="enquiryForm" novalidate>
            <!-- Web3Forms emails each enquiry to hello@elsewherecollective.nl; the key
                 only allows sending to that inbox, so it's safe to publish -->
            <input type="hidden" name="access_key" value="3397200b-dd79-4a9e-808e-6523df8bfe49">
            <input type="hidden" name="from_name" value="elsewhere collective website">
            <input type="hidden" name="subject" id="enquirySubject">
            <input type="hidden" name="artist" id="enquiryArtist">
            <input type="hidden" name="artwork" id="enquiryArtwork">
            <input type="hidden" name="size" id="enquirySize">
            <input type="hidden" name="price" id="enquiryPrice">
            <input type="checkbox" name="botcheck" class="enquiry-bot" tabindex="-1" autocomplete="off">

            <label class="enquiry-field"><span>Name</span>
                <input type="text" name="name" autocomplete="name" required></label>
            <label class="enquiry-field"><span>Email</span>
                <input type="email" name="email" autocomplete="email" inputmode="email" required></label>
            <label class="enquiry-field"><span>Message</span>
                <span class="enquiry-hint">Interested in more than one work? Let us know below.</span>
                <textarea name="message" rows="6"></textarea></label>

            <p class="enquiry-error" id="enquiryError" role="alert" hidden></p>
            <button type="submit" class="enquiry-submit">Send enquiry</button>
            <p class="enquiry-small">We&rsquo;ll reply by email, usually within two working days. Your details are only used to answer this enquiry. Prefer email? <a href="mailto:hello@elsewherecollective.nl">hello@elsewherecollective.nl</a></p>
        </form>

        <div class="enquiry-done" aria-live="polite">
            <h2>Thank you.</h2>
            <p id="enquiryDoneText"></p>
            <button type="button" class="enquiry-back">Back to the work</button>
        </div>
    </div>
</div>

</body>
</html>
`;
}

// Writes works/<slug>.html for every work; returns the URL → file map for the sitemap
function writeWorkPages() {
    const data = readWorks();
    const pageFileByUrl = {};
    if (!data.works.length) return pageFileByUrl;
    if (!fs.existsSync(WORKS_DIR)) fs.mkdirSync(WORKS_DIR);
    for (const work of data.works) {
        const artist = data.artists[work.artist];
        const file = path.join('works', `${work.slug}.html`);
        const changed = writeIfChanged(path.join(ROOT, file), renderWorkPage(work, artist, work.artist, data.works));
        pageFileByUrl[workUrl(work)] = file;
        console.log(`  ${changed ? 'wrote' : 'unchanged'} ${file}`);
    }
    return pageFileByUrl;
}

// `node generate.js --drafts`: pages for works not public yet, from the
// gitignored works-drafts.json. Same template, but noindex, and they touch
// nothing public: no sitemap, llms.txt, works.json or other page. To publish,
// move the artist and works into works.json and run --works.
function writeDraftPages() {
    const live = new Set(readWorks().works.map(w => w.slug));
    const data = readWorks(DRAFT_WORKS_PATH);
    const robots = '<meta name="robots" content="index, follow">';
    for (const work of data.works) {
        if (live.has(work.slug)) throw new Error(`works-drafts.json: "${work.slug}" is already public in works.json`);
        const html = renderWorkPage(work, data.artists[work.artist], work.artist, data.works);
        if (!html.includes(robots)) throw new Error('writeDraftPages: robots tag not found in the template');
        const file = path.join('works', `${work.slug}.html`);
        const changed = writeIfChanged(path.join(ROOT, file), html.replace(robots, '<meta name="robots" content="noindex, nofollow">'));
        console.log(`  ${changed ? 'wrote' : 'unchanged'} ${file} (draft, noindex)`);
    }
}

// Adds a sitemap <url> block for any page not yet listed (artwork pages)
function ensureSitemapEntries(sitemapXml, urls) {
    for (const url of urls) {
        if (sitemapXml.includes(`<loc>${url}</loc>`)) continue;
        const block = `  <url>\n    <loc>${url}</loc>\n    <lastmod></lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>\n`;
        sitemapXml = sitemapXml.replace('</urlset>', block + '</urlset>');
    }
    return sitemapXml;
}

// Rewrites sitemap.xml's <lastmod> for the site's canonical pages using each page's
// actual on-disk file mtime — index.html/spotlight.html reflect the last generate.js
// run that changed their content; about.html/cookie-policy.html/mitsutaka.html reflect the last
// manual edit. Preserves the sitemap's existing <changefreq>/<priority> and URL set as-is,
// adding an entry for each artwork page (workPageFileByUrl) that isn't listed yet.
function updateSitemap(workPageFileByUrl = {}) {
    const sitemapPath = path.join(ROOT, 'sitemap.xml');
    let sitemapXml = ensureSitemapEntries(fs.readFileSync(sitemapPath, 'utf8'), Object.keys(workPageFileByUrl));

    // PAGE_FILE_BY_URL is defined further down (with the structured data
    // code); it's read here at run time, after the whole file has loaded
    const pageFileByUrl = { ...workPageFileByUrl, ...PAGE_FILE_BY_URL };

    for (const [url, fileName] of Object.entries(pageFileByUrl)) {
        const filePath = path.join(ROOT, fileName);
        const mtime = isoDate(fs.statSync(filePath).mtime);
        const urlBlockPattern = new RegExp(
            `(<loc>${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</loc>\\s*<lastmod>)[^<]*(</lastmod>)`
        );
        if (!urlBlockPattern.test(sitemapXml)) {
            throw new Error(`Could not find sitemap <url> entry for ${url}`);
        }
        sitemapXml = sitemapXml.replace(urlBlockPattern, `$1${mtime}$2`);
    }

    writeIfChanged(sitemapPath, sitemapXml);
}

// ---------------------------------------------------------------------------
// Site-wide structured data, llms.txt, page checks and IndexNow
// ---------------------------------------------------------------------------

// The one Organization record. syncStructuredData() writes it over every
// page's #organization node (hand-authored pages included), and the work-page
// template and Spotlights use it directly, so a change here reaches every page
// on the next run. Only facts the site already states: About ("Established by
// Alex Martin", the contact email), the Instagram profile, Amsterdam, and the
// registration the footer states (legal name elsewhere art, KvK, VAT).
const ORG_ID = `${SITE}/#organization`;
// The published right of withdrawal (terms.html #withdrawal, sections 6 and 7;
// summarised on collecting.html under Returns). Keep in step with that text:
// consumers buying remotely have 14 days from receipt to withdraw, the buyer
// pays the direct cost of returning, and elsewhere covers return costs for a
// work damaged or defective before delivery. The terms name no countries, so
// Google's required applicableCountry is replaced by merchantReturnLink (its
// "Option B"), and no refund type is given. It sits on the Organization only,
// as the standard policy for every work (Google doesn't document Offers
// pointing to it by @id).
const RETURN_POLICY_ID = `${SITE}/terms#withdrawal`;
const RETURN_POLICY = {
    '@type': 'MerchantReturnPolicy',
    '@id': RETURN_POLICY_ID,
    merchantReturnLink: RETURN_POLICY_ID,
    description: 'Consumers purchasing artworks remotely may withdraw within 14 days of receiving the artwork, without giving a reason, and return it within a further 14 days. The customer pays the direct cost of returning the artwork, except where it was damaged or defective before delivery.',
    returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
    merchantReturnDays: 14,
    returnMethod: 'https://schema.org/ReturnByMail',
    returnPolicyCountry: 'NL',
    customerRemorseReturnFees: 'https://schema.org/ReturnFeesCustomerResponsibility',
    itemDefectReturnFees: 'https://schema.org/FreeReturn'
};

const ORGANIZATION = {
    '@type': 'Organization',
    '@id': ORG_ID,
    name: 'elsewhere',
    alternateName: 'elsewhere collective',
    url: SITE,
    logo: `${SITE}/favicon.png`,
    description: 'elsewhere collective is a nomadic gallery for contemporary photography, presenting emerging photographers alongside selected established voices, based in Amsterdam.',
    legalName: 'elsewhere art',
    vatID: 'NL005557594B68',
    identifier: { '@type': 'PropertyValue', propertyID: 'KvK', value: '42175784' },
    email: 'hello@elsewherecollective.nl',
    address: { '@type': 'PostalAddress', addressLocality: 'Amsterdam', addressCountry: 'NL' },
    founder: { '@type': 'Person', name: 'Alex Martin', url: `${SITE}/about` },
    contactPoint: {
        '@type': 'ContactPoint',
        contactType: 'sales',
        email: 'hello@elsewherecollective.nl',
        url: `${SITE}/about`
    },
    knowsAbout: [
        'Contemporary photography',
        'Fine art photography',
        'Limited-edition photographic prints',
        'Art sourcing and advisory',
        'Photography exhibitions'
    ],
    // The exhibitions elsewhere has staged; each ExhibitionEvent is on
    // exhibitions.html. Add a new exhibition here when it goes on that page.
    event: [
        { '@id': `${SITE}/exhibitions#skina-elsewhere` },
        { '@id': `${SITE}/exhibitions#alpha` }
    ],
    sameAs: ['https://www.instagram.com/elsewhere___collective'],
    hasMerchantReturnPolicy: RETURN_POLICY
};

// Every public page: the canonical URL and its file (also the sitemap's list)
const PAGE_FILE_BY_URL = {
    [`${SITE}/`]: 'index.html',
    [`${SITE}/about`]: 'about.html',
    [`${SITE}/art-sourcing`]: 'art-sourcing.html',
    [`${SITE}/exhibitions`]: 'exhibitions.html',
    [`${SITE}/spotlight`]: 'spotlight.html',
    [`${SITE}/collecting`]: 'collecting.html',
    [`${SITE}/terms`]: 'terms.html',
    [`${SITE}/privacy`]: 'privacy.html',
    [`${SITE}/mitsutaka`]: 'mitsutaka.html',
    [`${SITE}/artists`]: 'artists.html',
    [`${SITE}/andrea`]: 'andrea.html',
    [`${SITE}/nad`]: 'nad.html',
    [`${SITE}/aleksey`]: 'aleksey.html',
    [`${SITE}/jesula`]: 'jesula.html',
    [`${SITE}/elias`]: 'elias.html',
    [`${SITE}/lars`]: 'lars.html'
};

// A page's visible text (no scripts, styles or tags), for checking what it says
function visibleText(html) {
    const body = html.slice(Math.max(0, html.indexOf('<body')));
    return body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&rsquo;|&#8217;/g, '’').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ');
}

// Extra facts about a work for its structured data, each only if the page
// shows it: the edition with artist proofs (from works.json, as on the card),
// and the certificate and framing when the page's own text states them.
function artworkProperties(work, pageText) {
    const props = work.sizes.map(s => ({
        '@type': 'PropertyValue',
        name: work.sizes.length > 1 && s.dimensions ? `Edition, ${s.dimensions}` : 'Edition',
        value: s.edition
    }));
    if (/certificate of authenticity/i.test(pageText)) {
        props.push({ '@type': 'PropertyValue', name: 'Certificate of authenticity', value: 'Included' });
    }
    if (/framing (?:is|are) available on request/i.test(pageText)) {
        props.push({ '@type': 'PropertyValue', name: 'Framing', value: 'Available on request' });
    }
    return props;
}

// Facts an artist page states about the artist (works.json "artists":
// optional "nationality" country and "awards"), for their Person node
function personProperties(artist) {
    return {
        ...(artist.nationality ? { nationality: { '@type': 'Country', name: artist.nationality } } : {}),
        ...(artist.awards && artist.awards.length ? { award: artist.awards } : {})
    };
}

const LD_SCRIPT = /(<script type="application\/ld\+json"[^>]*>)([\s\S]*?)(<\/script>)/g;

// Rewrites a page's JSON-LD blocks through fn(data) and returns the new
// HTML. A block is re-serialised only if its content actually changed, so
// hand-authored formatting is left alone otherwise.
function mapJsonLd(html, fn) {
    return html.replace(LD_SCRIPT, (m, open, body, close) => {
        const data = JSON.parse(body);
        const before = JSON.stringify(data);
        const next = fn(data);
        if (JSON.stringify(next) === before) return m;
        return `${open}\n${JSON.stringify(next, null, 4).replace(/</g, '\\u003c')}\n${close}`;
    });
}

function walkJson(node, fn) {
    if (Array.isArray(node)) return node.map(n => walkJson(n, fn));
    if (node && typeof node === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(node)) out[k] = walkJson(v, fn);
        return fn(out);
    }
    return node;
}

// Marks each artist page card whose work can be bought online with
// data-purchase, so works-view.js labels its link "View & purchase" (else
// "View work"). Same rule as the work page's Purchase button.
const canBuyOnline = w => w.sizes.some(s => s.purchase_urls && s.purchase_urls[PURCHASE_DESTINATION] && !s.sold_out);
function syncPurchaseFlags() {
    const data = readWorks();
    const byFile = new Map();
    for (const w of data.works) {
        const artist = data.artists[w.artist];
        if (!artist || !artist.page || !w.card_id) continue;
        const file = artist.page.replace(/^\//, '') + '.html';
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file).push(w);
    }
    for (const [file, works] of byFile) {
        const filePath = path.join(ROOT, file);
        if (!fs.existsSync(filePath)) continue;
        let html = fs.readFileSync(filePath, 'utf8');
        for (const w of works) {
            const re = new RegExp(`<article class="work-card([^"]*)" id="${w.card_id}"( data-purchase)?>`);
            if (!re.test(html)) { console.warn(`  ! ${file}: no card #${w.card_id}`); continue; }
            html = html.replace(re, `<article class="work-card$1" id="${w.card_id}"${canBuyOnline(w) ? ' data-purchase' : ''}>`);
        }
        if (writeIfChanged(filePath, html)) console.log(`  purchase flags updated in ${file}`);
    }
}

// Brings every public page's structured data in step: the Organization record,
// and on artist pages each work's extra facts and the artist's Person facts.
function syncStructuredData() {
    const data = readWorks();
    const workById = new Map(data.works.map(w => [`${workUrl(w)}#artwork`, w]));
    const artistByPersonId = new Map(Object.values(data.artists).map(a => [`${SITE}${a.page}#person`, a]));
    for (const file of Object.values(PAGE_FILE_BY_URL)) {
        const filePath = path.join(ROOT, file);
        const html = fs.readFileSync(filePath, 'utf8');
        const text = visibleText(html);
        // Work and artist facts only on that artist's own page, which shows them
        const ownPage = a => a && a.page === '/' + file.replace(/\.html$/, '');
        const out = mapJsonLd(html, json => walkJson(json, node => {
            const types = [].concat(node['@type'] || []);
            if (node['@id'] === ORG_ID && types.includes('Organization')) return { ...ORGANIZATION };
            const work = workById.get(node['@id']);
            if (work && types.includes('VisualArtwork') && ownPage(data.artists[work.artist])) {
                return { ...node, additionalProperty: artworkProperties(work, text) };
            }
            const artist = artistByPersonId.get(node['@id']);
            if (types.includes('Person') && ownPage(artist)) return { ...node, ...personProperties(artist) };
            return node;
        }));
        if (writeIfChanged(filePath, out)) console.log(`  structured data updated in ${file}`);
    }
}

// llms.txt: the "Available works" section is written from works.json (every
// work, with its page, medium, sizes, editions and prices); the rest of the
// file is hand-written.
function formatSizeLine(s) {
    return [s.dimensions, s.edition, formatPrice(s.price)].filter(Boolean).join(', ');
}

// Replaces the "## heading" section of txt (up to the next "## "), or inserts
// it before the "## before" section when it isn't there yet.
function replaceLlmsSection(txt, heading, section, before) {
    const start = txt.indexOf(`\n${heading}\n`);
    if (start !== -1) {
        const next = txt.indexOf('\n## ', start + 1);
        return txt.slice(0, start + 1) + section + (next === -1 ? '\n' : txt.slice(next));
    }
    const at = txt.indexOf(`\n${before}\n`);
    return at === -1 ? `${txt.trimEnd()}\n\n${section}` : txt.slice(0, at + 1) + section + txt.slice(at);
}

// The printing process, only as a card's own medium states it ("Hand-printed
// silver gelatin print · ..." or "Archival pigment print · ..."); a medium that
// names only the paper gives none, so the work isn't listed by process.
function printProcess(work) {
    const m = work.medium || '';
    if (/silver gelatin/i.test(m)) return 'Hand-printed silver gelatin prints';
    if (/archival pigment/i.test(m)) return 'Archival pigment prints';
    return null;
}

// Size bands by a print's longest side; sizes without dimensions are left out
const SIZE_BANDS = [
    { name: 'Small (longest side up to 40 cm)', test: cm => cm <= 40 },
    { name: 'Medium (longest side 41 to 80 cm)', test: cm => cm > 40 && cm <= 80 },
    { name: 'Large (longest side over 80 cm)', test: cm => cm > 80 }
];
const PRICE_BANDS = [
    { name: 'Under €500', test: p => p < 500 },
    { name: '€500 to €999', test: p => p >= 500 && p < 1000 },
    { name: '€1,000 to €1,999', test: p => p >= 1000 && p < 2000 },
    { name: '€2,000 and over', test: p => p >= 2000 }
];

// "## Collecting photography": the published buying facts (collecting.html and
// terms.html: keep in step), with the range of prices and works on sale taken
// from works.json. "## Find a work": every work on sale indexed by price, size,
// process and subject. Subjects come from each work's "subjects" in works.json,
// describing what the individual work shows (its alt text or description),
// never the artist's wider practice.
function buildCollectingSection(data, onSale) {
    const prices = onSale.flatMap(w => w.sizes.map(s => s.price)).filter(p => p > 0);
    const artistCount = new Set(onSale.map(w => w.artist)).size;
    return [
        '## Collecting photography', '',
        `elsewhere sells limited-edition photographs by the ${artistCount} artists it represents: ${onSale.length} works on sale, priced from ${formatPrice(Math.min(...prices))} to ${formatPrice(Math.max(...prices))} depending on the work and print size. Every work has its own page with images, sizes, editions and prices, listed below under "Available works".`, '',
        '- How to buy: buy online from the artwork page (paid securely through Stripe; delivery within the Netherlands, unframed), or enquire through the artwork page or by email. For enquiries, elsewhere confirms availability and answers any questions, then sends an invoice; payment is by bank transfer.',
        '- Prices: all prices are in euros. No VAT is charged: elsewhere participates in the Dutch small business scheme (KOR). Online purchases show delivery at checkout; for enquiries, delivery and any framing costs are confirmed before purchase.',
        '- Editions and authenticity: every work is a limited edition, with the edition size given for each print size, and comes with a certificate of authenticity.',
        '- Framing: can be arranged on request, with advice on options for the work and its setting. Works bought online are supplied unframed. Framing options and costs are confirmed before purchase.',
        '- Delivery: typically within 10 days of receipt of payment, depending on the artwork, production, framing and destination. Online purchases are delivered within the Netherlands with tracked delivery (€15, €20 or €25 by print size). International delivery is available on request.',
        '- Returns: consumers buying remotely can withdraw within 14 days of receiving the artwork, without giving a reason, and return it within a further 14 days. The buyer pays the direct cost of returning it, except where it was damaged or defective before delivery.',
        '- Viewing: works can be seen in person on request.',
        '- Advice: elsewhere helps with choosing a size, framing, and how a work might sit within a space.', '',
        '- [Collecting](https://elsewherecollective.nl/collecting): How purchasing, editions, framing, delivery and returns work.',
        '- [Terms of Sale](https://elsewherecollective.nl/terms): Full terms, including the right of withdrawal.',
        '- [Artists & Works](https://elsewherecollective.nl/artists): The represented artists and their available works.', '',
        'Enquiries:', '',
        'mailto:hello@elsewherecollective.nl', ''
    ].join('\n');
}

function buildFindSection(data, onSale) {
    const label = w => `[${w.title}](${workUrl(w)}) by ${data.artists[w.artist].name}`;
    const groups = (bands, entriesOf) => {
        const out = [];
        for (const band of bands) {
            const items = onSale.map(w => [w, entriesOf(w).filter(e => band.test(e.key))]).filter(([, es]) => es.length)
                .sort((a, b) => Math.min(...a[1].map(e => e.price)) - Math.min(...b[1].map(e => e.price)));
            if (!items.length) continue;
            out.push(`### ${band.name}`, '');
            for (const [w, es] of items) out.push(`- ${label(w)}: ${es.map(e => e.text).join('; ')}`);
            out.push('');
        }
        return out;
    };
    const sizeText = s => [s.dimensions, formatPrice(s.price)].filter(Boolean).join(', ');
    const lines = ['## Find a work', '',
        'Works on sale, grouped by price, print size, process and subject. A work offered in several sizes appears under each price and size that applies. Full details are on each work page and under "Available works" below.', '',
        '### By price', ''];
    lines.push(...groups(PRICE_BANDS, w => w.sizes.map(s => ({ key: s.price, price: s.price, text: s.dimensions ? `${formatPrice(s.price)} (${s.dimensions})` : formatPrice(s.price) }))).map(l => l.replace(/^### /, '#### ')));
    lines.push('### By print size', '');
    lines.push(...groups(SIZE_BANDS, w => w.sizes.filter(s => s.height_cm && s.width_cm).map(s => ({ key: Math.max(s.height_cm, s.width_cm), price: s.price, text: sizeText(s) }))).map(l => l.replace(/^### /, '#### ')));
    const unsized = onSale.filter(w => w.sizes.some(s => !s.dimensions));
    if (unsized.length) lines.push(`Sizing available on request: ${unsized.map(label).join(', ')}.`, '');
    lines.push('### By process', '');
    const processes = [...new Set(onSale.map(printProcess).filter(Boolean))];
    for (const p of processes) {
        lines.push(`#### ${p}`, '');
        for (const w of onSale.filter(x => printProcess(x) === p)) lines.push(`- ${label(w)}: ${w.medium}`);
        lines.push('');
    }
    const otherPaper = onSale.filter(w => !printProcess(w));
    if (otherPaper.length) {
        lines.push('#### Other prints (paper as given on the work page)', '');
        for (const w of otherPaper) lines.push(`- ${label(w)}: ${w.medium}`);
        lines.push('');
    }
    lines.push('### By subject', '');
    const subjects = [...new Set(onSale.flatMap(w => w.subjects || []))].sort((x, y) => x.localeCompare(y));
    for (const subj of subjects) {
        lines.push(`#### ${subj}`, '');
        for (const w of onSale.filter(x => (x.subjects || []).includes(subj))) lines.push(`- ${label(w)}`);
        lines.push('');
    }
    return lines.join('\n');
}

// "## Artists and available works": every artist with a work on sale, in the
// order of artists.html's grid, with their "summary" from works.json
function buildArtistsSection(data, onSale) {
    const html = fs.readFileSync(path.join(ROOT, 'artists.html'), 'utf8');
    const order = [...html.matchAll(/class="artist-tile[\s\S]*?href="([^"]+)"/g)].map(m => m[1]);
    const rank = a => (order.indexOf(a.page) + 1) || Infinity;
    const keys = Object.keys(data.artists).filter(k => onSale.some(w => w.artist === k))
        .sort((a, b) => rank(data.artists[a]) - rank(data.artists[b]));
    const lines = ['## Artists and available works', ''];
    for (const k of keys) {
        const a = data.artists[k];
        if (!a.summary) console.log(`  ! works.json: ${a.name} has no "summary" for llms.txt`);
        lines.push(`- [${a.name}](${SITE}${a.page})${a.summary ? `: ${a.summary}` : ''}`);
    }
    lines.push('');
    return lines.join('\n');
}

function writeLlmsTxt() {
    const llmsPath = path.join(ROOT, 'llms.txt');
    const data = readWorks();
    const onSale = data.works.filter(w => !w.availability || w.availability === 'InStock');
    const lines = ['## Available works', '',
        'Every work below has its own page with images, full details and an enquiry form. Prices are in euros. Enquiries: mailto:hello@elsewherecollective.nl', ''];
    for (const [key, artist] of Object.entries(data.artists)) {
        const works = data.works.filter(w => w.artist === key);
        if (!works.length) continue;
        lines.push(`### ${artist.name}`, '');
        for (const w of works) {
            const title = `${w.title}${w.year ? ` (${w.year})` : ''}`;
            const sold = w.availability && w.availability !== 'InStock' ? ' Sold out.' : '';
            const sizes = w.sizes.map(formatSizeLine).join('; ');
            lines.push(`- [${title}](${workUrl(w)}): ${w.medium}. ${sizes}.${sold}`);
        }
        lines.push('', artist.collecting_note || DEFAULT_COLLECTING_NOTE, '');
    }
    let txt = fs.readFileSync(llmsPath, 'utf8');
    txt = replaceLlmsSection(txt, '## Available works', lines.join('\n'), '## Location');
    if (onSale.length) {
        txt = replaceLlmsSection(txt, '## Collecting photography', buildCollectingSection(data, onSale), '## Art sourcing and advisory');
        txt = replaceLlmsSection(txt, '## Find a work', buildFindSection(data, onSale), '## Available works');
        txt = replaceLlmsSection(txt, '## Artists and available works', buildArtistsSection(data, onSale), '## Find a work');
    }
    if (writeIfChanged(llmsPath, txt)) console.log('  updated llms.txt');
}

// Warns (doesn't stop the run) when a public page misses something search
// engines rely on, so a new artist page is caught before it goes out.
// GA may only load where site-env.js allows it (live domain, browser not
// excluded): each place that loads gtag must test ecAnalyticsAllowed, and the
// page must load site-env.js before the first of them, without defer or async.
function checkAnalyticsGuard(code, warn, isPage = true) {
    const loads = [...code.matchAll(/googletagmanager\.com\/gtag/g)];
    if (!loads.length) return;
    const guards = (code.match(/if \(window\.ecAnalyticsAllowed && /g) || []).length;
    if (guards < loads.length) warn(`loads Google Analytics ${loads.length} time(s) but checks ecAnalyticsAllowed ${guards} time(s)`);
    if (!isPage) return;
    const env = code.search(/<script src="\/?site-env\.js"><\/script>/);
    if (env === -1 || env > loads[0].index) warn('site-env.js missing, deferred, or after the analytics script');
}

function checkPages() {
    const data = readWorks();
    const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
    const artistPages = new Set(Object.values(data.artists).map(a => `${SITE}${a.page}`));
    const warnings = [];
    for (const [url, file] of Object.entries(PAGE_FILE_BY_URL)) {
        const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
        const warn = msg => warnings.push(`${file}: ${msg}`);
        const canonical = (html.match(/<link rel="canonical" href="([^"]*)"/) || [])[1];
        if (canonical !== url && !(url === `${SITE}/` && canonical === SITE)) warn(`canonical is ${canonical || 'missing'}, expected ${url}`);
        if (!/<meta name="robots" content="index, follow"/.test(html)) warn('no robots "index, follow"');
        if (!/<meta name="description" content="[^"]+"/.test(html)) warn('no meta description');
        const body = html.slice(html.indexOf('<body'));
        const headings = [...body.replace(/<script[\s\S]*?<\/script>/g, '').matchAll(/<h([1-6])\b/g)].map(m => m[1]);
        if (headings.filter(h => h === '1').length !== 1) warn(`${headings.filter(h => h === '1').length} <h1> elements`);
        else if (headings[0] !== '1') warn('a heading comes before the <h1>');
        if (!/<main\b/.test(html)) warn('no <main> element');
        for (const script of ['site-nav.js', 'image-protect.js', 'ai-referral.js']) {
            if (!html.includes(`src="${script}"`) && !html.includes(`src="/${script}"`)) warn(`no ${script}`);
        }
        checkAnalyticsGuard(html, warn);
        let ld = [];
        try {
            ld = [...html.matchAll(LD_SCRIPT)].map(m => JSON.parse(m[2]));
        } catch (err) {
            warn(`JSON-LD does not parse (${err.message})`);
        }
        const ldText = JSON.stringify(ld);
        if (!sitemap.includes(`<loc>${url}</loc>`)) warn('not in sitemap.xml');
        if (artistPages.has(url)) {
            if (!ldText.includes('"ProfilePage"')) warn('no ProfilePage JSON-LD');
            if (!ldText.includes(`"${ORG_ID}"`)) warn('no Organization in JSON-LD');
            const key = Object.keys(data.artists).find(k => `${SITE}${data.artists[k].page}` === url);
            for (const w of data.works.filter(w => w.artist === key)) {
                if (!html.includes(`href="/works/${w.slug}"`)) warn(`no link to /works/${w.slug}`);
                if (!ldText.includes(`"${workUrl(w)}#artwork"`)) warn(`no JSON-LD @id for ${w.slug}`);
            }
        }
    }
    // Every other page that can load GA too (404, thank-you, work pages, local
    // drafts), not only the public ones above.
    const checked = new Set(Object.values(PAGE_FILE_BY_URL));
    for (const dir of ['', 'works']) {
        for (const name of fs.readdirSync(path.join(ROOT, dir)).filter(n => n.endsWith('.html'))) {
            const file = dir ? `${dir}/${name}` : name;
            if (checked.has(file)) continue;
            checkAnalyticsGuard(fs.readFileSync(path.join(ROOT, file), 'utf8'), msg => warnings.push(`${file}: ${msg}`));
        }
    }
    // Shared scripts that load GA themselves (work.js, after a mid-visit accept).
    checkAnalyticsGuard(fs.readFileSync(path.join(ROOT, 'works/work.js'), 'utf8'), msg => warnings.push(`works/work.js: ${msg}`), false);
    for (const w of warnings) console.warn(`  ! ${w}`);
    if (!warnings.length) console.log('  page checks: all public pages OK');
}

// IndexNow (Bing, and the engines that share its submissions): `node
// generate.js --indexnow` sends the pages whose sitemap lastmod is today, i.e.
// changed by this day's work; `--indexnow --all` sends every page. Run it
// after the change is live (GitHub Pages takes a minute or two to deploy).
const INDEXNOW_KEY = '7c4e9a1f3b8d4e6a9f2c5b7d1e3a8f64';

async function submitIndexNow(all) {
    const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
    const today = isoDate(new Date());
    const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]*)<\/lastmod>/g)]
        .filter(m => all || m[2] === today).map(m => m[1]);
    if (!urls.length) {
        console.log('IndexNow: no pages changed today (use --indexnow --all to send every page)');
        return;
    }
    const res = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
            host: 'elsewherecollective.nl',
            key: INDEXNOW_KEY,
            keyLocation: `${SITE}/${INDEXNOW_KEY}.txt`,
            urlList: urls
        })
    });
    console.log(`IndexNow: sent ${urls.length} URL${urls.length === 1 ? '' : 's'}, response ${res.status} ${res.statusText}`);
    urls.forEach(u => console.log(`  ${u}`));
    if (res.status >= 300) process.exitCode = 1;
}

// Runs after the pages are written, in both modes: structured data, llms.txt,
// then the sitemap (whose lastmod reads the files' new times), then checks
function finishSite(workPageFileByUrl) {
    syncStructuredData();
    syncPurchaseFlags();
    writeLlmsTxt();
    updateSitemap(workPageFileByUrl);
    checkPages();
}

async function main() {
    if (process.argv.includes('--indexnow')) {
        await submitIndexNow(process.argv.includes('--all'));
        return;
    }

    if (process.argv.includes('--drafts')) {
        writeDraftPages();
        return;
    }

    // `node generate.js --works`: only the artwork pages and the sitemap (no
    // Cloudinary requests, no homepage reshuffle)
    if (process.argv.includes('--works')) {
        console.log('generate.js --works: artwork pages from works.json');
        finishSite(writeWorkPages());
        console.log('  updated sitemap.xml');
        console.log('done');
        return;
    }

    const feed = JSON.parse(fs.readFileSync(FEED_PATH, 'utf8'));
    const allPosts = feed.posts || [];

    console.log(`generate.js: read instagram-feed.json (${allPosts.length} posts)`);
    console.log('  fetching image dimensions for grid packing...');
    const aspectRatioByPostId = {};
    await Promise.all(allPosts.map(async post => {
        aspectRatioByPostId[post.id] = await fetchAspectRatio(post.cloudinary_cropped_url);
    }));
    const ratioOf = post => aspectRatioByPostId[post.id] || 1;
    // Editorial can show a later image of the series in place of the hero
    // (optional "editorial_index" in the feed: its position in seriesImages, 0 = hero)
    const editorialRatioByPostId = {};
    await Promise.all(allPosts.filter(p => editorialIndex(p) > 0).map(async post => {
        editorialRatioByPostId[post.id] = await fetchAspectRatio(seriesImages(post)[editorialIndex(post)]);
    }));
    const editorialRatioOf = post => editorialRatioByPostId[post.id] || ratioOf(post);
    await Promise.all(allPosts.filter(p => p.rotate && seriesImages(p).length > 1).map(async post => {
        rotateRatiosByPost.set(post, await Promise.all(seriesImages(post).map(fetchAspectRatio)));
    }));

    // index.html: the homepage Spotlights column. #gridData holds every post with
    // a non-empty caption, newest first, and an inline script in index.html picks
    // four on each page load (one of the HOME_SPOTLIGHT_FRESH newest first, then
    // three others at random) and renders them in place of the cards here. The
    // pre-rendered cards are the HOME_SPOTLIGHT_COUNT newest: the no-JS and
    // crawler fallback. They load lazily, since with JS they are replaced before
    // first paint. Desktop shows the first two; phones swipe through all four.
    const HOME_SPOTLIGHT_COUNT = 4;
    const indexPath = path.join(ROOT, 'index.html');
    let indexHtml = fs.readFileSync(indexPath, 'utf8');
    const captionedPosts = allPosts.filter(p => p.caption && p.caption.trim() !== '');
    const homePool = captionedPosts.slice().reverse();
    const homePosts = homePool.slice(0, HOME_SPOTLIGHT_COUNT);
    const homeDimensions = homePosts.map(post => dimensionsForRatio(ratioOf(post), 800));

    indexHtml = replaceBlock(indexHtml, 'GRID', renderHomeSpotlightsHtml(homePosts, homeDimensions));

    const gridData = homePool.map(post => {
        const dims = dimensionsForRatio(ratioOf(post), 800);
        const ratios = rotateRatiosByPost.get(post);
        return {
            title: post.title || '',
            artist: post.artist || '',
            caption: post.caption || '',
            cloudinary_cropped_url: post.cloudinary_cropped_url,
            image_url: post.image_url,
            width: dims.width,
            height: dims.height,
            // Represented artists: the lightbox links to their page, as on Spotlights
            ...(post.artist_page ? { artist_page: post.artist_page } : {}),
            // Further images of a series: the lightbox pages through them, as on Spotlights
            ...(seriesImages(post).length > 1 ? { series: post.series } : {}),
            // "rotate" posts: the card renders data-rotate, as seriesAttr() does
            ...(post.rotate && ratios && seriesImages(post).length > 1 ? { rotate_ratios: ratios.map(r => Number(r.toFixed(4))) } : {})
        };
    });
    indexHtml = replaceJsonScript(indexHtml, 'gridData', gridData);

    const indexChanged = writeIfChanged(indexPath, indexHtml);

    // spotlight.html: both the grid and the editorial rail are shown in their own
    // seeded shuffle — stable across builds, and deliberately different from each
    // other so the two views don't feel like the same list twice. The JSON-LD
    // ItemList intentionally stays in instagram-feed.json's own order regardless
    // (a shuffled display order isn't meaningful for structured data to "match").
    // Each view's data-index is remapped back to allPosts' order, since that's the
    // order the client gets from fetching instagram-feed.json fresh.
    const spotlightPath = path.join(ROOT, 'spotlight.html');
    let spotlightHtml = fs.readFileSync(spotlightPath, 'utf8');
    const originalIndexOf = post => allPosts.indexOf(post);

    const railSeedKey = 'rail:' + allPosts.map(p => p.id).join(',');
    const railPosts = seededShuffle(allPosts, railSeedKey);
    // Ids follow feed order (not the shuffle), so an artist's first post keeps its id
    const railHtml = renderRailHtml(railPosts, originalIndexOf, entryIds(allPosts), post => dimensionsForRatio(editorialRatioOf(post), 800));

    const gridSeedKey = 'grid:' + allPosts.map(p => p.id).join(',');
    const gridPosts = seededShuffle(allPosts, gridSeedKey);
    const gridAspectRatios = gridPosts.map(ratioOf);
    const gridDimensions = gridAspectRatios.map(ratio => dimensionsForRatio(ratio, 500));
    const gridHtml = renderGridHtml(gridPosts, gridAspectRatios, gridDimensions, { imageWidth: 500, mobileBreakpoint: 768 }, originalIndexOf);

    spotlightHtml = replaceBlock(spotlightHtml, 'RAIL', railHtml);
    spotlightHtml = replaceBlock(spotlightHtml, 'GRID', gridHtml);
    const spotlightJsonLd = buildSpotlightJsonLd(allPosts);
    spotlightHtml = replaceJsonLdScript(spotlightHtml, 'spotlight-jsonld', spotlightJsonLd);
    const spotlightChanged = writeIfChanged(spotlightPath, spotlightHtml);

    const workPageFileByUrl = writeWorkPages();
    finishSite(workPageFileByUrl);

    console.log(`  updated index.html (${homePosts.length} posts)${indexChanged ? '' : ' — unchanged'}`);
    console.log(`  updated spotlight.html (${allPosts.length} posts, including JSON-LD ItemList)${spotlightChanged ? '' : ' — unchanged'}`);
    console.log('  updated sitemap.xml lastmod dates');
    console.log('done');
}

main().catch(err => {
    console.error('generate.js failed:', err);
    process.exit(1);
});
