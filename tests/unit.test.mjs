// Unit tests — pure logic and catalogue integrity. No browser, no network.
//
//   node --test tests/
//
// Three things are being protected here:
//   1. the rules that decide what's shown and what's buyable,
//   2. the pricing the Worker charges matching the pricing the shop displays,
//   3. the catalogue itself staying well-formed, since it's hand-edited and
//      written by three different places (admin page, webhook, by hand).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { saleActive, priceFor, isReduced } from '../worker/pricing.js';
import {
  SHIPPING_ZONES,
  ALLOWED_COUNTRIES,
  zoneForCountry,
  resolveShippingCountry,
  shippingOptionsForCountry,
  shippingTable,
} from '../worker/shipping.js';
import { cleanTouch, touchMetadata, touchFromMetadata, classifySource } from '../worker/sources.js';
import {
  catalogue, saleConfig, loadProductsApi, loadBuild, loadBanners, priceCases, read, SRC,
} from './helpers.mjs';

const API = loadProductsApi();
const BUILD = loadBuild();
const BANNERS = loadBanners();
const products = catalogue();

const HOUR = 3600e3;
const future = ms => new Date(Date.now() + ms).toISOString();
const past = ms => new Date(Date.now() - ms).toISOString();

describe('what is buyable (isPubliclyLive)', () => {
  test('an ordinary piece is buyable', () => {
    assert.equal(API.isPubliclyLive({ price: 100 }), true);
  });
  test('a sold piece is not', () => {
    assert.equal(API.isPubliclyLive({ available: false }), false);
  });
  test('a piece awaiting its drop is not', () => {
    assert.equal(API.isPubliclyLive({ dropAt: future(HOUR) }), false);
  });
  test('a piece whose drop has passed is', () => {
    assert.equal(API.isPubliclyLive({ dropAt: past(HOUR) }), true);
  });
  test('an unparseable dropAt does not block the sale', () => {
    assert.equal(API.isPubliclyLive({ dropAt: 'nonsense' }), true);
  });
});

describe('what is shown (isListed)', () => {
  test('a scheduled piece is shown by default', () => {
    assert.equal(API.isListed({ dropAt: future(HOUR) }), true);
  });
  test('previewDrop: false hides it until it drops', () => {
    assert.equal(API.isListed({ dropAt: future(HOUR), previewDrop: false }), false);
  });
  test('a sold piece is never shown, previewed or not', () => {
    assert.equal(API.isListed({ available: false, dropAt: future(HOUR) }), false);
    assert.equal(API.isListed({ available: false }), false);
  });
  test('shown does not mean buyable — the whole point of the split', () => {
    const piece = { dropAt: future(HOUR) };
    assert.equal(API.isListed(piece), true);
    assert.equal(API.isPubliclyLive(piece), false);
  });
});

describe('the build mirrors the browser', () => {
  // CLAUDE.md requires these to agree; a drift here means crawlers and
  // shoppers see different shops.
  const cases = [
    { label: 'ordinary', piece: { price: 10 } },
    { label: 'sold', piece: { available: false } },
    { label: 'scheduled, previewed', piece: { dropAt: future(HOUR) } },
    { label: 'scheduled, hidden', piece: { dropAt: future(HOUR), previewDrop: false } },
    { label: 'drop passed', piece: { dropAt: past(HOUR) } },
  ];
  for (const { label, piece } of cases) {
    test(`isListed agrees for a ${label} piece`, () => {
      assert.equal(BUILD.isListed(piece), API.isListed(piece));
    });
    test(`isScheduled agrees for a ${label} piece`, () => {
      assert.equal(BUILD.isScheduled(piece), API.isScheduled(piece));
    });
  }
  test('the sitemap holds what is listed plus the sold archive', () => {
    for (const { piece } of cases) {
      assert.equal(BUILD.isSitemapEligible(piece), piece.available === false || API.isListed(piece));
    }
  });
});

describe('homepage featured rotation (homepagePicks)', () => {
  const WEEK = 7 * 24 * HOUR;
  // Monday 30 Nov 2026, 00:30 Irish time (GMT in winter).
  const monday = Date.parse('2026-11-30T00:30:00Z');
  const stock = Array.from({ length: 10 }, (_, i) => ({ id: `piece-${i}`, slug: `piece-${i}`, price: 100 }));
  const ids = list => list.map(p => p.id);

  test('fills three slots from the stock when nothing is pinned', () => {
    assert.equal(API.homepagePicks(stock, monday).length, 3);
  });
  test('is the same all week and changes the next Monday', () => {
    const start = ids(API.homepagePicks(stock, monday));
    assert.deepEqual(ids(API.homepagePicks(stock, monday + 6 * 24 * HOUR)), start);
    assert.notDeepEqual(ids(API.homepagePicks(stock, monday + WEEK)), start);
  });
  test('turns over at midnight Irish time, including in summer time', () => {
    // Monday 6 Jul 2026 00:30 IST is still Sunday 23:30 UTC.
    const sundayUtc = Date.parse('2026-07-05T23:30:00Z');
    const lastWeek = ids(API.homepagePicks(stock, sundayUtc - 2 * HOUR));
    assert.notDeepEqual(ids(API.homepagePicks(stock, sundayUtc)), lastWeek);
    assert.equal(API.rotationWeek(sundayUtc), API.rotationWeek(sundayUtc + 3 * 24 * HOUR));
  });
  test('gives every piece its turn', () => {
    const seen = new Set();
    for (let w = 0; w < Math.ceil(stock.length / 3); w++) {
      ids(API.homepagePicks(stock, monday + w * WEEK)).forEach(id => seen.add(id));
    }
    assert.equal(seen.size, stock.length);
  });
  test('never rotates in a sold, reserved or not-yet-dropped piece', () => {
    const blocked = [
      { id: 'sold', available: false },
      { id: 'held', reserved: true },
      { id: 'later', dropAt: future(HOUR) },
    ];
    for (let w = 0; w < 20; w++) {
      const picks = ids(API.homepagePicks([...blocked, ...stock.slice(0, 4)], monday + w * WEEK));
      assert.ok(!picks.some(id => ['sold', 'held', 'later'].includes(id)), picks.join());
    }
  });
  test('a sale mid-week replaces only the piece that sold', () => {
    const wednesday = monday + 2 * 24 * HOUR;
    const before = API.homepagePicks(stock, wednesday);
    const after = API.homepagePicks(stock.map(p => p.id === before[0].id
      ? { ...p, available: false, soldAt: new Date(wednesday).toISOString() } : p), wednesday);
    assert.deepEqual(ids(after).slice(0, 2), ids(before).slice(1));
    assert.ok(!ids(after).includes(before[0].id));
    assert.equal(after.length, 3);
  });
  test('reserving a piece mid-week replaces only that piece', () => {
    const before = API.homepagePicks(stock, monday);
    const after = API.homepagePicks(stock.map(p => p.id === before[1].id ? { ...p, reserved: true } : p), monday);
    assert.deepEqual([ids(after)[0], ids(after)[1]], [before[0].id, before[2].id]);
  });
  test('stock added mid-week waits for Monday and moves nothing', () => {
    const wednesday = monday + 2 * 24 * HOUR;
    const before = ids(API.homepagePicks(stock, wednesday));
    const added = [...stock, ...['n1', 'n2', 'n3'].map(id => ({ id, createdAt: new Date(wednesday).toISOString() }))];
    assert.deepEqual(ids(API.homepagePicks(added, wednesday)), before);
  });
  test('pinned pieces come first and the rotation fills the rest', () => {
    const pinned = { id: 'launch', featured: true };
    const picks = API.homepagePicks([...stock, pinned], monday);
    assert.equal(picks[0].id, 'launch');
    assert.equal(picks.length, 3);
    assert.equal(new Set(ids(picks)).size, 3, 'a piece appeared twice');
  });
  test('three pins switch the rotation off', () => {
    const pins = ['a', 'b', 'c', 'd'].map(id => ({ id, featured: true }));
    assert.deepEqual(ids(API.homepagePicks([...stock, ...pins], monday)), ['a', 'b', 'c']);
  });
  test('a pinned drop can be teased, but a sold pin is dropped', () => {
    const picks = ids(API.homepagePicks([
      { id: 'teaser', featured: true, dropAt: future(HOUR) },
      { id: 'gone', featured: true, available: false },
      ...stock,
    ], monday));
    assert.equal(picks[0], 'teaser');
    assert.ok(!picks.includes('gone'));
  });
  test('the build pre-renders the same picks as the browser', () => {
    for (let w = 0; w < 12; w++) {
      const at = monday + w * WEEK;
      assert.deepEqual(ids(BUILD.homepagePicks(products, at)), ids(API.homepagePicks(products, at)));
      assert.equal(BUILD.rotationWeek(at), API.rotationWeek(at));
    }
  });
});

describe('sale pricing: the till agrees with the shelf', () => {
  for (const { label, sale, price, expect } of priceCases(Date.now())) {
    test(label, () => {
      const worker = priceFor({ price }, sale);
      const browser = API.priceNow({ price }, sale).price;
      assert.equal(worker, expect, `worker charged ${worker}, expected ${expect}`);
      assert.equal(browser, expect, `shop showed ${browser}, expected ${expect}`);
      assert.equal(worker, browser, 'worker and shop disagree');
    });
  }
  test('saleActive agrees between worker and browser', () => {
    for (const { sale } of priceCases(Date.now())) {
      assert.equal(saleActive(sale), API.saleActive(sale), JSON.stringify(sale));
    }
  });
  test('a struck-through price is shown only when the price actually drops', () => {
    const on = { percent: 20, endsAt: future(HOUR) };
    assert.equal(API.priceNow({ price: 825 }, on).was, 825);
    assert.equal(API.priceNow({ price: 825 }, {}).was, null);
    // 1% of 2 rounds to no change — nothing to strike through
    assert.equal(API.priceNow({ price: 2 }, { percent: 1, endsAt: future(HOUR) }).was, null);
  });
  test('a sale never raises a price', () => {
    for (const p of products) {
      for (const percent of [1, 5, 20, 50, 99]) {
        const reduced = priceFor(p, { percent, endsAt: future(HOUR) });
        assert.ok(reduced <= p.price, `${p.slug} at ${percent}% went up`);
        assert.ok(reduced >= 0, `${p.slug} at ${percent}% went negative`);
      }
    }
  });
});

describe('a reduction on one piece', () => {
  const sale = percent => ({ percent, endsAt: future(HOUR) });
  const piece = { price: 800, wasPrice: 1000, currency: 'EUR' };
  const cases = [
    ['on its own', piece, {}, 800, 1000],
    ['a smaller sale does not stack or raise it', piece, sale(10), 800, 1000],
    ['a bigger sale wins, off the original price', piece, sale(30), 700, 1000],
    ['the same percentage changes nothing', piece, sale(20), 800, 1000],
    ['a lower old price is ignored', { price: 800, wasPrice: 700 }, {}, 800, null],
    ['an equal old price is ignored', { price: 800, wasPrice: 800 }, {}, 800, null],
    ['nonsense is ignored', { price: 800, wasPrice: 'abc' }, {}, 800, null],
    ['null is ignored', { price: 800, wasPrice: null }, sale(20), 640, 800],
  ];
  for (const [label, p, s, price, was] of cases) {
    test(label, () => {
      assert.deepEqual({ ...API.priceNow(p, s) }, { price, was });
      assert.equal(priceFor(p, s), price, 'the till disagrees with the shelf');
    });
  }
  test('checkout can tell a reduced piece from a full-price one', () => {
    assert.equal(isReduced(piece), true);
    assert.equal(isReduced({ price: 800 }), false);
    assert.equal(isReduced({ price: 800, wasPrice: 700 }), false);
  });
  test('shows old price, percentage, new price, in the shop and the build alike', () => {
    const text = html => html.replace(/<[^>]+>/g, '').replace(/,|\.00/g, '');
    assert.equal(text(API.priceMarkup(piece, {})), '€1000 20% off €800');
    assert.equal(text(BUILD.priceMarkup(piece)), '€1000 20% off €800');
    assert.equal(text(BUILD.priceMarkup({ price: 800 })), '€800');
  });
  test('a sold piece shows only what it sold for', () => {
    assert.ok(!BUILD.priceMarkup({ ...piece, available: false }).includes('price-was'));
  });
});

describe('keepsakes', () => {
  test('only an explicit flag counts', () => {
    assert.equal(API.isKeepsake({ keepsake: true }), true);
    assert.equal(API.isKeepsake({ keepsake: 'true' }), false);
    assert.equal(API.isKeepsake({}), false);
  });
});

describe('the catalogue is well formed', () => {
  test('every piece has the fields the site relies on', () => {
    for (const p of products) {
      for (const field of ['id', 'name', 'slug', 'price', 'currency', 'category']) {
        assert.ok(p[field] !== undefined && p[field] !== '', `${p.slug || p.id}: missing ${field}`);
      }
    }
  });
  test('ids and slugs are unique', () => {
    for (const key of ['id', 'slug']) {
      const seen = new Set();
      for (const p of products) {
        assert.ok(!seen.has(p[key]), `duplicate ${key}: ${p[key]}`);
        seen.add(p[key]);
      }
    }
  });
  test('slugs are URL-safe and match their generated page', () => {
    for (const p of products) {
      assert.match(p.slug, /^[a-z0-9-]+$/, `${p.slug} is not URL-safe`);
      const page = path.join(SRC, 'pages', 'product', `${p.slug}.html`);
      assert.ok(existsSync(page), `${p.slug} has no generated page — run npm run build`);
    }
  });
  test('prices are positive whole numbers in euro', () => {
    for (const p of products) {
      assert.ok(Number.isFinite(p.price) && p.price > 0, `${p.slug}: bad price ${p.price}`);
      assert.equal(p.price, Math.round(p.price), `${p.slug}: fractional price`);
      assert.equal(p.currency, 'EUR', `${p.slug}: unexpected currency`);
      if (p.wasPrice !== undefined) {
        assert.ok(p.wasPrice > p.price, `${p.slug}: the old price ${p.wasPrice} is not above ${p.price}`);
      }
    }
  });
  test('every referenced image and video exists on disk', () => {
    for (const p of products) {
      for (const asset of [...(p.images || []), ...(p.videos || [])]) {
        assert.ok(existsSync(path.join(SRC, asset.replace(/^\//, ''))), `${p.slug}: missing ${asset}`);
      }
    }
  });
  test('dates parse', () => {
    for (const p of products) {
      for (const field of ['createdAt', 'soldAt', 'dropAt']) {
        if (p[field]) assert.ok(!isNaN(Date.parse(p[field])), `${p.slug}: bad ${field}`);
      }
    }
  });
  test('no piece is both sold and dropping later — the Asteria failure', () => {
    for (const p of products) {
      if (p.available === false && API.isScheduled(p)) {
        assert.fail(`${p.slug} is marked sold but has a future drop`);
      }
    }
  });
  test('nothing is marked sold the moment it was created', () => {
    // Pieces the owner has confirmed really were added on the day they sold
    // (a sale made off the site, then listed for the Archive).
    const confirmed = new Set(['9ct-yellow-gold-twist-hinge-bangle-s83kx']);
    for (const p of products) {
      if (!p.soldAt || !p.createdAt || confirmed.has(p.slug)) continue;
      const gap = Date.parse(p.soldAt) - Date.parse(p.createdAt);
      assert.ok(gap > 60e3 || gap < 0,
        `${p.slug} sold ${gap}ms after being created — likely published as sold by mistake`);
    }
  });
  test('the homepage cap of three featured pieces is respected', () => {
    const featured = products.filter(p => p.featured === true && API.isListed(p));
    assert.ok(featured.length <= 3, `${featured.length} featured pieces, cap is 3`);
  });
  test('sold pieces carry a sold date (bar the known pre-launch few)', () => {
    const undated = products.filter(p => p.available === false && !p.soldAt);
    assert.ok(undated.length <= 6,
      `${undated.length} sold pieces without a soldAt — expected at most the 6 pre-launch ones`);
  });
});

describe('the sale config on disk is sane', () => {
  const sale = saleConfig();
  test('it parses and has a percent field', () => {
    assert.equal(typeof sale, 'object');
    assert.ok('percent' in sale);
  });
  test('if a sale is running it has an end date', () => {
    if (saleActive(sale)) {
      assert.ok(sale.endsAt && !isNaN(Date.parse(sale.endsAt)),
        'a running sale with no end date would never stop by itself');
    }
  });
  test('a configured sale is within sane bounds', () => {
    if (Number(sale.percent) > 0) {
      assert.ok(sale.percent > 0 && sale.percent < 100, `percent ${sale.percent} out of range`);
    }
  });
});

describe('build helpers', () => {
  test('meta descriptions stay within a sensible length', () => {
    for (const p of products) {
      const d = BUILD.metaDescription(p);
      assert.ok(d.length <= 230, `${p.slug}: meta description ${d.length} chars`);
    }
  });
  test('material is derived from the name where possible', () => {
    assert.equal(BUILD.deriveMaterial('18ct Yellow Gold Diamond Ring'), '18ct Yellow Gold');
    assert.equal(BUILD.deriveMaterial('Platinum Solitaire'), 'Platinum');
    assert.equal(BUILD.deriveMaterial('Something Else'), undefined);
  });
  test('a bare given name is qualified with what the piece is; a descriptive name is not', () => {
    const named = {
      name: 'Hera', category: 'rings',
      description: 'Queen of gods.\n\nA 4.01ct pear-cut lab grown diamond set into a reworked vintage 9ct yellow gold ring.'
    };
    assert.equal(BUILD.descriptorFor(named), '9ct Yellow Gold Lab-grown Diamond Ring');
    assert.equal(BUILD.descriptorFor({
      name: 'Themis', category: 'rings',
      description: 'A 2ct lab grown emerald-cut diamond set in weighty 18ct yellow gold.'
    }), '18ct Yellow Gold Lab-grown Diamond Ring');
    assert.equal(BUILD.descriptorFor({
      name: 'Amphitrite', category: 'rings',
      description: 'A pale blue aquamarine between two pear shaped sapphires, in 18ct gold.'
    }), '18ct Gold Aquamarine and Sapphire Ring');
    assert.equal(BUILD.descriptorFor({ name: '18ct Yellow Gold Diamond Band', category: 'rings', description: 'x' }), '');
    assert.equal(BUILD.descriptorFor({ name: '9ct Bezel-set Sapphire and Diamond Band', category: 'rings', description: '9ct yellow gold' }), '');
  });
  test('a named piece\'s snippet opens with what it is, not its tagline', () => {
    const d = BUILD.metaDescription({
      name: 'Hera', category: 'rings',
      description: 'Queen of gods.\n\nA pear-cut lab grown diamond set into a reworked vintage 9ct yellow gold ring.'
    });
    assert.ok(d.startsWith('9ct Yellow Gold Lab-grown Diamond Ring. A pear-cut'), d);
    assert.ok(!d.includes('Queen of gods'), d);
  });
  test('a named piece described as lab-grown says so in its published title', () => {
    for (const p of products) {
      if (!BUILD.descriptorFor(p)) continue;
      if (!/\blab[- ]grown\b|\blab\s+diamond/i.test(p.description || '')) continue;
      const title = `${p.name} ${BUILD.descriptorFor(p)}`;
      assert.match(title, /lab/i, `${p.slug}: lab-grown in the copy but not in the title`);
    }
  });
  test('related pieces exclude the piece itself and anything unlisted', () => {
    const anchor = products.find(p => API.isListed(p));
    const related = BUILD.relatedTo(anchor, products);
    assert.ok(related.length <= 3);
    for (const r of related) {
      assert.notEqual(r.slug, anchor.slug);
      assert.ok(API.isListed(r), `${r.slug} is not listed but was suggested`);
    }
  });
  test('the drop label is Irish time, not UTC', () => {
    // 04 Oct 2026 16:00Z is 17:00 in Dublin (IST), and still the 4th
    assert.equal(BUILD.dropLabel({ dropAt: '2026-10-04T16:00:00.000Z' }), '4 Oct');
    // 31 Dec 23:30 UTC is still the 31st in Dublin (GMT in winter)
    assert.equal(BUILD.dropLabel({ dropAt: '2026-12-31T23:30:00.000Z' }), '31 Dec');
    // but 30 June 23:30 UTC is already 1 July in Dublin (IST, +1)
    assert.equal(BUILD.dropLabel({ dropAt: '2026-06-30T23:30:00.000Z' }), '1 Jul');
  });
});

// Postage. The amounts live in exactly one place (worker/shipping.js) and are
// read from there by the cart, the Stripe session and the webhook's
// underpayment check — but they're also written out as prose on the FAQ and
// Terms pages, which nothing can derive. These tests are what stops those two
// drifting apart.
describe('postage zones', () => {
  test('Ireland €10, Europe €15, the rest of the world €35', () => {
    assert.equal(SHIPPING_ZONES.ireland.amount, 1000);
    assert.equal(SHIPPING_ZONES.europe.amount, 1500);
    assert.equal(SHIPPING_ZONES.world.amount, 3500);
  });

  test('every zone has a name and a sane delivery estimate', () => {
    for (const [key, zone] of Object.entries(SHIPPING_ZONES)) {
      assert.ok(zone.name && zone.name.length > 3, `${key} has no display name`);
      assert.ok(Number.isInteger(zone.amount) && zone.amount >= 0, `${key} has a bad amount`);
      assert.ok(zone.minDays >= 1, `${key} promises delivery in under a day`);
      assert.ok(zone.maxDays >= zone.minDays, `${key} has an inverted estimate`);
    }
  });

  test('countries land in the right zone', () => {
    assert.equal(zoneForCountry('IE'), 'ireland');
    for (const code of ['GB', 'FR', 'DE', 'ES', 'PL', 'NO', 'CH', 'UA']) {
      assert.equal(zoneForCountry(code), 'europe', `${code} should be the European tier`);
    }
    for (const code of ['AU', 'US', 'CA', 'NZ', 'JP', 'ZA', 'BR', 'CN']) {
      assert.equal(zoneForCountry(code), 'world', `${code} should be the rest-of-world tier`);
    }
  });

  test('no country at all has no zone', () => {
    assert.equal(zoneForCountry(undefined), null);
    assert.equal(zoneForCountry(null), null);
    assert.equal(zoneForCountry(''), null);
  });

  test('nothing ships for nothing', () => {
    for (const code of ALLOWED_COUNTRIES) {
      assert.ok(SHIPPING_ZONES[zoneForCountry(code)].amount > 0, `${code} ships free`);
    }
  });

  test('the countries Stripe takes an address for all have a rate', () => {
    for (const code of ALLOWED_COUNTRIES) {
      assert.ok(zoneForCountry(code), `${code} is offered but has no zone`);
    }
    assert.ok(ALLOWED_COUNTRIES.includes('IE'));
    assert.ok(ALLOWED_COUNTRIES.includes('AU'));
    assert.equal(new Set(ALLOWED_COUNTRIES).size, ALLOWED_COUNTRIES.length, 'duplicate country codes');
  });
});

describe('which destination a checkout is quoted for', () => {
  test("the shopper's own choice wins over where they appear to be", () => {
    assert.equal(resolveShippingCountry('AU', 'IE'), 'AU');
    assert.equal(resolveShippingCountry('IE', 'US'), 'IE');
  });

  test('a lowercase or padded choice is still understood', () => {
    assert.equal(resolveShippingCountry('au', 'IE'), 'AU');
    assert.equal(resolveShippingCountry(' ie ', 'US'), 'IE');
  });

  test('with no choice, Cloudflare’s country is used', () => {
    assert.equal(resolveShippingCountry(undefined, 'GB'), 'GB');
    assert.equal(resolveShippingCountry(null, 'AU'), 'AU');
    assert.equal(resolveShippingCountry('', 'US'), 'US');
  });

  test('junk is ignored rather than quoted', () => {
    // T1/XX are Cloudflare's non-countries; the rest is what a tampered
    // request body might carry.
    for (const bad of ['T1', 'XX', 'IRELAND', 'I', '', '  ', 42, {}, [], null, undefined, true]) {
      assert.equal(resolveShippingCountry(bad, undefined), null,
        `${JSON.stringify(bad)} was accepted as a country`);
    }
  });

  test('junk falls through to a usable detected country', () => {
    assert.equal(resolveShippingCountry('ZZZ', 'IE'), 'IE');
    assert.equal(resolveShippingCountry({}, 'AU'), 'AU');
  });

  test('a known destination is offered exactly one rate', () => {
    for (const [country, cents] of [['IE', 1000], ['GB', 1500], ['AU', 3500]]) {
      const options = shippingOptionsForCountry(country);
      assert.equal(options.length, 1, `${country} was offered ${options.length} rates`);
      assert.equal(options[0].shipping_rate_data.fixed_amount.amount, cents);
      assert.equal(options[0].shipping_rate_data.fixed_amount.currency, 'eur');
      assert.equal(options[0].shipping_rate_data.type, 'fixed_amount');
    }
  });

  test('an unknown destination is offered every tier to choose from', () => {
    const options = shippingOptionsForCountry(null);
    const amounts = options.map(o => o.shipping_rate_data.fixed_amount.amount);
    assert.deepEqual(amounts, [1000, 1500, 3500]);
  });
});

describe('the postage table the browser is served', () => {
  const table = shippingTable();

  test('it carries every zone with its amount in cents', () => {
    assert.deepEqual(Object.keys(table.zones).sort(), ['europe', 'ireland', 'world']);
    assert.equal(table.zones.ireland.amount, SHIPPING_ZONES.ireland.amount);
    assert.equal(table.zones.world.maxDays, SHIPPING_ZONES.world.maxDays);
  });

  test('every offered country is paired with a zone that exists', () => {
    assert.equal(table.countries.length, ALLOWED_COUNTRIES.length);
    for (const [code, zone] of table.countries) {
      assert.ok(table.zones[zone], `${code} maps to the unknown zone ${zone}`);
    }
  });

  test('it leaks nothing but postage', () => {
    assert.deepEqual(Object.keys(table).sort(), ['countries', 'zones']);
  });
});

describe('the postage rates the pages promise', () => {
  const euros = cents => cents / 100;

  test('the FAQ quotes the real rates', () => {
    const faq = read('pages', 'faq.html');
    assert.match(faq, /id="postage"/, 'the FAQ has no postage section to link to');
    assert.ok(faq.includes(`Ireland</th><td>€${euros(SHIPPING_ZONES.ireland.amount)}</td>`),
      `the FAQ table does not quote €${euros(SHIPPING_ZONES.ireland.amount)} for Ireland`);
    assert.ok(faq.includes(`€${euros(SHIPPING_ZONES.europe.amount)}`),
      `the FAQ does not quote €${euros(SHIPPING_ZONES.europe.amount)} for Europe`);
    assert.ok(faq.includes(`€${euros(SHIPPING_ZONES.world.amount)}`),
      `the FAQ does not quote €${euros(SHIPPING_ZONES.world.amount)} for the rest of the world`);
  });

  test('the Terms quote the real rates', () => {
    const terms = read('pages', 'terms.html');
    assert.ok(terms.includes(`€${euros(SHIPPING_ZONES.ireland.amount)} within`),
      'the Terms do not quote the Irish rate');
    assert.ok(terms.includes(`€${euros(SHIPPING_ZONES.europe.amount)}`),
      'the Terms do not quote the European rate');
    assert.ok(terms.includes(`€${euros(SHIPPING_ZONES.world.amount)}`),
      'the Terms do not quote the rest-of-world rate');
  });

  test('the cart asks the Worker for the rates rather than naming them', () => {
    const cart = read('pages', 'cart.html');
    assert.match(cart, /\/api\/shipping/, 'the cart no longer loads the postage table');
    assert.match(cart, /id="ship-country"/, 'the cart has lost its country picker');
    assert.match(cart, /getShippingCountry/, 'the cart no longer tells checkout where to quote for');
  });

  test('checkout sends the chosen country', () => {
    assert.match(read('js', 'stripe-integration.js'), /shippingCountry/);
  });
});

describe('the band above the header', () => {
  test('banners.js agrees with the other two copies of the sale rule', () => {
    // Three implementations of "is a sale running": the shop's, the Worker's
    // and the banner's. priceCases() is the shared table the first two are
    // already checked against.
    const now = Date.UTC(2026, 8, 26, 12, 0, 0);
    for (const { label, sale, expect, price } of priceCases(now)) {
      const running = expect !== price;
      assert.equal(BANNERS.saleRunning(sale, now), running, `banners.js: ${label}`);
      assert.equal(saleActive(sale, now), running, `worker: ${label}`);
      assert.equal(API.saleActive(sale, now), running, `shop: ${label}`);
    }
  });

  test('the notice band shows only with a message, inside its window', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const cases = [
      ['no file', null, false],
      ['empty message', { message: '  ', startsAt: '', endsAt: '' }, false],
      ['open-ended', { message: 'Hi', startsAt: '', endsAt: '' }, true],
      ['not started', { message: 'Hi', startsAt: '2026-12-21T00:00:00Z', endsAt: '' }, false],
      ['started', { message: 'Hi', startsAt: '2026-12-20T00:00:00Z', endsAt: '' }, true],
      ['ended', { message: 'Hi', startsAt: '', endsAt: '2026-12-20T12:00:00Z' }, false],
      ['before its end', { message: 'Hi', startsAt: '', endsAt: '2027-01-04T00:00:00Z' }, true],
    ];
    for (const [label, notice, expect] of cases) {
      assert.equal(BANNERS.noticeRunning(notice, now), expect, label);
    }
  });

  test('notice.json is well formed', () => {
    const notice = JSON.parse(read('data', 'notice.json'));
    assert.equal(typeof notice.message, 'string');
    for (const key of ['startsAt', 'endsAt']) {
      assert.ok(!notice[key] || !isNaN(Date.parse(notice[key])), `notice.json ${key} is not a date`);
    }
  });

  test('the ring size guide agrees with the sizes on the listings', () => {
    const chart = new Map([...read('pages', 'ring-size-guide.html')
      .matchAll(/<th scope="row">([H-Z])<\/th><td>([\d.]+)<\/td>/g)].map(m => [m[1], Number(m[2])]));
    assert.equal(chart.size, 19);
    for (const p of catalogue()) {
      const m = String(p.size || '').match(/UK\s*([A-Z])(½?)\s*[·/]\s*US\s*([\d.]+)/);
      if (!m) continue;
      assert.equal(Number(m[3]), chart.get(m[1]) + (m[2] ? 0.25 : 0), `${p.slug}: ${p.size}`);
    }
  });

  test('every hand-written page loads it', () => {
    const pages = [
      'index.html', 'pages/about.html', 'pages/archive.html', 'pages/care.html',
      'pages/cart.html', 'pages/contact.html', 'pages/faq.html',
      'pages/keepsake-collection.html', 'pages/returns.html', 'pages/shop.html',
      'pages/success.html', 'pages/terms.html', 'pages/sale.html',
      'pages/vintage-ring-guide.html', 'pages/ring-size-guide.html',
    ];
    for (const page of pages) {
      assert.match(read(...page.split('/')), /js\/banners\.js/, `${page} does not load banners.js`);
    }
  });

  test("the Sale link's rule agrees with the Sale page's, with and without a sale", () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    const sales = [
      null,
      { percent: 0 },
      { percent: 10, startsAt: '', endsAt: '' },
      { percent: 25, startsAt: '2026-12-27T00:00:00Z', endsAt: '' },
    ];
    const extra = [
      { id: 'x1', price: 100, wasPrice: 120, available: true },
      { id: 'x2', price: 100, wasPrice: 120, available: false },
      { id: 'x3', price: 100, available: true },
      { id: 'x4', price: 100, wasPrice: 120, dropAt: '2027-01-01T00:00:00Z', previewDrop: false },
      { id: 'x5', price: 100, wasPrice: 120, dropAt: '2027-01-01T00:00:00Z' },
      { id: 'x6', price: 100, wasPrice: 120, reserved: true },
      { id: 'x7', price: 4, available: true },
    ];
    for (const sale of sales) {
      for (const p of [...products, ...extra]) {
        assert.equal(BANNERS.pieceDiscounted(p, sale, now), API.isDiscounted(p, sale, now),
          `${p.id} with sale ${JSON.stringify(sale)}`);
      }
    }
  });

  test("the build's Sale page is the shop's, less the site-wide sale", () => {
    for (const p of products) {
      assert.equal(BUILD.isDiscounted(p), API.isDiscounted(p, null), p.id);
    }
  });

  test('the Sale link ships shown exactly when something is reduced', () => {
    const any = products.some(p => BUILD.isDiscounted(p));
    const pages = ['index.html', 'pages/shop.html', 'pages/sale.html', 'pages/about.html', 'pages/cart.html'];
    for (const page of pages) {
      const link = read(...page.split('/')).match(/<a [^>]*nav-link--sale[^>]*>/);
      assert.ok(link, `${page} has no Sale link`);
      assert.equal(!/\shidden\b/.test(link[0]), any, `${page}: Sale link in the wrong state, run the build`);
    }
    const html = BUILD.setSaleLink('<a href="sale.html" class="nav-link nav-link--sale">Sale</a>', false);
    assert.equal(html, '<a href="sale.html" class="nav-link nav-link--sale" hidden>Sale</a>');
    assert.equal(BUILD.setSaleLink(html, true), '<a href="sale.html" class="nav-link nav-link--sale">Sale</a>');
  });

  test('the markup lives in one place only', () => {
    // The sale band used to be duplicated in products.js and product-page.js.
    for (const file of ['products.js', 'product-page.js']) {
      assert.ok(!/className = 'sale-banner'/.test(read('js', file)),
        `${file} has grown its own copy of the banner again`);
    }
  });

  test('nothing claims free postage any more', () => {
    for (const file of ['js/banners.js', 'css/styles.css']) {
      assert.ok(!read(...file.split('/')).includes('postage-banner'),
        `${file} still carries the free-postage band`);
    }
  });
});

// Google rejects a Product whose sku is over 50 characters — the whole item,
// not just the field — and our ids are full slugs, so the longest names went
// over. These guard the shortening: every piece must publish a sku Google will
// accept, and no two pieces may end up sharing one.
describe('the sku published to Google', () => {
  test('no piece exceeds the length Google allows', () => {
    for (const p of products) {
      const sku = BUILD.skuFor(p);
      assert.ok(sku.length <= BUILD.SKU_MAX,
        `${p.slug}: sku is ${sku.length} characters, over the ${BUILD.SKU_MAX} allowed`);
      assert.ok(sku.length > 0, `${p.slug}: empty sku`);
    }
  });

  test('every piece still has its own', () => {
    const skus = products.map(p => BUILD.skuFor(p));
    const dupes = skus.filter((s, i) => skus.indexOf(s) !== i);
    assert.deepEqual([...new Set(dupes)], [], 'two pieces publish the same sku');
  });

  test('an id that already fits is published unchanged', () => {
    for (const p of products) {
      if (String(p.id).length <= BUILD.SKU_MAX) {
        assert.equal(BUILD.skuFor(p), String(p.id), `${p.slug}: a short id was rewritten`);
      }
    }
  });

  test('shortening keeps the token that makes an id unique', () => {
    const long = { id: '18ct-yellow-gold-emerald-and-diamond-star-set-band-z1dmn' };
    const sku = BUILD.skuFor(long);
    assert.equal(sku.length, 50);
    assert.ok(sku.endsWith('-z1dmn'), `${sku} dropped its unique suffix`);
    assert.ok(long.id.startsWith(sku.slice(0, sku.lastIndexOf('-'))), 'the head is not a prefix of the id');
  });

  test('it is stable — the same id always gives the same sku', () => {
    const p = { id: '9ct-yellow-gold-sapphire-and-diamond-triple-row-cigar-band-16quj' };
    assert.equal(BUILD.skuFor(p), BUILD.skuFor({ ...p }));
  });

  test('an id with no suffix to keep is simply cut to length', () => {
    assert.equal(BUILD.skuFor({ id: 'x'.repeat(80) }).length, BUILD.SKU_MAX);
  });

  test('the generated pages carry the shortened sku, not the raw id', () => {
    for (const p of products) {
      const html = readFileSync(path.join(SRC, 'pages', 'product', `${p.slug}.html`), 'utf8');
      assert.ok(html.includes(`"sku":"${BUILD.skuFor(p)}"`),
        `${p.slug}: the page does not publish the sku the build produces`);
    }
  });
});

// The Offer's shipping block is written in scripts/build.js because that file
// is CommonJS and worker/shipping.js is an ES module kept free of imports.
// That makes it the one copy of the rates the build can't read directly, so
// this is what stops the two drifting — the same guard the FAQ prose has.
describe('the postage in the product structured data', () => {
  test('it quotes the same rates the shop charges', () => {
    const byZone = Object.fromEntries(BUILD.SHIPPING_ZONES_SEO.map(z => [z.zone, z]));
    assert.deepEqual(Object.keys(byZone).sort(), ['europe', 'ireland', 'world']);
    for (const [zone, real] of Object.entries(SHIPPING_ZONES)) {
      const seo = byZone[zone];
      assert.equal(seo.euros * 100, real.amount, `${zone}: structured data says €${seo.euros}`);
      assert.equal(seo.minDays, real.minDays, `${zone}: transit minimum disagrees`);
      assert.equal(seo.maxDays, real.maxDays, `${zone}: transit maximum disagrees`);
    }
  });

  test('every country it names falls in the zone it is listed under', () => {
    for (const z of BUILD.SHIPPING_ZONES_SEO) {
      assert.ok(z.countries.length, `${z.zone} names no countries`);
      for (const c of z.countries) {
        assert.equal(zoneForCountry(c), z.zone, `${c} is listed as ${z.zone}`);
        assert.ok(ALLOWED_COUNTRIES.includes(c), `${c} is quoted but Stripe won't ship there`);
      }
    }
  });

  test('no country is quoted twice', () => {
    const all = BUILD.SHIPPING_ZONES_SEO.flatMap(z => z.countries);
    assert.equal(new Set(all).size, all.length, 'a country appears under two zones');
  });

  test('the generated pages carry it', () => {
    const html = readFileSync(path.join(SRC, 'pages', 'product', `${products[0].slug}.html`), 'utf8');
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    const ship = ld.offers.shippingDetails;
    assert.ok(Array.isArray(ship) && ship.length === 3, 'expected one shipping entry per zone');
    for (const s of ship) {
      assert.ok(s.shippingRate && typeof s.shippingRate.value === 'number', 'a zone has no rate');
      assert.ok(Array.isArray(s.shippingDestination.addressCountry), 'a zone names no countries');
    }
    const rp = ld.offers.hasMerchantReturnPolicy;
    assert.equal(rp.returnPolicyCountry, 'IE');
    assert.equal(rp.applicableCountry, 'IE');
  });
});

// The keepsake page keeps both of its states in the document and swaps them in
// JS. That left crawlers which don't run JavaScript — the ones the other
// pre-rendered grids exist for — seeing "coming soon" while seven keepsakes
// were live, so the build now ships the page in the right state.
describe('the keepsake collection page', () => {
  const page = () => read('pages', 'keepsake-collection.html');
  const liveKeepsakes = () => products.filter(p => p.keepsake === true && API.isListed(p));

  const hiddenState = (html, id) => {
    const m = html.match(new RegExp(`<div id="${id}"([^>]*)>`));
    assert.ok(m, `no <div id="${id}">`);
    return /\shidden\b/.test(m[1]);
  };

  test('it shows the collection when keepsakes are live, the card when none are', () => {
    const html = page();
    const any = liveKeepsakes().length > 0;
    assert.equal(hiddenState(html, 'keepsake-collection'), !any,
      any ? 'keepsakes are live but the collection ships hidden' : 'no keepsakes but the collection ships visible');
    assert.equal(hiddenState(html, 'keepsake-coming'), any,
      any ? 'keepsakes are live but the coming-soon card ships visible' : 'no keepsakes but the card ships hidden');
  });

  test('a crawler that runs no JavaScript still gets a link to every live keepsake', () => {
    const html = page();
    for (const p of liveKeepsakes()) {
      assert.ok(html.includes(`href="product/${p.slug}.html"`),
        `${p.slug} is a live keepsake but is not pre-rendered on the page`);
    }
  });

  test('nothing that is not a live keepsake is pre-rendered there', () => {
    const slugs = new Set(liveKeepsakes().map(p => p.slug));
    const rendered = [...page().matchAll(/href="product\/([a-z0-9-]+)\.html"/g)].map(m => m[1]);
    for (const s of rendered) assert.ok(slugs.has(s), `${s} is listed but is not a live keepsake`);
    assert.equal(rendered.length, slugs.size, 'the pre-rendered grid and the catalogue disagree');
  });

  test('the count matches what is listed', () => {
    const n = liveKeepsakes().length;
    const shown = page().match(/BUILD:keepsake-count -->(.*?)<!--/s)[1].trim();
    assert.equal(shown, n ? `Showing ${n} ${n === 1 ? 'piece' : 'pieces'}` : '');
  });

  test('setHidden adds and removes the attribute without touching anything else', () => {
    const before = '<div id="x" class="a">body</div>';
    assert.equal(BUILD.setHidden(before, 'x', true), '<div id="x" class="a" hidden>body</div>');
    assert.equal(BUILD.setHidden('<div id="x" class="a" hidden>body</div>', 'x', false), before);
    // Idempotent: hiding something already hidden must not stack attributes.
    const twice = BUILD.setHidden(BUILD.setHidden(before, 'x', true), 'x', true);
    assert.equal(twice.match(/hidden/g).length, 1);
    assert.throws(() => BUILD.setHidden(before, 'nope', true), /nope/);
  });
});

describe('every piece has a photo', () => {
  test('no product ships with an empty image list', () => {
    for (const p of products) {
      assert.ok((p.images || []).length > 0,
        `${p.slug} has no image — its Product structured data would have none either`);
    }
  });
});

// A piece held for a buyer. It keeps its place in the shop with a "Reserved"
// tag and no way to buy it, and only reaches the Archive once it is actually
// marked sold — so a hold that falls through is undone by unticking one box.
//
// The rule lives in two places, as isListed/isScheduled do, so the matrix
// below is checked against both implementations at once. Getting these apart
// would either sell a piece twice or hide one that is still for sale.
describe('a reserved piece', () => {
  const future = () => new Date(Date.now() + 3 * 86400e3).toISOString();
  const past = () => new Date(Date.now() - 3 * 86400e3).toISOString();

  // name, product, listed?, buyable?, reserved?
  const cases = [
    ['a plain live piece',            {},                                              true,  true,  false],
    ['reserved',                      { reserved: true },                              true,  false, true],
    ['reserved: false is just live',  { reserved: false },                             true,  true,  false],
    ['sold',                          { available: false },                            false, false, false],
    ['sold and reserved',             { available: false, reserved: true },            false, false, false],
    ['reserved with a drop ahead',    { reserved: true, dropAt: future() },            true,  false, true],
    ['reserved, drop already passed', { reserved: true, dropAt: past() },              true,  false, true],
    ['scheduled but not reserved',    { dropAt: future() },                            true,  false, false],
    ['held back before its drop',     { dropAt: future(), previewDrop: false },        false, false, false],
  ];

  for (const [label, product, listed, buyable, reserved] of cases) {
    test(label, () => {
      assert.equal(API.isReserved(product), reserved, `shop: isReserved`);
      assert.equal(BUILD.isReserved(product), reserved, `build: isReserved`);
      assert.equal(API.isListed(product), listed, `shop: isListed`);
      assert.equal(BUILD.isListed(product), listed, `build: isListed`);
      assert.equal(API.isPubliclyLive(product), buyable, `shop: isPubliclyLive`);
    });
  }

  test('a hold keeps the piece out of the Archive', () => {
    // The Archive is built from `available === false` alone, so a reserved
    // piece must still read as available or it would vanish from the shop
    // and appear among the sold pieces before any money changed hands.
    assert.equal({ reserved: true }.available, undefined);
    assert.equal(API.isListed({ reserved: true }), true);
  });

  test('the badge says Reserved, and says it instead of a drop date', () => {
    assert.match(API.dropBadge({ reserved: true }), /reserved-badge">Reserved</);
    assert.match(API.dropBadge({ reserved: true, dropAt: future() }), /reserved-badge">Reserved</);
    assert.ok(!API.dropBadge({ reserved: true, dropAt: future() }).includes('drop-badge'),
      'a held piece still advertises a drop date it cannot honour');
    assert.match(API.dropBadge({ dropAt: future() }), /drop-badge">Drops /);
    assert.equal(API.dropBadge({}), '');
  });

  test('a sitemap entry survives a hold', () => {
    // The page stays up and the piece may yet come back, so it keeps its URL.
    assert.equal(BUILD.isSitemapEligible({ slug: 'x', reserved: true }), true);
    assert.equal(BUILD.isSitemapEligible({ slug: 'x', previewDrop: false, dropAt: new Date(Date.now() + 86400e3).toISOString() }), false);
  });

  test('nothing in the catalogue is both sold and reserved', () => {
    for (const p of products) {
      assert.ok(!(p.available === false && p.reserved === true),
        `${p.slug} is marked sold and reserved at once`);
    }
  });
});

describe('drop a hint (/api/hint)', async () => {
  const hint = await import('../worker/hint.js');
  const live = products.find(p => hint.hintable(p) && p.images && p.images.length);
  const good = { slug: live.slug, fromName: 'Aoife', toName: 'Seán', toEmail: 'Sean@Example.ie' };

  test('names are first names: letters, spaces, apostrophes and hyphens only', () => {
    for (const ok of ['Aoife', 'Seán', "O'Brien", 'Mary-Kate', 'Zoë', 'Anne Marie']) {
      assert.ok(hint.cleanName(ok), `${ok} was refused`);
    }
    for (const bad of ['', '   ', 'bit.ly/x', 'http://evil', 'me@x.com', 'Call 0871234567',
      '<b>Hi</b>', '-Dash', 'x'.repeat(hint.NAME_MAX + 1)]) {
      assert.equal(hint.cleanName(bad), null, `${JSON.stringify(bad)} was accepted`);
    }
    assert.equal(hint.cleanName('  Anne   Marie '), 'Anne Marie');
  });

  test('exactly one plain address is accepted', () => {
    assert.equal(hint.cleanEmail(' Sean@Example.IE '), 'sean@example.ie');
    for (const bad of ['', 'sean', 'sean@', 'a@b', 'a@b.com, c@d.com', 'a@b.com;c@d.com',
      'Sean <sean@x.ie>', 'a b@c.com']) {
      assert.equal(hint.cleanEmail(bad), null, `${JSON.stringify(bad)} was accepted`);
    }
  });

  test('a piece on sale or previewed ahead of its drop can be hinted at', () => {
    assert.equal(hint.hintable({ price: 1 }), true);
    assert.equal(hint.hintable({ available: false }), false);
    assert.equal(hint.hintable({ reserved: true }), false);
    assert.equal(hint.hintable({ dropAt: future(HOUR) }), true);
    assert.equal(hint.hintable({ dropAt: future(HOUR), previewDrop: true }), true);
    assert.equal(hint.hintable({ dropAt: future(HOUR), previewDrop: false }), false);
    assert.equal(hint.hintable({ dropAt: past(HOUR), previewDrop: false }), true);
    assert.equal(hint.hintable({ dropAt: future(HOUR), reserved: true }), false);
    assert.equal(hint.hintable({ dropAt: past(HOUR) }), true);
    assert.equal(hint.hintable(undefined), false);
    // Mirrors what the product pages offer it on.
    for (const p of products) {
      if (p.available === false || p.reserved === true) assert.equal(hint.hintable(p), false, p.slug);
    }
  });

  test('the email carries the piece, the link and both names, escaped', () => {
    const html = hint.hintEmailHtml({ fromName: 'Aoife', toName: "O'Brien", product: live, sale: null });
    assert.ok(html.includes(`/pages/product/${live.slug}.html?utm_source=hint`));
    assert.ok(html.includes('https://robynandgold.com' + live.images[0]));
    assert.ok(html.includes('A little hint from Aoife'));
    assert.ok(html.includes('Hi O&#39;Brien') || html.includes("Hi O'Brien"));
    assert.ok(!/[–—]|&mdash;|&ndash;/.test(html), 'the email uses a dash the house style avoids');
    const scary = hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: { ...live, name: '<script>' }, sale: null });
    assert.ok(!scary.includes('<script>'));
  });

  test('a hint about a previewed piece says when it goes on sale', () => {
    const dropAt = '2030-12-14T19:30:00.000Z';
    const html = hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: { ...live, dropAt }, sale: null,
      now: Date.parse('2030-12-13T12:00:00Z') });
    assert.match(html, /Available from Sat 14 December,? (at )?19:30 Irish time/);
    assert.ok(!/[–—]|&mdash;|&ndash;/.test(html), 'the email uses a dash the house style avoids');
    const after = hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: { ...live, dropAt }, sale: null,
      now: Date.parse('2030-12-15T12:00:00Z') });
    assert.ok(!after.includes('Available from'), 'a piece that has dropped still carries a drop date');
  });

  test('the email shows a running sale the way the till will charge it', () => {
    const sale = { percent: 20, startsAt: past(HOUR), endsAt: future(HOUR) };
    // No wasPrice: on a reduced piece the sale comes off the original price.
    const html = hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: { ...live, price: 100, wasPrice: undefined }, sale });
    assert.ok(html.includes('€80.00') && html.includes('line-through'));
  });

  test("the email shows a piece's own reduction", () => {
    const html = hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: { ...live, price: 80, wasPrice: 100 }, sale: null });
    assert.ok(html.includes('€100.00</span> 20% off €80.00'));
  });

  // The handler, against an in-memory stand-in for D1, the static assets and
  // Resend, so the limits are exercised end to end without a network.
  function fakeEnv() {
    const rows = [];
    const run = (sql, args) => {
      if (sql.startsWith('CREATE')) return { results: [] };
      if (sql.startsWith('INSERT')) { rows.push({ sent_at: args[0], ip: args[1], to: args[2], slug: args[3] }); return {}; }
      if (sql.startsWith('DELETE')) return {};
      let hits = rows;
      if (sql.includes('ip_hash = ?1')) hits = hits.filter(r => r.ip === args[0] && r.sent_at > args[1]);
      else if (sql.includes('slug = ?2')) hits = hits.filter(r => r.to === args[0] && r.slug === args[1] && r.sent_at > args[2]);
      else hits = hits.filter(r => r.to === args[0] && r.sent_at > args[1]);
      return { results: [{ n: hits.length }] };
    };
    const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => run(sql, args), _go: () => run(sql, args) });
    return {
      rows,
      RESEND_API_KEY: 'test',
      DB: { prepare: sql => stmt(sql), batch: async list => list.map(s => s._go()) },
      ASSETS: { fetch: async req => {
        const p = new URL(req.url).pathname;
        if (p === '/data/products.json') return new Response(JSON.stringify(products));
        return new Response('{}');
      } },
    };
  }
  const post = (body, { ip = '1.2.3.4', origin = 'https://robynandgold.com' } = {}) =>
    new Request('https://robynandgold.com/api/hint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    });

  async function withResend(fn) {
    // `sent` holds the hints themselves; the shop's copies go to `sent.shop`.
    const sent = [];
    sent.shop = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.resend.com/')) {
        const mail = JSON.parse(init.body);
        (mail.to[0] === 'info@robynandgold.com' ? sent.shop : sent).push(mail);
        return new Response('{}');
      }
      throw new Error('unexpected fetch ' + url);
    };
    try { await fn(sent); } finally { globalThis.fetch = real; }
  }

  test('a good request sends one email, to one address, from the shop', async () => {
    await withResend(async sent => {
      const env = fakeEnv();
      const res = await hint.handleHint(post(good), env);
      assert.equal(res.status, 200);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, ['sean@example.ie']);
      assert.match(sent[0].from, /info@robynandgold\.com/);
      assert.equal(sent[0].subject, 'Aoife has dropped a hint | Robyn & Gold');
      assert.equal(env.rows.length, 1);
      assert.ok(!JSON.stringify(env.rows).includes('example.ie'), 'the address was stored in the clear');
    });
  });

  test('the shop is copied in on every hint, note and all', async () => {
    await withResend(async sent => {
      const res = await hint.handleHint(post({ ...good, message: 'Size L, hint hint!' }), fakeEnv());
      assert.equal(res.status, 200);
      assert.equal(sent.shop.length, 1);
      const copy = sent.shop[0];
      assert.equal(copy.subject, `Hint dropped: ${live.name}`);
      for (const bit of ['Aoife', 'Seán', 'sean@example.ie', 'Size L, hint hint!', `/pages/product/${live.slug}.html`]) {
        assert.ok(copy.html.includes(bit), `the shop's copy is missing ${bit}`);
      }
      assert.ok(sent[0].html.includes('Size L, hint hint!'), 'the note did not reach the recipient');
    });
  });

  test('a refused or rate-limited hint does not copy the shop in', async () => {
    await withResend(async sent => {
      const env = fakeEnv();
      await hint.handleHint(post(good), env);
      await hint.handleHint(post(good), env); // same piece, same person: refused
      await hint.handleHint(post({ ...good, message: 'see bit.ly/x' }), env);
      assert.equal(sent.shop.length, 1);
    });
  });

  test('a failed shop copy still counts as a sent hint', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) =>
      JSON.parse(init.body).to[0] === 'info@robynandgold.com' ? new Response('no', { status: 500 }) : new Response('{}');
    try {
      assert.equal((await hint.handleHint(post(good), fakeEnv())).status, 200);
    } finally { globalThis.fetch = real; }
  });

  test('the note is optional, short, and carries no way to contact anyone else', () => {
    assert.deepEqual(hint.cleanMessage(undefined), { value: '' });
    assert.deepEqual(hint.cleanMessage('  Love it.Please  '), { value: 'Love it.Please' });
    assert.deepEqual(hint.cleanMessage('Size L!\r\n\n\n\nxx'), { value: 'Size L!\n\nxx' });
    for (const ok of ['Christmas, hint hint', 'polka dot top', 'It is 2026 after all', 'x'.repeat(hint.MESSAGE_MAX)]) {
      assert.ok(!hint.cleanMessage(ok).error, `${JSON.stringify(ok)} was refused`);
    }
    for (const bad of ['see bit.ly/x', 'evil.com', 'evil dot com', 'www.x', 'https://x', 'me@x.ie',
      'ring 087 123 4567', '+353871234567', 'x'.repeat(hint.MESSAGE_MAX + 1)]) {
      assert.ok(hint.cleanMessage(bad).error, `${JSON.stringify(bad)} was accepted`);
    }
    assert.ok(hint.validateHint({ ...good, message: 'evil.com' }).error);
  });

  test('the note is escaped and shown as written', () => {
    const html = hint.hintEmailHtml({ fromName: 'Aoife', toName: 'B', message: '<img src=x>\nxx', product: live, sale: null });
    assert.ok(!html.includes('<img src=x>'));
    assert.ok(html.includes("Aoife's note"));
    assert.ok(!hint.hintEmailHtml({ fromName: 'A', toName: 'B', product: live, sale: null }).includes("'s note"),
      'an empty note still printed its heading');
  });

  test('the same piece is hinted to the same person once a month at most', async () => {
    await withResend(async sent => {
      const env = fakeEnv();
      assert.equal((await hint.handleHint(post(good), env)).status, 200);
      assert.equal((await hint.handleHint(post(good, { ip: '5.6.7.8' }), env)).status, 429);
      assert.equal(sent.length, 1);
    });
  });

  test('one sender is capped per day', async () => {
    await withResend(async sent => {
      const env = fakeEnv();
      for (let i = 0; i < hint.LIMITS.perIpPerDay; i++) {
        assert.equal((await hint.handleHint(post({ ...good, toEmail: `p${i}@example.ie` }), env)).status, 200);
      }
      assert.equal((await hint.handleHint(post({ ...good, toEmail: 'one-more@example.ie' }), env)).status, 429);
      assert.equal(sent.length, hint.LIMITS.perIpPerDay);
    });
  });

  test('refuses other sites, bad input, unbuyable pieces, and fails closed without its database', async () => {
    await withResend(async sent => {
      assert.equal((await hint.handleHint(post(good, { origin: 'https://evil.example' }), fakeEnv())).status, 403);
      assert.equal((await hint.handleHint(post({ ...good, toName: 'visit evil.com' }), fakeEnv())).status, 400);
      const soldPiece = products.find(p => p.available === false);
      assert.equal((await hint.handleHint(post({ ...good, slug: soldPiece.slug }), fakeEnv())).status, 409);
      assert.equal((await hint.handleHint(post(good), { ...fakeEnv(), DB: undefined })).status, 503);
      assert.equal(sent.length, 0);
    });
  });

  test('a filled honeypot gets a polite yes and no email', async () => {
    await withResend(async sent => {
      const res = await hint.handleHint(post({ ...good, website: 'spam' }), fakeEnv());
      assert.equal(res.status, 200);
      assert.equal(sent.length, 0);
    });
  });
});

describe('where buyers found the shop', () => {
  const DAY = 86400000;
  const touch = (over = {}) => cleanTouch({ at: Date.now() - DAY, ...over });

  test('the first page a shopper lands on remembers the referring site, host only', () => {
    const { RGSource } = loadBanners({
      stored: {}, referrer: 'https://www.google.ie/search?q=vintage+ring', search: '',
    });
    const v = RGSource.get();
    assert.equal(v.ref, 'www.google.ie');
    assert.ok(!JSON.stringify(v).includes('vintage'), 'search terms must never be kept');
  });

  test('utm tags are kept, and a later visit does not overwrite the first', () => {
    const first = loadBanners({ stored: {}, search: '?utm_source=Instagram&utm_campaign=bio' });
    assert.equal(first.RGSource.get().utm_source, 'instagram');
    const again = loadBanners({
      stored: Object.fromEntries(first.store), referrer: 'https://www.bing.com/',
    });
    assert.equal(again.RGSource.get().utm_source, 'instagram');
    assert.equal(again.RGSource.get().ref, '');
  });

  test('moving between our own pages or back from Stripe is not a source', () => {
    for (const referrer of ['https://robynandgold.com/pages/shop.html', 'https://checkout.stripe.com/c/pay/x']) {
      assert.equal(loadBanners({ stored: {}, referrer }).RGSource.get().ref, '', referrer);
    }
  });

  test('a note older than 90 days is replaced', () => {
    const old = JSON.stringify({ ref: 'www.bing.com', at: Date.now() - 91 * DAY });
    const { RGSource } = loadBanners({ stored: { rg_source: old }, referrer: 'https://l.instagram.com/' });
    assert.equal(RGSource.get().ref, 'l.instagram.com');
  });

  test('checkout sends the note', () => {
    assert.match(read('js', 'stripe-integration.js'), /RGSource/);
  });

  test('the Worker keeps only clean fields and refuses junk', () => {
    assert.equal(cleanTouch(null), null);
    assert.equal(cleanTouch({ ref: 'x.com' }), null, 'no time, no touch');
    assert.equal(cleanTouch({ at: Date.now() - 500 * DAY }), null, 'too old');
    const t = cleanTouch({ ref: 'evil.com/<script>', utm_source: 'x'.repeat(200), at: Date.now() });
    assert.equal(t.ref, '');
    assert.equal(t.utmSource, '');
  });

  test('metadata round-trips through Stripe and fits its limits', () => {
    const t = touch({ ref: 'l.instagram.com', utm_source: 'ig', utm_campaign: 'xmas' });
    const md = touchMetadata(t);
    for (const [k, v] of Object.entries(md)) {
      assert.ok(k.length <= 40 && String(v).length <= 500, k);
    }
    assert.deepEqual(touchFromMetadata(md), t);
    assert.deepEqual(touchMetadata(null), {});
    assert.equal(touchFromMetadata({ product_ids: 'a' }), null);
  });

  test('sources are named sensibly', () => {
    const cases = [
      [touch({ ref: 'www.google.ie' }), 'Google', 'Search'],
      [touch({ ref: 'gemini.google.com' }), 'Gemini', 'AI assistant'],
      [touch({ ref: 'l.instagram.com' }), 'Instagram', 'Social'],
      [touch({ ref: 'lm.facebook.com' }), 'Facebook', 'Social'],
      [touch({ ref: 'chatgpt.com' }), 'ChatGPT', 'AI assistant'],
      [touch({ ref: 'www.perplexity.ai' }), 'Perplexity', 'AI assistant'],
      [touch({ ref: 'pin.it' }), 'Pinterest', 'Social'],
      [touch({ ref: 'www.irishtimes.com' }), 'irishtimes.com', 'Referral'],
      [touch({}), 'Direct', 'Direct'],
      [touch({ ref: 'www.google.com', utm_source: 'hint' }), 'Drop a hint email', 'Email'],
      [touch({ utm_source: 'ig' }), 'Instagram', 'Social'],
      [touch({ utm_source: 'some-blog', utm_medium: 'email' }), 'Some-Blog', 'Email'],
      [null, 'Not recorded', ''],
    ];
    for (const [t, source, medium] of cases) {
      const got = classifySource(t);
      assert.equal(got.source, source, JSON.stringify(t));
      assert.equal(got.medium, medium, JSON.stringify(t));
    }
  });
});

describe('short links (/ig for the Instagram bio)', async () => {
  const { SHORT_LINKS, shortLinkRedirect } = await import('../worker/short-links.js');
  const get = p => shortLinkRedirect(new Request('https://robynandgold.com' + p));

  test('/ig forwards to the homepage tagged as Instagram', () => {
    const res = get('/ig');
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get('Location'));
    assert.equal(to.origin, 'https://robynandgold.com');
    assert.equal(to.pathname, '/');
    assert.equal(to.searchParams.get('utm_source'), 'instagram');
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex');
  });

  test('a trailing slash or capitals still work', () => {
    for (const p of ['/ig/', '/IG', '/Ig/']) assert.equal(get(p)?.status, 302, p);
  });

  test('every other path is left to the static site', () => {
    for (const p of ['/', '/igloo', '/pages/shop.html', '/api/shipping']) assert.equal(get(p), null, p);
  });

  test('Insights credits the tag each short link adds', () => {
    for (const target of Object.values(SHORT_LINKS)) {
      const source = new URL(target, 'https://x').searchParams.get('utm_source');
      assert.ok(source, target);
      assert.equal(classifySource(cleanTouch({ utm_source: source, at: Date.now() })).source, 'Instagram', target);
    }
  });

  test('no static file shadows a short link, and none is in the sitemap', () => {
    const sitemap = readFileSync(path.join(SRC, 'sitemap.xml'), 'utf8');
    for (const p of Object.keys(SHORT_LINKS)) {
      assert.ok(!existsSync(path.join(SRC, p)), p);
      assert.ok(!existsSync(path.join(SRC, p + '.html')), p);
      assert.ok(!sitemap.includes('robynandgold.com' + p + '<'), p);
    }
  });
});

describe('the Christmas quiz', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { handleQuiz, QUESTIONS, PER_DAY } = await import('../worker/quiz.js');
  const window = {};
  new Function('window', read('js', 'christmas-quiz-questions.js'))(window);
  const questions = window.QUIZ_QUESTIONS;

  // A real SQLite behind D1's calling style, so the SQL itself is exercised.
  function fakeEnv() {
    const db = new DatabaseSync(':memory:');
    const stmt = (sql, args = []) => ({
      bind: (...a) => stmt(sql, a),
      run: async () => db.prepare(sql).run(...args),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) || null,
    });
    return { ADMIN_PASSWORD: 'secret', DB: { prepare: sql => stmt(sql) } };
  }
  const send = async (env, body, origin = 'https://robynandgold.com') => {
    const res = await handleQuiz(new Request('https://robynandgold.com/api/quiz', {
      method: 'POST', headers: { Origin: origin }, body: JSON.stringify(body),
    }), env);
    return { status: res.status, ...(await res.json()) };
  };
  const picks = Array.from({ length: 20 }, (_, i) => i % 5 - 1);
  const entry = { id: 'attempt-1', name: ' Granny  Mae ', picks };

  test('has twenty questions, each with four different options and one answer', () => {
    assert.equal(questions.length, QUESTIONS);
    assert.equal(new Set(questions.map(q => q.q)).size, QUESTIONS);
    for (const q of questions) {
      assert.equal(new Set(q.o).size, 4, q.q);
      assert.ok([0, 1, 2, 3].includes(q.a) && q.f, q.q);
    }
  });

  test('a finished quiz is saved once, read back with the password, and deleted', async () => {
    const env = fakeEnv();
    assert.equal((await send(env, entry)).ok, true);
    assert.equal((await send(env, entry)).ok, true, 'a retry is accepted');
    const { entries } = await send(env, { password: 'secret' });
    assert.equal(entries.length, 1, 'but not stored twice');
    assert.equal(entries[0].name, 'Granny Mae');
    assert.deepEqual(entries[0].picks, picks);
    assert.equal((await send(env, { password: 'secret', remove: 'attempt-1' })).ok, true);
    assert.deepEqual((await send(env, { password: 'secret' })).entries, []);
  });

  test('nobody reads or deletes answers without the password', async () => {
    const env = fakeEnv();
    await send(env, entry);
    for (const password of ['', 'wrong', null]) {
      const res = await send(env, { password, remove: 'attempt-1' });
      assert.equal(res.status, 401);
      assert.equal(res.entries, undefined);
    }
    assert.equal((await send(env, { password: 'secret' })).entries.length, 1);
    assert.equal((await send({ DB: env.DB }, { password: '' })).status, 500, 'no password configured');
  });

  test('refuses malformed entries, other sites, and a flood', async () => {
    const env = fakeEnv();
    for (const bad of [{ name: ' ' }, { name: 'x'.repeat(41) }, { picks: picks.slice(1) }, { picks: picks.map(() => 7) }, { id: 'no' }]) {
      assert.equal((await send(env, { ...entry, ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await send(env, entry, 'https://evil.example')).status, 403);
    for (let i = 0; i < PER_DAY; i++) await send(env, { ...entry, id: `attempt-${i}` });
    assert.equal((await send(env, { ...entry, id: 'one-too-many' })).status, 429);
  });
});

describe('the Google Merchant Center feed', () => {
  const piece = {
    id: 'a-ring-abc12', slug: 'a-ring-abc12', name: '9ct Yellow Gold Ring', category: 'rings',
    description: 'A & B', size: 'UK L½ · US 6', price: 90, images: ['/images/products/a b.jpeg', '/images/products/c.jpeg'],
  };

  test('sold and undropped pieces are left out, reserved ones are out of stock', () => {
    assert.equal(BUILD.isInFeed(piece), true);
    assert.equal(BUILD.isInFeed({ ...piece, available: false }), false);
    assert.equal(BUILD.isInFeed({ ...piece, dropAt: future(HOUR) }), false);
    assert.equal(BUILD.isInFeed({ ...piece, dropAt: past(HOUR) }), true);
    assert.match(BUILD.feedItem(piece), /<g:availability>in_stock</);
    assert.match(BUILD.feedItem({ ...piece, reserved: true }), /<g:availability>out_of_stock</);
  });

  test('a reduced piece gives the old price and the one charged', () => {
    assert.match(BUILD.feedItem(piece), /<g:price>90\.00 EUR</);
    assert.doesNotMatch(BUILD.feedItem(piece), /sale_price/);
    const reduced = BUILD.feedItem({ ...piece, wasPrice: 100 });
    assert.match(reduced, /<g:price>100\.00 EUR</);
    assert.match(reduced, /<g:sale_price>90\.00 EUR</);
  });

  test('text is escaped, the size is the UK one, and image addresses are encoded', () => {
    const item = BUILD.feedItem(piece);
    assert.match(item, /<g:description>A &amp; B</);
    assert.match(item, /<g:size>L½</);
    assert.match(item, /a%20b\.jpeg/);
  });

  test('postage in the feed is what the till charges', () => {
    const item = BUILD.feedItem(piece);
    for (const country of BUILD.FEED_COUNTRIES) {
      const euros = (SHIPPING_ZONES[zoneForCountry(country)].amount / 100).toFixed(2);
      assert.ok(item.includes(`<g:country>${country}</g:country><g:price>${euros} EUR<`), country);
    }
  });

  test('the published feed lists only pieces still for sale, each once', () => {
    const ids = [...read('google-feed.xml').matchAll(/<g:id>([^<]+)</g)].map(m => m[1]);
    assert.ok(ids.length);
    assert.equal(new Set(ids).size, ids.length);
    const listed = new Set(products.filter(p => p.available !== false).map(p => BUILD.skuFor(p)));
    for (const id of ids) assert.ok(listed.has(id), `${id} is in the feed but not for sale`);
  });
});

test('llms.txt gives the postage the till charges and the 14-day right', () => {
  const text = read('llms.txt');
  assert.ok(text.includes(`Ireland: €${SHIPPING_ZONES.ireland.amount / 100},`));
  assert.ok(text.includes(`UK and Europe: €${SHIPPING_ZONES.europe.amount / 100},`));
  assert.ok(text.includes(`Rest of the world: €${SHIPPING_ZONES.world.amount / 100},`));
  assert.match(text, /within 14 days/);
});

describe('ask about this piece (/api/ask)', async () => {
  const ask = await import('../worker/ask.js');
  const live = products.find(p => ask.askable(p) && p.reserved !== true);
  const good = { slug: live.slug, name: 'Aoife', email: 'aoife@example.ie', question: 'Is <b>this</b> hallmarked? 087 123 4567' };

  // An in-memory stand-in for D1 and the static assets.
  function fakeEnv(catalogueOverride = products) {
    const rows = [];
    const run = (sql, args) => {
      if (sql.startsWith('INSERT')) rows.push({ at: args[0], ip: args[1] });
      if (!sql.startsWith('SELECT')) return {};
      const hits = sql.includes('ip_hash = ?1')
        ? rows.filter(r => r.ip === args[0] && r.at > args[1])
        : rows.filter(r => r.at > args[0]);
      return { results: [{ n: hits.length }] };
    };
    const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => run(sql, args), _go: () => run(sql, args) });
    return {
      RESEND_API_KEY: 'test',
      DB: { prepare: sql => stmt(sql), batch: async list => list.map(s => s._go()) },
      ASSETS: { fetch: async () => new Response(JSON.stringify(catalogueOverride)) },
    };
  }
  const post = (body, { ip = '1.2.3.4', origin = 'https://robynandgold.com' } = {}) =>
    new Request('https://robynandgold.com/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, Origin: origin },
      body: JSON.stringify(body),
    });
  async function withResend(fn, status = 200) {
    const sent = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status }); };
    try { await fn(sent); } finally { globalThis.fetch = real; }
  }

  test('a question goes to the shop only, with replies going to the shopper', async () => {
    await withResend(async sent => {
      assert.equal((await ask.handleAsk(post(good), fakeEnv())).status, 200);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, ['info@robynandgold.com']);
      assert.equal(sent[0].reply_to, 'aoife@example.ie');
      assert.ok(sent[0].html.includes(`/pages/product/${live.slug}.html`));
      assert.ok(sent[0].html.includes('&lt;b&gt;this&lt;/b&gt;'), 'the question was not escaped');
    });
  });

  test('reserved and previewed pieces can be asked about, sold and held-back ones cannot', () => {
    assert.equal(ask.askable({ reserved: true }), true);
    assert.equal(ask.askable({ dropAt: future(HOUR) }), true);
    assert.equal(ask.askable({ dropAt: future(HOUR), previewDrop: false }), false);
    assert.equal(ask.askable({ available: false }), false);
    assert.equal(ask.askable(undefined), false);
  });

  test('bad input, other sites, bots and missing bindings send nothing', async () => {
    await withResend(async sent => {
      const status = async (body, env = fakeEnv(), opts) => (await ask.handleAsk(post(body, opts), env)).status;
      assert.equal(await status({ ...good, name: '' }), 400);
      assert.equal(await status({ ...good, email: 'nope' }), 400);
      assert.equal(await status({ ...good, question: '  ' }), 400);
      assert.equal(await status({ ...good, question: 'x'.repeat(ask.QUESTION_MAX + 1) }), 400);
      assert.equal(await status(good, fakeEnv(), { origin: 'https://evil.example' }), 403);
      assert.equal(await status(good, { ...fakeEnv(), DB: undefined }), 503);
      assert.equal(await status(good, fakeEnv([{ ...live, available: false }])), 409);
      assert.equal(await status({ ...good, website: 'spam' }), 200);
      assert.equal(sent.length, 0);
    });
  });

  test('questions are capped per connection and overall', async () => {
    await withResend(async sent => {
      const env = fakeEnv();
      for (let i = 0; i < ask.ASK_LIMITS.totalPerDay; i++) {
        const ip = `10.0.0.${Math.floor(i / ask.ASK_LIMITS.perIpPerDay)}`;
        assert.equal((await ask.handleAsk(post(good, { ip }), env)).status, 200);
        if (i === ask.ASK_LIMITS.perIpPerDay - 1) {
          assert.equal((await ask.handleAsk(post(good, { ip }), env)).status, 429);
        }
      }
      assert.equal((await ask.handleAsk(post(good, { ip: '10.9.9.9' }), env)).status, 429);
      assert.equal(sent.length, ask.ASK_LIMITS.totalPerDay);
    });
  });

  test('a send that fails says so', async () => {
    await withResend(async () => {
      assert.equal((await ask.handleAsk(post(good), fakeEnv())).status, 502);
    }, 500);
  });

  test('every unsold piece has the form, and its limit matches the Worker', () => {
    for (const p of products) {
      assert.equal(read(`pages/product/${p.slug}.html`).includes('id="ask-form"'), p.available !== false, p.slug);
    }
    assert.ok(read(`pages/product/${live.slug}.html`).includes(`maxlength="${ask.QUESTION_MAX}"`));
  });
});
