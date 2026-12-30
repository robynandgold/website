# Robyn & Gold — Architecture & Tech Stack

How robynandgold.com works, end to end. Companion docs: `README.md`
(day-to-day usage) and `CLOUDFLARE.md` (hosting operations).

## The stack at a glance

| Layer | Technology | Notes |
|---|---|---|
| Hosting & CDN | **Cloudflare Workers** (with Static Assets) | One Worker serves the whole site and the API |
| Frontend | **Static HTML/CSS + vanilla JavaScript** | No framework, no build step for pages other than product pages |
| Backend | **Worker endpoints** (`worker/*.js`) | Checkout, Stripe webhook, admin login |
| Product data | **`src/data/products.json` in git** | The single source of truth; every change is a commit |
| Payments | **Stripe Checkout** (hosted) | Cards, Apple/Google Pay, Link, Klarna (EU), Amazon Pay; adaptive local-currency pricing |
| Transactional email | **Resend** | Order confirmations + abandoned-checkout recovery, sent as info@robynandgold.com |
| Inbound email | **Cloudflare Email Routing** | info@robynandgold.com forwards to Gmail; replies sent via Gmail "send as" |
| Analytics | **Umami** (Umami Cloud) | Cookieless; custom events: Add to cart, Remove from cart, Begin checkout, Purchase |
| Tests | **Node's built-in runner + Playwright** | 133 unit, security and integration tests in `tests/`; `npm test` |
| CI / automation | **GitHub Actions** | Media conversion + page generation pipeline, failsafe deploy |
| Source & catalogue history | **GitHub** (`robynandgold/website`) | Also acts as the "database API" — the Worker and admin page read/write the catalogue through GitHub's API |
| DNS / domain / email DNS | **Cloudflare** | A/CNAME to the Worker, MX for Email Routing, DKIM for Resend |

There is no traditional database and no server to maintain. State lives in
two places only: **git** (catalogue, media, code) and **Stripe** (orders,
customers, payments).

## How the pieces fit together

```mermaid
flowchart LR
  subgraph Visitor
    B[Browser]
  end
  subgraph Cloudflare
    W[Worker<br/>static assets + /api/*]
  end
  subgraph GitHub
    R[(Repo<br/>products.json, media, pages)]
    A[Actions:<br/>convert, shrink, build]
  end
  S[Stripe]
  E[Resend]

  B -->|pages, images, videos| W
  B -->|/api/create-checkout-session| W
  W -->|availability + price check| R
  W -->|create session| S
  S -->|hosted checkout| B
  S -->|webhooks: completed / expired| W
  W -->|mark sold commit| R
  W -->|confirmation & recovery emails| E
  R -->|push to main| A
  A -->|auto-build commit| R
  R -->|Workers Builds deploy| W
```

## The Worker (`worker/`)

`worker/index.js` routes the POST endpoints below and serves everything else
from `src/` via the assets binding. `/api/vip-link`, `/api/insights` and
`/api/costs` are all gated on `ADMIN_PASSWORD` with the same constant-time
compare; `/api/view` is public and writes nothing but a daily tally.

- **`/api/create-checkout-session`** (`checkout.js`) — builds a Stripe
  Checkout session. Security model: the request body is only trusted for
  *which* product IDs are wanted; **names, prices and currency always come
  from the live catalogue** (fetched from GitHub), quantity is forced to 1,
  and if the catalogue can't be loaded it fails closed. Sessions expire
  after **35 minutes** (so an abandoned checkout doesn't sit on a
  one-of-a-kind piece) with Stripe recovery links enabled. Postage tiers
  (`worker/shipping.js`): Ireland €10, UK/Europe €15, rest of world €35.
- **`/api/webhook`** (`webhook.js`) — Stripe webhook (async signature
  verification via Web Crypto). Handles:
  - `checkout.session.completed` → marks the piece(s) sold by committing
    `available: false` to products.json via the GitHub API, then sends the
    buyer a **branded order confirmation** (Resend).
  - `checkout.session.expired` → sends a single **abandoned-checkout
    recovery email** with Stripe's resume link — but only if the shopper
    entered an email, and never if the piece has since sold.
- **`/api/admin-token`** (`admin-token.js`) — login for the publish page.
  Verifies `ADMIN_PASSWORD` (constant-time compare), then **validates the
  GitHub token against GitHub before handing it out** — including a Git
  Data API probe, because fine-grained tokens pass basic checks but fail
  large-file uploads. Returns precise, human-readable failure reasons.
- **`/api/promos`** (`promos.js`) — creates, lists and switches off **Stripe
  promotion codes** from the admin page. Deliberately Stripe-native: the
  shopper types the code into Stripe's checkout (`allow_promotion_codes` in
  `checkout.js`) and Stripe validates it, applies the percentage, enforces the
  expiry and counts redemptions. No discount is ever computed from anything the
  browser sends, so a bug here cannot mis-charge an order — the worst case is a
  code that doesn't exist. `allow_promotion_codes` is set to `!saleActive(sale) && !anyReduced`,
  so while a sale is running, or a piece in the bag has its own reduction, Stripe doesn't offer the code field at all — a code
  can never be stacked on an already-reduced price, however checkout is
  reached.
- **`/api/abandoned`** (`abandoned.js`) — checkouts started and never paid
  for, listed straight from Stripe (`status: 'expired'`) rather than stored
  here. A session already carries `metadata.product_ids` from `checkout.js`,
  so Stripe is both source of truth and history, and the view works
  retroactively over sessions that pre-date the endpoint. The Sales tab groups
  them by piece — the same ring left three times is the signal worth seeing.
- **`/api/shipping`** (`shipping-api.js`) — the postage table plus the
  visitor's country, and the only `GET` endpoint on the Worker. It exists so
  the cart can quote postage *before* checkout: Stripe's payment page shows
  whatever rates it is handed without matching them to the address typed into
  it, so the destination has to be settled before the session is created. The
  cart's country picker and the total it shows both read this, which keeps
  `SHIPPING_ZONES` in `worker/shipping.js` the one place a rate is written down
  — change it there and the bag and Stripe both follow. Nothing is gated: the
  rates are public information.
- **`/api/ask`** (`ask.js`) — "Ask about this piece" on a product page: emails
  the question to info@robynandgold.com with reply-to set to the shopper. It
  only ever writes to the shop. Offered on every unsold piece, reserved ones
  included. Capped in the `ask_log` table in D1 (10 a day per connection, 100
  overall) and refused if the database is missing.
- **`/api/hint`** (`hint.js`) — "Drop a hint" on a product page: emails one
  address a photo of the piece and a link to it, via Resend, and sends
  info@robynandgold.com a plain copy (who, to whom, the note) on every hint.
  Because it mails whatever address it's given from the shop's domain, the
  email is fixed: the sender controls two first names (letters, spaces,
  apostrophes and hyphens) and an optional note of up to 200 characters,
  refused if it carries a link, an email address or a phone number, so the
  only link in the email is ours. The piece must be unsold and unreserved, and
  either on sale or previewed ahead of its drop (the email then says when it
  goes on sale); `previewDrop: false` pieces are refused. Sends are capped in the `hint_log` table in
  D1 (5 per sender IP a day, 2 per recipient a day, one per piece per
  recipient a month), which stores only SHA-256 hashes and prunes itself
  after 30 days; without D1 or `RESEND_API_KEY` it refuses rather than send
  uncounted. Same-origin only, with a honeypot field for bots.
- **`/api/costs`** (`costs.js`) — what each piece cost to buy, read and
  written by the admin Sales tab. Stored in the `product_costs` table in D1
  and **never in products.json**: the repository is public and the catalogue
  is served straight off the site, so a `cost` field there would publish the
  shop's margins to anyone who looked. Saving is deliberately decoupled from
  the git commit that publishes a piece — a costs failure reports and moves
  on rather than failing a publish.

## The frontend (`src/`)

- **Pages**: homepage, shop, cart, product pages, policies (terms/returns/
  FAQ/contact/about), admin publish page, order success page.
- **Product pages are pre-rendered HTML** — `scripts/build.js` generates
  one crawlable file per product (title, meta, Open Graph, Product +
  BreadcrumbList JSON-LD, visible content baked in) so search engines and
  AI crawlers need no JavaScript. `product-page.js` only rehydrates the
  carousel and cart buttons.
- **Keepsake collection** (`pages/keepsake-collection.html`): a curated window
  onto the finest pieces. A piece joins it by being ticked *Keepsake
  collection* on the admin page (`keepsake: true`) and still sits in the shop
  alongside everything else — the page gathers them, it doesn't take them away.
  It ships as a "coming soon" dictionary card and becomes the grid as soon as
  one live keepsake exists, so the collection launches without a code change
  (and reverts to the card if the last keepsake sells). Which of the two the
  page ships in is decided by `scripts/build.js`, not only by the page's own
  JS: both states live in the document, and the build hides the one not in
  play and pre-renders the grid, so a crawler that runs no JavaScript sees the
  real collection rather than the placeholder.
- **Reserved** (`reserved: true`): a piece on hold for a buyer. It keeps its
  place in the shop with a "Reserved" tag and no way to buy it, and moves to
  the Archive only when it is actually marked sold — so a hold that falls
  through costs one tick to undo and nothing to relist. Deliberately a
  separate question from `available`: the shop is saying "spoken for", not
  "gone". Enforced in `worker/checkout.js` ahead of the VIP gate, so neither a
  crafted request nor an early-access link can take a held piece.
- **Site-wide sale** (optional): `src/data/sale.json` holds a percentage, a
  label and a start/end instant. Prices are **never rewritten** — the shop, the
  cart, the product pages and `checkout.js` all apply the percentage at the
  moment of asking, so the sale begins and ends on the clock with nothing
  scheduled to run and no way to leave the catalogue in a discounted state.
  `worker/checkout.js` reads the same file from GitHub and charges the reduced
  price; if it can't determine whether a sale is running it **fails closed**
  rather than risk charging full price for something the shop is showing
  reduced. A missing file is a definite "no sale", not an outage. Sold pieces
  in the Archive keep their original prices.
- **Banner** (optional): `src/data/notice.json` holds a message and a start/end
  instant, edited from the admin Discounts tab. `js/banners.js` shows it on every
  page inside that window, so it takes itself down with no deploy.
- **Reduction on one piece** (optional): `price` is always what is charged, and
  `wasPrice` is the old price shown struck through. It never stacks with a
  site-wide sale: `priceFor()` takes the sale off `wasPrice` and charges the
  lower of the two. A sold piece shows only the price it sold at.
  The Discounts tab can end every reduction in one commit; it skips sold pieces.
- **Cart** is `localStorage` (`cart.js`) — one of each piece only, since
  everything is one of a kind. Nothing is reserved until payment.
- **Drops** (optional per piece): a product can carry a `dropAt` (ISO UTC
  instant) set from the add-product page, where the date/time is entered and
  shown in **Irish time** — 5pm typed is 5pm in Ireland, summer or winter. The
  offset is looked up from `Europe/Dublin` via `Intl` rather than hardcoded, so
  the October and March clock changes need no attention; only the stored
  instant is UTC.

  By default a scheduled piece is **shown before it drops**: it appears in the
  shop, its collection and the homepage with a "Drops &lt;date&gt;" badge, its
  own page carries "Available &lt;date&gt; Irish time" in place of the
  Add-to-cart button, and its structured data says `PreOrder` rather than
  `InStock`. Set `previewDrop: false` (untick *Show it on the site before it
  drops*) to keep it hidden until the moment it drops instead — then it's out
  of every listing and the sitemap, as drops used to be.

  Two distinct questions, kept apart in code: `isListed()` decides whether a
  piece is *shown*, `isPubliclyLive()` whether it can be *bought*. Both are
  mirrored in `scripts/build.js` for the pre-rendered grids. Visibility is
  client-side against the current time, so a drop goes live on its own; buying
  is enforced server-side in `worker/vip.js`, so a previewed piece is genuinely
  unbuyable early, not merely missing a button.

- **VIP early access**: the admin can copy a `?vip=<token>` link for a
  scheduled piece (token = HMAC of the product id, signed on the Worker with
  `VIP_SECRET` and minted via `/api/vip-link`, password-gated). That link
  shows an Add-to-cart button before the public drop and the token rides
  through the cart to checkout, where `checkout.js` re-verifies it — so a
  scheduled piece is genuinely unbuyable without a valid token, not just
  hidden in the UI.
- **Grid videos** (`products.js`): an IntersectionObserver starts buffering
  each card's video ~600px before it scrolls into view; the product photo
  overlays the video and is removed only once frames are actually
  rendering, so the photo-to-video handover never flashes.
- **SEO/GEO**: sitemap.xml regenerated per publish, robots.txt explicitly
  welcomes AI crawlers, FAQPage/LocalBusiness/Organization schema.

## The publishing pipeline

Publishing happens from the phone via `/pages/add-product.html`:

1. **Login** — admin password → Worker returns the (validated) GitHub token,
   held in memory only.
2. **Media uploads start immediately** as the files are picked — three at a
   time, as git blobs, with per-file progress. Images upload to
   `src/images/products/`; **raw videos are staged in `incoming/`**, outside
   the deployed assets — straight-off-the-phone files can exceed
   Cloudflare's 25 MiB per-asset limit and would fail the deploy.
3. **Publish** waits for stragglers, then creates **one atomic commit**:
   all media blobs + the products.json change (with not-fast-forward retry
   so concurrent changes — e.g. a sale — are folded in).
4. **GitHub Actions** (`convert-videos.yml`) picks up the push: transcodes
   videos to compressed web mp4 (720p, faststart), shrinks photos over
   600 KB to ≤1600px, regenerates product pages + sitemap, and pushes an
   auto-build commit.
5. **Cloudflare Workers Builds** deploys each push to `main`. Total time
   from tapping Publish to live: ~2–3 minutes.

## Deployment

- **Normal path**: every push to `main` triggers Cloudflare Workers Builds
  (`npx wrangler deploy`, config in `wrangler.toml`).
- **Failsafe**: `deploy.yml` is a manual GitHub Action ("Deploy to
  Cloudflare (failsafe)") that deploys `main` directly from GitHub's
  runners — for days when Cloudflare's build queue is stuck. After using
  it, cancel stale queued Cloudflare builds so they can't later deploy an
  older commit.
- **Rollback**: Cloudflare keeps prior Worker versions (Deployments → roll
  back); code rollback is ordinary `git revert`.

## Stripe

Everything about payments, in one place. The endpoint summaries above say what
each file does; this says what of Stripe is actually in use, and why.

**Hosted Checkout, with no Stripe product catalogue.** Sessions are created by
`worker/checkout.js` (Node SDK v12, running on Workers via
`Stripe.createFetchHttpClient()`). Line items are built inline with
`price_data` / `product_data` from `products.json` at the moment of checkout —
the pieces are never mirrored into Stripe as Products. One source of truth, and
nothing to drift. Each line carries `metadata.product_id` and
`quantity: 1`, because every piece is one of a kind.

The price is always `priceFor(product, sale)` from `worker/pricing.js`: the
catalogue price less any reduction or running sale. **Never anything the browser sent.** If
the catalogue or the sale config can't be read, checkout fails closed rather
than guess.

### What each session is created with

| Option | Why |
|---|---|
| `mode: 'payment'` | One-off purchases; nothing recurring |
| `expires_at` now + 35 min | A lapsed checkout must not sit on a one-of-a-kind piece. Stripe's minimum is 30; the extra 5 covers clock skew |
| `after_expiration.recovery` | Issues the resume link the recovery email sends |
| `allow_promotion_codes: !saleActive(sale) && !anyReduced` | The code field — withdrawn while a sale runs or a reduced piece is in the bag, so a code can't stack on an already-reduced price |
| `shipping_address_collection` | ~200 countries, from `ALLOWED_COUNTRIES` in `worker/shipping.js` |
| `shipping_options` | **One** tier for one destination — the country the shopper chose in the cart, else Cloudflare's `request.cf.country`. Stripe shows every rate it is handed to every buyer without matching them to the address typed in, so offering one avoids a shopper picking the wrong one. With no country at all, all three are offered |
| `metadata` | `product_ids`, plus `sale_percent` when a sale is on and `quoted_for` (the destination the postage was quoted against). This is what makes the abandoned-checkout view possible |
| *(no `payment_method_types`)* | Deliberately omitted so Stripe offers whatever is enabled in the Dashboard, per device and locale |

### Webhooks (`worker/webhook.js`)

Signatures are verified with **`constructEventAsync`** — the async form, because
the Workers runtime has no synchronous crypto. Two events are handled:

- **`checkout.session.completed`** → commits `available: false` to
  products.json via the GitHub API, then sends the order confirmation through
  Resend. Line items are re-read with `listLineItems` and
  `expand: ['data.price.product']` for names and photos, and totals come from
  `session.amount_total`, so any discount or currency conversion is reflected
  without extra work. It also cross-checks `session.shipping_cost` against the
  delivery country and flags a mismatch.
- **`checkout.session.expired`** → one recovery email with Stripe's resume
  link, only if an email was captured and only if the piece hasn't since sold.

### Discounts

- **Promotion codes** (`worker/promos.js`): a `coupons.create` with
  `percent_off` and `duration: 'once'`, wrapped in `promotionCodes.create`
  carrying the customer-facing code, optional `expires_at` and optional
  `max_redemptions`; listed and switched on/off with `promotionCodes.list` and
  `promotionCodes.update`. Stripe validates, applies, expires and counts — no
  discount is ever computed here.
- **Site-wide sales** are *not* Stripe discounts. They're applied to
  `unit_amount` before the session is created (see `sale.json` above), so the
  buyer sees one reduced price rather than a discount line.

### Reading back

`worker/abandoned.js` lists `checkout.sessions.list({ status: 'expired' })` over
a window (90 days by default), reading `metadata.product_ids` to name the
pieces. Stripe is both the source and the history — nothing is stored here, and
the view works over sessions that pre-date the endpoint.

### Set in the Dashboard, not in code

Enabled payment methods (cards, Apple/Google Pay, Link, Klarna, Amazon Pay),
adaptive pricing for local currencies, and the webhook endpoint itself. Klarna
is Europe-only on this Irish entity. Four Worker secrets are involved:
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CURRENCY` (`eur`) and
`SITE_URL` (success/cancel URLs).

### What Stripe doesn't see

A **Payment Link** sent in a DM carries no product metadata: the sale doesn't
auto-mark the piece sold, no confirmation email is sent, and it never appears
in the abandoned-checkout view. Those sales are recorded by ticking **Sold** on
the admin page.

## Email

- **Outbound (transactional)**: Resend, sending as
  `Robyn & Gold <info@robynandgold.com>` (domain verified via DNS in
  Cloudflare). Two emails exist, both templated inline in
  `worker/webhook.js`, both styled to the site (logo, parchment palette,
  serif): the **order confirmation** (name, piece photo, totals, shipping
  address) and the **recovery email** (resume-checkout button, piece photo,
  quiet Klarna line). Both no-op harmlessly if `RESEND_API_KEY` is unset.
- **Inbound**: Cloudflare Email Routing forwards info@robynandgold.com to
  Gmail; replies are sent as info@ via Gmail's "Send mail as" (SMTP +
  app password).

## Secrets & configuration

**Worker secrets** (Cloudflare → Workers & Pages → website → Settings →
Variables and Secrets):

| Name | Used by | Purpose |
|---|---|---|
| `STRIPE_SECRET_KEY` | checkout, webhook | Stripe API |
| `STRIPE_WEBHOOK_SECRET` | webhook | Signature verification |
| `STRIPE_CURRENCY` | checkout | Default currency (`eur`) |
| `SITE_URL` | checkout | Success/cancel URLs |
| `GITHUB_TOKEN` | webhook, admin login | **Classic** token, `repo` scope — fine-grained tokens fail the Git Data API used for video uploads |
| `ADMIN_PASSWORD` | admin login | Publish-page password |
| `RESEND_API_KEY` | webhook | Confirmation + recovery emails |
| `VIP_SECRET` | checkout, vip-link | Signs per-piece early-access (drop) links; unset → early purchase is never allowed |

**Worker bindings** (Cloudflare → Workers & Pages → website → Settings →
Bindings):

| Binding | Type | Purpose |
|---|---|---|
| `DB` | D1 database | First-party product-page view counts (`product_views`) for the admin "Most viewed" tab, and buying prices (`product_costs`) for the Sales tab. Both tables are created on first write. |

**The views database** (free tier): the D1 database `robynandgold-views` is
bound as `DB` in `wrangler.toml`, so it ships with every deploy. Keep it there
rather than in the dashboard — `npx wrangler deploy` pushes the whole config, so
a dashboard-only binding is dropped on the next publish and counting stops
without any visible sign beyond the tab going stale. The `product_views` table
is created automatically on the first view. If `DB` ever goes missing, view
counting no-ops and the "Most viewed" tab shows a "live counting not set up
yet" note — nothing else is affected. No cookies or personal data are stored,
only per-piece daily view totals.

Counting starts when the binding goes live; it doesn't backfill. The tab folds
in the one-time Umami baseline (`worker/views-baseline.js`, snapshotted
13 Aug 2026) for windows of 30 days or longer, so shorter windows show live
counts only.

**GitHub repository secrets** (for the failsafe deploy):
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

## Known behaviours & gotchas

- **Payment Links bypass everything.** A Stripe Payment Link sent in a DM
  carries no product metadata: the sale does **not** auto-mark the piece
  sold, and no confirmation email is sent. After a DM sale, untick
  "available" in the admin page manually.
- **Carts don't reserve.** Availability flips only on payment. Two buyers
  can hold live checkouts for the same piece for up to 35 minutes; first
  to pay wins, the other would need a refund + apology. Accepted risk at
  current volume; true reservations are a possible future build.
- **Recovery emails only reach form-typers.** Stripe records the shopper's
  email pre-payment only when typed into the plain email field; Link-wallet
  users' emails aren't exposed on expired sessions.
- **Klarna is Europe-only for this account** (Irish Stripe entity): IE, UK
  and ~17 European countries, in EUR/GBP/Nordic/CE currencies. US shoppers
  see local USD prices (adaptive pricing) with cards/wallets but no Klarna.
- **Sold pieces stay in products.json** (`available: false`) — their pages
  remain live showing SOLD, preserving SEO equity and the record.
- **Every catalogue change is a git commit**, whether from the admin page,
  a sale webhook, or the media pipeline — `git log` on products.json is the
  full trading history.
