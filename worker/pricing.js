// Sale pricing, shared by the checkout and covered by the unit tests.
//
// Kept in its own module with no imports so it can be exercised without a
// Stripe client or a network. The browser has its own copy of these rules in
// src/js/products.js (priceNow/saleActive) — the two must agree, or the till
// charges something different from what the shelf shows, and
// tests/unit.test.mjs asserts exactly that against the same table of cases.

/** Whether a sale is running at `now`. */
export function saleActive(sale, now = Date.now()) {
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
 * Anything that isn't a higher number than the price is ignored.
 */
export function fullPriceOf(product) {
  const price = Number(product.price) || 0;
  const was = Number(product.wasPrice);
  return isFinite(was) && was > price ? was : price;
}

/** Whether a piece carries a price reduction of its own. */
export function isReduced(product) {
  return fullPriceOf(product) > (Number(product.price) || 0);
}

/**
 * What a piece costs right now. A site-wide sale and a piece's own reduction
 * never stack: the sale is taken off the original price, and the shopper gets
 * whichever of the two is lower.
 */
export function priceFor(product, sale, now = Date.now()) {
  const price = Number(product.price) || 0;
  if (!saleActive(sale, now)) return price;
  const onSale = Math.round(fullPriceOf(product) * (1 - Number(sale.percent) / 100));
  return Math.min(price, onSale);
}
