// POST /api/ask — "Ask about this piece" from a product page.
//
// A shopper gives their first name, their email address and a question. The
// question goes to the shop's inbox with the piece named and linked, and
// reply-to set to the shopper, so answering is just pressing Reply.
//
// Unlike a hint, the only address this ever emails is the shop's own, so it
// can't be used to write to anybody else, and the question may carry links
// and phone numbers. The shopper gets no automatic copy for the same reason.
// What's left to guard against is a flood: sends are capped per connection
// and overall in D1, and it fails closed when the database isn't there to
// count them. Only a SHA-256 hash of the IP is kept.
import { cleanName, cleanEmail, upcomingDrop } from './hint.js';

const SITE = 'https://robynandgold.com';
const SHOP_EMAIL = 'info@robynandgold.com';
const DAY = 86400e3;

export const QUESTION_MAX = 1000;
export const ASK_LIMITS = { perIpPerDay: 10, totalPerDay: 100 };

const SCHEMA =
  'CREATE TABLE IF NOT EXISTS ask_log (sent_at INTEGER NOT NULL, ip_hash TEXT NOT NULL)';

const TRY_EMAIL = `Your question could not be sent. Please email ${SHOP_EMAIL} instead.`;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Whether a piece can be asked about: anything on show that isn't sold. That
 * includes a reserved piece, whose page invites people to get in touch, and
 * one previewed ahead of its drop, but not one held back until it drops.
 */
export function askable(product, now = Date.now()) {
  if (!product || product.available === false) return false;
  return !(upcomingDrop(product, now) && product.previewDrop === false);
}

/** Check a request body. Returns { value } or { error }. */
export function validateAsk(body) {
  const b = body || {};
  const slug = String(b.slug || '').trim().toLowerCase();
  if (!/^[a-z0-9-]{1,120}$/.test(slug)) return { error: 'That piece could not be found.' };
  const name = cleanName(b.name);
  if (!name) return { error: 'Please enter your first name (letters only).' };
  const email = cleanEmail(b.email);
  if (!email) return { error: 'Please enter a valid email address.' };
  const question = String(b.question == null ? '' : b.question).replace(/\r\n?/g, '\n').trim();
  if (!question) return { error: 'Please type your question.' };
  if (question.length > QUESTION_MAX) {
    return { error: `Please keep your question to ${QUESTION_MAX} characters.` };
  }
  return { value: { slug, name, email, question } };
}

export function askEmailHtml({ name, email, question, product }) {
  const url = `${SITE}/pages/product/${product.slug}.html`;
  const details = [product.size ? `Size ${product.size}` : '', product.reserved === true ? 'Reserved' : '']
    .filter(Boolean).join(', ');
  return `<p><strong>${escapeHtml(name)}</strong> (${escapeHtml(email)}) asked about <a href="${url}">${escapeHtml(product.name)}</a>${details ? ` (${escapeHtml(details)})` : ''}:</p>
<blockquote style="margin:0 0 16px; padding:12px 16px; border-left:2px solid #c6a878; background:#faf7f2; white-space:pre-line;">${escapeHtml(question)}</blockquote>
<p style="color:#8a8172; font-size:12px;">Reply to this email to answer them directly. They haven't joined the mailing list.</p>`;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function handleAsk(request, env) {
  // Only the shop's own pages may post here, as with /api/hint.
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ error: 'Not allowed' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return json({ error: 'Invalid request' }, 400);
  }

  // Honeypot: a field people never see. A bot that fills it is told "sent".
  if (body && body.website) return json({ ok: true });

  const { value, error } = validateAsk(body);
  if (error) return json({ error }, 400);

  if (!env.RESEND_API_KEY || !env.DB) {
    console.error('[ask] RESEND_API_KEY or DB missing; refusing (fail closed)');
    return json({ error: TRY_EMAIL }, 503);
  }

  let products = null;
  try {
    const resp = await env.ASSETS.fetch(new Request(`${SITE}/data/products.json`));
    if (resp.ok) products = await resp.json();
  } catch (err) { /* handled below */ }
  if (!products) return json({ error: TRY_EMAIL }, 503);
  const product = products.find(p => p.slug === value.slug);
  if (!askable(product)) {
    return json({ error: 'Sorry, this piece is no longer available.' }, 409);
  }

  const now = Date.now();
  const ipHash = await sha256('ask-ip:' + (request.headers.get('CF-Connecting-IP') || 'unknown'));
  try {
    await env.DB.prepare(SCHEMA).run();
    const [byIp, total] = await env.DB.batch([
      env.DB.prepare('SELECT COUNT(*) AS n FROM ask_log WHERE ip_hash = ?1 AND sent_at > ?2')
        .bind(ipHash, now - DAY),
      env.DB.prepare('SELECT COUNT(*) AS n FROM ask_log WHERE sent_at > ?1')
        .bind(now - DAY),
    ]);
    const count = rs => Number(rs.results && rs.results[0] && rs.results[0].n) || 0;
    if (count(byIp) >= ASK_LIMITS.perIpPerDay || count(total) >= ASK_LIMITS.totalPerDay) {
      return json({ error: `We can't take any more questions here today. Please email ${SHOP_EMAIL} instead.` }, 429);
    }
  } catch (err) {
    console.error('[ask] Rate limit check failed:', err && err.message);
    return json({ error: TRY_EMAIL }, 503);
  }

  let sent = false;
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `Robyn & Gold <${SHOP_EMAIL}>`,
        reply_to: value.email,
        to: [SHOP_EMAIL],
        subject: `Question about ${product.name}`,
        html: askEmailHtml({ ...value, product }),
      }),
    });
    sent = resp.ok;
    if (!sent) console.error('[ask] Resend rejected the question:', resp.status, await resp.text());
  } catch (err) {
    console.error('[ask] Could not reach Resend:', err && err.message);
  }
  if (!sent) return json({ error: TRY_EMAIL }, 502);

  // Logged once it's sent, with rows past their use cleared on the way.
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO ask_log (sent_at, ip_hash) VALUES (?1, ?2)').bind(now, ipHash),
      env.DB.prepare('DELETE FROM ask_log WHERE sent_at < ?1').bind(now - DAY),
    ]);
  } catch (err) {
    console.error('[ask] Could not log the question:', err && err.message);
  }
  return json({ ok: true });
}
