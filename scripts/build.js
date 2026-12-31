#!/usr/bin/env node
/**
 * BUILD.JS — generate static, crawlable product pages + the sitemap.
 * ====================================================================
 *
 * The site is otherwise plain static HTML. The one weak spot for SEO/GEO was
 * the product pages: they were a single template (product-detail.html) that
 * fetched products.json and built the page in the browser. Search engines and
 * AI crawlers that don't run JavaScript saw an empty "Vintage Ring" shell with
 * no price, description or structured data.
 *
 * This script reads src/data/products.json (the single source of truth) and
 * writes one real, fully-rendered HTML file per product into
 * src/pages/product/<slug>.html — with the title, meta description, Open
 * Graph/Twitter tags, Product + BreadcrumbList JSON-LD and the visible content
 * all baked into the markup. It also regenerates src/sitemap.xml so every live
 * product is listed.
 *
 * It runs in the convert-videos GitHub Action after each publish and can be run by hand:
 *     node scripts/build.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const DATA_FILE = path.join(SRC, 'data', 'products.json');
const PRODUCT_DIR = path.join(SRC, 'pages', 'product');
const SITEMAP_FILE = path.join(SRC, 'sitemap.xml');
const FEED_FILE = path.join(SRC, 'google-feed.xml');

const SITE = 'https://robynandgold.com';

// Pages that carry a build-managed <!-- BUILD:name --> region. The grids in
// these pages are rendered by their own inline JS at runtime; the injected
// markup is the same list of pieces in plain HTML so that crawlers which don't
// execute JavaScript (Bingbot, GPTBot, ClaudeBot, PerplexityBot, Applebot)
// still see real links to every product page. The JS overwrites the region's
// innerHTML on load, so shoppers get the interactive grid either way.
const INJECT_PAGES = {
  shop: path.join(SRC, 'pages', 'shop.html'),
  archive: path.join(SRC, 'pages', 'archive.html'),
  index: path.join(SRC, 'index.html'),
  keepsake: path.join(SRC, 'pages', 'keepsake-collection.html'),
  sale: path.join(SRC, 'pages', 'sale.html')
};

// Every hand-written page with the primary nav, whose Sale link the build
// shows or hides. add-product.html carries a shorter nav without one.
const NAV_PAGES = [
  path.join(SRC, 'index.html'),
  ...['shop', 'sale', 'keepsake-collection', 'archive', 'about', 'care', 'cart',
    'contact', 'faq', 'returns', 'terms', 'success', 'vintage-ring-guide', 'ring-size-guide']
    .map(name => path.join(SRC, 'pages', `${name}.html`)),
];

// --- helpers ----------------------------------------------------------------

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPrice(price, currency = 'EUR') {
  const symbol = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  return `${symbol}${Number(price).toFixed(2)}`;
}

// The price as shoppers see it: a reduced piece shows its old price struck
// through, the percentage off, then the new price. `price` is always what is
// charged. Mirrors priceMarkup() in src/js/products.js, less the site-wide
// sale, which runs on a clock and so is applied in the browser. A sold piece
// shows only the price it sold at.
function priceMarkup(product) {
  const now = formatPrice(product.price, product.currency);
  const was = Number(product.wasPrice);
  if (product.available === false || !(was > product.price)) return now;
  const off = Math.round((1 - product.price / was) * 100);
  return `<span class="price-was">${formatPrice(was, product.currency)}</span> `
    + (off > 0 ? `<span class="price-off">${off}% off</span> ` : '')
    + `<span class="price-now">${now}</span>`;
}

// Build a concise meta description (~155 chars) from the product copy.
// For a piece with only a given name, the snippet opens with what the piece
// is ("9ct Yellow Gold Lab-grown Diamond Ring.") in place of its one-line
// tagline ("Queen of gods."), which would otherwise use up the space Google
// shows. descriptorFor() is a function declaration, so hoisting covers it.
function metaDescription(product) {
  let base = (product.description || '').trim();
  const descriptor = descriptorFor(product);
  if (descriptor) {
    const [first, ...rest] = base.split(/\n\s*\n/);
    const isTagline = rest.length && first.length <= 60 && !/\d\s*ct\b|gold|diamond/i.test(first);
    base = `${descriptor}. ${isTagline ? rest.join(' ') : base}`;
  }
  base = base.replace(/\s+/g, ' ');
  const suffix = ' Personally sourced vintage jewellery from Robyn & Gold, Ireland.';
  let desc = base;
  if (desc.length + suffix.length <= 158) {
    desc = desc + suffix;
  } else if (desc.length > 158) {
    desc = desc.slice(0, 155).replace(/\s+\S*$/, '') + '…';
  }
  return desc;
}

// Best-effort metal/material from the product name, e.g. "18ct Yellow Gold".
function deriveMaterial(name) {
  const m = String(name).match(/\b(?:9|10|14|15|18|22|24)\s*ct\b[^,]*?\bgold\b/i);
  if (m) return m[0].replace(/\s+/g, ' ').trim();
  if (/platinum/i.test(name)) return 'Platinum';
  if (/silver/i.test(name)) return 'Silver';
  if (/gold/i.test(name)) return 'Gold';
  return undefined;
}

// Some pieces carry only a given name ("Hera", "Selene"), which tells a
// search engine nothing about what the piece is. For those the <title>,
// social titles, image alt text and the Product's `material` are qualified
// with a plain description lifted from the copy, e.g. "Hera, 9ct Yellow Gold
// Lab-grown Diamond Ring". A name that already says what it is (it carries a
// metal, a carat or a kind of jewellery) is left exactly as written.
const STONES = [
  ['Lab-grown Diamond', /\blab[- ]grown\s+(?:[\w.-]+\s+){0,3}?diamonds?\b|\blab\s+diamonds?\b/i],
  ['Aquamarine', /\baquamarines?\b/i],
  ['Sapphire', /\bsapphires?\b/i],
  ['Emerald', /\bemeralds?\b(?![- ]cut)/i],
  ['Ruby', /\brub(?:y|ies)\b/i],
  ['Spinel', /\bspinels?\b/i],
  ['Tourmaline', /\btourmalines?\b/i],
  ['Opal', /\bopals?\b/i],
  ['Pearl', /\bpearls?\b/i],
  ['Garnet', /\bgarnets?\b/i],
  ['Amethyst', /\bamethysts?\b/i],
  ['Diamond', /\bdiamonds?\b/i],
];
const CATEGORY_NOUN = { rings: 'Ring', bracelets: 'Bracelet', necklaces: 'Necklace', earrings: 'Earrings' };

function titleCase(s) {
  return s.replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/(\d)Ct\b/g, '$1ct');
}

function descriptorFor(product) {
  if (/\b\d+\s*ct\b|gold|platinum|silver|\b(?:ring|band|bracelet|necklace|pendant|earrings?)s?\b/i.test(product.name)) return '';
  const text = String(product.description || '').replace(/\s+/g, ' ');
  const metal = text.match(/\b(?:9|10|14|15|18|22|24)\s*ct\s+(?:(?:yellow|white|rose)(?:\s+and\s+(?:yellow|white|rose))?\s+)?gold\b/i)
    || text.match(/\bplatinum\b/i);
  const found = STONES
    .map(([label, re]) => ({ label, at: text.search(re) }))
    .filter(s => s.at >= 0);
  // A lab-grown diamond is the diamond; don't also list a plain "Diamond".
  const stones = (found.some(s => s.label === 'Lab-grown Diamond')
    ? found.filter(s => s.label !== 'Diamond') : found)
    .sort((a, b) => a.at - b.at)
    .slice(0, 2)
    .map(s => s.label);
  const noun = CATEGORY_NOUN[product.category] || '';
  const parts = [metal ? titleCase(metal[0].toLowerCase()) : '', stones.join(' and '), noun].filter(Boolean);
  // A metal alone, or a noun alone, says too little to be worth adding.
  return parts.length >= 2 ? parts.join(' ') : '';
}

// The name as it should read wherever a search engine or screen reader meets
// it without the page around it.
function fullName(product) {
  const d = descriptorFor(product);
  return d ? `${product.name}, ${d}` : product.name;
}

// The metal for the structured data: from the name, else the descriptor, else
// the first one the copy mentions ("9ct Bezel-set Sapphire and Diamond Band"
// only says yellow gold in its description).
function materialFor(product) {
  const inCopy = String(product.description || '').replace(/\s+/g, ' ')
    .match(/\b(?:9|10|14|15|18|22|24)\s*ct\s+(?:(?:yellow|white|rose)\s+)?gold\b/i);
  return deriveMaterial(product.name)
    || deriveMaterial(descriptorFor(product))
    || (inCopy ? titleCase(inCopy[0].toLowerCase()) : undefined);
}

function priceValidUntil() {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

// A piece is buyable once any scheduled drop has passed. Mirrors
// isPubliclyLive() in src/js/products.js — keep the two in step.
function isPubliclyLive(product) {
  if (isReserved(product)) return false;
  if (!product.dropAt) return true;
  const t = Date.parse(product.dropAt);
  return isNaN(t) || t <= Date.now();
}

// A piece being held for a buyer: still listed, not buyable, and only in the
// Archive once it's actually sold. Mirrors isReserved() in src/js/products.js.
function isReserved(product) {
  return !!product && product.reserved === true && product.available !== false;
}

// Whether a piece appears in listings. Wider than isPubliclyLive: a scheduled
// piece is shown ahead of its drop as a teaser unless it carries
// previewDrop: false. Mirrors isListed() in src/js/products.js.
function isScheduled(product) {
  if (!product || !product.dropAt) return false;
  const t = Date.parse(product.dropAt);
  return !isNaN(t) && t > Date.now();
}

function isListed(product) {
  if (product.available === false) return false;
  if (isScheduled(product)) return product.previewDrop !== false;
  return true;
}

// A piece on the Sale page: listed, with its own reduction (wasPrice above
// price). Mirrors isDiscounted() in src/js/products.js less the site-wide
// sale, which runs on a clock and so is added in the browser (the page's own
// JS for the grid, banners.js for the menu link).
function isDiscounted(product) {
  const was = Number(product.wasPrice);
  return isListed(product) && isFinite(was) && was > Number(product.price);
}

// Show or hide the menu's Sale link in a page. Shipped in the right state so
// it doesn't flash in or out on load, and so crawlers only see it while
// there's something behind it; banners.js corrects it in the browser for a
// site-wide sale starting or ending between builds.
function setSaleLink(html, show) {
  const re = /(<a href="[^"]*sale\.html" class="nav-link nav-link--sale")(?:\s+hidden)?(>)/;
  if (!re.test(html)) throw new Error('Expected the Sale link (nav-link--sale) in the primary nav');
  return html.replace(re, `$1${show ? '' : ' hidden'}$2`);
}

// The homepage's three featured slots: pinned pieces (featured: true) first,
// then a weekly rotation through what can be bought now. Mirrors
// homepagePicks() in src/js/products.js, so the pre-rendered grid is the one
// shoppers see that week. The convert-videos Action reruns this every Monday.
const HOMEPAGE_SLOTS = 3;

function rotationWeek(now = Date.now()) {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(now));
  const [y, m, d] = ymd.split('-').map(Number);
  const day = Math.floor(Date.UTC(y, m - 1, d) / 864e5);
  return Math.floor((day - 4) / 7);
}

function rotationKey(product) {
  const id = String(product.id || product.slug || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function homepagePicks(products, now = Date.now()) {
  const pinned = products
    .filter(p => p.featured === true && isListed(p))
    .slice(0, HOMEPAGE_SLOTS);
  const free = HOMEPAGE_SLOTS - pinned.length;
  if (free <= 0) return pinned;
  const week = rotationWeek(now);
  const weekOf = iso => { const t = Date.parse(iso); return isNaN(t) ? -Infinity : rotationWeek(t); };
  // The rotation is laid out over the stock as it stood when the week began:
  // a piece sold since Monday keeps its place in the order and is merely
  // skipped, so a sale frees one slot and the other pieces stay put. Stock
  // added or dropped mid-week joins from the next Monday.
  const order = products
    .filter(p => p.featured !== true
      && weekOf(p.createdAt) < week
      && !(p.dropAt && weekOf(p.dropAt) >= week)
      && (p.available !== false || weekOf(p.soldAt) >= week))
    .sort((a, b) => rotationKey(a) - rotationKey(b)
      || String(a.id).localeCompare(String(b.id)));
  const n = order.length;
  if (!n) return pinned;
  const start = (((week * free) % n) + n) % n;
  const picks = [];
  for (let i = 0; i < n && picks.length < free; i++) {
    const p = order[(start + i) % n];
    if (p.available !== false && isPubliclyLive(p)) picks.push(p);
  }
  return pinned.concat(picks);
}

// "25 Sept" in Irish time, matching dropLabel() in src/js/products.js.
function dropLabel(product) {
  const t = Date.parse(product && product.dropAt);
  if (isNaN(t)) return '';
  return new Date(t).toLocaleDateString('en-GB', {
    timeZone: 'Europe/Dublin', day: 'numeric', month: 'short'
  });
}

// Several pieces legitimately share a name ("18ct Yellow Gold Diamond Five
// Stone Ring" covers three). Identical <title> tags make them compete with
// each other, so a repeated name is qualified with its UK ring size, which is
// what actually distinguishes them to a shopper.
function ukSize(size) {
  const m = String(size || '').match(/UK\s*[^/·|,]+/i);
  return m ? m[0].replace(/\s+/g, ' ').trim() : '';
}

function buildTitleSuffixes(products) {
  const counts = new Map();
  for (const p of products) counts.set(p.name, (counts.get(p.name) || 0) + 1);

  const suffixes = new Map();
  for (const p of products) {
    if (counts.get(p.name) > 1) {
      const size = ukSize(p.size);
      if (size) suffixes.set(p.slug, `, Size ${size}`);
    }
  }
  return suffixes;
}

// --- shared product-card markup --------------------------------------------

// Matches the card the page's own JS renders, so the pre-rendered and
// hydrated versions look the same. `linkPrefix` differs per page because the
// nav hrefs are relative: '' on a product page, 'product/' under src/pages/,
// 'pages/product/' from the homepage.
function cardMarkup(product, linkPrefix) {
  const isSold = product.available === false;
  const reserved = isReserved(product);
  // Reserved wins over a pending drop, as it does in dropBadge() in
  // src/js/products.js: a drop date on a piece already held promises
  // something the shopper can't have.
  const scheduled = !reserved && isScheduled(product);
  const price = priceMarkup(product);
  const image = (product.images || [])[0];
  const media = image
    ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" class="product-card-image" width="600" height="600" loading="lazy" />`
    : '';

  return `
        <article class="product-card${isSold ? ' is-sold' : ''}${reserved ? ' is-reserved' : ''}${scheduled ? ' is-scheduled' : ''}">${isSold ? '\n          <span class="sold-badge">Sold</span>' : ''}${reserved ? '\n          <span class="reserved-badge">Reserved</span>' : ''}${scheduled ? `\n          <span class="drop-badge">Drops ${escapeHtml(dropLabel(product))}</span>` : ''}
          <a class="product-card-link-wrap" href="${linkPrefix}${escapeHtml(product.slug)}.html">
            ${media}
            <div class="product-card-body">
              <h3 class="product-card-title">${escapeHtml(product.name)}</h3>
              <p class="product-card-price">${price}</p>
              <span class="product-card-link">View details</span>
            </div>
          </a>
        </article>`;
}

function gridMarkup(products, linkPrefix) {
  return products.map(p => cardMarkup(p, linkPrefix)).join('');
}

// --- per-product structured data -------------------------------------------

// Google caps a Product's sku at 50 characters and rejects the whole item
// above it ("Invalid string length in field 'sku'"), and our ids are the full
// slug — "18ct-yellow-gold-emerald-and-diamond-star-set-band-z1dmn" is 56.
//
// The id itself is left alone: it keys the cart, Stripe's session metadata and
// the product_costs rows in D1, so renaming one would orphan a piece's history.
// Only the published sku is shortened, and only for the ids that need it.
//
// The trailing token is the part that actually disambiguates two similar
// names, so the *head* is trimmed and that token kept. A piece's sku is
// therefore stable — it only ever changes if its id does — and
// `npm run test:unit` checks the whole catalogue still comes out unique.
const SKU_MAX = 50;

function skuFor(product) {
  const id = String(product.id);
  if (id.length <= SKU_MAX) return id;
  const cut = id.lastIndexOf('-');
  if (cut === -1) return id.slice(0, SKU_MAX);
  const tail = id.slice(cut + 1);
  const head = id.slice(0, cut).slice(0, SKU_MAX - tail.length - 1).replace(/-+$/, '');
  return `${head}-${tail}`;
}

// Postage, as the Offer's shipping block needs it.
//
// This mirrors SHIPPING_ZONES in worker/shipping.js, which stays the one place
// a rate is actually set — it can't be imported here because this file is
// CommonJS and that one is an ES module kept free of imports so the tests can
// load it without the Stripe SDK. `npm run test:unit` fails if the two drift,
// the same guard the FAQ and Terms prose has.
//
// A DefinedRegion is matched on country, and there is no way to say
// "everywhere else", so the rest-of-world entry names the markets worth
// naming rather than enumerating two hundred. Humans get the full table on
// the FAQ page.
const SHIPPING_ZONES_SEO = [
  { zone: 'ireland', euros: 10, minDays: 2, maxDays: 5, countries: ['IE'] },
  {
    zone: 'europe', euros: 15, minDays: 5, maxDays: 10,
    countries: [
      'GB', 'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE',
      'GR', 'HU', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK',
      'SI', 'ES', 'SE', 'CH', 'NO', 'IS', 'LI', 'MC', 'SM', 'VA', 'AD', 'GG',
      'JE', 'IM', 'GI', 'FO', 'AX', 'AL', 'BA', 'MD', 'ME', 'MK', 'RS', 'UA', 'XK',
    ],
  },
  {
    zone: 'world', euros: 35, minDays: 7, maxDays: 14,
    countries: ['US', 'CA', 'AU', 'NZ', 'JP', 'SG', 'HK', 'AE', 'ZA', 'BR', 'MX', 'IN'],
  },
];

function productJsonLd(product, url) {
  const inStock = product.available !== false;
  const material = materialFor(product);

  const offer = {
    '@type': 'Offer',
    url,
    price: product.price,
    priceCurrency: product.currency || 'EUR',
    priceValidUntil: priceValidUntil(),
    itemCondition: 'https://schema.org/UsedCondition',
    availability: !inStock
      ? 'https://schema.org/SoldOut'
      : isReserved(product)
        // Held for someone else: the page stays up and the piece may yet come
        // back, so OutOfStock rather than SoldOut, which reads as gone.
        ? 'https://schema.org/OutOfStock'
        : isScheduled(product)
          // Visible but not yet buyable — PreOrder is the honest signal, and
          // stops Search Console flagging a page whose buy button is absent.
          ? 'https://schema.org/PreOrder'
          : 'https://schema.org/InStock',
    // Same @id as the OnlineStore on the homepage, so the two read as one shop.
    seller: { '@type': 'OnlineStore', '@id': `${SITE}/#organization`, name: 'Robyn & Gold', url: SITE },
    hasMerchantReturnPolicy: {
      '@type': 'MerchantReturnPolicy',
      // Both names are written out on purpose: `applicableCountry` is the
      // schema.org property, `returnPolicyCountry` is the one Google's return
      // policy documentation asks for. They carry the same value, so emitting
      // each costs nothing and neither reading of the spec is left short.
      applicableCountry: 'IE',
      returnPolicyCountry: 'IE',
      returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
      merchantReturnDays: 14,
      returnMethod: 'https://schema.org/ReturnByMail',
      // The buyer pays to send a piece back (see the Returns page), which is
      // what this value means. The previous `ReturnShippingFees` is the "we
      // charge a specific fee" case and is incomplete without an amount.
      returnFees: 'https://schema.org/ReturnFeesCustomerResponsibility'
    },
    // Google's product rich results pair the return policy with a shipping
    // block; without one the offer is flagged as incomplete in Search Console.
    // One entry per postage zone, each naming the countries it covers — a
    // DefinedRegion is matched on `addressCountry`, so the previous single
    // entry reading `name: 'Worldwide'` told Google nothing it could use.
    shippingDetails: SHIPPING_ZONES_SEO.map(zone => ({
      '@type': 'OfferShippingDetails',
      shippingRate: {
        '@type': 'MonetaryAmount',
        value: zone.euros,
        currency: 'EUR'
      },
      shippingDestination: {
        '@type': 'DefinedRegion',
        addressCountry: zone.countries
      },
      deliveryTime: {
        '@type': 'ShippingDeliveryTime',
        handlingTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 3, unitCode: 'DAY' },
        transitTime: {
          '@type': 'QuantitativeValue',
          minValue: zone.minDays, maxValue: zone.maxDays, unitCode: 'DAY'
        }
      }
    }))
  };

  const product_ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description: product.description,
    sku: skuFor(product),
    image: (product.images || []).map(i => SITE + i),
    brand: { '@type': 'Brand', name: 'Robyn & Gold' },
    category: 'Vintage Jewellery',
    itemCondition: 'https://schema.org/UsedCondition',
    offers: offer
  };
  if (material) product_ld.material = material;
  if (product.size) product_ld.size = product.size;
  if (product.createdAt) product_ld.releaseDate = product.createdAt;

  return product_ld;
}

function breadcrumbJsonLd(product, url) {
  // A sold piece lives in the Archive, not the shop.
  const parent = product.available === false
    ? { name: 'Archive', item: SITE + '/pages/archive.html' }
    : { name: 'Shop', item: SITE + '/pages/shop.html' };
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE + '/' },
      { '@type': 'ListItem', position: 2, ...parent },
      { '@type': 'ListItem', position: 3, name: product.name, item: url }
    ]
  };
}

// --- visible product markup (mirrors the old client-rendered layout) -------

function carouselMarkup(product) {
  const images = (product.images || []).map(src => ({ type: 'image', src }));
  const videos = (product.videos || []).map(src => ({ type: 'video', src }));
  const slides = [...videos, ...images];

  const slidesHTML = slides.map((item, index) => {
    const activeClass = index === 0 ? ' active' : '';
    if (item.type === 'video') {
      // Only the first (visible) video autoplays and preloads; the rest load
      // when the shopper navigates to them. No `poster` — a poster is the first
      // photo, and the browser falls back to it whenever the video isn't
      // painting a frame (e.g. after a mobile scroll pauses it), which looked
      // like the video "flipping" to the first image. product-page.js keeps the
      // visible video looping instead.
      const isFirst = index === 0;
      return `
            <div class="carousel-slide${activeClass}" data-index="${index}">
              <video src="${escapeHtml(item.src)}"${isFirst ? ' autoplay' : ''} muted loop playsinline preload="${isFirst ? 'auto' : 'none'}" class="carousel-video"></video>
            </div>`;
    }
    return `
            <div class="carousel-slide${activeClass}" data-index="${index}">
              <img src="${escapeHtml(item.src)}" alt="${escapeHtml(fullName(product))}, view ${index + 1}" width="1000" height="1000" onerror="this.style.display='none'" />
            </div>`;
  }).join('');

  const controls = slides.length > 1 ? `
            <button class="carousel-control prev" aria-label="Previous" id="carousel-prev"><svg width="10" height="18" viewBox="0 0 10 18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9,1 1,9 9,17"/></svg></button>
            <button class="carousel-control next" aria-label="Next" id="carousel-next"><svg width="10" height="18" viewBox="0 0 10 18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1,1 9,9 1,17"/></svg></button>` : '';

  const dots = slides.length > 1 ? `
            <div class="carousel-dots" id="carousel-dots">
              ${slides.map((item, i) => `
                <button class="carousel-dot${i === 0 ? ' active' : ''}" data-index="${i}" aria-label="${item.type === 'video' ? 'Video' : 'Image ' + (i + 1)}">
                  ${item.type === 'video' ? '<svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor"><polygon points="1,0 7,4 1,8"/></svg>' : ''}
                </button>`).join('')}
            </div>` : '';

  return `
        <div class="product-detail-image" role="region" aria-label="Product media">
          <div class="carousel" id="image-carousel">${controls}
            <div class="carousel-track" id="carousel-track">
              ${slidesHTML}
            </div>${dots}
          </div>
        </div>`;
}

// "Drop a hint": email someone a link to this piece. Only written for a piece
// that isn't sold or reserved, alongside the buy button. It stays on a piece
// previewed ahead of its drop (the email gives the drop time); product-page.js
// removes it only for previewDrop: false, and /api/hint checks for itself.
function hintMarkup() {
  return `
          <details class="product-hint" id="product-hint">
            <summary>✦ Drop a hint</summary>
            <form class="product-hint-form" id="hint-form" novalidate>
              <p class="product-hint-intro">Hoping someone will take the hint? We'll email them a photo of this piece and a link to it.</p>
              <label for="hint-from">Your first name</label>
              <input id="hint-from" name="fromName" type="text" autocomplete="given-name" maxlength="40" required />
              <label for="hint-to">Their first name</label>
              <input id="hint-to" name="toName" type="text" autocomplete="off" maxlength="40" required />
              <label for="hint-email">Their email</label>
              <input id="hint-email" name="toEmail" type="email" autocomplete="off" maxlength="254" required />
              <label for="hint-message">Add a note <span class="product-hint-optional">(optional)</span></label>
              <textarea id="hint-message" name="message" rows="3" maxlength="200" aria-describedby="hint-count"></textarea>
              <p class="product-hint-count" id="hint-count"><span id="hint-count-n">0</span> / 200 characters</p>
              <div class="product-hint-trap" aria-hidden="true">
                <label for="hint-website">Website</label>
                <input id="hint-website" name="website" type="text" tabindex="-1" autocomplete="off" />
              </div>
              <button type="submit" class="btn btn-ghost" id="hint-submit">Send hint</button>
              <p class="product-hint-status" id="hint-status" role="status" aria-live="polite"></p>
              <p class="product-hint-note">One email, sent once. We won't add them to any mailing list.</p>
            </form>
          </details>`;
}

// "Ask about this piece": a question to the shop's inbox. Written for every
// piece that isn't sold, a reserved one included, since its panel says to get
// in touch. It borrows the hint's styling.
function askMarkup() {
  return `
          <details class="product-hint" id="product-ask">
            <summary>✦ Ask about this piece</summary>
            <form class="product-hint-form" id="ask-form" novalidate>
              <p class="product-hint-intro">Sizing, condition, more photos: ask us anything and we'll reply by email, usually within 24 hours on business days.</p>
              <label for="ask-name">Your first name</label>
              <input id="ask-name" name="name" type="text" autocomplete="given-name" maxlength="40" required />
              <label for="ask-email">Your email</label>
              <input id="ask-email" name="email" type="email" autocomplete="email" maxlength="254" required />
              <label for="ask-question">Your question</label>
              <textarea id="ask-question" name="question" rows="4" maxlength="1000" required></textarea>
              <div class="product-hint-trap" aria-hidden="true">
                <label for="ask-website">Website</label>
                <input id="ask-website" name="website" type="text" tabindex="-1" autocomplete="off" />
              </div>
              <button type="submit" class="btn btn-ghost" id="ask-submit">Send question</button>
              <p class="product-hint-status" id="ask-status" role="status" aria-live="polite"></p>
              <p class="product-hint-note">We'll only use your email to answer you.</p>
            </form>
          </details>`;
}

function infoMarkup(product) {
  const isSold = product.available === false;
  const reserved = isReserved(product);
  const price = priceMarkup(product);

  // The buy button is never written into the page for a sold or reserved
  // piece, rather than written and then hidden, so there is nothing for a
  // stale script or a disabled stylesheet to bring back.
  const buyBlock = isSold ? `
          <div style="background: var(--muted); color: white; padding: 1rem; border-radius: var(--radius-md); margin-top: 1.5rem; text-align: center;">
            <strong style="font-size: 1.1rem;">SOLD</strong>
            <p style="margin: 0.5rem 0 0 0; font-size: 0.9rem;">This piece has found its home</p>
          </div>
          <p style="margin-top: 1rem; font-size: 0.9rem; line-height: 1.6; color: var(--muted);">
            Kept in our <a href="/pages/archive.html" style="color: var(--ink);">archive</a> as a record of what we source.
            For something similar, see the <a href="/pages/shop.html" style="color: var(--ink);">pieces available now</a>.
          </p>` : reserved ? `
          <div class="product-detail-reserved">
            <strong>RESERVED</strong>
            <p>This piece is on hold for another customer. Get in touch and we'll let you know if it becomes available again.</p>
          </div>
${askMarkup()}` : `
          <button id="add-to-cart-btn" class="btn btn-primary" style="margin-top: 1.5rem;">
            Add to cart
          </button>
          <p id="cart-message" style="margin-top: 0.8rem; font-size: 0.9rem; color: var(--muted); display: none;"></p>
${askMarkup()}
${hintMarkup()}`;

  const trust = isSold ? '' : `
          <ul class="product-trust">
            <li><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/></svg> Tracked &amp; insured shipping from Ireland</li>
            <li><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg> Secure checkout via Stripe</li>
            <li><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 9l9 12 9-12z"/><path d="M3 9h18"/></svg> Personally sourced &amp; professionally prepared</li>
          </ul>`;

  return `
        <div class="product-detail-info">
          <h1 class="product-detail-title">${escapeHtml(product.name)}</h1>
          ${product.size ? `<p class="product-detail-meta">Size ${escapeHtml(product.size)}${product.category === 'rings' && !isSold ? ' &nbsp;<a href="/pages/ring-size-guide.html" style="color: var(--ink); text-decoration: underline;">Size guide</a>' : ''}</p>` : ''}
          <p class="product-detail-price">${price}</p>
          ${isSold || reserved ? '' : `<p class="product-detail-oneoff">✦ One of a kind — only one available</p>`}
          ${buyBlock}
          <div class="product-detail-copy" style="margin-top: 1.8rem;">${escapeHtml(product.description || '')}</div>
          <p class="product-detail-vintage-note" style="margin-top: 1.4rem; font-size: 0.8rem; line-height: 1.6; color: var(--muted);">
            This is a preloved, vintage or antique piece. Gentle signs of age and wear form part of its unique character.
            Vintage and antique jewellery cannot be guaranteed against future wear, accidental damage or changes
            that may occur through everyday use. Please refer to our
            <a href="/pages/terms.html" style="color: var(--ink);">Terms</a> for further information.
          </p>
          ${trust}
        </div>`;
}

// The bar that follows the shopper up the page on a phone. It carries its own
// buy button, so every rule about whether a piece can be bought has to be
// applied here as well as to the main one — a tested invariant now, because
// this is exactly where the reserved state was first missed.
function stickyBarMarkup(product) {
  const isSold = product.available === false;
  const reserved = isReserved(product);
  const price = formatPrice(product.price, product.currency);
  return `
  <div class="product-sticky-bar" id="product-sticky-bar" hidden>
    <div class="psb-info">
      <small id="psb-name">${escapeHtml(product.name)}</small>
      <strong id="psb-price">${price}</strong>
    </div>
    ${isSold
      ? `<span class="psb-sold" id="psb-sold">Sold</span>`
      : reserved
        ? `<span class="psb-sold" id="psb-reserved">Reserved</span>`
        : `<button class="btn btn-primary" id="psb-add-btn">Add to cart</button>`}
  </div>`;
}

// --- full page template -----------------------------------------------------

// Three other pieces to link to from the bottom of a product page: same
// category first, then anything else live. Mirrors relatedTo() in
// src/js/product-page.js so the pre-rendered links and the hydrated ones
// agree.
function relatedTo(product, products) {
  const pool = products.filter(p =>
    p.slug && p.slug !== product.slug && isListed(p)
  );
  const sameCategory = pool.filter(p => p.category === product.category);
  const rest = pool.filter(p => p.category !== product.category);
  return [...sameCategory, ...rest].slice(0, 3);
}

function renderPage(product, { titleSuffix = '', related = [], saleLink = false } = {}) {
  const url = `${SITE}/pages/product/${product.slug}.html`;
  // A sold piece keeps its page for good, and says so in the title a search
  // engine shows, so nobody clicks through expecting to buy it.
  const isSold = product.available === false;
  const title = `${fullName(product)}${titleSuffix}${isSold ? ' (Sold)' : ''} | Robyn & Gold`;
  const description = metaDescription(product);
  const image = (product.images && product.images[0]) ? SITE + product.images[0] : `${SITE}/images/homepage.png`;
  const availability = product.available === false ? 'oldsold' : 'instock';

  const ld = JSON.stringify(productJsonLd(product, url));
  const breadcrumb = JSON.stringify(breadcrumbJsonLd(product, url));
  const embedded = JSON.stringify(product);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${escapeHtml(description)}" />
  <link rel="canonical" href="${url}" />

  <!-- Open Graph -->
  <meta property="og:type" content="product" />
  <meta property="og:site_name" content="Robyn &amp; Gold" />
  <meta property="og:locale" content="en_IE" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:image" content="${escapeHtml(image)}" />
  <meta property="og:url" content="${url}" />
  <meta property="product:price:amount" content="${product.price}" />
  <meta property="product:price:currency" content="${product.currency || 'EUR'}" />
  <meta property="product:availability" content="${availability === 'instock' ? 'in stock' : 'out of stock'}" />

  <!-- Twitter Card -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(image)}" />

  <!-- Structured Data -->
  <script type="application/ld+json">${ld}</script>
  <script type="application/ld+json">${breadcrumb}</script>

  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link
    href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;500;600&family=Inter:wght@300;400;500;600&display=swap"
    rel="stylesheet"
  />

  <link rel="stylesheet" href="../../css/styles.css" />
  <link rel="icon" type="image/png" sizes="32x32" href="/images/favicon-32x32.png" />
  <link rel="icon" type="image/png" sizes="16x16" href="/images/favicon-16x16.png" />
  <link rel="apple-touch-icon" sizes="180x180" href="/images/apple-touch-icon.png" />
  <link rel="manifest" href="/images/site.webmanifest" />
  <!-- Umami Analytics (privacy-friendly, cookieless) -->
  <script defer src="https://cloud.umami.is/script.js" data-website-id="6730344d-0b4f-433f-85fd-a0ae7004f103"></script>

  <!-- Product data for client-side interactivity (carousel, cart, related) -->
  <script type="application/json" id="product-data">${embedded}</script>
</head>
<body class="page product-page">
  <header class="site-header">
    <div class="container header-inner">
      <button class="nav-toggle" type="button" aria-label="Toggle menu" aria-controls="primary-nav" aria-expanded="false">
        <span></span>
        <span></span>
        <span></span>
      </button>
      <nav class="nav nav-left" id="primary-nav" aria-label="Primary">
        <a href="../shop.html" class="nav-link">Shop</a>
        <a href="../sale.html" class="nav-link nav-link--sale"${saleLink ? '' : ' hidden'}>Sale</a>
        <a href="../keepsake-collection.html" class="nav-link">Keepsake collection</a>
        <a href="../archive.html" class="nav-link">Archive</a>
        <a href="../about.html" class="nav-link">About</a>
        <a href="../../index.html#ethos" class="nav-link">Ethos</a>
      </nav>
      <div class="brand-banner">
        <div class="brand-center">
          <a href="../../index.html">
            <img src="../../images/rg-logo.png" alt="Robyn & Gold" width="120" height="40" loading="eager" />
          </a>
          <a href="../../index.html" class="brand-main">Robyn &amp; Gold</a>
          <span class="brand-tagline">Vintage Jewellery</span>
        </div>
      </div>
      <nav class="nav nav-right" aria-label="Utilities">
        <a href="../cart.html" class="nav-link nav-link--cart" aria-label="Cart">
          <svg viewBox="0 0 24 24" aria-hidden="true" class="icon-cart"><path d="M5 8h14l-1.1 11a1.3 1.3 0 0 1-1.3 1.2H7.4A1.3 1.3 0 0 1 6.1 19Z"/><path d="M9 8V6.6a3 3 0 0 1 6 0V8"/><path d="M9.7 12v5M14.3 12v5"/></svg>
          <span id="cart-count" class="cart-count">0</span>
        </a>
      </nav>
    </div>
  </header>

  <main>
    <section class="section">
      <div class="container">
        <div id="product-detail" class="product-detail-layout">
          <div style="grid-column: 1 / -1; margin-bottom: 0.5rem;">
            <a href="../shop.html" id="back-link" class="btn btn-ghost" style="padding: 0.5rem 1.1rem; font-size: 0.8rem;">← Back to shop</a>
          </div>
${carouselMarkup(product)}
${infoMarkup(product)}
        </div>

        <div class="related-section" id="related-section"${related.length ? '' : ' hidden'}>
          <h2 class="related-title">${isSold ? 'Available now' : 'You might also like'}</h2>
          <div class="product-grid" id="related-grid">${gridMarkup(related, '')}
          </div>
        </div>
      </div>
    </section>
  </main>
${stickyBarMarkup(product)}

  <footer class="site-footer">
    <div class="container footer-inner">
      <div class="footer-brand">
        <span class="brand-main">Robyn &amp; Gold</span>
        <span class="brand-tagline">Vintage Jewellery</span>
      </div>
      <div class="footer-links">
        <a href="/pages/shop.html" class="footer-link">Shop</a>
        <a href="/pages/keepsake-collection.html" class="footer-link">Keepsake collection</a>
        <a href="/pages/archive.html" class="footer-link">Archive</a>
        <a href="/pages/about.html" class="footer-link">About</a>
        <a href="/pages/faq.html" class="footer-link">FAQ</a>
        <a href="/#ethos" class="footer-link">Ethos</a>
        <a href="/pages/contact.html" class="footer-link">Contact</a>
        <a href="/pages/terms.html" class="footer-link">T&amp;Cs</a>
        <a href="/pages/returns.html" class="footer-link">Returns</a>
        <a href="/pages/care.html" class="footer-link">Jewellery care</a>
        <a href="/pages/vintage-ring-guide.html" class="footer-link">Buyer's guide</a>
        <a href="/pages/ring-size-guide.html" class="footer-link">Ring size guide</a>
      </div>
      <p class="footer-meta">© <span id="year"></span> Robyn &amp; Gold. All rights reserved.</p>
    </div>
  </footer>

  <script src="../../js/cart.js"></script>
  <script src="../../js/product-page.js"></script>
  <script src="../../js/banners.js"></script>
</body>
</html>
`;
}

// --- Google Merchant Center feed --------------------------------------------

// src/google-feed.xml, which Google Merchant Center fetches on a schedule. It
// is written from the same catalogue as the product pages, so the price and
// stock Google reads here match the structured data it finds on the page: a
// mismatch between the two gets a product disapproved.
//
//   - A sold piece leaves the feed. A reserved one stays, as out_of_stock.
//   - A piece awaiting its drop is left out: it can't be ordered yet, and
//     Google's "preorder" is a promise that it can. It joins on the first
//     build after it drops.
//   - A site-wide sale isn't in here, as it isn't in the pages' structured
//     data either. Google shows the higher price and the shopper pays less.
//   - No `brand`: these are other makers' pieces, mostly unsigned, and Google
//     asks for the field to be left out rather than filled with the shop.
const FEED_CATEGORY = {
  rings: 'Rings', bracelets: 'Bracelets', necklaces: 'Necklaces', earrings: 'Earrings',
};
// The countries postage is quoted for in the feed. Rates come from
// SHIPPING_ZONES_SEO; this only picks out the places worth advertising in.
const FEED_COUNTRIES = [
  'IE', 'GB', 'AT', 'BE', 'CH', 'CZ', 'DE', 'DK', 'ES', 'FI', 'FR', 'GR', 'HU',
  'IT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SK', 'US', 'CA', 'AU', 'NZ',
];
const FEED_EXTRA_IMAGES = 10;

function feedColour(product) {
  const text = `${product.name} ${descriptorFor(product)}`;
  const colours = [
    [/\byellow\b/i, 'Yellow Gold'],
    [/\bwhite\b(?=[^,]*\bgold\b)/i, 'White Gold'],
    [/\brose\b(?=[^,]*\bgold\b)/i, 'Rose Gold'],
    [/\bplatinum\b/i, 'Platinum'],
  ].filter(([re]) => re.test(text)).map(([, label]) => label);
  return colours.join('/') || (/\bgold\b/i.test(text) ? 'Gold' : '');
}

function feedPrice(amount, currency) {
  return `${Number(amount).toFixed(2)} ${currency || 'EUR'}`;
}

function isInFeed(product) {
  return !!product.slug && isListed(product) && !isScheduled(product)
    && Number(product.price) > 0 && (product.images || []).length > 0;
}

function feedItem(product, titleSuffix = '') {
  const currency = product.currency || 'EUR';
  const was = Number(product.wasPrice);
  const reduced = was > Number(product.price);
  const material = deriveMaterial(product.name) || deriveMaterial(descriptorFor(product));
  const size = product.category === 'rings' ? ukSize(product.size).replace(/^UK\s*/i, '') : '';
  const [first, ...others] = product.images.map(src => encodeURI(SITE + src));
  const noun = FEED_CATEGORY[product.category];

  const tags = [
    ['id', skuFor(product)],
    ['title', (fullName(product) + titleSuffix).slice(0, 150)],
    ['description', String(product.description || product.name).trim().slice(0, 5000)],
    ['link', `${SITE}/pages/product/${product.slug}.html`],
    ['image_link', first],
    ...others.slice(0, FEED_EXTRA_IMAGES).map(src => ['additional_image_link', src]),
    ['availability', isReserved(product) ? 'out_of_stock' : 'in_stock'],
    ['price', feedPrice(reduced ? was : product.price, currency)],
    ...(reduced ? [['sale_price', feedPrice(product.price, currency)]] : []),
    ['condition', 'used'],
    ['identifier_exists', 'no'],
    ['google_product_category', `Apparel & Accessories > Jewelry${noun ? ` > ${noun}` : ''}`],
    ['product_type', `Vintage Jewellery${noun ? ` > ${noun}` : ''}`],
    ['age_group', 'adult'],
    ['gender', 'unisex'],
    ['color', feedColour(product)],
    ['material', material],
    ['size', size],
    ['size_system', size ? 'UK' : ''],
  ].filter(([, value]) => value);

  const shipping = FEED_COUNTRIES.map(country => {
    const zone = SHIPPING_ZONES_SEO.find(z => z.countries.includes(country));
    return `      <g:shipping><g:country>${country}</g:country><g:price>${feedPrice(zone.euros)}</g:price></g:shipping>`;
  });

  return ['    <item>',
    ...tags.map(([name, value]) => `      <g:${name}>${escapeHtml(value)}</g:${name}>`),
    ...shipping,
    '    </item>'].join('\n');
}

function renderFeed(products) {
  const suffixes = buildTitleSuffixes(products);
  const items = products.filter(isInFeed).map(p => feedItem(p, suffixes.get(p.slug)));
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Robyn &amp; Gold</title>
    <link>${SITE}/</link>
    <description>Vintage and antique gold jewellery, each piece one of a kind.</description>
${items.join('\n')}
  </channel>
</rss>
`;
}

// --- sitemap ----------------------------------------------------------------

// A product belongs in the sitemap once its page is a real destination: live,
// being shown ahead of its drop, or sold. Sold pages stay up as the archive, so
// they stay listed, at a lower priority. A piece held back with
// previewDrop: false stays out until a build runs after it drops.
function isSitemapEligible(product) {
  return product.available === false || isListed(product);
}

function renderSitemap(products) {
  const staticPages = [
    { loc: `${SITE}/`, changefreq: 'weekly', priority: '1.0' },
    { loc: `${SITE}/pages/shop.html`, changefreq: 'weekly', priority: '0.9' },
    { loc: `${SITE}/pages/keepsake-collection.html`, changefreq: 'weekly', priority: '0.7' },
    // Only while something is reduced: an empty sale page isn't worth a crawl.
    ...(products.some(isDiscounted)
      ? [{ loc: `${SITE}/pages/sale.html`, changefreq: 'daily', priority: '0.7' }]
      : []),
    { loc: `${SITE}/pages/archive.html`, changefreq: 'weekly', priority: '0.5' },
    { loc: `${SITE}/pages/about.html`, changefreq: 'monthly', priority: '0.7' },
    { loc: `${SITE}/pages/faq.html`, changefreq: 'monthly', priority: '0.7' },
    { loc: `${SITE}/pages/vintage-ring-guide.html`, changefreq: 'monthly', priority: '0.7' },
    { loc: `${SITE}/pages/ring-size-guide.html`, changefreq: 'monthly', priority: '0.7' },
    { loc: `${SITE}/pages/care.html`, changefreq: 'yearly', priority: '0.5' },
    { loc: `${SITE}/pages/contact.html`, changefreq: 'monthly', priority: '0.6' },
    { loc: `${SITE}/pages/returns.html`, changefreq: 'monthly', priority: '0.5' },
    { loc: `${SITE}/pages/terms.html`, changefreq: 'yearly', priority: '0.4' }
  ];

  const productUrls = products
    .filter(isSitemapEligible)
    .map(p => {
      const sold = p.available === false;
      const changed = (sold && p.soldAt) || p.createdAt;
      return {
        loc: `${SITE}/pages/product/${p.slug}.html`,
        lastmod: changed ? String(changed).slice(0, 10) : undefined,
        changefreq: sold ? 'yearly' : 'weekly',
        priority: sold ? '0.3' : '0.8'
      };
    });

  const urls = [...staticPages, ...productUrls]
    .map(u => {
      const lastmod = u.lastmod ? `\n    <lastmod>${u.lastmod}</lastmod>` : '';
      return `  <url>\n    <loc>${u.loc}</loc>${lastmod}\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`;
    })
    .join('\n\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n\n${urls}\n\n</urlset>\n`;
}

// --- build-managed regions in the hand-written pages -------------------------

// Replaces everything between <!-- BUILD:name --> and <!-- /BUILD:name -->.
// The markers stay in the file, so the region is obvious to anyone editing the
// page by hand and the rest of the page is left untouched.
function injectRegion(html, name, body) {
  const open = `<!-- BUILD:${name} -->`;
  const close = `<!-- /BUILD:${name} -->`;
  const start = html.indexOf(open);
  const end = html.indexOf(close);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Missing or malformed BUILD:${name} region — expected ${open} … ${close}`);
  }
  return html.slice(0, start + open.length) + body + html.slice(end);
}

function writeRegion(file, name, body) {
  const html = fs.readFileSync(file, 'utf8');
  const next = injectRegion(html, name, body);
  if (next !== html) fs.writeFileSync(file, next);
}

// Show or hide one of the keepsake page's two states.
//
// The page carries both the collection and the "coming soon" card and swaps
// them in JS once it has read the catalogue. That left a crawler which doesn't
// run JavaScript looking at "coming soon" no matter how many keepsakes were
// live, so the build now ships the page in the right state to begin with — the
// same reasoning as the pre-rendered grids, applied to an attribute.
function setHidden(html, id, hidden) {
  const re = new RegExp(`(<div id="${id}")((?:\\s+[a-z-]+(?:="[^"]*")?)*)(\\s*>)`);
  const m = html.match(re);
  if (!m) throw new Error(`Expected <div id="${id}"> on the keepsake page`);
  const attrs = m[2].replace(/\s+hidden\b/g, '');
  return html.replace(re, `${m[1]}${attrs}${hidden ? ' hidden' : ''}${m[3]}`);
}

// The Sale page's empty note shows only when nothing is reduced, and the count
// only when something is.
function writeSaleState(file, any) {
  let html = fs.readFileSync(file, 'utf8');
  for (const [id, hidden] of [['sale-empty', any], ['sale-count', !any]]) {
    const re = new RegExp(`(<p [^>]*id="${id}")(\\s+hidden)?(>)`);
    if (!re.test(html)) throw new Error(`Expected <p id="${id}"> on the sale page`);
    html = html.replace(re, `$1${hidden ? ' hidden' : ''}$3`);
  }
  if (html !== fs.readFileSync(file, 'utf8')) fs.writeFileSync(file, html);
}

function writeKeepsakeState(file, hasLive) {
  const html = fs.readFileSync(file, 'utf8');
  const next = setHidden(setHidden(html, 'keepsake-collection', !hasLive), 'keepsake-coming', hasLive);
  if (next !== html) fs.writeFileSync(file, next);
}

// The keepsake page's <title>, description and social tags, which differ by
// state. The page used to say "Coming Soon" in all of them whatever was live,
// and a <title> is what search results show, so the build writes them along
// with the grid. While the collection is live the head also carries an
// ItemList, as the shop's does, so answer engines can see what it holds.
const KEEPSAKE_COPY = {
  live: {
    title: 'Keepsake Collection: Heirloom Gold & Diamond Jewellery | Robyn & Gold',
    description: 'The Keepsake Collection from Robyn & Gold: our finest vintage gold and diamond pieces, sourced in Ireland and chosen to be kept and handed on.',
    social: 'Our finest vintage gold and diamond pieces, chosen to be kept and handed on. Each one of a kind.'
  },
  coming: {
    title: 'Keepsake Collection — Coming Soon | Robyn & Gold',
    description: 'The Keepsake Collection is coming soon to Robyn & Gold — a small gathering of our finest vintage gold and diamond pieces, chosen to be kept and handed on.',
    social: 'A small gathering of our finest vintage gold and diamond pieces, chosen to be kept and handed on. Coming soon to Robyn & Gold.'
  }
};

function writeKeepsakeHead(file, keepsakes) {
  const copy = keepsakes.length ? KEEPSAKE_COPY.live : KEEPSAKE_COPY.coming;
  const url = `${SITE}/pages/keepsake-collection.html`;
  const ld = keepsakes.length ? `
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': url,
    name: 'Keepsake Collection',
    url,
    isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: 'Robyn & Gold', url: `${SITE}/` },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: keepsakes.length,
      itemListElement: keepsakes.map((p, i) => ({
        '@type': 'ListItem', position: i + 1, name: fullName(p),
        url: `${SITE}/pages/product/${p.slug}.html`
      }))
    }
  }).replace(/</g, '\\u003c')}</script>` : '';
  let html = fs.readFileSync(file, 'utf8');
  const next = [
    ['keepsake-head', `
  <title>${escapeHtml(copy.title)}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${escapeHtml(copy.description)}" />${ld}
  `],
    ['keepsake-og', `
  <meta property="og:title" content="${escapeHtml(copy.title)}" />
  <meta property="og:description" content="${escapeHtml(copy.social)}" />
  `],
    ['keepsake-twitter', `
  <meta name="twitter:title" content="${escapeHtml(copy.title)}" />
  <meta name="twitter:description" content="${escapeHtml(copy.social)}" />
  `]
  ].reduce((h, [name, body]) => injectRegion(h, name, body), html);
  if (next !== html) fs.writeFileSync(file, next);
}

// The shop's ItemList tells search and answer engines what the collection page
// actually lists, which a JS-rendered grid can't.
function shopItemListJsonLd(live) {
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${SITE}/pages/shop.html`,
    name: 'Vintage & Antique Gold Diamond Rings',
    url: `${SITE}/pages/shop.html`,
    isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: 'Robyn & Gold', url: `${SITE}/` },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: live.length,
      itemListElement: live.map((p, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: fullName(p),
        url: `${SITE}/pages/product/${p.slug}.html`
      }))
    }
  };
}

function injectPages(products) {
  const live = products.filter(p => p.slug && isListed(p));
  const sold = products
    .filter(p => p.slug && p.available === false)
    .sort((a, b) => new Date(b.soldAt || b.createdAt || 0) - new Date(a.soldAt || a.createdAt || 0));
  const featured = homepagePicks(products.filter(p => p.slug));
  // Dearest first, matching the order the page's own JS sorts them into.
  // Newest first by date added; must match the page's own sort in
  // keepsake-collection.html so the grid doesn't reorder on load.
  const added = p => p.createdAt ? Date.parse(p.createdAt) : -Infinity;
  const keepsakes = live.filter(p => p.keepsake === true).sort((a, b) => added(b) - added(a));

  writeRegion(INJECT_PAGES.shop, 'shop-grid', gridMarkup(live, 'product/') + '\n          ');
  writeRegion(
    INJECT_PAGES.shop,
    'shop-jsonld',
    `\n  <script type="application/ld+json">${JSON.stringify(shopItemListJsonLd(live))}</script>\n  `
  );
  writeRegion(INJECT_PAGES.archive, 'archive-grid', gridMarkup(sold, 'product/') + '\n        ');
  writeRegion(INJECT_PAGES.index, 'featured-grid', gridMarkup(featured, 'pages/product/') + '\n        ');

  writeRegion(INJECT_PAGES.keepsake, 'keepsake-count',
    keepsakes.length ? `Showing ${keepsakes.length} ${keepsakes.length === 1 ? 'piece' : 'pieces'}` : '');
  writeRegion(INJECT_PAGES.keepsake, 'keepsake-grid', gridMarkup(keepsakes, 'product/') + '\n          ');
  // Exactly one <h1> in the document, and always inside the state on show.
  writeRegion(INJECT_PAGES.keepsake, 'keepsake-coming-heading',
    keepsakes.length ? '' : '\n          <h1 class="visually-hidden">Keepsake collection</h1>\n          ');
  writeKeepsakeState(INJECT_PAGES.keepsake, keepsakes.length > 0);
  writeKeepsakeHead(INJECT_PAGES.keepsake, keepsakes);

  // The Sale page and the menu link to it, from the per-piece reductions.
  const reduced = live.filter(isDiscounted).sort((a, b) => added(b) - added(a));
  writeRegion(INJECT_PAGES.sale, 'sale-count',
    reduced.length ? `Showing ${reduced.length} ${reduced.length === 1 ? 'piece' : 'pieces'}` : '');
  writeRegion(INJECT_PAGES.sale, 'sale-grid', gridMarkup(reduced, 'product/') + (reduced.length ? '\n        ' : ''));
  writeSaleState(INJECT_PAGES.sale, reduced.length > 0);
  for (const file of NAV_PAGES) {
    const html = fs.readFileSync(file, 'utf8');
    const next = setSaleLink(html, reduced.length > 0);
    if (next !== html) fs.writeFileSync(file, next);
  }


  return { live: live.length, sold: sold.length, featured: featured.length, keepsakes: keepsakes.length, reduced: reduced.length };
}

// --- run --------------------------------------------------------------------

function main() {
  const products = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));

  fs.mkdirSync(PRODUCT_DIR, { recursive: true });

  // Clean out stale generated pages so removed products don't linger.
  for (const file of fs.readdirSync(PRODUCT_DIR)) {
    if (file.endsWith('.html')) fs.unlinkSync(path.join(PRODUCT_DIR, file));
  }

  const titleSuffixes = buildTitleSuffixes(products);

  let written = 0;
  for (const product of products) {
    if (!product.slug) continue;
    const page = renderPage(product, {
      titleSuffix: titleSuffixes.get(product.slug) || '',
      related: relatedTo(product, products),
      saleLink: products.some(isDiscounted)
    });
    fs.writeFileSync(path.join(PRODUCT_DIR, `${product.slug}.html`), page);
    written++;
  }

  fs.writeFileSync(SITEMAP_FILE, renderSitemap(products));
  fs.writeFileSync(FEED_FILE, renderFeed(products));

  const injected = injectPages(products);

  console.log(`Generated ${written} product page(s) in src/pages/product/`);
  console.log(`Wrote sitemap with ${products.filter(isSitemapEligible).length} live product URL(s)`);
  console.log(`Wrote Google feed with ${products.filter(isInFeed).length} piece(s)`);
  console.log(
    `Pre-rendered grids: shop ${injected.live}, archive ${injected.sold}, ` +
    `homepage featured ${injected.featured}, keepsakes ${injected.keepsakes}, ` +
    `sale ${injected.reduced}`
  );
}

// Only build when run directly; `require`d by the tests, which want the
// predicates above without regenerating every page.
if (require.main === module) main();

module.exports = {
  isPubliclyLive, isScheduled, isListed, isSitemapEligible,
  dropLabel, metaDescription, deriveMaterial, descriptorFor, ukSize, relatedTo,
  skuFor, SKU_MAX, SHIPPING_ZONES_SEO, setHidden, isReserved,
  homepagePicks, rotationWeek, priceMarkup, isDiscounted, setSaleLink,
  isInFeed, feedItem, renderFeed, FEED_COUNTRIES,
};
