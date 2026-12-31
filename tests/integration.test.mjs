// Integration tests — the real pages, in a real browser, against a local
// server serving src/ exactly as Cloudflare does.
//
//   node --test tests/integration.test.mjs
//
// Playwright isn't a project dependency (there's no node_modules here), so it's
// resolved from the global install and the whole file skips cleanly if it isn't
// there, rather than failing the suite on a machine that can't run it.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { catalogue, loadProductsApi, SRC } from './helpers.mjs';
import { SHIPPING_ZONES, shippingTable } from '../worker/shipping.js';

const PORT = 8123;
const BASE = `http://localhost:${PORT}`;
const API = loadProductsApi();
const products = catalogue();
const listed = products.filter(p => API.isListed(p));
const sold = products.filter(p => p.available === false);

const TYPES = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg', '.JPG': 'image/jpeg', '.mp4': 'video/mp4',
  '.ico': 'image/x-icon', '.xml': 'application/xml', '.webmanifest': 'application/json',
  '.svg': 'image/svg+xml', '.txt': 'text/plain',
};

let server, browser;

async function resolvePlaywright() {
  for (const spec of ['playwright', '/opt/node22/lib/node_modules/playwright/index.mjs']) {
    try { return (await import(spec)).chromium; } catch { /* try the next */ }
  }
  return null;
}

// Resolved at module load, not in before(): node:test evaluates each test's
// options when the file is read, so a skip decided in before() would skip
// everything.
const chromium = await resolvePlaywright();

before(async () => {
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    // The Worker's endpoints don't exist in a static server. Product pages
    // beacon /api/view on load, so stub the API surface rather than let the
    // page log a 404 it would never see in production.
    if (p.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // The postage table is served for real, from the same module the Worker
      // uses, so the cart's quote is tested against the actual rates rather
      // than a fixture that can drift from them.
      // "detected" stands in for Cloudflare's country header.
      if (p === '/api/shipping') {
        return res.end(JSON.stringify({ ...shippingTable(), detected: 'IE' }));
      }
      return res.end('{}');
    }
    if (p === '/') p = '/index.html';
    const file = path.join(SRC, p);
    if (!file.startsWith(SRC) || !existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise(r => server.listen(PORT, r));
  if (chromium) browser = await chromium.launch();
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(r => server.close(r));
});

/** A page with console errors and failed requests collected. */
async function visit(url, { viewport = { width: 1200, height: 900 }, routes } = {}) {
  const page = await browser.newPage({ viewport });
  const problems = [];
  const ours = url => { try { return new URL(url).host === `localhost:${PORT}`; } catch { return false; } };

  page.on('pageerror', e => problems.push(`js error: ${e.message}`));
  page.on('console', m => {
    // Fonts and analytics are third-party and blocked in the sandbox; their
    // failures say nothing about the site.
    if (m.type() === 'error' && ours(m.location()?.url || '')) problems.push(`console: ${m.text()}`);
  });
  page.on('requestfailed', r => {
    if (!ours(r.url())) return;
    // A cancelled video preload is normal: the player aborts the fetch when a
    // card scrolls out of view or the page closes.
    const why = r.failure()?.errorText || '';
    if (why.includes('ERR_ABORTED')) return;
    problems.push(`request failed (${why}): ${new URL(r.url()).pathname}`);
  });
  // The real missing-asset signal: something we serve answered 4xx/5xx.
  page.on('response', r => {
    if (r.status() >= 400 && ours(r.url())) problems.push(`${r.status()} for ${new URL(r.url()).pathname}`);
  });
  if (routes) for (const [pattern, body] of Object.entries(routes)) {
    await page.route(`**${pattern}`, route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
  }
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  page.problems = problems;
  return page;
}

const skip = () => (chromium ? false : 'Playwright is not installed — skipping browser tests');

const PAGES = [
  '/', '/pages/shop.html', '/pages/sale.html', '/pages/keepsake-collection.html', '/pages/archive.html',
  '/pages/cart.html', '/pages/about.html', '/pages/faq.html', '/pages/contact.html',
  '/pages/terms.html', '/pages/returns.html', '/pages/care.html', '/pages/success.html',
  '/pages/vintage-ring-guide.html', '/pages/ring-size-guide.html',
];

describe('every page loads cleanly', () => {
  for (const url of PAGES) {
    test(url, { skip: skip() }, async () => {
      const page = await visit(url);
      assert.deepEqual(page.problems, [], `${url} reported problems`);
      assert.ok(await page.title(), `${url} has no title`);
      await page.close();
    });
  }
});

describe('the Christmas quiz', () => {
  test('the results page marks saved answers, and shows a name as text', { skip: skip() }, async () => {
    const page = await visit('/christmas-quiz-results.html', { viewport: { width: 360, height: 700 } });
    const key = await page.evaluate(() => window.QUIZ_QUESTIONS.map(q => q.a));
    await page.route('**/api/quiz', route => {
      const ok = route.request().postDataJSON().password === 'secret';
      return route.fulfill({
        status: ok ? 200 : 401, contentType: 'application/json',
        body: JSON.stringify(ok ? { entries: [
          { id: 'one', name: '<img src=x>', picks: key.map((a, i) => (i ? (a + 1) % 4 : -1)), at: 1 },
          { id: 'two', name: 'Granny', picks: key, at: 2 },
        ] } : { error: 'Incorrect password' }),
      });
    });
    await page.fill('#password', 'wrong');
    await page.click('#login button');
    await page.waitForSelector('#message:has-text("Incorrect password")');
    await page.fill('#password', 'secret');
    await page.click('#login button');
    await page.waitForSelector('#entries details');
    assert.deepEqual(await page.$$eval('summary strong', els => els.map(e => e.textContent)), ['Granny', '<img src=x>']);
    assert.deepEqual(await page.$$eval('summary b', els => els.map(e => e.textContent)), ['20 / 20', '0 / 20']);
    await page.close();
  });

  test('stays off the shop: unlinked, unlisted and noindex', () => {
    const at = file => readFileSync(path.join(SRC, file), 'utf8');
    assert.match(at('christmas-quiz-results.html'), /<meta name="robots" content="noindex/);
    for (const file of ['sitemap.xml', 'llms.txt', 'index.html', ...PAGES.filter(p => p !== '/')]) {
      assert.ok(!at(file).includes('christmas-quiz'), `${file} mentions the quiz`);
    }
  });
});

describe('the shop', () => {
  test('shows every listed piece and nothing sold', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html');
    const hrefs = await page.$$eval('#product-list .product-card a', els =>
      els.map(a => a.getAttribute('href')));
    assert.equal(hrefs.length, listed.length,
      `grid shows ${hrefs.length}, catalogue lists ${listed.length}`);
    for (const p of sold) {
      assert.ok(!hrefs.some(h => h.endsWith(`${p.slug}.html`)), `${p.slug} is sold but in the shop`);
    }
    await page.close();
  });

  test('the count line agrees with the grid', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html');
    const text = await page.textContent('#product-count');
    const cards = await page.$$eval('#product-list .product-card', els => els.length);
    assert.ok(text.includes(String(cards)), `"${text}" does not mention ${cards}`);
    await page.close();
  });

  test('category filter narrows the grid', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html');
    const before = await page.$$eval('#product-list .product-card', e => e.length);
    await page.selectOption('#filter-category', 'rings');
    await page.waitForTimeout(300);
    const after = await page.$$eval('#product-list .product-card', e => e.length);
    const rings = listed.filter(p => (p.category || '').toLowerCase() === 'rings').length;
    assert.equal(after, rings, `filtered to ${after}, expected ${rings}`);
    assert.ok(after <= before);
    await page.close();
  });

  test('price sort actually sorts', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html');
    await page.selectOption('#filter-sort', 'price-asc');
    await page.waitForTimeout(300);
    const prices = await page.$$eval('#product-list .product-card-price', els =>
      // A reduced card reads "€1,050 10% off €945": sort on the price
      // charged, which is the last figure, not every digit run together.
      els.map(e => Number((e.querySelector('.price-now') || e).textContent.replace(/[^\d.]/g, ''))));
    const sorted = [...prices].sort((a, b) => a - b);
    assert.deepEqual(prices, sorted, 'low-to-high is not in order');
    await page.close();
  });
});

describe('the sale page', () => {
  const onSale = listed.filter(p => API.isDiscounted(p, null));

  test('lists every piece on special, and its filters narrow and sort it', { skip: skip() || (onSale.length ? false : 'nothing on special') }, async () => {
    const page = await visit('/pages/sale.html', { routes: { '/data/sale.json': { percent: 0 } } });
    const count = () => page.$$eval('#sale-list .product-card', e => e.length);
    assert.equal(await count(), onSale.length);
    const category = (onSale[0].category || '').toLowerCase();
    await page.selectOption('#filter-category', category);
    await page.waitForTimeout(200);
    assert.equal(await count(), onSale.filter(p => (p.category || '').toLowerCase() === category).length);
    await page.selectOption('#filter-sort', 'saving');
    await page.waitForTimeout(200);
    const offs = await page.$$eval('#sale-list .price-off', els => els.map(e => parseInt(e.textContent, 10)));
    assert.deepEqual(offs, [...offs].sort((a, b) => b - a), 'Biggest saving is not in order');
    await page.click('#clear-filters');
    await page.waitForTimeout(200);
    assert.equal(await count(), onSale.length);
    await page.close();
  });
});

describe('the archive', () => {
  test('shows sold pieces only', { skip: skip() }, async () => {
    const page = await visit('/pages/archive.html');
    const hrefs = await page.$$eval('#archive-list .product-card a', els =>
      els.map(a => a.getAttribute('href')));
    assert.equal(hrefs.length, sold.length);
    for (const p of listed) {
      assert.ok(!hrefs.some(h => h.endsWith(`${p.slug}.html`)), `${p.slug} is for sale but in the archive`);
    }
    await page.close();
  });
});

describe('product pages', () => {
  test('every generated page is reachable', { skip: skip() }, async () => {
    for (const p of products) {
      const res = await fetch(`${BASE}/pages/product/${p.slug}.html`);
      assert.equal(res.status, 200, `${p.slug} returned ${res.status}`);
    }
  });

  test('a live piece can be added to the cart', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await visit(`/pages/product/${piece.slug}.html`);
    assert.deepEqual(page.problems, []);
    await page.click('#add-to-cart-btn');
    await page.waitForTimeout(300);
    const cart = await page.evaluate(() => JSON.parse(localStorage.getItem('robyn_gold_cart') || '[]'));
    assert.equal(cart.length, 1);
    assert.equal(cart[0].id, piece.id);
    await page.close();
  });

  test('a sold piece cannot be bought', { skip: skip() }, async () => {
    const piece = sold[0];
    const page = await visit(`/pages/product/${piece.slug}.html`);
    assert.equal(await page.$('#add-to-cart-btn'), null, 'sold piece still has a buy button');
    assert.ok((await page.textContent('body')).includes('SOLD'));
    await page.close();
  });

  test('drop a hint checks the form, then posts the piece and both names', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p) && p.reserved !== true);
    const page = await visit(`/pages/product/${piece.slug}.html`);
    let posted = null;
    await page.route('**/api/hint', route => {
      posted = JSON.parse(route.request().postData());
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.click('#product-hint summary');
    await page.click('#hint-submit');
    assert.match(await page.textContent('#hint-status'), /both first names/);
    assert.equal(posted, null, 'an empty form was sent');

    await page.fill('#hint-from', 'Aoife');
    await page.fill('#hint-to', 'Seán');
    await page.fill('#hint-email', 'not-an-email');
    await page.click('#hint-submit');
    assert.match(await page.textContent('#hint-status'), /valid email/);

    await page.fill('#hint-email', 'sean@example.ie');
    await page.fill('#hint-message', 'Size L, hint hint!');
    assert.equal(await page.textContent('#hint-count-n'), '18');
    assert.equal(await page.getAttribute('#hint-message', 'maxlength'), '200');
    await page.click('#hint-submit');
    await page.waitForFunction(() => /Hint dropped/.test(document.getElementById('hint-status').textContent));
    assert.deepEqual(
      { slug: posted.slug, fromName: posted.fromName, toName: posted.toName, toEmail: posted.toEmail, message: posted.message },
      { slug: piece.slug, fromName: 'Aoife', toName: 'Seán', toEmail: 'sean@example.ie', message: 'Size L, hint hint!' });
    assert.equal(await page.inputValue('#hint-email'), '', 'the form was not cleared after sending');
    assert.equal(await page.textContent('#hint-count-n'), '0', 'the counter was not reset with the form');
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  test('ask about this piece checks the form, then posts the question', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p) && p.reserved !== true);
    const page = await visit(`/pages/product/${piece.slug}.html`);
    let posted = null;
    let reply = { status: 503, body: '{"error":"Please email us instead."}' };
    await page.route('**/api/ask', route => {
      posted = JSON.parse(route.request().postData());
      route.fulfill({ contentType: 'application/json', ...reply });
    });
    await page.click('#product-ask summary');
    await page.fill('#ask-name', 'Aoife');
    await page.fill('#ask-email', 'not-an-email');
    await page.click('#ask-submit');
    assert.match(await page.textContent('#ask-status'), /valid email/);
    await page.fill('#ask-email', 'aoife@example.ie');
    await page.click('#ask-submit');
    assert.match(await page.textContent('#ask-status'), /type your question/);
    assert.equal(posted, null, 'an unfinished form was sent');

    await page.fill('#ask-question', 'Could this be sized to an N?');
    await page.click('#ask-submit');
    await page.waitForFunction(() => /email us instead/.test(document.getElementById('ask-status').textContent));
    assert.equal(await page.inputValue('#ask-question'), 'Could this be sized to an N?', 'a failed send lost the question');

    reply = { status: 200, body: '{"ok":true}' };
    await page.click('#ask-submit');
    await page.waitForFunction(() => /Thank you/.test(document.getElementById('ask-status').textContent));
    assert.equal(posted.slug, piece.slug);
    assert.equal(posted.question, 'Could this be sized to an N?');
    assert.equal(await page.inputValue('#ask-question'), '', 'the form was not cleared after sending');
    await page.close();
  });

  test('a sold piece offers no hint and no question form', { skip: skip() }, async () => {
    const page = await visit(`/pages/product/${sold[0].slug}.html`);
    assert.equal(await page.$('#product-hint'), null);
    assert.equal(await page.$('#product-ask'), null);
    await page.close();
  });

  test('structured data matches the visible price', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await visit(`/pages/product/${piece.slug}.html`);
    const ld = await page.evaluate(() => {
      const el = [...document.querySelectorAll('script[type="application/ld+json"]')]
        .find(e => e.textContent.includes('"Product"'));
      return JSON.parse(el.textContent);
    });
    assert.equal(Number(ld.offers.price), piece.price);
    assert.equal(ld.offers.availability, 'https://schema.org/InStock');
    await page.close();
  });
});

describe('the cart', () => {
  test('adds, totals and removes', { skip: skip() }, async () => {
    const [a, b] = listed.filter(p => !API.isScheduled(p)).slice(0, 2);
    const page = await visit('/pages/cart.html');
    await page.evaluate(items => localStorage.setItem('robyn_gold_cart', JSON.stringify(items)),
      [a, b].map(p => ({ id: p.id, name: p.name, price: p.price, currency: 'EUR', image: p.images[0], quantity: 1 })));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);

    assert.equal(await page.$$eval('.cart-item', e => e.length), 2);
    const total = Number((await page.textContent('#cart-subtotal')).replace(/[^\d]/g, ''));
    assert.equal(total, a.price + b.price, 'subtotal does not match the two pieces');

    await page.click('.cart-item-remove');
    await page.waitForTimeout(400);
    assert.equal(await page.$$eval('.cart-item', e => e.length), 1);
    await page.close();
  });
});

// The whole point of quoting postage in the bag is that Stripe's payment page
// can't: it shows whatever rates it is handed without matching them to the
// address typed in. So these check the shopper sees the right number *here*,
// and that the number follows the country they pick.
describe('postage in the cart', () => {
  const bag = (p) => [{ id: p.id, name: p.name, price: p.price, currency: 'EUR', image: p.images[0], quantity: 1 }];

  /** The cart with one piece in it and the postage rows settled. */
  async function cartWith(piece) {
    const page = await visit('/pages/cart.html');
    await page.evaluate(items => localStorage.setItem('robyn_gold_cart', JSON.stringify(items)), bag(piece));
    // The last country chosen is remembered, so clear it for a clean default.
    await page.evaluate(() => localStorage.removeItem('rg_ship_country'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    return page;
  }

  const money = el => page => page.textContent(el).then(t => t.trim());

  test('opens on the visitor’s own country, at the Irish rate', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await cartWith(piece);

    assert.equal(await page.evaluate(() => document.getElementById('cart-shipping').hidden), false,
      'the postage rows never appeared');
    assert.equal(await page.inputValue('#ship-country'), 'IE',
      'the picker did not open on the detected country');

    const postage = SHIPPING_ZONES.ireland.amount / 100;
    assert.ok((await money('#cart-postage')(page)).includes(String(postage)),
      `expected €${postage} postage within Ireland`);
    const total = Number((await money('#cart-total')(page)).replace(/[^\d]/g, ''));
    assert.equal(total, piece.price + postage, 'the total does not include Irish postage');

    assert.match(await money('#cart-postage-estimate')(page), /business days/);
    assert.equal(await page.problems.length, 0, page.problems.join('\n'));
    await page.close();
  });

  test('picking Australia adds the rest-of-world rate to the total', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await cartWith(piece);

    await page.selectOption('#ship-country', 'AU');
    await page.waitForTimeout(250);

    const postage = SHIPPING_ZONES.world.amount / 100;
    assert.ok((await money('#cart-postage')(page)).includes(String(postage)),
      `expected €${postage} postage to Australia`);
    const total = Number((await money('#cart-total')(page)).replace(/[^\d]/g, ''));
    assert.equal(total, piece.price + postage, 'the total does not include postage to Australia');
    await page.close();
  });

  test('the UK gets the European rate', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await cartWith(piece);

    await page.selectOption('#ship-country', 'GB');
    await page.waitForTimeout(250);
    const postage = SHIPPING_ZONES.europe.amount / 100;
    assert.ok((await money('#cart-postage')(page)).includes(String(postage)),
      `expected €${postage} postage to the UK`);
    await page.close();
  });

  test('the chosen country is remembered and sent to checkout', { skip: skip() }, async () => {
    const piece = listed.find(p => !API.isScheduled(p));
    const page = await cartWith(piece);

    await page.selectOption('#ship-country', 'US');
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => localStorage.getItem('rg_ship_country')), 'US');
    assert.equal(await page.evaluate(() => window.getShippingCountry()), 'US');

    // What the browser would actually post to the Worker.
    let sent = null;
    await page.route('**/api/create-checkout-session', route => {
      sent = JSON.parse(route.request().postData() || '{}');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: BASE + '/pages/cart.html' }) });
    });
    await page.click('#checkout-button');
    await page.waitForTimeout(500);
    assert.equal(sent && sent.shippingCountry, 'US', 'checkout was not told the destination');
    await page.close();
  });

  test('countries are listed by name, and the catch-all is not offered', { skip: skip() }, async () => {
    const page = await cartWith(listed.find(p => !API.isScheduled(p)));
    const options = await page.$$eval('#ship-country option', els =>
      els.map(e => ({ code: e.value, name: e.textContent })));

    assert.ok(options.length > 150, `only ${options.length} countries offered`);
    assert.ok(!options.some(o => o.code === 'ZZ'), 'the ZZ catch-all is in the list');
    assert.equal(options.find(o => o.code === 'IE').name, 'Ireland');
    assert.equal(options.find(o => o.code === 'AU').name, 'Australia');
    // Sorted by name, which is the only order a shopper can scan.
    const names = options.map(o => o.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)), 'the list is not alphabetical');
    await page.close();
  });

  test('with no postage table, the bag falls back to a subtotal', { skip: skip() }, async () => {
    const page = await visit('/pages/cart.html', { routes: { '/api/shipping': {} } });
    await page.evaluate(items => localStorage.setItem('robyn_gold_cart', JSON.stringify(items)),
      bag(listed.find(p => !API.isScheduled(p))));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);

    assert.equal(await page.evaluate(() => document.getElementById('cart-shipping').hidden), true,
      'postage rows shown without any rates to show');
    assert.equal(await page.evaluate(() => document.getElementById('cart-total-row').hidden), true,
      'a total was claimed without postage');
    assert.equal(await page.evaluate(() => window.getShippingCountry()), null,
      'a country was reported without a table behind it');
    // Checkout must still work — the Worker falls back to the request's country.
    assert.equal(await page.evaluate(() => document.getElementById('checkout-button').disabled), false);
    await page.close();
  });
});

// The desktop shop was re-laid out so that everything starts on one left edge
// and the grid gets the full width, after the heading, the filter sidebar and
// the grid had each started at a different point. These pin the alignment
// itself, in pixels, so a later edit can't quietly undo it.
describe('the shop on a wide screen', () => {
  const measure = page => page.evaluate(() => {
    const R = s => document.querySelector(s).getBoundingClientRect();
    const cards = [...document.querySelectorAll('#product-list .product-card')].map(c => c.getBoundingClientRect());
    const links = [...document.querySelectorAll('.nav-left .nav-link')].map(l => l.getBoundingClientRect());
    return {
      h1: R('.page-title'), intro: R('.page-intro'), count: R('#product-count'),
      filters: R('.shop-filters'), grid: R('#product-list'), cards, links,
      cart: R('.nav-right'), header: R('.site-header'),
      clearShown: getComputedStyle(document.getElementById('clear-filters')).display !== 'none',
    };
  });
  const near = (a, b, px = 1) => Math.abs(a - b) <= px;

  for (const width of [1280, 1024]) {
    test(`at ${width}px the heading, count and grid share one left edge`, { skip: skip() }, async () => {
      const page = await visit('/pages/shop.html', { viewport: { width, height: 900 } });
      const m = await measure(page);
      assert.ok(near(m.h1.left, m.grid.left), `heading starts at ${m.h1.left}, grid at ${m.grid.left}`);
      assert.ok(near(m.count.left, m.grid.left), `count starts at ${m.count.left}, grid at ${m.grid.left}`);
      await page.close();
    });

    test(`at ${width}px the intro paragraph spans the second and third cards exactly`, { skip: skip() }, async () => {
      const page = await visit('/pages/shop.html', { viewport: { width, height: 900 } });
      const m = await measure(page);
      assert.ok(near(m.intro.left, m.cards[1].left), `paragraph starts at ${m.intro.left}, second card at ${m.cards[1].left}`);
      assert.ok(near(m.intro.right, m.grid.right), `paragraph ends at ${m.intro.right}, grid at ${m.grid.right}`);
      await page.close();
    });
  }

  test('the grid uses the full width in three columns', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { viewport: { width: 1280, height: 900 } });
    const m = await measure(page);
    const firstRow = m.cards.filter(c => near(c.top, m.cards[0].top));
    assert.equal(firstRow.length, 3, `${firstRow.length} cards in the first row`);
    assert.ok(near(firstRow[2].right, m.grid.right), 'the third card does not reach the edge of the grid');
    assert.ok(m.cards[0].width > 300, `cards are only ${Math.round(m.cards[0].width)}px wide`);
    await page.close();
  });

  test('the filters sit in a bar beside the count, above the grid', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { viewport: { width: 1280, height: 900 } });
    const m = await measure(page);
    assert.ok(m.filters.top < m.count.bottom && m.filters.bottom > m.count.top,
      'the filters are not on the same row as the piece count');
    assert.ok(m.filters.left > m.count.right, 'the filters are not to the right of the count');
    assert.ok(m.filters.bottom <= m.grid.top, 'the filters overlap the grid');
    await page.close();
  });

  test('Clear appears only once a filter is in play, and puts everything back', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { viewport: { width: 1280, height: 900 } });
    assert.equal((await measure(page)).clearShown, false, 'Clear is offered with nothing to clear');

    const category = await page.$eval('#filter-category option:nth-child(2)', o => o.value);
    await page.selectOption('#filter-category', category);
    await page.waitForTimeout(250);
    assert.equal((await measure(page)).clearShown, true, 'no way to clear an active filter');

    await page.click('#clear-filters');
    await page.waitForTimeout(250);
    assert.equal(await page.inputValue('#filter-category'), '');
    assert.equal((await measure(page)).clearShown, false, 'Clear stays after clearing');
    await page.close();
  });
});

// On a phone the homepage's floating "Explore the collection" used to show
// from the first moment, sitting over the hero copy right above the hero's own
// identical button. It now waits until the shopper has scrolled past that one.
describe('the floating shop button on the homepage', () => {
  const state = page => page.evaluate(() => {
    const f = document.querySelector('.mobile-shop-cta');
    const r = f.getBoundingClientRect();
    return { shown: getComputedStyle(f).display !== 'none', height: r.height };
  });
  const scrollPastHero = page => page.evaluate(() =>
    scrollTo(0, document.querySelector('.hero-actions').getBoundingClientRect().bottom + scrollY + 200));

  for (const width of [320, 390]) {
    test(`at ${width}px it stays out of the way of the hero`, { skip: skip() }, async () => {
      const page = await visit('/', { viewport: { width, height: 740 } });
      assert.equal((await state(page)).shown, false, 'shown on arrival, over the hero');

      // Where the hero's own button is on screen.
      await page.evaluate(() => document.querySelector('.hero-actions .btn-primary').scrollIntoView({ block: 'end' }));
      await page.waitForTimeout(150);
      assert.equal((await state(page)).shown, false, 'shown while the hero button is on screen');

      await scrollPastHero(page);
      await page.waitForTimeout(150);
      const past = await state(page);
      assert.equal(past.shown, true, 'not offered once the hero button is out of reach');
      assert.ok(past.height < 56, `its label wraps onto two lines (${Math.round(past.height)}px tall)`);

      // A jump straight back to the top, as tapping an iPhone's status bar does.
      await page.evaluate(() => scrollTo(0, 0));
      await page.waitForTimeout(150);
      assert.equal((await state(page)).shown, false, 'left showing after a jump back to the top');
      await page.close();
    });
  }
});

describe('the header', () => {
  // The cart moved from beside the logo onto the row of links. Checked across
  // the range where the desktop header applies, down to the narrowest window
  // before the phone menu takes over, so the links can never run into it.
  for (const width of [1440, 1280, 900, 768, 700, 646]) {
    test(`at ${width}px the links fit on one row and clear the cart`, { skip: skip() }, async () => {
      const page = await visit('/', { viewport: { width, height: 800 } });
      const m = await page.evaluate(() => ({
        // Only the links on show: the Sale link is hidden while nothing is reduced.
        links: [...document.querySelectorAll('.nav-left .nav-link')].filter(l => !l.hidden).map(l => l.getBoundingClientRect()),
        cart: document.querySelector('.nav-right').getBoundingClientRect(),
      }));
      const tops = new Set(m.links.map(l => Math.round(l.top)));
      assert.equal(tops.size, 1, `the links wrap onto ${tops.size} rows`);
      const last = m.links.reduce((a, b) => (b.right > a.right ? b : a));
      assert.ok(last.right < m.cart.left, `the last link runs into the cart (${Math.round(last.right)} vs ${Math.round(m.cart.left)})`);
      const linkMid = m.links[0].top + m.links[0].height / 2, cartMid = m.cart.top + m.cart.height / 2;
      assert.ok(Math.abs(linkMid - cartMid) < 8, 'the cart is not on the row of links');
      await page.close();
    });
  }

  test('on a phone the menu is still the hamburger, with no desktop styling leaking in', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { viewport: { width: 390, height: 844 } });
    const m = await page.evaluate(() => ({
      toggle: getComputedStyle(document.querySelector('.nav-toggle')).display,
      navBorder: getComputedStyle(document.querySelector('.nav-left')).borderTopWidth,
      refine: document.querySelector('.filters-title').getBoundingClientRect().width,
      filtersAboveGrid: document.querySelector('.shop-filters').getBoundingClientRect().bottom
        <= document.getElementById('product-list').getBoundingClientRect().top,
    }));
    assert.notEqual(m.toggle, 'none', 'the hamburger is gone on a phone');
    assert.equal(m.navBorder, '0px', 'the desktop hairline shows in the phone menu');
    assert.ok(m.refine > 2, 'the Refine heading is hidden on a phone');
    assert.ok(m.filtersAboveGrid, 'the filter box no longer sits above the grid on a phone');
    await page.close();
  });
});

describe('a scheduled drop', () => {
  // Injected rather than written to the catalogue, so the test never touches
  // real data.
  const withDrop = (previewDrop) => {
    const copy = JSON.parse(JSON.stringify(products));
    const target = copy.find(p => p.slug === listed.find(x => !API.isScheduled(x)).slug);
    target.dropAt = new Date(Date.now() + 3 * 86400e3).toISOString();
    target.previewDrop = previewDrop;
    return { copy, slug: target.slug };
  };

  test('is shown with a badge and cannot be bought', { skip: skip() }, async () => {
    const { copy, slug } = withDrop(true);
    const page = await visit('/pages/shop.html', { routes: { '/data/products.json': copy } });
    const card = await page.$(`#product-list .product-card a[href$="${slug}.html"]`);
    assert.ok(card, 'previewed drop is missing from the shop');
    const badge = await page.$eval(`#product-list .product-card:has(a[href$="${slug}.html"]) .drop-badge`,
      e => e.textContent.trim()).catch(() => null);
    assert.match(badge || '', /^Drops /, `expected a Drops badge, got ${badge}`);
    await page.close();
  });

  // A product page carries its piece inline rather than fetching the
  // catalogue, so the drop is written into the served page instead.
  const visitDropPage = async (previewDrop) => {
    const { copy, slug } = withDrop(previewDrop);
    const piece = copy.find(p => p.slug === slug);
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const problems = [];
    page.on('pageerror', e => problems.push(`js error: ${e.message}`));
    await page.route(`**/pages/product/${slug}.html`, async route => {
      const res = await route.fetch();
      const html = (await res.text()).replace(
        /(<script type="application\/json" id="product-data">)[\s\S]*?(<\/script>)/,
        (_, open, close) => open + JSON.stringify(piece).replace(/</g, '\\u003c') + close);
      route.fulfill({ response: res, body: html });
    });
    await page.goto(`${BASE}/pages/product/${slug}.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    page.problems = problems;
    return page;
  };

  test('its page offers a hint but no way to buy', { skip: skip() }, async () => {
    const page = await visitDropPage(true);
    assert.match(await page.textContent('body'), /Available /, 'no drop note on a previewed piece');
    assert.equal(await page.$('#add-to-cart-btn'), null, 'a previewed piece can be added to the cart');
    assert.ok(await page.$('#product-hint'), 'a previewed piece offers no hint');
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  test('a piece held back with previewDrop: false offers no hint', { skip: skip() }, async () => {
    const page = await visitDropPage(false);
    assert.equal(await page.$('#add-to-cart-btn'), null, 'a held-back piece can be added to the cart');
    assert.equal(await page.$('#product-hint'), null, 'a held-back piece still offers a hint');
    assert.equal(await page.$('#product-ask'), null, 'a held-back piece still takes questions');
    await page.close();
  });

  test('previewDrop: false keeps it out of the shop', { skip: skip() }, async () => {
    const { copy, slug } = withDrop(false);
    const page = await visit('/pages/shop.html', { routes: { '/data/products.json': copy } });
    assert.equal(await page.$(`#product-list .product-card a[href$="${slug}.html"]`), null,
      'a piece held back before its drop is visible');
    await page.close();
  });
});

describe('a reserved piece', () => {
  // Injected rather than written to the catalogue, so the test never depends
  // on a real piece happening to be on hold.
  const withReserved = () => {
    const copy = JSON.parse(JSON.stringify(products));
    const target = copy.find(p => p.slug === listed.find(x => !API.isScheduled(x)).slug);
    target.reserved = true;
    return { copy, slug: target.slug, name: target.name };
  };

  test('stays in the shop, wearing a Reserved tag', { skip: skip() }, async () => {
    const { copy, slug } = withReserved();
    const page = await visit('/pages/shop.html', { routes: { '/data/products.json': copy } });

    const card = await page.$(`#product-list .product-card a[href$="${slug}.html"]`);
    assert.ok(card, 'a reserved piece disappeared from the shop');

    const badge = await page.$eval(
      `#product-list .product-card:has(a[href$="${slug}.html"]) .reserved-badge`,
      e => e.textContent.trim()).catch(() => null);
    assert.equal(badge, 'Reserved', `expected a Reserved tag, got ${badge}`);
    assert.equal(await page.problems.length, 0, page.problems.join('\n'));
    await page.close();
  });

  test('is not in the Archive — that is for pieces actually sold', { skip: skip() }, async () => {
    const { copy, slug } = withReserved();
    const page = await visit('/pages/archive.html', { routes: { '/data/products.json': copy } });
    assert.equal(await page.$(`.product-card a[href$="${slug}.html"]`), null,
      'a piece on hold was filed with the sold ones');
    await page.close();
  });

  test('a Reserved tag replaces a drop date rather than joining it', { skip: skip() }, async () => {
    const copy = JSON.parse(JSON.stringify(products));
    const target = copy.find(p => p.slug === listed.find(x => !API.isScheduled(x)).slug);
    target.reserved = true;
    target.dropAt = new Date(Date.now() + 3 * 86400e3).toISOString();
    const page = await visit('/pages/shop.html', { routes: { '/data/products.json': copy } });

    const sel = `#product-list .product-card:has(a[href$="${target.slug}.html"])`;
    assert.ok(await page.$(`${sel} .reserved-badge`), 'no Reserved tag on a held piece');
    assert.equal(await page.$(`${sel} .drop-badge`), null,
      'a held piece still advertises a drop date it cannot honour');
    await page.close();
  });
});

describe('a running sale', () => {
  const sale = { percent: 20, label: 'Test sale', startsAt: '', endsAt: new Date(Date.now() + 86400e3).toISOString() };

  test('reduces displayed prices and announces itself', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { routes: { '/data/sale.json': sale } });
    assert.ok(await page.$('.sale-banner'), 'no sale banner');
    // A piece with no reduction of its own: on a reduced one the sale comes
    // off the original price instead (the two never stack), which the
    // per-piece reduction tests below cover.
    const first = listed.find(p => !API.isScheduled(p) && !(Number(p.wasPrice) > Number(p.price)));
    const shown = await page.$eval(`#product-list .product-card:has(a[href$="${first.slug}.html"]) .product-card-price`,
      e => e.textContent.replace(/\s+/g, ' ').trim());
    const expected = Math.round(first.price * 0.8);
    // Prices are grouped ("€1,196"), so compare without the separators.
    assert.ok(shown.replace(/,/g, '').includes(String(expected)), `"${shown}" does not show the reduced ${expected}`);
    assert.ok(await page.$('.price-was'), 'no struck-through original price');
    await page.close();
  });

  test('is absent when no sale is configured', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html', { routes: { '/data/sale.json': { percent: 0 } } });
    // Counted rather than compared with null: printing a browser handle in a
    // failure message uses up all the memory and hides which test failed.
    assert.equal(await page.locator('.sale-banner').count(), 0);
    // Only pieces with a reduction of their own show an old price.
    assert.equal(await page.locator('.price-was').count(),
      listed.filter(p => Number(p.wasPrice) > Number(p.price)).length);
    await page.close();
  });
});

describe('a reduction on one piece', () => {
  const copy = JSON.parse(JSON.stringify(products));
  const target = copy.find(p => p.slug === listed.find(l => !API.isScheduled(l) && !API.isReserved(l)).slug);
  target.wasPrice = 1000;
  target.price = 800;
  const routes = { '/data/products.json': copy, '/data/sale.json': { percent: 0 } };
  const tidy = s => s.replace(/\s+/g, ' ').replace(/,|\.00/g, '').trim();

  test('shows on that piece only, in the shop and in the bag', { skip: skip() }, async () => {
    const shop = await visit('/pages/shop.html', { routes });
    const shown = await shop.$eval(`#product-list .product-card:has(a[href$="${target.slug}.html"]) .product-card-price`, e => e.textContent);
    assert.equal(tidy(shown), '€1000 20% off €800');
    assert.equal(await shop.$$eval('.price-was', e => e.length), copy.filter(p => API.isListed(p) && p.wasPrice > p.price).length);
    await shop.close();

    const cart = await visit('/pages/cart.html', { routes });
    await cart.evaluate(items => localStorage.setItem('robyn_gold_cart', JSON.stringify(items)),
      [{ id: target.id, name: target.name, price: 1000, currency: 'EUR', image: target.images[0], quantity: 1 }]);
    await cart.reload({ waitUntil: 'domcontentloaded' });
    await cart.waitForTimeout(900);
    assert.equal(tidy(await cart.textContent('.cart-item-price')), '€1000 20% off €800');
    assert.equal(tidy(await cart.textContent('#cart-subtotal')), '€800');
    await cart.close();
  });
});

describe('the notice band', () => {
  const notice = { message: 'Shipping resumes soon.', startsAt: '', endsAt: new Date(Date.now() + 86400e3).toISOString() };

  test('shows its message, below a running sale', { skip: skip() }, async () => {
    const sale = { percent: 20, label: 'Test sale', startsAt: '', endsAt: new Date(Date.now() + 86400e3).toISOString() };
    const page = await visit('/pages/shop.html', { routes: { '/data/sale.json': sale, '/data/notice.json': notice } });
    await page.waitForSelector('.notice-banner');
    assert.equal(await page.$eval('.notice-banner', e => e.textContent), notice.message);
    const order = await page.$$eval('body > .sale-banner, body > .notice-banner', els => els.map(e => e.className));
    assert.deepEqual(order, ['sale-banner', 'notice-banner']);
    await page.close();
  });

  test('takes itself down after its end', { skip: skip() }, async () => {
    const ended = { ...notice, endsAt: new Date(Date.now() - 1000).toISOString() };
    const page = await visit('/pages/shop.html', { routes: { '/data/notice.json': ended } });
    assert.equal(await page.$('.notice-banner'), null);
    await page.close();
  });
});

describe('the keepsake collection', () => {
  test('shows the coming-soon card or the grid, never both', { skip: skip() }, async () => {
    const page = await visit('/pages/keepsake-collection.html');
    const card = await page.evaluate(() => !document.getElementById('keepsake-coming').hidden);
    const grid = await page.evaluate(() => !document.getElementById('keepsake-collection').hidden);
    assert.notEqual(card, grid, 'both states visible, or neither');
    const keepsakes = listed.filter(API.isKeepsake);
    assert.equal(grid, keepsakes.length > 0,
      `${keepsakes.length} keepsakes listed but grid shown = ${grid}`);
    await page.close();
  });

  test('lists the newest keepsake first, before and after the page script runs', { skip: skip() }, async () => {
    const added = p => p.createdAt ? Date.parse(p.createdAt) : -Infinity;
    const expected = listed.filter(API.isKeepsake)
      .sort((a, b) => added(b) - added(a))
      .map(p => `product/${p.slug}.html`);
    const hrefs = sel => [...new Set([...sel.matchAll(/href="(product\/[^"]+\.html)"/g)].map(m => m[1]))];
    // Pre-rendered markup, as a crawler without JavaScript sees it.
    const raw = await (await fetch(`${BASE}/pages/keepsake-collection.html`)).text();
    const region = raw.split('<!-- BUILD:keepsake-grid -->')[1].split('<!-- /BUILD:keepsake-grid -->')[0];
    assert.deepEqual(hrefs(region), expected, 'pre-rendered grid is not newest first');
    const page = await visit('/pages/keepsake-collection.html');
    await page.waitForFunction(() => document.querySelectorAll('#keepsake-list .product-card').length > 0);
    const live = await page.$$eval('#keepsake-list .product-card-link-wrap', els => els.map(a => a.getAttribute('href')));
    assert.deepEqual(live, expected, 'rendered grid is not newest first');
    await page.close();
  });
});

describe('navigation is consistent', () => {
  test('every page carries the same primary nav', { skip: skip() }, async () => {
    let reference = null;
    for (const url of PAGES) {
      const page = await visit(url);
      const links = await page.$$eval('#primary-nav .nav-link', els =>
        els.map(a => a.textContent.trim()));
      if (reference === null) reference = links;
      else assert.deepEqual(links, reference, `${url} has a different menu`);
      await page.close();
    }
  });

  test('no internal link 404s', { skip: skip() }, async () => {
    const page = await visit('/pages/shop.html');
    const hrefs = await page.$$eval('a[href]', els => els.map(a => a.href));
    await page.close();
    const internal = [...new Set(hrefs.filter(h => h.startsWith(BASE)))];
    for (const href of internal) {
      const res = await fetch(href.split('#')[0]);
      assert.equal(res.status, 200, `${href} returned ${res.status}`);
    }
  });
});

describe('phones', () => {
  for (const url of ['/', '/pages/shop.html', '/pages/keepsake-collection.html', '/pages/cart.html']) {
    test(`${url} does not scroll sideways at 390px`, { skip: skip() }, async () => {
      const page = await visit(url, { viewport: { width: 390, height: 844 } });
      const overflow = await page.evaluate(() =>
        document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `${url} overflows by ${overflow}px`);
      await page.close();
    });
  }
});

describe('the sitemap', () => {
  test('every URL it lists exists', { skip: skip() }, async () => {
    const xml = readFileSync(path.join(SRC, 'sitemap.xml'), 'utf8');
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    assert.ok(locs.length > 0, 'sitemap is empty');
    for (const loc of locs) {
      const res = await fetch(BASE + new URL(loc).pathname);
      assert.equal(res.status, 200, `${loc} is in the sitemap but returns ${res.status}`);
    }
  });

  test('it lists every listed piece and every sold one', { skip: skip() }, async () => {
    const xml = readFileSync(path.join(SRC, 'sitemap.xml'), 'utf8');
    for (const p of listed) {
      assert.ok(xml.includes(`/pages/product/${p.slug}.html`), `${p.slug} is missing from the sitemap`);
    }
    for (const p of sold) {
      assert.ok(xml.includes(`/pages/product/${p.slug}.html`), `${p.slug} is sold and missing from the sitemap`);
    }
  });
});

describe('the admin page', () => {
  // GitHub's API stands in as one file that remembers what was last saved.
  async function openBannerControls(notice, viewport) {
    const page = await visit('/pages/add-product.html', { viewport });
    const saves = [];
    let current = JSON.stringify(notice);
    await page.route('https://api.github.com/repos/robynandgold/website/contents/src/data/notice.json*', route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        current = Buffer.from(body.content, 'base64').toString('utf8');
        saves.push({ ...body, notice: JSON.parse(current) });
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ sha: 'abc123', content: Buffer.from(current).toString('base64') }),
      });
    });
    page.on('dialog', d => d.accept());
    await page.evaluate(() => {
      document.getElementById('auth-gate').style.display = 'none';
      githubToken = 'test-token';
      switchMode('discounts');
    });
    await page.waitForSelector('#notice-save-btn:enabled');
    return { page, saves };
  }

  test('the banner controls load, change and take down the notice', { skip: skip() }, async () => {
    const { page, saves } = await openBannerControls({
      message: 'Sparkle later ✨', startsAt: '', endsAt: '2099-07-04T11:00:00Z',
    });
    assert.equal(await page.inputValue('#f-notice-message'), 'Sparkle later ✨');
    // 11:00 UTC in July is noon in Ireland.
    assert.equal(await page.inputValue('#f-notice-ends'), '2099-07-04T12:00');

    await page.fill('#f-notice-message', 'Back <b>soon</b> 🎄');
    assert.equal(await page.textContent('#notice-preview'), 'Back <b>soon</b> 🎄');
    await page.click('#notice-save-btn');
    await page.waitForSelector('#notice-save-btn:enabled');
    assert.deepEqual(saves[0].notice,
      { message: 'Back <b>soon</b> 🎄', startsAt: '', endsAt: '2099-07-04T11:00:00.000Z' });
    assert.equal(saves[0].sha, 'abc123');
    assert.equal(saves[0].branch, 'main');
    assert.match(await page.textContent('#notice-status'), /Saved/);

    await page.click('#notice-end-btn');
    await page.waitForSelector('#notice-save-btn:enabled');
    assert.deepEqual(saves[1].notice, { message: '', startsAt: '', endsAt: '' });
    assert.match(await page.textContent('#notice-current'), /No banner/);
    await page.close();
  });

  test('the banner controls refuse an empty message or an impossible window', { skip: skip() }, async () => {
    const { page, saves } = await openBannerControls({ message: '', startsAt: '', endsAt: '' }, { width: 390, height: 844 });
    const attempt = async (message, starts, ends) => {
      await page.fill('#f-notice-message', message);
      await page.fill('#f-notice-starts', starts);
      await page.fill('#f-notice-ends', ends);
      await page.click('#notice-save-btn');
      return page.textContent('#notice-status');
    };
    assert.match(await attempt('  ', '', ''), /Write a message/);
    assert.match(await attempt('Hi', '', '2020-01-01T10:00'), /already passed/);
    assert.match(await attempt('Hi', '2099-02-01T10:00', '2099-01-01T10:00'), /end before it started/);
    assert.equal(saves.length, 0, 'a refused banner was saved anyway');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `the Discounts tab scrolls sideways by ${overflow}px on a phone`);
    await page.close();
  });

  // The catalogue on GitHub, as a file that can be changed by somebody else:
  // `beforeSave` runs ahead of each save, and a save made against an old sha is
  // refused with a 409, as GitHub does.
  async function openReductions(start, { accept = true, beforeSave, failWith } = {}) {
    const page = await visit('/pages/add-product.html');
    const file = { version: 1, products: structuredClone(start) };
    const saves = [], dialogs = [];
    await page.route('https://api.github.com/repos/robynandgold/website/contents/src/data/products.json*', route => {
      const reply = (status, body) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (route.request().method() !== 'PUT') {
        return reply(200, {
          sha: `v${file.version}`,
          content: Buffer.from(JSON.stringify(file.products)).toString('base64'),
        });
      }
      if (failWith) return reply(failWith, { message: 'GitHub is having a moment' });
      beforeSave?.(file, saves.length);
      const body = route.request().postDataJSON();
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      saves.push({ ...body, text, accepted: body.sha === `v${file.version}` });
      if (body.sha !== `v${file.version}`) return reply(409, { message: 'does not match' });
      file.version++;
      file.products = JSON.parse(text);
      return reply(200, {});
    });
    page.on('dialog', d => { dialogs.push(d.message()); return accept ? d.accept() : d.dismiss(); });
    await page.evaluate(() => {
      document.getElementById('auth-gate').style.display = 'none';
      githubToken = 'test-token';
      switchMode('discounts');
    });
    await page.waitForFunction(() =>
      document.querySelector('#reductions-current p').textContent || document.getElementById('reductions-status').textContent);
    const clear = async () => {
      await page.click('#reductions-clear-btn');
      await page.waitForSelector('#reductions-clear-btn:enabled', { state: 'attached' });
    };
    return { page, file, saves, dialogs, clear };
  }

  // The real catalogue with every reduction taken off, then a known set put on.
  function catalogueWithReductions() {
    const copy = structuredClone(products);
    for (const p of copy) delete p.wasPrice;
    const live = copy.filter(p => p.available !== false);
    const gone = copy.find(p => p.available === false);
    Object.assign(live[0], { price: 800, wasPrice: 1000, name: 'Fáinne óir ✨' });
    Object.assign(live[1], { price: 90, wasPrice: 120, reserved: true });
    Object.assign(gone, { price: 500, wasPrice: 700 });
    return { copy, reduced: [live[0], live[1]], full: live[2], gone };
  }

  test('"Remove all reductions" restores every reduced piece and nothing else', { skip: skip() }, async () => {
    const { copy, reduced } = catalogueWithReductions();
    const { page, saves, dialogs, clear } = await openReductions(copy);
    assert.match(await page.textContent('#reductions-current'), /2 pieces are reduced/);
    await clear();

    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /2 pieces will go back to their old price/);
    assert.equal(saves.length, 1, 'it should be one commit, however many pieces');
    assert.equal(saves[0].branch, 'main');
    const expected = copy.map(p => {
      if (!reduced.includes(p)) return p;   // the sold piece keeps what it sold for
      const { wasPrice, ...rest } = p;
      return { ...rest, price: wasPrice };
    });
    // Compared as text: field order and layout matter to the diff in git.
    assert.equal(saves[0].text, JSON.stringify(expected, null, 2));

    assert.match(await page.textContent('#reductions-status'), /2 pieces back to the old price/);
    assert.match(await page.textContent('#reductions-current'), /No pieces are reduced/);
    assert.equal(await page.isVisible('#reductions-clear-btn'), false);
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  test('saying no to the confirmation changes nothing', { skip: skip() }, async () => {
    const { page, saves, dialogs, clear } = await openReductions(catalogueWithReductions().copy, { accept: false });
    await clear();
    assert.equal(dialogs.length, 1);
    assert.equal(saves.length, 0, 'saved after the confirmation was refused');
    assert.ok(await page.isVisible('#reductions-clear-btn'));
    await page.close();
  });

  test('a sale landing mid-way is kept, not overwritten', { skip: skip() }, async () => {
    const { copy, reduced: [first, second], full } = catalogueWithReductions();
    const { page, file, saves, clear } = await openReductions(copy, {
      beforeSave: (f, n) => {
        if (n) return;
        f.version++;
        for (const id of [first.id, full.id]) f.products.find(p => p.id === id).available = false;
      },
    });
    await clear();
    assert.deepEqual(saves.map(s => s.accepted), [false, true]);
    const now = id => file.products.find(p => p.id === id);
    assert.equal(now(full.id).available, false, 'a piece that sold in the meantime came back');
    assert.deepEqual([now(first.id).available, now(first.id).price], [false, 800], 'the price it just sold at was changed');
    assert.deepEqual([now(second.id).price, now(second.id).wasPrice], [120, undefined]);
    assert.match(await page.textContent('#reductions-status'), /1 piece back/);
    await page.close();
  });

  test('with nothing reduced there is no button, and a failed save says so', { skip: skip() }, async () => {
    const none = structuredClone(products);
    for (const p of none) delete p.wasPrice;
    const quiet = await openReductions(none);
    assert.match(await quiet.page.textContent('#reductions-current'), /No pieces are reduced/);
    assert.equal(await quiet.page.isVisible('#reductions-clear-btn'), false);
    await quiet.page.close();

    const { page, clear } = await openReductions(catalogueWithReductions().copy, { failWith: 500 });
    await clear();
    assert.match(await page.textContent('#reductions-status'), /having a moment/);
    assert.ok(await page.isVisible('#reductions-clear-btn'), 'no way to try again');
    assert.match(await page.textContent('#reductions-current'), /2 pieces are reduced/);
    await page.close();
  });

  test('is behind the password gate', { skip: skip() }, async () => {
    const page = await visit('/pages/add-product.html');
    const gated = await page.evaluate(() => {
      const gate = document.getElementById('auth-gate');
      return gate && getComputedStyle(gate).display !== 'none';
    });
    assert.ok(gated, 'the admin page is not gated');
    await page.close();
  });

  test('the sold box is unticked by default and says what it does', { skip: skip() }, async () => {
    const page = await visit('/pages/add-product.html');
    const box = await page.evaluate(() => {
      const el = document.getElementById('f-sold');
      return { exists: !!el, checked: el?.checked, label: el?.parentElement.innerText.trim() };
    });
    assert.ok(box.exists, 'the sold checkbox is missing');
    assert.equal(box.checked, false, 'a new piece would be published as sold');
    assert.match(box.label, /sold/i);
    await page.close();
  });

  // The edit picker reads the catalogue from GitHub's API, so it's served
  // here from a copy, with one sold piece still wrongly flagged featured (as
  // an old hand edit could leave it) to prove Sold wins.
  async function openEditPicker() {
    const copy = JSON.parse(JSON.stringify(products));
    const stale = copy.find(p => p.available === false);
    stale.featured = true;
    const page = await visit('/pages/add-product.html');
    await page.route('https://api.github.com/repos/robynandgold/website/contents/src/data/products.json*', route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ content: Buffer.from(JSON.stringify(copy)).toString('base64') }),
      }));
    // The tabs sit behind the password overlay, so switch mode directly.
    await page.evaluate(() => { document.getElementById('auth-gate').style.display = 'none'; switchMode('edit'); });
    await page.waitForSelector('#product-pick-list .product-pick-item');
    return { page, copy, stale };
  }

  test('edit mode keeps the form hidden until a piece is picked', { skip: skip() }, async () => {
    const { page, copy } = await openEditPicker();
    const visible = () => page.evaluate(() => getComputedStyle(document.getElementById('form-card')).display !== 'none');
    assert.equal(await visible(), false, 'the empty edit form shows before anything is selected');
    await page.click('#product-pick-list .product-pick-item .product-pick-info');
    assert.equal(await visible(), true, 'picking a piece did not open the form');
    const name = await page.inputValue('#f-name');
    assert.ok(copy.some(p => p.name === name), 'the form did not load the picked piece');
    await page.close();
  });

  test('a reduction fills in both ways, is saved, and clears', { skip: skip() }, async () => {
    const { page } = await openEditPicker();
    await page.click('#product-pick-list .product-pick-item .product-pick-info');
    const saved = () => page.evaluate(() => ({ price: chargedPrice(), reduced: reducedPrice(), problem: reductionProblem() }));
    await page.fill('#f-price', '1000');
    await page.fill('#f-reduced-percent', '20');
    assert.equal(await page.inputValue('#f-reduced-price'), '800');
    assert.deepEqual(await saved(), { price: 800, reduced: 800, problem: '' });
    await page.fill('#f-reduced-price', '750');
    assert.equal(await page.inputValue('#f-reduced-percent'), '25');
    await page.fill('#f-reduced-price', '1200');
    assert.notEqual((await saved()).problem, '', 'a "reduction" above the price was accepted');
    await page.fill('#f-reduced-price', '');
    assert.deepEqual(await saved(), { price: 1000, reduced: null, problem: '' });

    // Reopening a reduced piece shows the original price as the Price.
    await page.evaluate(() => { markFormClean(); loadProductForEdit({ ...currentEditProduct, price: 800, wasPrice: 1000 }); });
    assert.equal(await page.inputValue('#f-price'), '1000');
    assert.equal(await page.inputValue('#f-reduced-price'), '800');
    assert.equal(await page.inputValue('#f-reduced-percent'), '20');
    await page.close();
  });

  test('the picker search narrows the list, sold pieces included', { skip: skip() }, async () => {
    const { page, copy } = await openEditPicker();
    const target = copy.find(p => p.available === false);
    await page.fill('#pick-search', target.name.toLowerCase());
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll('#product-pick-list .product-pick-item')]
        .filter(i => i.offsetParent !== null)
        .map(i => i.querySelector('.product-pick-name').textContent));
    assert.ok(shown.includes(target.name), 'a sold piece was not found by name');
    assert.ok(shown.length < copy.length, 'the search did not narrow the list');
    await page.fill('#pick-search', 'zzzz-no-such-piece');
    assert.ok(await page.isVisible('#pick-empty'), 'no "no match" message on an empty search');
    await page.close();
  });

  test('sold pieces are listed apart, folded away, newest sale first', { skip: skip() }, async () => {
    const { page, copy, stale } = await openEditPicker();
    const layout = await page.evaluate(() => {
      const group = document.getElementById('pick-sold-group');
      const names = el => [...el.querySelectorAll('.product-pick-name')].map(n => n.textContent);
      const outside = [...document.querySelectorAll('#product-pick-list > .product-pick-item .product-pick-name')]
        .map(n => n.textContent);
      return {
        open: group && group.open,
        summary: group && group.querySelector('summary').textContent,
        inside: group ? names(group) : [],
        outside,
        last: document.getElementById('product-pick-list').lastElementChild === group,
      };
    });
    const soldPieces = copy.filter(p => p.available === false);
    const live = copy.filter(p => p.available !== false);
    assert.equal(layout.open, false, 'the sold section should start folded');
    assert.equal(layout.summary, `Sold (${soldPieces.length})`);
    assert.ok(layout.last, 'the sold section is not at the bottom');
    assert.equal(layout.inside.length, soldPieces.length);
    assert.equal(layout.outside.length, live.length);
    assert.ok(layout.inside.includes(stale.name), 'a sold piece flagged featured escaped the sold section');
    // Newest sale first among the dated ones.
    const ms = p => (p.soldAt && !isNaN(Date.parse(p.soldAt))) ? Date.parse(p.soldAt) : 0;
    const expected = [...soldPieces].sort((a, b) => ms(b) - ms(a)).map(p => p.name);
    assert.deepEqual(layout.inside, expected);
    await page.close();
  });

  test('a recent sale opens that piece in the editor, and "Add cost" goes to its buying price', { skip: skip() }, async () => {
    const { page } = await openEditPicker();
    // Costs come from the Worker: give the newest sale one, leave the next without.
    const ms = p => (p.soldAt && !isNaN(Date.parse(p.soldAt))) ? Date.parse(p.soldAt) : 0;
    const [costed, uncosted] = products.filter(p => p.available === false).sort((a, b) => ms(b) - ms(a));
    await page.route('**/api/costs', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ costs: { [costed.slug]: 100 } }),
    }));
    await page.evaluate(() => { sessionStorage.setItem(PW_KEY, 'test'); switchMode('sales'); });
    await page.waitForSelector('#sales-body [data-edit]');

    const tags = await page.$$eval('#sales-body .sales-add-cost', els => els.map(e => e.dataset.edit));
    assert.ok(tags.includes(uncosted.slug), 'a sale with no buying price has no "Add cost"');
    assert.ok(!tags.includes(costed.slug), 'a sale with a buying price still asks for one');

    await page.click(`#sales-body .sales-edit-link[data-edit="${costed.slug}"]`);
    await page.waitForFunction(slug => document.getElementById('f-slug').value === slug, costed.slug);
    const opened = await page.evaluate(slug => ({
      heading: document.getElementById('page-heading').textContent,
      soldOpen: document.getElementById('pick-sold-group').open,
      selected: document.querySelector('.product-pick-item.selected')?.dataset.slug,
    }), costed.slug);
    assert.deepEqual(opened, { heading: 'Edit a piece', soldOpen: true, selected: costed.slug });

    await page.evaluate(() => switchMode('sales'));
    await page.waitForSelector(`#sales-body .sales-add-cost[data-edit="${uncosted.slug}"]`);
    await page.click(`#sales-body .sales-add-cost[data-edit="${uncosted.slug}"]`);
    await page.waitForFunction(slug => document.getElementById('f-slug').value === slug, uncosted.slug);
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'f-cost');
    await page.close();
  });

  test('"Sold, no cost yet" lists every uncosted sale and saves a price in place', { skip: skip() }, async () => {
    const { page } = await openEditPicker();
    const sold = products.filter(p => p.available === false);
    const costed = sold[0];
    const saved = [];
    await page.route('**/api/costs', async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.slug !== undefined) saved.push(body);
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(body.slug !== undefined ? { ok: true } : { costs: { [costed.slug]: 100 } }),
      });
    });
    await page.evaluate(() => { sessionStorage.setItem(PW_KEY, 'test'); switchMode('sales'); });
    await page.waitForSelector('#nocost-list');

    const listed = await page.$$eval('#nocost-list .nocost-row', els => els.map(e => e.dataset.nocost));
    assert.equal(listed.length, sold.length - 1, 'not every uncosted sale is listed');
    assert.ok(!listed.includes(costed.slug), 'a sale with a buying price is still listed');
    assert.equal(await page.textContent('#nocost-title'), `Sold, no cost yet (${sold.length - 1})`);

    const target = listed[0];
    await page.click('#nocost-title');
    await page.fill(`.nocost-form[data-slug="${target}"] input`, '250');
    await page.click(`.nocost-form[data-slug="${target}"] .nocost-save`);
    await page.waitForSelector(`[data-nocost="${target}"]`, { state: 'detached' });
    assert.deepEqual(saved, [{ password: 'test', slug: target, cost: 250 }]);
    assert.equal(await page.textContent('#nocost-title'), `Sold, no cost yet (${sold.length - 2})`);
    await page.close();
  });

  test('Most viewed sits on the Insights tab, and its rows open the editor', { skip: skip() }, async () => {
    const { page, copy } = await openEditPicker();
    const live = copy.find(p => p.available !== false);
    await page.route('**/api/insights', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ rows: [{ url: `/pages/product/${live.slug}.html`, views: 12 }], liveTracking: true }),
    }));
    assert.equal(await page.$('#tab-insights'), null, 'the separate Most viewed tab is still there');
    await page.evaluate(() => { sessionStorage.setItem(PW_KEY, 'test'); switchMode('insights'); });
    assert.equal(await page.textContent('#page-heading'), 'Insights');
    await page.waitForSelector(`#insights-list [data-edit="${live.slug}"]`);
    assert.ok(await page.isVisible('#insights-panel'), 'Most viewed is not shown on the Insights tab');
    await page.click(`#insights-list [data-edit="${live.slug}"]`);
    await page.waitForFunction(slug => document.getElementById('f-slug').value === slug, live.slug);
    await page.close();
  });

  test('Delete lives in the editor, not on every row of the list', { skip: skip() }, async () => {
    const { page } = await openEditPicker();
    assert.equal(await page.$$eval('#product-pick-list .btn-delete-product', els => els.length), 0);
    assert.equal(await page.isVisible('#delete-product-btn'), false, 'delete shows with nothing picked');
    await page.click('#product-pick-list .product-pick-item .product-pick-info');
    assert.ok(await page.isVisible('#delete-product-btn'), 'no delete button for the open piece');
    await page.close();
  });

  test('unsaved edits ask before leaving, and a clean form does not', { skip: skip() }, async () => {
    const { page } = await openEditPicker();
    await page.click('#product-pick-list .product-pick-item .product-pick-info');
    // Untouched: switching tab just goes.
    await page.evaluate(() => switchMode('discounts'));
    assert.equal(await page.textContent('#page-heading'), 'Discounts');
    await page.evaluate(() => switchMode('edit'));
    await page.waitForSelector('#product-pick-list .product-pick-item');
    await page.click('#product-pick-list .product-pick-item .product-pick-info');
    await page.fill('#f-price', '99999');
    let asked = 0;
    page.on('dialog', d => { asked++; d.dismiss(); });
    await page.evaluate(() => switchMode('discounts'));
    assert.equal(asked, 1, 'leaving with unsaved changes did not ask');
    assert.equal(await page.textContent('#page-heading'), 'Edit a piece', 'dismissing the warning still left the form');
    assert.equal(await page.inputValue('#f-price'), '99999');
    await page.close();
  });

  test('marking a piece sold switches Featured off and locks it', { skip: skip() }, async () => {
    const { page, stale } = await openEditPicker();
    // A live piece: Featured is usable until Sold is ticked.
    await page.evaluate(() =>
      document.querySelector('#product-pick-list > .product-pick-item .product-pick-info').click());
    await page.evaluate(() => {
      const f = document.getElementById('f-featured');
      if (!f.disabled) f.checked = true;
    });
    await page.click('#f-sold', { force: true });
    let state = await page.evaluate(() => ({
      checked: document.getElementById('f-featured').checked,
      disabled: document.getElementById('f-featured').disabled,
      note: document.getElementById('featured-note').textContent,
    }));
    assert.deepEqual([state.checked, state.disabled], [false, true]);
    assert.match(state.note, /Sold pieces come off the homepage/);

    await page.click('#f-sold', { force: true });
    assert.ok(!/Sold pieces/.test(await page.textContent('#featured-note')), 'the sold note outlived unticking Sold');

    // Opening a sold piece (even one wrongly flagged featured) shows it locked off.
    await page.evaluate(name => {
      document.getElementById('pick-sold-group').open = true;
      [...document.querySelectorAll('#pick-sold-group .product-pick-item')]
        .find(el => el.querySelector('.product-pick-name').textContent === name)
        .querySelector('.product-pick-info').click();
    }, stale.name);
    state = await page.evaluate(() => ({
      sold: document.getElementById('f-sold').checked,
      checked: document.getElementById('f-featured').checked,
      disabled: document.getElementById('f-featured').disabled,
    }));
    assert.deepEqual(state, { sold: true, checked: false, disabled: true });
    assert.deepEqual(page.problems.filter(p => !p.includes('api.github.com')), []);
    await page.close();
  });
});
