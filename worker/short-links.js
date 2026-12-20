// Short addresses for places that show the link itself, such as the Instagram
// bio: robynandgold.com/ig reads better there than a URL full of utm tags.
//
// Each one forwards to a page on the site with a utm_source tag, so Umami and
// the Insights "where buyers found us" tab (worker/sources.js) still credit
// the visit. A 302 rather than a 301, so a browser never caches the target and
// it can be changed here later. The redirect itself carries noindex and is in
// neither the sitemap nor any page, so search engines index the homepage, not
// the short address.
//
// Imports nothing, so the tests can load it without the Stripe SDK.

export const SHORT_LINKS = {
  '/ig': '/?utm_source=instagram',
};

/** A redirect Response for a short address, or null if the path isn't one. */
export function shortLinkRedirect(request) {
  const url = new URL(request.url);
  // Forgive a trailing slash and capitals: people retype what they see.
  const key = url.pathname.replace(/\/+$/, '').toLowerCase();
  const target = SHORT_LINKS[key];
  if (!target) return null;
  return new Response(null, {
    status: 302,
    headers: {
      Location: new URL(target, url.origin).toString(),
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
