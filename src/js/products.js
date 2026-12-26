/**
 * PRODUCTS.JS - Product Data Management
 * ========================================
 * 
 * This module handles loading and filtering product data from /src/data/products.json
 * All pages (home, shop, product detail) use this centralized data source.
 * 
 * HOW TO MANAGE PRODUCTS:
 * 
 * 1. ADD A NEW PRODUCT:
 *    - Open /src/data/products.json
 *    - Copy an existing product object and modify all fields
 *    - Add product images to /src/images/products/ folder
 *    - Update the "images" array with correct paths (e.g., "/images/products/your-ring-1.jpg")
 *    - Set "featured": true if you want it on the homepage
 * 
 * 2. UPDATE PRICE/DESCRIPTION:
 *    - Open /src/data/products.json
 *    - Find the product by "id" or "name"
 *    - Edit "price", "description", or any other field
 *    - Save the file - changes appear immediately
 * 
 * 3. CHANGE IMAGES:
 *    - Upload new images to /src/images/products/
 *    - Update the "images" array in products.json with new filenames
 *    - Keep 3-5 images per product for best presentation
 */

let cachedProducts = null;

/**
 * Load products from JSON file
 */
async function loadProducts() {
  if (cachedProducts) return cachedProducts;

  try {
    const isInPagesDir = window.location.pathname.includes('/pages/');
    const dataPath = isInPagesDir ? '../data/products.json' : 'data/products.json';

    const response = await fetch(dataPath);
    if (!response.ok) {
      throw new Error(`Failed to load products: ${response.status} ${response.statusText}`);
    }

    cachedProducts = await response.json();
    return cachedProducts;
  } catch (error) {
    console.error('Error loading products:', error);
    return [];
  }
}

/**
 * Whether a product can be bought right now.
 * A piece is buyable when it isn't sold and any scheduled drop (an ISO UTC
 * instant in `dropAt`) has already passed. A missing/empty dropAt means it's
 * live immediately.
 */
function isPubliclyLive(product) {
  if (product.available === false) return false;
  if (isReserved(product)) return false;
  if (product.dropAt) {
    const dropTime = Date.parse(product.dropAt);
    if (!isNaN(dropTime) && dropTime > Date.now()) return false;
  }
  return true;
}

/**
 * A piece being held for a buyer. It keeps its place in the shop with a
 * "Reserved" badge and no way to buy it, and moves to the Archive only when
 * it's actually marked sold — so a hold that falls through is undone by
 * unticking one box, with nothing to relist.
 *
 * Buying is refused server-side in worker/checkout.js, before the VIP gate,
 * so neither a crafted request nor an early-access link can take a piece
 * somebody else is already holding.
 */
function isReserved(product) {
  return !!product && product.reserved === true && product.available !== false;
}

/** A piece whose drop is still ahead of it. */
function isScheduled(product) {
  if (!product || !product.dropAt) return false;
  const t = Date.parse(product.dropAt);
  return !isNaN(t) && t > Date.now();
}

/**
 * Whether a piece appears in the shop, homepage and collection listings.
 *
 * Wider than isPubliclyLive: a scheduled piece is shown *before* its drop as a
 * teaser, carrying a "Drops <date>" badge and no way to buy it. Set
 * `previewDrop: false` on a piece to keep it hidden until the moment it drops
 * instead — the absence of the field means preview, since that's the norm.
 *
 * Buying is gated separately and server-side (worker/vip.js), so a piece being
 * visible here never makes it purchasable early.
 */
function isListed(product) {
  if (product.available === false) return false;
  if (isScheduled(product)) return product.previewDrop !== false;
  return true;
}

/** "25 Sept" in Irish time, for the badge on a scheduled piece's card. */
function dropLabel(product) {
  const t = Date.parse(product && product.dropAt);
  if (isNaN(t)) return '';
  return new Date(t).toLocaleDateString('en-GB', {
    timeZone: 'Europe/Dublin', day: 'numeric', month: 'short'
  });
}

/**
 * Badge markup for a card, or '' for a piece that's simply on sale now.
 *
 * Reserved wins over a pending drop: "Drops 1 Dec" on a piece already being
 * held would promise something the shopper can't have.
 */
function dropBadge(product) {
  if (isReserved(product)) return '<span class="reserved-badge">Reserved</span>';
  return isScheduled(product) ? `<span class="drop-badge">Drops ${dropLabel(product)}</span>` : '';
}

/**
 * SALE
 * ====
 * A site-wide percentage off, running until a set moment. Held in
 * src/data/sale.json (public — a sale is public information) and applied at
 * render time rather than written into prices, so the sale ends by itself the
 * second it's due, with nothing scheduled to run. The Worker applies the same
 * rules to the price it sends to Stripe, so the till agrees with the shelf.
 */
let cachedSale = null;

async function loadSale() {
  if (cachedSale) return cachedSale;
  try {
    const response = await fetch('/data/sale.json', { cache: 'no-store' });
    // No file at all is a legitimate "no sale", not a failure.
    cachedSale = response.ok ? await response.json() : {};
  } catch (error) {
    cachedSale = {};
  }
  return cachedSale;
}

/** Whether a sale is running right now. */
function saleActive(sale, now = Date.now()) {
  if (!sale) return false;
  const percent = Number(sale.percent);
  if (!isFinite(percent) || percent <= 0 || percent >= 100) return false;
  if (sale.startsAt) {
    const from = Date.parse(sale.startsAt);
    if (!isNaN(from) && from > now) return false;
  }
  if (sale.endsAt) {
    const until = Date.parse(sale.endsAt);
    if (!isNaN(until) && until <= now) return false;
  }
  return true;
}

/**
 * A piece's price before its own reduction. `price` is always what is charged;
 * a reduced piece also carries `wasPrice`, the old one shown struck through.
 * Mirrors fullPriceOf() in worker/pricing.js.
 */
function fullPriceOf(product) {
  const price = Number(product.price) || 0;
  const was = Number(product.wasPrice);
  return isFinite(was) && was > price ? was : price;
}

/**
 * What a piece costs right now, and what it was before. `was` is null when
 * nothing is off, which is what callers key their strike-through off.
 * A sale and a piece's own reduction never stack: the sale is taken off the
 * original price, and the shopper gets whichever of the two is lower.
 * Rounded to whole euro — the catalogue is priced in whole euro.
 */
function priceNow(product, sale, now = Date.now()) {
  const full = fullPriceOf(product);
  let price = Number(product.price) || 0;
  if (saleActive(sale, now)) {
    price = Math.min(price, Math.round(full * (1 - Number(sale.percent) / 100)));
  }
  // A discount that rounds to no change isn't worth striking through.
  return { price, was: price < full ? full : null };
}

/** Card/grid price markup: the old price struck through, "20% off", the new one. */
function priceMarkup(product, sale, now = Date.now()) {
  return reductionMarkup(priceNow(product, sale, now), product.currency || 'EUR');
}

/** The same, for a price already worked out by priceNow(). */
function reductionMarkup({ price, was }, currency = 'EUR') {
  if (was === null) return formatPrice(price, currency);
  const off = Math.round((1 - price / was) * 100);
  return `<span class="price-was">${formatPrice(was, currency)}</span> ` +
    (off > 0 ? `<span class="price-off">${off}% off</span> ` : '') +
    `<span class="price-now">${formatPrice(price, currency)}</span>`;
}

/**
 * Whether a piece belongs on the Sale page: listed, and costing less right now
 * than its full price, from its own reduction or a running site-wide sale.
 * The menu's Sale link shows while any piece is. Mirrored in banners.js (the
 * link on every page) and, less the clock-driven sale, in scripts/build.js.
 */
function isDiscounted(product, sale, now = Date.now()) {
  return !!product && isListed(product) && priceNow(product, sale, now).was !== null;
}

/**
 * Whether a piece belongs to the Keepsake collection — our finest pieces,
 * ticked one by one on the add-product page. Keepsakes are gathered on
 * pages/keepsake-collection.html and still sit in the shop with everything
 * else; until any piece is ticked, that page stands as a "coming soon" note.
 */
function isKeepsake(product) {
  return product.keepsake === true;
}

/**
 * Get all products
 */
async function getAllProducts() {
  const products = await loadProducts();
  return products.filter(isPubliclyLive);
}

// ── Homepage featured pieces ─────────────────────────────────
// The homepage has three slots. A piece with `featured: true` is *pinned*: it
// takes a slot ahead of everything else, for a launch or a gifting date. Any
// slot left over is filled by a weekly rotation through the pieces that can be
// bought now (not sold, reserved or awaiting a drop), so the homepage changes
// every Monday at midnight Irish time and stays the same on every load in
// between. Every piece gets its turn: each week takes the next few from a
// fixed shuffle of the stock, then wraps round. A sale mid-week replaces only
// the piece that sold.
//
// Mirrored in scripts/build.js, which pre-renders the same picks for crawlers
// and is rerun weekly by the convert-videos Action. Keep the two in step.
const HOMEPAGE_SLOTS = 3;

/** Weeks since the Monday of 5 Jan 1970, counted on the Irish calendar. */
function rotationWeek(now = Date.now()) {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(now));
  const [y, m, d] = ymd.split('-').map(Number);
  const day = Math.floor(Date.UTC(y, m - 1, d) / 864e5);
  return Math.floor((day - 4) / 7);
}

/** A stable shuffle key for a piece: FNV-1a over its id. */
function rotationKey(product) {
  const id = String(product.id || product.slug || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The pieces on the homepage this week: pinned first, then the rotation. */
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

/**
 * Get featured products for homepage
 */
async function getFeaturedProducts() {
  const products = await loadProducts();
  return homepagePicks(products);
}

/**
 * Get product by slug
 */
async function getProductBySlug(slug) {
  const products = await loadProducts();
  return products.find(product => product.slug === slug);
}

/**
 * Get product by ID
 */
async function getProductById(id) {
  const products = await loadProducts();
  return products.find(product => product.id === id);
}

/**
 * Format price for display
 */
function formatPrice(price, currency = 'EUR') {
  const formatter = new Intl.NumberFormat('en-IE', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  });
  return formatter.format(price);
}

/**
 * Play product-card videos only while they're in view, pausing them
 * otherwise. Saves mobile data/CPU vs. autoplaying everything at once.
 * Call after rendering cards into `container`. Falls back to plain
 * autoplay if IntersectionObserver isn't available.
 */
let _videoObserver = null;
let _videoWarmObserver = null;
function lazyPlayVideos(container) {
  const scope = container || document;
  const videos = scope.querySelectorAll('video');
  if (!videos.length) return;

  if (!('IntersectionObserver' in window)) {
    videos.forEach(v => { v.muted = true; const p = v.play(); if (p) p.catch(() => {}); });
    return;
  }

  // Start buffering while a video is still ~600px below the fold, so that by
  // the time it scrolls into view playback can begin on its first frame
  // instead of dropping the poster and flashing an empty element while the
  // first bytes download.
  if (!_videoWarmObserver) {
    _videoWarmObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const v = entry.target;
        if (v.readyState === 0 && v.paused) {
          v.preload = 'auto';
          try { v.load(); } catch (e) { /* ignore */ }
        }
        _videoWarmObserver.unobserve(v);
      });
    }, { rootMargin: '600px 0px' });
  }

  if (!_videoObserver) {
    _videoObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const v = entry.target;
        if (entry.isIntersecting) {
          v.muted = true;
          const p = v.play();
          if (p) p.catch(() => {});
        } else {
          v.pause();
        }
      });
    }, { threshold: 0.25 });
  }

  // Cards render the product photo as an overlay on top of the video
  // (.product-media > .media-poster). Fade it out only once the video is
  // actually presenting frames, so the photo-to-video handover is a soft
  // crossfade instead of the browser's hard poster swap.
  function fadePosterOnFirstFrame(v) {
    const wrap = v.closest('.product-media');
    const poster = wrap ? wrap.querySelector('.media-poster') : null;
    if (!poster || poster.classList.contains('is-hidden')) return;
    const hide = () => poster.classList.add('is-hidden');
    if (typeof v.requestVideoFrameCallback === 'function') {
      v.requestVideoFrameCallback(hide);
    } else {
      v.addEventListener('playing', hide, { once: true });
    }
  }

  videos.forEach(v => {
    v.muted = true;
    v.setAttribute('playsinline', '');
    fadePosterOnFirstFrame(v);
    _videoWarmObserver.observe(v);
    _videoObserver.observe(v);
  });
}

// The sale band above the header is rendered by js/banners.js, which every
// page loads.

// Export functions for use in other files
if (typeof window !== 'undefined') {
  window.lazyPlayVideos = lazyPlayVideos;
  window.ProductsAPI = {
    loadProducts,
    getAllProducts,
    getFeaturedProducts,
    getProductBySlug,
    getProductById,
    formatPrice,
    isPubliclyLive,
    isScheduled,
    isReserved,
    isListed,
    dropLabel,
    dropBadge,
    isKeepsake,
    isDiscounted,
    homepagePicks,
    rotationWeek,
    loadSale,
    saleActive,
    priceNow,
    priceMarkup,
    reductionMarkup,
    lazyPlayVideos
  };
}