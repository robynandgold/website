// Where a buyer found the shop: cleaning, storing and naming a "first touch".
//
// banners.js (loaded on every page) remembers how a shopper first arrived:
// the referring site's host name and any utm_ tags on the link, plus the day.
// The cart sends that with checkout, checkout.js copies it into the Stripe
// session's metadata, and /api/sources reads it back off completed sessions
// for the admin Insights tab. Stripe is the record, the same way it is for
// abandoned checkouts, so there is no table to keep in step with sales.
//
// Only the raw facts are stored. Turning them into a label ("Instagram",
// "Google") happens here at read time, so improving the names below
// relabels every past sale too.
//
// Deliberately imports nothing, so the tests can load it without the Stripe SDK.

const HOST = /^[a-z0-9.-]{1,100}$/;
const TAG = /^[a-z0-9 ._+-]{1,60}$/;
const MAX_AGE_MS = 400 * 86400000;   // a little over the 90 days the browser keeps it

function cleanTag(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return s && TAG.test(s) ? s : '';
}

function cleanHost(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return s && HOST.test(s) ? s : '';
}

/**
 * What the browser sent, reduced to known-safe fields, or null when nothing
 * usable came (no localStorage, an old cart, a tampered body). The browser is
 * only ever trusted for *how it says it arrived*: nothing here affects price.
 */
export function cleanTouch(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number(raw.at);
  if (!isFinite(at) || at > now + 86400000 || now - at > MAX_AGE_MS) return null;
  return {
    ref: cleanHost(raw.ref),
    utmSource: cleanTag(raw.utm_source),
    utmMedium: cleanTag(raw.utm_medium),
    utmCampaign: cleanTag(raw.utm_campaign),
    landed: new Date(at).toISOString().slice(0, 10),
  };
}

/** Stripe metadata fields for a cleaned touch ({} when there is none). */
export function touchMetadata(touch) {
  if (!touch) return {};
  const md = { src_landed: touch.landed };
  if (touch.ref) md.src_ref = touch.ref;
  if (touch.utmSource) md.src_utm_source = touch.utmSource;
  if (touch.utmMedium) md.src_utm_medium = touch.utmMedium;
  if (touch.utmCampaign) md.src_utm_campaign = touch.utmCampaign;
  return md;
}

/** The reverse of touchMetadata, or null for a session that carried none. */
export function touchFromMetadata(md) {
  if (!md || !md.src_landed) return null;
  return {
    ref: cleanHost(md.src_ref),
    utmSource: cleanTag(md.src_utm_source),
    utmMedium: cleanTag(md.src_utm_medium),
    utmCampaign: cleanTag(md.src_utm_campaign),
    landed: String(md.src_landed).slice(0, 10),
  };
}

// Referring hosts, most specific first (gemini.google.com before google.*).
const HOSTS = [
  [/^gemini\.google\./, 'Gemini', 'AI assistant'],
  [/^mail\.google\.|^outlook\.(live|office)\.com$|^mail\.yahoo\./, 'Email', 'Email'],
  [/(^|\.)google\.[a-z.]+$/, 'Google', 'Search'],
  [/(^|\.)bing\.com$/, 'Bing', 'Search'],
  [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo', 'Search'],
  [/(^|\.)yahoo\.com$/, 'Yahoo', 'Search'],
  [/(^|\.)ecosia\.org$/, 'Ecosia', 'Search'],
  [/^search\.brave\.com$/, 'Brave Search', 'Search'],
  [/(^|\.)instagram\.com$/, 'Instagram', 'Social'],
  [/(^|\.)facebook\.com$|^fb\.(com|me)$/, 'Facebook', 'Social'],
  [/(^|\.)tiktok\.com$/, 'TikTok', 'Social'],
  [/(^|\.)pinterest\.[a-z.]+$|^pin\.it$/, 'Pinterest', 'Social'],
  [/^t\.co$|(^|\.)x\.com$|(^|\.)twitter\.com$/, 'X', 'Social'],
  [/(^|\.)threads\.(net|com)$/, 'Threads', 'Social'],
  [/(^|\.)reddit\.com$/, 'Reddit', 'Social'],
  [/(^|\.)linkedin\.com$|^lnkd\.in$/, 'LinkedIn', 'Social'],
  [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube', 'Social'],
  [/(^|\.)whatsapp\.com$/, 'WhatsApp', 'Social'],
  [/^chatgpt\.com$|^chat\.openai\.com$/, 'ChatGPT', 'AI assistant'],
  [/(^|\.)perplexity\.ai$/, 'Perplexity', 'AI assistant'],
  [/^claude\.ai$/, 'Claude', 'AI assistant'],
  [/^copilot\.microsoft\.com$/, 'Copilot', 'AI assistant'],
];

// utm_source values, as typed on links the shop shares itself.
const TAGS = {
  hint: ['Drop a hint email', 'Email'],
  instagram: ['Instagram', 'Social'], ig: ['Instagram', 'Social'],
  facebook: ['Facebook', 'Social'], fb: ['Facebook', 'Social'],
  tiktok: ['TikTok', 'Social'],
  pinterest: ['Pinterest', 'Social'],
  whatsapp: ['WhatsApp', 'Social'],
  google: ['Google', 'Search'],
  chatgpt: ['ChatGPT', 'AI assistant'], 'chatgpt.com': ['ChatGPT', 'AI assistant'],
  perplexity: ['Perplexity', 'AI assistant'],
  newsletter: ['Email', 'Email'], email: ['Email', 'Email'],
};

const titleCase = s => s.replace(/(^|[\s._-])([a-z])/g, (m, sep, c) => sep + c.toUpperCase());

/**
 * A readable { source, medium, campaign } for a touch. A utm_source tag wins
 * over the referrer, because the shop put it on the link on purpose (an
 * Instagram bio link, the hint email) while a referrer can be blank or
 * generic. No touch at all means the sale pre-dates tracking or the shopper's
 * browser kept nothing: that is "Not recorded", never "Direct".
 */
export function classifySource(touch) {
  if (!touch) return { source: 'Not recorded', medium: '', campaign: '' };
  const campaign = touch.utmCampaign || '';

  if (touch.utmSource) {
    const known = TAGS[touch.utmSource];
    if (known) return { source: known[0], medium: known[1], campaign };
    const medium = touch.utmMedium === 'email' ? 'Email' : touch.utmMedium ? titleCase(touch.utmMedium) : 'Campaign';
    return { source: titleCase(touch.utmSource), medium, campaign };
  }

  if (touch.ref) {
    const host = touch.ref.replace(/^(www|m|l|lm|mobile)\./, '');
    for (const [pattern, source, medium] of HOSTS) {
      if (pattern.test(host)) return { source, medium, campaign };
    }
    return { source: host, medium: 'Referral', campaign };
  }

  // No referrer: typed in, a bookmark, or an app that hides where the link
  // was (WhatsApp, iMessage and many email apps do).
  return { source: 'Direct', medium: 'Direct', campaign };
}
