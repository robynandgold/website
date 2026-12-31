// Security and page-hygiene tests.
//
// The early-purchase gate is the one piece of client-invisible enforcement on
// the site: everything else about a drop is a badge or a missing button, and
// those are only cosmetic. If purchaseAllowed() is wrong, a scheduled piece can
// be bought before its drop by anyone who crafts a request.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { purchaseAllowed, vipToken, tokensMatch, isScheduled } from '../worker/vip.js';
import { catalogue, SRC } from './helpers.mjs';

const SECRET = 'test-secret-not-the-real-one';
const future = () => new Date(Date.now() + 86400e3).toISOString();
const pastDate = () => new Date(Date.now() - 86400e3).toISOString();

describe('the early-purchase gate', () => {
  const env = { VIP_SECRET: SECRET };

  test('a live piece needs no token', async () => {
    assert.equal(await purchaseAllowed({ id: 'a' }, undefined, env), true);
  });

  test('a scheduled piece is refused without a token', async () => {
    assert.equal(await purchaseAllowed({ id: 'a', dropAt: future() }, undefined, env), false);
  });

  test('a scheduled piece is refused with an empty or junk token', async () => {
    for (const bad of ['', 'x', 'deadbeef', '0'.repeat(64), null]) {
      assert.equal(await purchaseAllowed({ id: 'a', dropAt: future() }, bad, env), false,
        `token ${JSON.stringify(bad)} was accepted`);
    }
  });

  test('a valid token unlocks its own piece', async () => {
    const token = await vipToken(SECRET, 'a');
    assert.equal(await purchaseAllowed({ id: 'a', dropAt: future() }, token, env), true);
  });

  test("a token for one piece does not unlock another", async () => {
    const token = await vipToken(SECRET, 'a');
    assert.equal(await purchaseAllowed({ id: 'b', dropAt: future() }, token, env), false);
  });

  test('a token signed with a different secret is refused', async () => {
    const token = await vipToken('some-other-secret', 'a');
    assert.equal(await purchaseAllowed({ id: 'a', dropAt: future() }, token, env), false);
  });

  test('with no VIP_SECRET set, early purchase is never allowed', async () => {
    const token = await vipToken(SECRET, 'a');
    assert.equal(await purchaseAllowed({ id: 'a', dropAt: future() }, token, {}), false);
  });

  test('once the drop has passed, the piece is open to everyone', async () => {
    assert.equal(await purchaseAllowed({ id: 'a', dropAt: pastDate() }, undefined, env), true);
  });

  test('isScheduled uses the server clock, not the request', () => {
    assert.equal(isScheduled({ dropAt: future() }), true);
    assert.equal(isScheduled({ dropAt: pastDate() }), false);
    assert.equal(isScheduled({ dropAt: 'nonsense' }), false);
    assert.equal(isScheduled({}), false);
  });

  test('token comparison rejects mismatched lengths without throwing', () => {
    assert.equal(tokensMatch('abc', 'abcd'), false);
    assert.equal(tokensMatch('', ''), true);
    assert.equal(tokensMatch(undefined, 'abc'), false);
  });
});

// Pages are hand-written and repetitive, so these catch the copy-paste
// mistakes that no amount of browser testing would flag as an error.
const pageFiles = () => {
  const pages = readdirSync(path.join(SRC, 'pages'))
    .filter(f => f.endsWith('.html') && f !== 'product-detail.html')
    .map(f => ({ name: `pages/${f}`, html: readFileSync(path.join(SRC, 'pages', f), 'utf8') }));
  return [{ name: 'index.html', html: readFileSync(path.join(SRC, 'index.html'), 'utf8') }, ...pages];
};

// Buying is refused on the server, not merely hidden in the page. The order
// of the two gates matters: an early-access link is permission to buy ahead
// of a drop, never permission to take a piece somebody else is holding, so
// the reserved check has to come first.
describe('the reserved gate at checkout', () => {
  const checkout = readFileSync(path.join(SRC, '..', 'worker', 'checkout.js'), 'utf8');

  test('checkout refuses a reserved piece', () => {
    assert.match(checkout, /product\.reserved === true/,
      'worker/checkout.js no longer refuses a reserved piece');
  });

  test('it is refused before the early-access gate, not after', () => {
    const reserved = checkout.indexOf('product.reserved === true');
    const vip = checkout.indexOf('await purchaseAllowed(');
    assert.ok(reserved !== -1 && vip !== -1, 'one of the two gates is missing');
    assert.ok(reserved < vip,
      'the VIP gate runs before the reserved check — a VIP link could take a held piece');
  });

  test('the refusal is the same path as a sold piece', () => {
    // Both push onto `unavailable`, so the shopper gets the 409 that clears
    // the item from their bag rather than a silent failure at Stripe.
    const block = checkout.slice(checkout.indexOf('product.reserved === true'));
    assert.match(block.slice(0, 200), /unavailable\.push/);
  });
});

describe('page hygiene', () => {
  for (const { name, html } of pageFiles()) {
    test(`${name} has one title and no duplicate element ids`, () => {
      const titles = html.match(/<title>/g) || [];
      assert.equal(titles.length, 1, `${name} has ${titles.length} <title> tags`);

      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
      assert.deepEqual([...new Set(dupes)], [], `${name} repeats element ids`);
    });
  }

  for (const { name, html } of pageFiles()) {
    // Every page is either meant for search — and then needs a canonical, or
    // duplicates compete with each other — or explicitly kept out of it. The
    // cart, the order confirmation and the admin page are the noindex ones.
    test(`${name} is either indexable with a canonical, or noindex`, () => {
      const noindex = /<meta name="robots"[^>]*noindex/.test(html);
      const canonical = /<link rel="canonical"/.test(html);
      assert.ok(noindex || canonical,
        `${name} has neither a canonical link nor a noindex directive`);
      if (!noindex) {
        assert.match(html, /<meta name="description"/, `${name} is indexable but has no description`);
      }
    });
  }

  test('the pages kept out of search are consistent about it', () => {
    const sitemap = readFileSync(path.join(SRC, 'sitemap.xml'), 'utf8');
    const robots = readFileSync(path.join(SRC, 'robots.txt'), 'utf8');
    for (const { name, html } of pageFiles()) {
      if (!/<meta name="robots"[^>]*noindex/.test(html)) continue;
      const file = name.replace('pages/', '');
      assert.ok(!sitemap.includes(file), `${name} is noindex but listed in the sitemap`);
      assert.ok(robots.includes(`Disallow: /pages/${file}`), `${name} is noindex but not disallowed in robots.txt`);
    }
  });

  // The Terms promise that a lab-grown stone is named as such in its listing,
  // and some live pieces are lab-grown. So no page may say the shop's diamonds
  // are natural across the board — in its copy or in the description Google
  // shows — without the qualifier the shop page carries.
  test('no page claims every diamond is natural', () => {
    const offenders = [];
    for (const { name, html } of pageFiles()) {
      const text = html.replace(/\s+/g, ' ');
      for (const m of text.matchAll(/natural diamonds/gi)) {
        const after = text.slice(m.index, m.index + 160);
        if (!/unless otherwise stated/i.test(after)) offenders.push(`${name}: "…${text.slice(Math.max(0, m.index - 50), m.index + 40)}…"`);
      }
    }
    assert.deepEqual(offenders, [], 'a page makes a blanket natural-diamonds claim');
  });

  test('the admin page is not indexable and not in the sitemap', () => {
    const sitemap = readFileSync(path.join(SRC, 'sitemap.xml'), 'utf8');
    assert.ok(!sitemap.includes('add-product'), 'the admin page is listed in the sitemap');
  });

  // One top-level heading per page, and no level skipped on the way down.
  // Both are cheap to get wrong on hand-written pages: the keepsake page
  // carried two <h1>s, one in each of its two swapped states.
  for (const { name, html } of pageFiles()) {
    test(`${name} has exactly one h1 and skips no heading level`, () => {
      const headings = [...html.matchAll(/<h([1-6])[\s>]/g)].map(m => Number(m[1]));
      const h1s = headings.filter(n => n === 1).length;
      assert.equal(h1s, 1, `${name} has ${h1s} <h1> elements`);

      const skips = [];
      for (let i = 1; i < headings.length; i++) {
        if (headings[i] - headings[i - 1] > 1) skips.push(`h${headings[i - 1]} to h${headings[i]}`);
      }
      assert.deepEqual([...new Set(skips)], [], `${name} skips a heading level`);
    });
  }

  // The footer is hand-copied into every page, so one edit that misses a page
  // leaves it quietly short of links. add-product.html is the shop's own tool
  // and deliberately carries a shorter one.
  test('every page carries the same footer links', () => {
    const linksOf = (html) => {
      const block = html.match(/<div class="footer-links">([\s\S]*?)<\/div>/);
      return block ? [...block[1].matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(m => m[1].trim()) : null;
    };
    const pages = pageFiles().filter(p => p.name !== 'pages/add-product.html');
    const reference = linksOf(readFileSync(path.join(SRC, 'index.html'), 'utf8'));
    assert.ok(reference && reference.length >= 8, 'the homepage footer looks wrong');

    for (const { name, html } of pages) {
      const links = linksOf(html);
      assert.ok(links, `${name} has no footer-links block`);
      const missing = reference.filter(l => !links.includes(l));
      assert.deepEqual(missing, [], `${name} is missing footer links`);
    }
  });

  test('the build regions the build script owns are all present', () => {
    const regions = {
      'pages/shop.html': ['shop-grid', 'shop-jsonld'],
      'pages/archive.html': ['archive-grid'],
      'index.html': ['featured-grid'],
      'pages/keepsake-collection.html': ['keepsake-grid', 'keepsake-count', 'keepsake-coming-heading',
        'keepsake-head', 'keepsake-og', 'keepsake-twitter'],
      'pages/sale.html': ['sale-grid', 'sale-count'],
    };
    for (const [file, names] of Object.entries(regions)) {
      const html = readFileSync(path.join(SRC, file), 'utf8');
      for (const region of names) {
        assert.ok(html.includes(`<!-- BUILD:${region} -->`), `${file} lost its ${region} marker`);
        assert.ok(html.includes(`<!-- /BUILD:${region} -->`), `${file} lost its ${region} end marker`);
      }
    }
  });
});

describe('generated product pages', () => {
  const products = catalogue();
  const dir = path.join(SRC, 'pages', 'product');

  test('there is exactly one page per piece and no strays', () => {
    const onDisk = readdirSync(dir).filter(f => f.endsWith('.html')).map(f => f.replace('.html', ''));
    const expected = products.map(p => p.slug);
    assert.deepEqual([...onDisk].sort(), [...expected].sort());
  });

  test('each page states its own price and name', () => {
    for (const p of products) {
      const html = readFileSync(path.join(dir, `${p.slug}.html`), 'utf8');
      assert.ok(html.includes(`"price":${p.price}`), `${p.slug}: JSON-LD price does not match ${p.price}`);
      assert.ok(html.includes(p.name.replace(/&/g, '&amp;')), `${p.slug}: name missing from the page`);
    }
  });

  test('sold pieces say SOLD, reserved ones say RESERVED, live ones offer a buy button', () => {
    for (const p of products) {
      const html = readFileSync(path.join(dir, `${p.slug}.html`), 'utf8');
      if (p.available === false) {
        assert.ok(html.includes('SOLD'), `${p.slug} is sold but its page does not say so`);
        assert.ok(!html.includes('id="add-to-cart-btn"'), `${p.slug} is sold but has a buy button`);
      } else if (p.reserved === true) {
        // The button is never written into the page for a held piece, rather
        // than written and hidden, so no stale script can bring it back.
        assert.ok(html.includes('RESERVED'), `${p.slug} is reserved but its page does not say so`);
        assert.ok(html.includes('schema.org/OutOfStock'),
          `${p.slug} is reserved but still published as in stock`);
      } else {
        assert.ok(html.includes('id="add-to-cart-btn"'), `${p.slug} has no buy button`);
      }
    }
  });

  test('structured data gives euro, used condition, metal and availability', () => {
    for (const p of products) {
      const html = readFileSync(path.join(dir, `${p.slug}.html`), 'utf8');
      const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
      assert.equal(ld.offers.priceCurrency, 'EUR', p.slug);
      assert.equal(ld.offers.itemCondition, 'https://schema.org/UsedCondition', p.slug);
      assert.ok(ld.material, `${p.slug}: no metal in the structured data`);
      const sold = p.available === false;
      assert.equal(ld.offers.availability === 'https://schema.org/SoldOut', sold, p.slug);
      assert.equal(/<title>[^<]*\(Sold\)/.test(html), sold, `${p.slug}: title disagrees about being sold`);
    }
  });

  // A product page carries TWO buy buttons: the one under the price and the
  // one in the bar that follows you up the page on a phone. The reserved
  // state was first shipped having silenced only the first, so this asks the
  // question the other way round — find every control that adds to the bag
  // and assert none of them survives on a piece that cannot be bought. A
  // third button added later is caught without anyone remembering to.
  const BUY_CONTROLS = ['add-to-cart-btn', 'psb-add-btn'];
  // Not a way to buy, but only offered while the piece is for sale: a hint
  // about a ring someone else has bought or is holding would be a dead end.
  const FOR_SALE_ONLY = [...BUY_CONTROLS, 'hint-submit'];

  test('a piece that cannot be bought has no way to buy it, anywhere on the page', () => {
    for (const p of products) {
      const unbuyable = p.available === false || p.reserved === true;
      if (!unbuyable) continue;
      const html = readFileSync(path.join(dir, `${p.slug}.html`), 'utf8');
      for (const id of FOR_SALE_ONLY) {
        assert.ok(!html.includes(`id="${id}"`),
          `${p.slug} cannot be bought but its page still carries #${id}`);
      }
    }
  });

  test('a live piece keeps both of them', () => {
    const live = products.find(p => p.available !== false && p.reserved !== true);
    assert.ok(live, 'no live piece to check against');
    const html = readFileSync(path.join(dir, `${live.slug}.html`), 'utf8');
    for (const id of FOR_SALE_ONLY) {
      assert.ok(html.includes(`id="${id}"`), `${live.slug} is live but is missing #${id}`);
    }
  });

  test('the list of buy controls is still complete', () => {
    // If the template grows another button that adds to the bag, it has to be
    // named above or the check silently stops covering it.
    const build = readFileSync(path.join(SRC, '..', 'scripts', 'build.js'), 'utf8');
    const ids = [...build.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
    const unknown = ids.filter(id => !FOR_SALE_ONLY.includes(id) && id !== 'ask-submit' && !id.startsWith('carousel-'));
    assert.deepEqual(unknown, [],
      `scripts/build.js renders button(s) the reserved/sold check does not know about: ${unknown.join(', ')}`);
  });
});
