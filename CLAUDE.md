# Working on robynandgold.com

Static HTML/CSS/vanilla-JS shop served by one Cloudflare Worker. No framework
and no bundler. The only generated files are the product pages, the sitemap
and the Google feed. `src/data/products.json` is the single source of truth for the
catalogue — every change to it is a commit.

Read `ARCHITECTURE.md` for how the system fits together, `README.md` for
day-to-day catalogue management, `CLOUDFLARE.md` for hosting operations. This
file covers only how to *work on* the repo.

## Branching & PRs

- **Never commit to `main`.** Work on a `claude/<topic>-<suffix>` branch and
  open a PR.
- If the PR for the working branch is already merged, don't stack new commits
  on it. Restart from the latest main, keeping the branch name:
  `git fetch origin main && git checkout -B <branch> origin/main`, then
  force-with-lease on push. Any PR opened after that is a new PR.
- Push with `git push -u origin <branch>`. Retry network failures with backoff.
- There is **no PR template** in this repo.
- Merges are **squash** merges.
- Only open a PR when asked. Pushing a branch can auto-create one — check with
  `list_pull_requests` before creating, or the API returns a 422.
- Merging is what deploys to the live shop. Confirm before merging unless
  already told to.

## Build

```bash
node scripts/build.js     # or: npm run build
```

Regenerates every `src/pages/product/<slug>.html`, `src/sitemap.xml` and
`src/google-feed.xml` from `products.json`. Run it after changing `scripts/build.js` or `products.json`,
and commit the output — the generated pages are tracked.

It also rewrites the **build-managed regions** inside three hand-written pages,
marked `<!-- BUILD:name --> … <!-- /BUILD:name -->`:

| Page | Region | Contents |
| --- | --- | --- |
| `src/pages/shop.html` | `shop-grid` | a card per live piece |
| `src/pages/shop.html` | `shop-jsonld` | `CollectionPage` + `ItemList` |
| `src/pages/archive.html` | `archive-grid` | a card per sold piece |
| `src/index.html` | `featured-grid` | the three featured pieces |
| `src/pages/keepsake-collection.html` | `keepsake-grid` | a card per live keepsake |
| `src/pages/keepsake-collection.html` | `keepsake-count` | "Showing N pieces" |
| `src/pages/keepsake-collection.html` | `keepsake-coming-heading` | the `h1` for the coming-soon state |
| `src/pages/keepsake-collection.html` | `keepsake-head`, `keepsake-og`, `keepsake-twitter` | the `<title>`, meta description, social tags and (when live) `ItemList`, worded for whichever state is in play |

Each page's own inline JS overwrites the grid's `innerHTML` on load, so
shoppers get the interactive version; the pre-rendered markup exists so
crawlers that don't execute JavaScript (Bingbot, GPTBot, ClaudeBot,
PerplexityBot, Applebot) still see a link to every product page. Edit around
the markers freely, but don't delete them — the build throws if a region is
missing. Everything outside a marked region is still hand-edited.

Expect noise in the diff: `priceValidUntil` is stamped as today + 1 year, so
all 57 product pages change on any run. That's normal, and the
`convert-videos` Action does the same after each publish.

The keepsake page is the one that needs more than a region. It holds both
its states — the collection and the "coming soon" card — and swaps them in JS,
so the build also sets `hidden` on whichever is not in play (`setHidden()`) and
writes the `h1` into the state that is. That keeps exactly one `h1` in the
document and means a crawler which runs no JavaScript sees the real collection.

Nothing else builds. CSS and page HTML are edited directly.

## Tests

```bash
npm test               # everything, ~60s
npm run test:unit      # logic, catalogue, security — instant, no browser
npm run test:integration   # real pages in Chromium
```

Node's built-in runner; no dependencies. 328 tests in `tests/`:

- **`unit.test.mjs`** — the listed/buyable split, sale pricing, postage
  zones, the published `sku`, and catalogue integrity (unique slugs, media
  present on disk, no piece both sold and dropping later, the featured cap).
- **`security.test.mjs`** — the VIP early-purchase gate, page hygiene
  (one title, one `h1`, no skipped heading levels, no duplicate ids,
  canonical-or-noindex, the same footer links on every page), and that every
  generated product page matches its catalogue entry.
- **`integration.test.mjs`** — Chromium against a local server: pages load
  without errors, shop filters and sorting, the desktop shop's alignment and
  the header's link row (measured in pixels), the cart, the postage quote,
  drops, sales, navigation consistency, no sideways scroll on a phone, and
  every sitemap URL resolving.

Run them after touching pricing, postage, drops, the catalogue or
`build.js`. Three invariants they exist to protect: `priceNow()` in
`src/js/products.js` must agree with `priceFor()` in `worker/pricing.js`,
`isListed()`/`isScheduled()`/`isReserved()` in `src/js/products.js` must agree
with the copies in `scripts/build.js`, and `saleRunning()` in
`src/js/banners.js` must agree with both copies of `saleActive()`. The postage prose on the FAQ and Terms
pages is checked against `SHIPPING_ZONES` the same way.

Integration tests need Playwright (global install at
`/opt/node22/lib/node_modules/playwright`). Without it those tests skip rather
than fail. The Worker's endpoints are stubbed by the test server, and
third-party requests (fonts, analytics) are ignored — they're blocked in the
sandbox and say nothing about the site.

## Deploy

- Every push to `main` triggers **Cloudflare Workers Builds**
  (`npx wrangler deploy`). Live in ~2–3 minutes.
- Failsafe: the **Deploy to Cloudflare (failsafe)** Action, run by hand, for
  when Cloudflare's build queue is stuck.
- `convert-videos.yml` fires on pushes touching `incoming/**`,
  `src/images/products/**` or `src/data/products.json`, and every Monday at
  00:10 UTC for the featured rotation — it transcodes video,
  shrinks photos, reruns the build, and pushes an auto-build commit.
- Rollback: Cloudflare keeps prior Worker versions; code rollback is
  `git revert`.

## Cloudflare configuration — the one rule that bites

**Bindings belong in `wrangler.toml`, never only in the dashboard.** Every
deploy pushes that whole file, so a dashboard-added binding is silently
stripped at the next publish.

This has already happened once: the D1 views database was bound in the
dashboard on 13 Aug 2026 and wiped ~7 minutes later by the next auto-build.
The admin "Most viewed" tab kept showing its Umami baseline, so nothing looked
broken for six days. `[[d1_databases]]` is now in `wrangler.toml` (`DB` →
`robynandgold-views`).

**Secrets are the opposite** — `STRIPE_SECRET_KEY`, `GITHUB_TOKEN`,
`ADMIN_PASSWORD`, `RESEND_API_KEY`, `VIP_SECRET` etc. live in the dashboard
only, survive deploys, and must never be committed. Database IDs are not
secrets and are fine in config.

## The repo is public

`raw.githubusercontent.com` serves `products.json` unauthenticated — the
Worker's checkout even falls back to it — so **anything committed here is
public**, and anything under `src/` is served from the site as well. Private
commercial data therefore never goes in the catalogue or the repo: buying
prices live in the `product_costs` table in D1, behind `/api/costs` and the
admin password. Apply the same rule to anything else that would expose
margins, suppliers or customers.

## Site-wide edits

The pages are hand-written and repetitive. A change to the header or footer
must be applied in **all** of these, or pages will disagree:

- `src/index.html`
- `src/pages/*.html` (shop, keepsake-collection, archive, about, care, cart,
  contact, faq, returns, terms, success, vintage-ring-guide, ring-size-guide,
  add-product)
- the template inside `scripts/build.js` — then rebuild for the product pages

Nav hrefs are relative and differ per file (`shop.html` vs `pages/shop.html` vs
`../shop.html`) — match the neighbouring links rather than pasting one form
everywhere. `add-product.html` intentionally carries a shorter nav.

Every one of those pages also loads `js/banners.js` before `</body>` (relative
path per file, as with the nav) — a new hand-written page needs that line or it
will be the only page that doesn't announce a sale.

The single `.nav-left` element is the desktop menu row *and* the mobile
hamburger panel, so one link addition covers both. The desktop header is
stacked (brand above a centred link row) specifically so the logo stays
centred as links are added. The cart sits at the right-hand end of the link
row, and the row keeps space clear for it at both ends; below 768px the links
close up so they stay on one line. Header styling for the desktop lives in
`@media (min-width: 641px)` blocks, because the phone menu reuses `.nav-left`
and would otherwise pick up the row's hairline and padding. A sixth link will
need the spacing re-checked: the integration tests fail if the links wrap or
touch the cart at any width from 646px up.

On a wide screen (901px+) the shop puts everything on one left edge: the
heading sits in the grid's first column with the intro across the other two,
and the filter box is lifted by CSS grid into a bar beside the piece count.
The filter box is **not** moved in the markup — phones and tablets keep the
stacked layout with the box above the grid, from the same HTML. Keep the
intro's column gap equal to `.product-grid`'s (1.9rem) or the paragraph stops
lining up with the cards; a test measures it in pixels.

## products.json

Fields: `id`, `name`, `slug`, `description`, `size`, `price`, `currency`,
`featured`, `category`, `available`, `createdAt`, `images`, `videos`, plus
optional `soldAt`, `dropAt`, `keepsake`, `wasPrice`.

- `available: false` → sold. Page stays live showing SOLD, appears in Archive.
  It also stays in the sitemap (low priority), and its title gains "(Sold)".
- `wasPrice` → the piece is reduced: `price` is the new, charged price and
  `wasPrice` the old one, shown struck through with the % off. Never put the
  original in `price`. It doesn't stack with a site-wide sale (the lower price
  wins), and `src/js/product-page.js` and `scripts/build.js` each carry a copy
  of the markup, as product pages don't load `products.js`. Promo codes are off
  when a reduced piece is in the bag.
- `reserved: true` → on hold for a buyer. The piece **stays in the shop** with
  a "Reserved" tag and no way to buy it, and reaches the Archive only when it
  is actually ticked Sold — so a hold that falls through is undone by unticking
  one box, with nothing to relist. `isListed()` is unchanged by it;
  `isPubliclyLive()` is false. Reserved and sold are mutually exclusive (the
  admin page clears one when you tick the other), and Reserved wins the card
  badge over a pending drop. Refused in `worker/checkout.js` **before** the VIP
  gate: an early-access link is permission to buy ahead of a drop, never
  permission to take a piece somebody else is holding.
- `featured: true` → *pinned* to the homepage, capped at 3 (enforced in the
  admin page). Slots not pinned are filled by a weekly rotation through
  buyable pieces, turning over Monday 00:00 Irish time: `homepagePicks()` in
  `src/js/products.js`, mirrored in `scripts/build.js` (a unit test checks they
  agree). `convert-videos.yml` also runs on a Monday cron to rebuild, which
  pushes an auto-build commit and so a deploy each week.
- `dropAt` → ISO UTC instant. The piece is shown before it drops with a
  "Drops <date>" badge and no way to buy it; `previewDrop: false` keeps it
  hidden until the moment it drops instead. `isListed()` (shown) and
  `isPubliclyLive()` (buyable) are different questions — don't collapse them,
  and both are mirrored in `scripts/build.js`.
- `id` is the slug, and keys the cart, Stripe's session metadata and the
  `product_costs` rows in D1 — renaming one orphans a piece's history, so
  don't. Google caps a Product's `sku` at 50 characters and rejects the whole
  item above it, so `skuFor()` in `scripts/build.js` trims the *head* of a long
  id and keeps its trailing token (the part that disambiguates two similar
  names). Nothing to do when adding a long name; a unit test checks every
  published sku fits and stays unique.
- `keepsake: true` → also listed on the Keepsake collection page; the piece
  still appears in the shop. The page shows a "coming soon" dictionary card
  while no live keepsake exists and becomes the grid when one is added, so
  launching it needs no code change — but it is the *build* that picks the
  state, so run the build after ticking the first or unticking the last one.
- Every piece needs at least one entry in `images`. A video-only piece
  publishes a Product with no image, which Google requires; a unit test fails
  on it. `ffmpeg -ss 1 -i <video> -frames:v 1 -vf scale=1000:-2` lifts a
  usable still out of the clip.

## Postage

`SHIPPING_ZONES` in `worker/shipping.js` is the only place a rate is written
down (cents; `0` would be free). Ireland €10, UK/Europe €15, rest of world €35.
That file deliberately imports nothing so the tests can load it without the
Stripe SDK — the same reason `worker/pricing.js` exists.

Stripe's payment page shows every rate it is handed and does **not** match them
to the address the shopper types, so the destination is settled *before* the
session is created: the cart asks `GET /api/shipping` for the table, the
shopper picks a country, and that country is posted to
`/api/create-checkout-session`, which offers that one rate. Cloudflare's
`request.cf.country` is only the fallback for when the cart couldn't reach the
endpoint, and with no country at all all three tiers are offered. The webhook
cross-checks the paid rate against the real delivery country afterwards and
emails the shop on a shortfall.

Stripe promotion codes (the admin page's codes, typed on Stripe's page) only
ever discount line items, never postage. A cart-side free postage code was
built and then removed at the owner's request (PR 136 and its revert): the
shop doesn't want a code field on the site.

The rates are also written out as prose on the FAQ and Terms pages; a unit test
fails if those stop matching `SHIPPING_ZONES`, so change both or neither.

`src/data/sale.json` sits alongside it: a site-wide percentage with a start and
end. Prices in the catalogue are never rewritten for a sale — the shop and
`worker/pricing.js` both apply the percentage at render/charge time, so it
ends by itself. If you change one side of that calculation, change the other:
`priceNow()` in `src/js/products.js` and `priceFor()` in `worker/pricing.js`
must agree, or the till and the shelf disagree. `npm run test:unit` checks
exactly that against a shared table of cases.

`src/google-feed.xml` is the product feed Google Merchant Center fetches
(`renderFeed()` in `scripts/build.js`). Sold and undropped pieces are left out,
and a dropped piece joins at the next build. The `google-site-verification` tag
in `src/index.html` holds the site's claim there: don't remove it. `src/llms.txt`
repeats the postage rates and the returns policy, so change it with them.

`src/data/notice.json` is the banner message above the header (`message`,
`startsAt`, `endsAt`), written by the admin page's Discounts tab, which reads it
back from GitHub, not the live site, which lags a save by a deploy.

Writes come from three places — the admin page, the Stripe webhook (marking
sold), and hand edits. Keep the shape identical across all three.

## Local preview

```bash
npm start                 # npx serve src -l 3000
npx wrangler dev          # only when working on worker/ endpoints
```

Chromium for screenshots is at `/opt/pw-browsers` with Playwright installed
globally (`/opt/node22/lib/node_modules/playwright`) — never run
`playwright install`.

The dev sandbox **cannot reach robynandgold.com** (network policy returns 403
via the proxy), so a deploy can't be verified from here. Check the Cloudflare
dashboard or ask, rather than claiming a deploy is live.

## Gotchas

- Client-side JS is duplicated between pages by design (each page has its own
  inline loader with a `ProductsAPI` fallback). Follow the local pattern rather
  than centralising. The one exception is the band above the header: the sale
  announcement lives in `src/js/banners.js`, which every page loads, because it
  has no page-specific behaviour to follow.
- The size chart in `src/pages/ring-size-guide.html` uses the same UK to US
  steps as the admin page's size dropdown (UK N = US 6.75); a unit test checks
  it against every listing. The two guide pages repeat the returns and stone
  testing wording from the FAQ, so change them together.
- `src/js/products.js` has no trailing newline; leave it alone.
- `src/pages/product-detail.html` is not a page — it's a `noindex` redirect
  shim forwarding old `product-detail.html?slug=…` links to the generated
  pages. It has no header or footer, so skip it on site-wide edits, and don't
  delete it: bookmarked and shared links still land there.
- Payment Links sold in DMs bypass the webhook: no auto-sold, no confirmation
  email. Untick availability by hand after one.
- Carts don't reserve stock; checkout sessions expire after 35 minutes.
- Some live pieces are lab-grown, and the Terms promise to say so in each
  listing. So no page may claim the shop's diamonds are natural across the
  board — in its copy or its meta description — without "unless otherwise
  stated"; a security test fails on it.
- Where a buyer found the shop: `banners.js` (the one script on every page)
  keeps a first-touch note in `localStorage` (`rg_source`: referrer host,
  utm tags, time; 90 days), checkout sends it, `worker/checkout.js` copies it
  into the Stripe session metadata (`src_*`), and `/api/sources` reads it back
  off completed sessions for the Insights tab. Labels ("Instagram", "Google")
  are worked out at read time in `worker/sources.js`, so improving them
  relabels past sales. The Terms "How you found us" paragraph describes it:
  change both together.
- On the homepage the phone's floating "Explore the collection" stays hidden
  until the hero's own button has scrolled off the top, and is checked on
  every scroll (an IntersectionObserver misses a jump back to the top, which
  is what tapping an iPhone's status bar does).
- `robynandgold.com/ig` (the Instagram bio link) is a 302 from the Worker to
  `/?utm_source=instagram`, defined in `worker/short-links.js`. Add another
  short address there; it stays out of the sitemap and sends `noindex`.
- The Christmas quiz (`/christmas-quiz`, PR 150) was taken down on 25 Dec 2026.
  Its page and browser tests are in git history if it runs again. Still here:
  `src/christmas-quiz-results.html`, a standalone page behind the admin
  password that marks the answers saved in D1 (`quiz_entries`, through
  `worker/quiz.js`) against `src/js/christmas-quiz-questions.js`. What is stored
  is option positions with no quiz id, so new questions would mis-mark the old
  entries. The results page has no header, footer or `banners.js`: skip it on
  site-wide edits, and don't link it, add it to the sitemap or list it in
  `robots.txt`.
