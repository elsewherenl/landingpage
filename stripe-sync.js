#!/usr/bin/env node
/*
 * stripe-sync.js: creates and maintains Stripe Payment Links for every work and
 * size in works.json, one link per delivery destination. Repeatable: everything
 * it makes carries metadata (ec_slug, ec_size, ec_dest), and each run looks those
 * up first, so nothing is ever duplicated.
 *
 *   node stripe-sync.js                 plan only, no key needed: what would be sold online, at what price, cap and delivery
 *   node --env-file=.env stripe-sync.js [--apply]
 *                                       TEST mode (key in .env, gitignored): dry run, or --apply to make changes;
 *                                       links go to stripe-links.test.json (gitignored)
 *   node --env-file=.env stripe-sync.js --apply --live
 *                                       LIVE (live key in .env): links are written into works.json as purchase_urls
 *   node --env-file=.env stripe-sync.js --report [--live]
 *                                       per work and size: edition, sold offline, sold online, remaining
 *   Add --drafts to any of these for the works in works-drafts.json (not public yet) instead of works.json
 *
 * The key is only ever read from the STRIPE_KEY environment variable and never
 * written anywhere by this script.
 *
 * Destinations: at launch, online purchase is for delivery within the Netherlands
 * only (the user's decision, 2026-12-21). Payment Links can't match a delivery
 * rate to the buyer's address, so each destination gets its own links, restricted
 * to its own countries and carrying only its own rate. To add EU delivery later,
 * set the 'eu' destination's enabled to true, run with --apply, and give the site
 * a "Deliver to" choice before checkout (works.json then holds a URL per destination).
 *
 * Editions: each size's cap is edition_size minus sold_offline (raise sold_offline
 * in works.json when an Enquire sale completes). Stripe counts online sales itself
 * and switches a link off when its cap is reached. An optional online_limit on a size
 * caps online sales lower than the edition (e.g. while the artist also sells it). With more than one destination,
 * each link's cap is what remains plus its own sales, so run the script after a
 * sale to bring the other destination's cap down.
 *
 * Stripe prices and shipping-rate amounts can't be edited: when one changes, this
 * creates the new one and a new link, and switches the old link off.
 */

'use strict';
const fs = require('fs');
const path = require('path');

const SITE = 'https://elsewherecollective.nl';
const ROOT = __dirname;
const TEST_LINKS_FILE = path.join(ROOT, 'stripe-links.test.json');

const args = new Set(process.argv.slice(2));
const LIVE = args.has('--live');
const APPLY = args.has('--apply');
const REPORT = args.has('--report');
// --drafts: only the works not public yet (gitignored works-drafts.json, see generate.js --drafts)
const DRAFTS = args.has('--drafts');
const WORKS_FILE = path.join(ROOT, DRAFTS ? 'works-drafts.json' : 'works.json');
const KEY = process.env.STRIPE_KEY || '';

// Print size bands, unframed, by the print's longest side. Longer than 125 cm: Enquire only.
const BANDS = [
    { id: 'small',  maxCm: 45 },
    { id: 'medium', maxCm: 75 },
    { id: 'large',  maxCm: 125 },
];

// Delivery destinations, each with its own countries and rate per band (euros).
const DESTINATIONS = [
    {
        id: 'nl',
        enabled: true,
        name: 'Delivery in the Netherlands',
        countries: ['NL'],
        rates: { small: 15, medium: 20, large: 25 }, // the user's rates from 2026-12-21 (with an allowance for insurance; insurance not claimed until cover is confirmed)
        message: 'Unframed print, delivered within the Netherlands. Delivery includes protective packaging and tracking. For international delivery or framing, please enquire.',
    },
    {
        id: 'eu',
        enabled: false, // not at launch
        name: 'Delivery elsewhere in the EU',
        countries: ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
            'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'],
        rates: { small: 20, medium: 25, large: 35 },
        message: 'Unframed print, delivered within the EU. For delivery outside the EU or framing, please enquire.',
    },
];
const ACTIVE_DESTS = DESTINATIONS.filter(d => d.enabled);

function bandFor(size) {
    const longest = Math.max(size.height_cm || 0, size.width_cm || 0);
    if (!longest) return null;
    return BANDS.find(b => longest <= b.maxCm) || null;
}

// One stable id per size: "20x30" (height x width, as works.json gives them).
function sizeId(size) { return `${size.height_cm}x${size.width_cm}`; }

// Which sizes can be bought online: on sale, with a price, dimensions, an edition
// size and a delivery band. Everything else stays Enquire-only.
function eligibleSizes(data) {
    const out = [];
    for (const work of data.works) {
        const artist = data.artists[work.artist];
        for (const size of work.sizes || []) {
            const why = work.availability !== 'InStock' ? 'not in stock'
                : !size.price ? 'no price'
                : !size.height_cm || !size.width_cm ? 'no dimensions'
                : !size.edition_size ? 'no edition size'
                : !bandFor(size) ? 'longer than 125 cm'
                : null;
            out.push({ work, artist, size, band: bandFor(size), skip: why,
                cap: Math.min((size.edition_size || 0) - (size.sold_offline || 0), size.online_limit ?? Infinity) });
        }
    }
    return out;
}

/* ---------- Stripe API (form-encoded, no SDK) ---------- */

function encode(obj, prefix, out = []) {
    for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || v === null) continue;
        const key = prefix ? `${prefix}[${k}]` : k;
        if (typeof v === 'object') encode(v, key, out);
        else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
    }
    return out.join('&');
}

async function stripe(method, endpoint, params) {
    const url = `https://api.stripe.com/v1/${endpoint}` + (method === 'GET' && params ? `?${encode(params)}` : '');
    const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: method === 'GET' ? undefined : encode(params || {}),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${endpoint}: ${json.error && json.error.message}`);
    return json;
}

async function listAll(endpoint, params = {}) {
    const items = [];
    let starting_after;
    for (;;) {
        const page = await stripe('GET', endpoint, { limit: 100, ...params, starting_after });
        items.push(...page.data);
        if (!page.has_more) return items;
        starting_after = page.data[page.data.length - 1].id;
    }
}

// A short fingerprint of a destination's checkout message, so changing the wording replaces the links
const msgTag = dest => require('crypto').createHash('sha1').update(dest.message).digest('hex').slice(0, 8);

const sessionsCount = l => (l.restrictions && l.restrictions.completed_sessions && l.restrictions.completed_sessions.count) || 0;
const sessionsLimit = l => l.restrictions && l.restrictions.completed_sessions && l.restrictions.completed_sessions.limit;

/* ---------- Sync ---------- */

// One shipping rate per band and active destination, tagged e.g. "small-nl".
async function ensureShippingRates(existing) {
    const rates = {};
    for (const dest of ACTIVE_DESTS) {
        for (const band of BANDS) {
            const tag = `${band.id}-${dest.id}`;
            const amount = dest.rates[band.id];
            const found = existing.find(r => r.active && r.metadata.ec_rate === tag
                && r.fixed_amount.amount === amount * 100);
            if (found) { rates[tag] = found.id; continue; }
            for (const old of existing.filter(r => r.active && r.metadata.ec_rate === tag)) {
                console.log(`  shipping rate ${tag}: amount changed, archiving ${old.id}`);
                if (APPLY) await stripe('POST', `shipping_rates/${old.id}`, { active: false });
            }
            console.log(`  shipping rate ${tag}: create €${amount}`);
            rates[tag] = APPLY ? (await stripe('POST', 'shipping_rates', {
                display_name: dest.name, type: 'fixed_amount', tax_behavior: 'inclusive',
                fixed_amount: { amount: amount * 100, currency: 'eur' },
                metadata: { ec_rate: tag },
            })).id : `(new ${tag})`;
        }
    }
    return rates;
}

function productFields(item) {
    const { work, artist, size } = item;
    return {
        name: `${work.title} by ${artist.name}, ${size.dimensions}`,
        description: `${work.medium} · ${size.edition} · Unframed`,
        images: work.image && work.image.src ? [SITE + work.image.src] : undefined,
        url: `${SITE}/works/${work.slug}`,
    };
}

async function syncSize(item, ctx) {
    const { work, size, band } = item;
    const sid = sizeId(size);
    const label = `${work.slug} ${size.dimensions}`;
    const meta = { ec_slug: work.slug, ec_size: sid };
    const amount = size.price * 100;

    // Product (one per work and size, so the size shows at checkout)
    let product = ctx.products.find(p => p.metadata.ec_slug === work.slug && p.metadata.ec_size === sid);
    const fields = productFields(item);
    if (!product) {
        console.log(`  ${label}: create product`);
        product = APPLY ? await stripe('POST', 'products', { ...fields, metadata: meta }) : { id: '(new)', active: true };
    } else if (product.name !== fields.name || product.description !== fields.description || !product.active) {
        console.log(`  ${label}: update product details`);
        if (APPLY) product = await stripe('POST', `products/${product.id}`, { ...fields, active: true });
    }

    // Price (immutable: a new amount means a new price)
    let price = ctx.prices.find(p => p.product === product.id && p.active && p.unit_amount === amount && p.currency === 'eur');
    if (!price) {
        console.log(`  ${label}: create price €${size.price}`);
        if (APPLY) {
            price = await stripe('POST', 'prices', { product: product.id, currency: 'eur', unit_amount: amount,
                tax_behavior: 'inclusive', metadata: meta });
            await stripe('POST', `products/${product.id}`, { default_price: price.id });
            for (const old of ctx.prices.filter(p => p.product === product.id && p.active && p.id !== price.id)) {
                await stripe('POST', `prices/${old.id}`, { active: false });
            }
        } else price = { id: '(new)' };
    }

    // Every link this size has ever had, across destinations: their sales all count against the edition.
    const mine = ctx.links.filter(l => l.metadata.ec_slug === work.slug && l.metadata.ec_size === sid);
    const soldOnline = mine.reduce((n, l) => n + sessionsCount(l), 0);
    const remaining = item.cap - soldOnline;

    // The link wanted for each active destination: current price, that destination's rate.
    const wanted = {};
    for (const dest of ACTIVE_DESTS) {
        const rate = ctx.rates[`${band.id}-${dest.id}`];
        wanted[dest.id] = { dest, rate, link: mine.find(l => l.metadata.ec_dest === dest.id
            && l.metadata.ec_price === price.id && l.metadata.ec_rates === rate
            && l.metadata.ec_msg === msgTag(dest)) };
    }
    const keep = new Set(Object.values(wanted).map(w => w.link).filter(Boolean));

    // Switch off anything else: old prices or rates, links from before destinations, disabled destinations.
    for (const old of mine.filter(l => l.active && !keep.has(l))) {
        console.log(`  ${label}: switching off old link ${old.id}${old.metadata.ec_dest ? ` (${old.metadata.ec_dest})` : ''}`);
        if (APPLY) await stripe('POST', `payment_links/${old.id}`, { active: false });
    }

    const urls = {};
    for (const { dest, rate, link: found } of Object.values(wanted)) {
        let link = found;
        // A link's own cap counts only its own sales, so add those back onto what remains.
        const linkLimit = remaining + (link ? sessionsCount(link) : 0);

        if (remaining <= 0) {
            if (link && link.active) {
                console.log(`  ${label} ${dest.id}: edition sold out, switching link off`);
                if (APPLY) await stripe('POST', `payment_links/${link.id}`, { active: false });
            }
            continue;
        }

        if (!link) {
            console.log(`  ${label} ${dest.id}: create payment link (cap ${linkLimit})`);
            if (APPLY) {
                link = await stripe('POST', 'payment_links', {
                    line_items: [{ price: price.id, quantity: 1 }],
                    after_completion: { type: 'redirect', redirect: { url: `${SITE}/thank-you?session_id={CHECKOUT_SESSION_ID}` } },
                    shipping_address_collection: { allowed_countries: dest.countries },
                    shipping_options: [{ shipping_rate: rate }],
                    phone_number_collection: { enabled: true },
                    consent_collection: { terms_of_service: 'required' },
                    restrictions: { completed_sessions: { limit: linkLimit } },
                    inactive_message: 'This edition is no longer available online. Please write to hello@elsewherecollective.nl about this work.',
                    custom_text: { shipping_address: { message: dest.message } },
                    submit_type: 'pay',
                    metadata: { ...meta, ec_dest: dest.id, ec_price: price.id, ec_rates: rate, ec_msg: msgTag(dest) },
                });
            } else link = { url: '(new link)' };
        } else if (sessionsLimit(link) !== linkLimit || !link.active) {
            console.log(`  ${label} ${dest.id}: cap ${sessionsLimit(link)} -> ${linkLimit}${link.active ? '' : ', switching back on'}`);
            if (APPLY) link = await stripe('POST', `payment_links/${link.id}`, {
                active: true, restrictions: { completed_sessions: { limit: linkLimit } } });
        }
        urls[dest.id] = link.url;
    }
    return { urls, sold_out: remaining <= 0, soldOnline, cap: item.cap };
}

async function main() {
    const data = JSON.parse(fs.readFileSync(WORKS_FILE, 'utf8'));
    const items = eligibleSizes(data);
    const live = items.filter(i => !i.skip);
    const destList = ACTIVE_DESTS.map(d => d.id.toUpperCase()).join(', ');

    if (!KEY) {
        console.log(`No STRIPE_KEY set: plan only. Delivery to: ${destList}.\n`);
        for (const i of items) {
            const s = i.size;
            const rates = ACTIVE_DESTS.map(d => `€${d.rates[i.band && i.band.id]} ${d.id.toUpperCase()}`).join(' / ');
            console.log(i.skip
                ? `  skip      ${i.work.slug} ${s.dimensions || '(no size)'}: ${i.skip}`
                : `  purchase  ${i.work.slug} ${s.dimensions}: €${s.price}, cap ${i.cap}, ${i.band.id} (${rates})`);
        }
        console.log(`\n${live.length} sizes x ${ACTIVE_DESTS.length} destination(s) = ${live.length * ACTIVE_DESTS.length} payment links; `
            + `${items.length - live.length} sizes Enquire-only.`);
        return;
    }

    const keyIsLive = /^(sk|rk)_live_/.test(KEY);
    if (keyIsLive !== LIVE) {
        throw new Error(LIVE ? '--live needs a live key' : 'This is a live key: add --live to use it');
    }
    console.log(`${LIVE ? 'LIVE' : 'Test'} mode, delivery to ${destList}${APPLY ? '' : ' (dry run: add --apply to make changes)'}\n`);

    const ctx = {
        products: await listAll('products'),
        prices: await listAll('prices'),
        links: await listAll('payment_links'),
    };
    ctx.rates = await ensureShippingRates(await listAll('shipping_rates'));

    const results = {};
    const rows = [];
    for (const item of live) {
        const r = await syncSize(item, ctx);
        results[`${item.work.slug}|${item.size.dimensions}`] = r;
        rows.push([item.work.slug, item.size.dimensions, item.size.edition_size,
            item.size.sold_offline || 0, r.soldOnline, r.cap - r.soldOnline]);
    }

    if (REPORT) {
        console.log('\nwork | size | edition | sold offline | sold online | remaining');
        for (const r of rows) console.log(r.join(' | '));
    }

    if (!APPLY) return;
    if (LIVE) {
        // Live links go into works.json, which the site is built from: one URL per destination.
        for (const item of live) {
            const r = results[`${item.work.slug}|${item.size.dimensions}`];
            const size = data.works.find(w => w.slug === item.work.slug).sizes.find(s => s.dimensions === item.size.dimensions);
            if (Object.keys(r.urls).length) size.purchase_urls = r.urls; else delete size.purchase_urls;
            if (r.sold_out) size.sold_out = true; else delete size.sold_out;
        }
        fs.writeFileSync(WORKS_FILE, JSON.stringify(data, null, 4) + '\n');
        console.log(`\n${path.basename(WORKS_FILE)} updated. Run node generate.js ${DRAFTS ? '--drafts' : '--works'} next.`);
    } else {
        fs.writeFileSync(TEST_LINKS_FILE, JSON.stringify(results, null, 2) + '\n');
        console.log(`\nTest links written to ${path.basename(TEST_LINKS_FILE)} (not committed).`);
    }
}

// generate.js reads the delivery rates from here, so the artwork pages and Stripe share one source
module.exports = { DESTINATIONS, bandFor };

if (require.main === module) {
    main().catch(err => { console.error(`\n${err.message}`); process.exit(1); });
}
