// POST /api/create-checkout-session — creates a Stripe Checkout session.
//
// Runs on the Workers runtime: env comes from the Worker `env`, Stripe uses
// its fetch HTTP client, and we return a Response. The on-disk products.json
// fallback is dropped (no filesystem on Workers); if both GitHub sources are
// unreachable we fail closed, since line items are priced from the catalogue.
import Stripe from 'stripe';
import { Buffer } from 'node:buffer';
import { purchaseAllowed } from './vip.js';
import { saleActive, priceFor, isReduced } from './pricing.js';
import {
  ALLOWED_COUNTRIES,
  resolveShippingCountry,
  shippingOptionsForCountry,
} from './shipping.js';
import { cleanTouch, touchMetadata } from './sources.js';

const GH_OWNER = 'robynandgold';
const GH_REPO = 'website';
const PRODUCTS_PATH = 'src/data/products.json';
const SALE_PATH = 'src/data/sale.json';
// Branch the live catalogue is read from for the pre-payment availability check.
const PRODUCTS_REF = 'main';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * Load the current product catalogue, preferring the freshest source so a
 * just-sold item is caught even before the site finishes rebuilding.
 * Order: GitHub Contents API (authenticated, no CDN cache) → raw GitHub.
 */
async function getCurrentProducts(env) {
  const token = env.GITHUB_TOKEN;

  if (token) {
    try {
      const resp = await fetch(
        `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${PRODUCTS_PATH}?ref=${PRODUCTS_REF}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': 'robynandgold-checkout',
          },
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        return JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
      }
      console.error('[checkout] GitHub contents fetch failed:', resp.status);
    } catch (err) {
      console.error('[checkout] GitHub contents fetch error:', err);
    }
  }

  try {
    const resp = await fetch(
      `https://raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${PRODUCTS_REF}/${PRODUCTS_PATH}`,
      { headers: { 'Cache-Control': 'no-cache' } }
    );
    if (resp.ok) return await resp.json();
    console.error('[checkout] raw GitHub fetch failed:', resp.status);
  } catch (err) {
    console.error('[checkout] raw GitHub fetch error:', err);
  }

  return null;
}

/**
 * The site-wide sale, read from the same repo as the catalogue so the till and
 * the shelf can't disagree. Returns:
 *   an object — the sale config (possibly an inactive one)
 *   null      — couldn't be determined, so the caller should fail closed
 * A 404 is a definite "no sale" rather than an outage, so it returns {}.
 */
async function getCurrentSale(env) {
  const token = env.GITHUB_TOKEN;

  if (token) {
    try {
      const resp = await fetch(
        `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${SALE_PATH}?ref=${PRODUCTS_REF}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': 'robynandgold-checkout',
          },
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        return JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
      }
      if (resp.status === 404) return {};
      console.error('[checkout] GitHub sale fetch failed:', resp.status);
    } catch (err) {
      console.error('[checkout] GitHub sale fetch error:', err);
    }
  }

  try {
    const resp = await fetch(
      `https://raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${PRODUCTS_REF}/${SALE_PATH}`,
      { headers: { 'Cache-Control': 'no-cache' } }
    );
    if (resp.ok) return await resp.json();
    if (resp.status === 404) return {};
    console.error('[checkout] raw sale fetch failed:', resp.status);
  } catch (err) {
    console.error('[checkout] raw sale fetch error:', err);
  }

  return null;
}

export async function handleCheckout(request, env) {
  if (!env.STRIPE_SECRET_KEY) {
    console.error('STRIPE_SECRET_KEY is not set in environment variables');
    return json(
      { error: 'Stripe is not configured. Please set STRIPE_SECRET_KEY in the Worker variables.' },
      500
    );
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
  });

  try {
    const { items, successUrl, cancelUrl, shippingCountry, source } = await request.json();

    if (!items || !Array.isArray(items) || items.length === 0) {
      return json({ error: 'No items provided' }, 400);
    }

    // The request body is only trusted for *which* products are wanted.
    // Name, price and currency always come from the live catalogue so a
    // tampered request can't set its own price, and quantity is forced to 1
    // because every piece is one of a kind. That means the catalogue is
    // required: if it can't be loaded we fail closed rather than fall back
    // to client-supplied prices.
    const [products, sale] = await Promise.all([getCurrentProducts(env), getCurrentSale(env)]);
    if (!products) {
      console.error('[checkout] Could not load catalogue; refusing checkout (fail closed)');
      return json({ error: 'Checkout is temporarily unavailable. Please try again in a few minutes.' }, 503);
    }
    // Same reasoning as the catalogue: if we can't tell whether a sale is
    // running, we could charge full price for something the shop is showing
    // reduced. Refuse rather than overcharge. (A missing file is a definite
    // "no sale" and comes back as {}, so this only trips on a real outage.)
    if (!sale) {
      console.error('[checkout] Could not load sale config; refusing checkout (fail closed)');
      return json({ error: 'Checkout is temporarily unavailable. Please try again in a few minutes.' }, 503);
    }

    const byId = new Map(products.map((p) => [String(p.id), p]));
    const unavailable = [];
    const line_items = [];
    let anyReduced = false;

    for (const item of items) {
      const product = byId.get(String(item.id));
      if (!product || product.available === false) {
        unavailable.push({ id: item.id, name: (product && product.name) || item.name });
        continue;
      }
      // A piece held for a buyer is refused like a sold one. Checked *before*
      // the VIP gate on purpose: an early-access link is permission to buy
      // ahead of a drop, never permission to take a piece somebody else is
      // already holding.
      if (product.reserved === true) {
        unavailable.push({ id: item.id, name: product.name });
        continue;
      }
      // A piece scheduled as a future drop can only be bought with a valid VIP
      // token for it — otherwise it's treated as unavailable, just like a sold
      // piece. Live pieces are unaffected.
      if (!(await purchaseAllowed(product, item && item.vip, env))) {
        unavailable.push({ id: item.id, name: product.name });
        continue;
      }
      if (isReduced(product)) anyReduced = true;
      line_items.push({
        price_data: {
          currency: String(product.currency || env.STRIPE_CURRENCY || 'eur').toLowerCase(),
          product_data: {
            name: product.name,
            description: product.description || undefined,
            metadata: { product_id: product.id },
          },
          // Priced from the catalogue, less any reduction or sale — never
          // from anything the browser sent.
          unit_amount: Math.round(priceFor(product, sale) * 100),
        },
        quantity: 1,
      });
    }

    if (unavailable.length > 0) {
      console.log('[checkout] Rejected — unavailable items:', unavailable.map((u) => u.id).join(', '));
      return json({ error: 'Some items are no longer available', unavailable }, 409);
    }

    // Where the parcel is going: the country the shopper chose in the cart (so
    // the postage shown there is the postage charged), falling back to
    // Cloudflare's view of the connection if the cart couldn't reach
    // /api/shipping. Validated against the countries Stripe will take an
    // address for, never trusted as sent.
    const destination = resolveShippingCountry(
      shippingCountry,
      request && request.cf && request.cf.country
    );

    const session = await stripe.checkout.sessions.create({
      // No payment_method_types: let Stripe offer every method enabled in the
      // Dashboard (cards, wallets, Link, …) based on the buyer's device/locale.
      mode: 'payment',
      // One-of-a-kind stock: keep the session short so an abandoned checkout
      // doesn't sit on a piece all day, and let Stripe issue a recovery URL
      // (via the checkout.session.expired webhook) if it does lapse.
      // Stripe's minimum is 30 minutes ahead; 35 leaves headroom for clock skew.
      expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
      after_expiration: {
        recovery: { enabled: true },
      },
      // Shows the "Add promotion code" field on Stripe's checkout page. The
      // codes themselves are created from the admin page (/api/promos) and
      // validated by Stripe, so no discount is ever computed from anything the
      // browser sends.
      //
      // Withdrawn while a sale is running: the line items are already reduced,
      // and Stripe would apply a code on top of that. Doing it here rather
      // than in the admin page means it holds however the checkout is reached
      // — the field simply isn't offered. The same goes for a bag holding a
      // piece with its own reduction: Stripe takes a code off the whole order,
      // so it can't be kept off that one piece.
      allow_promotion_codes: !saleActive(sale) && !anyReduced,
      line_items,
      shipping_address_collection: {
        allowed_countries: ALLOWED_COUNTRIES,
      },
      shipping_options: shippingOptionsForCountry(destination),
      success_url: successUrl || `${env.SITE_URL}/pages/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: cancelUrl || `${env.SITE_URL}/pages/cart.html`,
      metadata: {
        product_ids: items.map((item) => item.id).join(','),
        ...(saleActive(sale) ? { sale_percent: String(sale.percent) } : {}),
        // What the postage was quoted against, so a mismatch alert can be
        // traced back to what the shopper was actually shown.
        ...(destination ? { quoted_for: destination } : {}),
        // How the buyer first found the shop (referring site, utm tags, day),
        // for the admin Insights tab. Cleaned to plain host names and short
        // tags, and never used for anything that touches the price.
        ...touchMetadata(cleanTouch(source)),
      },
    });

    return json({ url: session.url, id: session.id }, 200);
  } catch (err) {
    console.error('Stripe session creation error:', err);
    return json({ error: err.message || 'Internal server error' }, 500);
  }
}
