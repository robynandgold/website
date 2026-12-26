/**
 * BANNERS.JS — the band above the header
 * ======================================
 *
 * Up to two bands:
 *
 *  - the sale band, shown while a sale is running and read from the same
 *    `sale.json` the shop and the Worker price from, so there is no claim
 *    written down here to go stale;
 *  - the notice band, a plain message from `notice.json` (e.g. a holiday
 *    shipping pause) with its own start and end, so it takes itself down.
 *
 * It also keeps the menu's Sale link honest: the build ships it shown or
 * hidden from the per-piece reductions in the catalogue, and this corrects it
 * for a site-wide sale starting or ending between builds.
 *
 * This file is loaded by every page (and by the generated product pages via
 * the build template), so the markup lives here once rather than in each
 * page's own inline loader — unlike the per-page product loaders, a banner has
 * no page-specific behaviour to follow.
 */
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  /**
   * Whether a sale is running right now.
   *
   * Deliberately the same rule as `saleActive()` in products.js and
   * `saleActive()` in worker/pricing.js; `npm run test:unit` checks all three
   * agree. Kept here rather than imported so a content page needs nothing but
   * this file to show the band.
   */
  function saleRunning(sale, now) {
    if (!sale) return false;
    const at = now === undefined ? Date.now() : now;
    const percent = Number(sale.percent);
    if (!isFinite(percent) || percent <= 0 || percent >= 100) return false;
    if (sale.startsAt) {
      const from = Date.parse(sale.startsAt);
      if (!isNaN(from) && from > at) return false;
    }
    if (sale.endsAt) {
      const until = Date.parse(sale.endsAt);
      if (!isNaN(until) && until <= at) return false;
    }
    return true;
  }

  /**
   * Whether the notice band should show right now: a non-empty message, inside
   * its window. Same start/end rule as a sale (start inclusive, end exclusive).
   */
  function noticeRunning(notice, now) {
    if (!notice || !String(notice.message || '').trim()) return false;
    const at = now === undefined ? Date.now() : now;
    if (notice.startsAt) {
      const from = Date.parse(notice.startsAt);
      if (!isNaN(from) && from > at) return false;
    }
    if (notice.endsAt) {
      const until = Date.parse(notice.endsAt);
      if (!isNaN(until) && until <= at) return false;
    }
    return true;
  }

  /**
   * Whether a piece is listed and costs less right now than its full price.
   * The same rule as isDiscounted() in products.js (listed, and priceNow()
   * gives a `was`); `npm run test:unit` checks the two agree. Kept here so a
   * content page needs nothing but this file to show or hide the link.
   */
  function pieceDiscounted(p, sale, now) {
    if (!p || p.available === false) return false;
    const at = now === undefined ? Date.now() : now;
    if (p.dropAt) {
      const t = Date.parse(p.dropAt);
      if (!isNaN(t) && t > at && p.previewDrop === false) return false;
    }
    const price = Number(p.price) || 0;
    const was = Number(p.wasPrice);
    const full = isFinite(was) && was > price ? was : price;
    let current = price;
    if (saleRunning(sale, at)) current = Math.min(price, Math.round(full * (1 - Number(sale.percent) / 100)));
    return current < full;
  }

  function showSaleLink(products, sale) {
    const link = document.querySelector('.nav-link--sale');
    if (!link || !Array.isArray(products)) return;
    link.hidden = !products.some(p => pieceDiscounted(p, sale));
  }

  function band(className) {
    if (document.querySelector('.' + className)) return null;
    const banner = document.createElement('div');
    banner.className = className;
    return banner;
  }

  // A failed fetch is a silent no-banner: the band is an announcement, never
  // something a page depends on.
  const readJson = (url, init) =>
    fetch(url, init).then(r => (r.ok ? r.json() : null)).catch(() => null);

  function render() {
    Promise.all([
      readJson('/data/sale.json', { cache: 'no-store' }),
      readJson('/data/notice.json', { cache: 'no-store' }),
      document.querySelector('.nav-link--sale') ? readJson('/data/products.json') : null,
    ]).then(function ([sale, notice, products]) {
      showSaleLink(products, sale);
      // Inserted bottom-up at the top of <body>, so the sale band sits above
      // the notice whenever both are running.
      if (noticeRunning(notice)) {
        const el = band('notice-banner');
        if (el) {
          el.setAttribute('role', 'status');
          el.textContent = String(notice.message).trim();
          document.body.insertBefore(el, document.body.firstChild);
        }
      }
      if (saleRunning(sale)) {
        const el = band('sale-banner');
        if (el) {
          const label = String((sale && sale.label) || 'Sale').trim();
          el.innerHTML = `${label} — <strong>${Number(sale.percent)}% off</strong> everything`;
          document.body.insertBefore(el, document.body.firstChild);
        }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', render);
  } else {
    render();
  }

  /**
   * How this shopper first found the site, for the admin Insights tab.
   *
   * Lives here because this is the one script every page loads, so the
   * first page someone lands on, whichever it is, gets to record it.
   * Stored on the shopper's own device, never in a cookie: the referring
   * site's host name only (never the page or search terms), any utm_ tags on
   * the link, and the time. The first visit wins and is kept for 90 days; it
   * leaves the device only with a checkout (stripe-integration.js), where the
   * Worker copies it into the Stripe session.
   */
  const SOURCE_KEY = 'rg_source';
  const SOURCE_DAYS = 90;
  const OWN_HOSTS = /(^|\.)robynandgold\.com$|(^|\.)stripe\.com$|^localhost$|^127\.0\.0\.1$/;

  function readSource() {
    try {
      const v = JSON.parse(localStorage.getItem(SOURCE_KEY) || 'null');
      if (v && Number(v.at) && Date.now() - Number(v.at) < SOURCE_DAYS * 86400000) return v;
    } catch (e) { /* storage blocked or corrupt: treat as none */ }
    return null;
  }

  function rememberSource() {
    try {
      if (readSource()) return;
      let ref = '';
      try {
        const host = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : '';
        if (host && host !== location.hostname && !OWN_HOSTS.test(host)) ref = host;
      } catch (e) { /* unparseable referrer */ }
      const params = new URLSearchParams(location.search);
      const tag = name => (params.get(name) || '').trim().toLowerCase().slice(0, 60);
      localStorage.setItem(SOURCE_KEY, JSON.stringify({
        ref,
        utm_source: tag('utm_source'),
        utm_medium: tag('utm_medium'),
        utm_campaign: tag('utm_campaign'),
        at: Date.now(),
      }));
    } catch (e) { /* no storage: the sale shows as "Not recorded" */ }
  }

  rememberSource();
  window.RGSource = { get: readSource };

  // Exposed only so the test suite can check this file's sale rule against the
  // other two copies of it, and the notice window.
  window.BannersInternal = { saleRunning, noticeRunning, pieceDiscounted };
})();
