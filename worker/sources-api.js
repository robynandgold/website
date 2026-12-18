// POST /api/sources — where each paying buyer first found the shop.
//
// Read straight from Stripe, like /api/abandoned: checkout.js writes the
// shopper's first touch into each Checkout Session's metadata (see
// sources.js), so completed sessions are both the record and the history.
// Sales from before tracking began, or through a DM Payment Link, carry no
// touch and come back as "Not recorded".
//
// Gated by the admin password, like /api/insights and /api/costs.
import Stripe from 'stripe';
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { touchFromMetadata, classifySource } from './sources.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export async function handleSources(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return json({ error: 'Admin access is not configured on the server.' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return json({ error: 'Invalid request body' }, 400);
  }

  const password = (body && body.password) || '';
  const given = Buffer.from(String(password));
  const expected = Buffer.from(String(env.ADMIN_PASSWORD));
  const ok = given.length === expected.length && timingSafeEqual(given, expected);
  if (!ok) return json({ error: 'Incorrect password' }, 401);

  if (!env.STRIPE_SECRET_KEY) {
    return json({ error: 'Stripe is not configured on the server.' }, 500);
  }

  const days = Math.max(1, Math.min(365, Number(body && body.days) || 365));
  const since = Math.floor(Date.now() / 1000) - days * 86400;

  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
  });

  const rows = [];
  try {
    for await (const session of stripe.checkout.sessions.list({
      status: 'complete',
      created: { gte: since },
      limit: 100,
    })) {
      const md = session.metadata || {};
      const ids = String(md.product_ids || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (!ids.length) continue;   // a Payment Link or hand-made session

      const touch = touchFromMetadata(md);
      const at = session.created ? session.created * 1000 : null;
      const landedMs = touch ? Date.parse(touch.landed) : NaN;
      rows.push({
        ids,
        at,
        amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
        tracked: Boolean(touch),
        ...classifySource(touch),
        landed: touch ? touch.landed : null,
        // Whole days from first visit to paying; 0 is a same-day sale.
        daysToBuy: touch && at && !isNaN(landedMs)
          ? Math.max(0, Math.floor((at - landedMs) / 86400000))
          : null,
      });

      if (rows.length >= 300) break;   // plenty for a shop this size
    }
  } catch (err) {
    return json({ error: 'Could not read sales from Stripe.' }, 502);
  }

  return json({ rows, days });
}
