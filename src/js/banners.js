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
 *    The file may hold one notice or a list of them; the first in the list
 *    that is running wins, so a short-lived message (a last-call deadline)
 *    can sit ahead of a longer one and hand over to it at a set time with
 *    no deploy. A page left open across that time swaps over by itself.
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

  /** The notice to show right now from notice.json (one notice or a list), or null. */
  function currentNotice(file, now) {
    const list = Array.isArray(file) ? file : [file];
    return list.find(n => noticeRunning(n, now)) || null;
  }

  /** The next start or end in the file still to come, in ms from now, or null. */
  function nextNoticeChange(file, now) {
    const at = now === undefined ? Date.now() : now;
    const list = Array.isArray(file) ? file : [file];
    let next = null;
    for (const n of list) {
      for (const key of ['startsAt', 'endsAt']) {
        const t = n && n[key] ? Date.parse(n[key]) : NaN;
        if (!isNaN(t) && t > at && (next === null || t < next)) next = t;
      }
    }
    return next === null ? null : next - at;
  }

  function showNotice(file) {
    const notice = currentNotice(file);
    let el = document.querySelector('.notice-banner');
    if (!notice) {
      if (el) el.remove();
    } else {
      if (!el) {
        el = document.createElement('div');
        el.className = 'notice-banner';
        el.setAttribute('role', 'status');
        // Directly below the sale band when there is one, else at the top.
        const sale = document.querySelector('body > .sale-banner');
        document.body.insertBefore(el, sale ? sale.nextSibling : document.body.firstChild);
      }
      el.textContent = String(notice.message).trim();
    }
    // Swap over on time for a page left open, within the next day.
    const wait = nextNoticeChange(file);
    if (wait !== null && wait < 86400000) setTimeout(() => showNotice(file), wait + 1000);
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
    ]).then(function ([sale, notice]) {
      // Inserted bottom-up at the top of <body>, so the sale band sits above
      // the notice whenever both are running.
      if (notice) showNotice(notice);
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
  window.BannersInternal = { saleRunning, noticeRunning, currentNotice, nextNoticeChange };
})();
