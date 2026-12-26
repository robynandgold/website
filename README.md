# Robyn & Gold - Antique Jewellery

An elegant ecommerce site for antique rings and jewellery, featuring a minimalist "old money" aesthetic with parchment backgrounds, gold accents, and refined typography.

**Live Site:** https://robynandgold.com

## Architecture

Full tech-stack documentation, diagrams and data flows: **`ARCHITECTURE.md`**.

- **Platform**: Cloudflare Workers with Static Assets (see `CLOUDFLARE.md` for the full hosting guide)
- **Backend**: One Worker (`worker/index.js`) handles the `/api/*` endpoints
- **Frontend**: Static HTML/CSS/JavaScript served from `src/`
- **Payments**: Stripe Checkout
- **Data**: JSON-based product catalog (`/src/data/products.json`)

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Set Environment Variables

**For Local Development:**

1. Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

2. Edit `.env` and add your Stripe secret key:
```env
STRIPE_SECRET_KEY=sk_test_your_actual_stripe_secret_key
STRIPE_CURRENCY=eur
SITE_URL=http://localhost:8787
```

**For Production (Cloudflare):**

Set variables on the Worker: Cloudflare Dashboard → **Workers & Pages** →
**website** → **Settings** → **Variables and Secrets**. The full list is in
`CLOUDFLARE.md`.

**Important:**
- Never commit `.env` to git (it's in `.gitignore`)
- Use `sk_test_` keys for testing, `sk_live_` for production
- Get your keys from https://dashboard.stripe.com/apikeys

### 3. Run Locally

```bash
npm run dev
```

This starts `wrangler dev` (the Worker + static site) at `http://localhost:8787`.

### 4. Deploy

Push to `main` — Cloudflare builds and deploys automatically. If Cloudflare's
build service is having a bad day, run the **"Deploy to Cloudflare (failsafe)"**
workflow from the repo's GitHub Actions tab.

### 5. Run the tests

```bash
npm test
```

233 checks covering the pricing, the postage, the catalogue, the holds, the
early-purchase gate and the pages themselves. Worth running before a push that touches anything to do with
money, drops or the catalogue. Details in `CLAUDE.md`.

---

## Managing Products

### The easy way: the admin page

Open `https://robynandgold.com/pages/add-product.html`, log in with the admin
password, and fill in the form. Images upload directly; iPhone videos are
staged and automatically converted to compressed web-friendly `.mp4` about a
minute after you publish. Product pages and the sitemap regenerate
automatically, and the site redeploys itself.

### The manual way: edit the JSON

All products are stored in **`/src/data/products.json`**. This is the
**single source of truth** for the inventory.

```json
{
  "id": "unique-product-id",
  "name": "Victorian Ruby Ring",
  "slug": "victorian-ruby-ring",
  "description": "A charming Victorian cluster ring...",
  "size": "UK M / US 6.25",
  "price": 3200,
  "currency": "EUR",
  "featured": false,
  "category": "rings",
  "available": true,
  "images": ["/images/products/victorian-ruby-ring-1.jpg"],
  "videos": ["/images/products/victorian-ruby-ring-1.mp4"],
  "createdAt": "2026-01-01T12:00:00+01:00"
}
```

- Images live in `/src/images/products/` (the pipeline shrinks oversized ones)
- Raw videos go in `/incoming/` — the GitHub Action converts them into
  `/src/images/products/<name>.mp4`
- Commit and push to `main`; the site rebuilds and deploys itself

### Marking a product as SOLD

**Automatic (recommended):** when a customer completes payment, the Stripe
webhook marks the product as sold and commits the change — no action needed.

**Manual:** set `"available": false` on the product in `products.json`, then
commit and push. The product will:
- ✅ Disappear from the shop page
- ✅ Show "SOLD" if accessed directly
- ✅ Prevent adding to cart
- ✅ Keep the data for your records

### Putting a piece on hold

Tick **Reserved — on hold for a buyer** on the admin page. The piece stays in
the shop with a &ldquo;Reserved&rdquo; tag, its price still showing, and no way
to buy it — the checkout refuses it even through a VIP early-access link.

It only moves to the Archive when you tick **Sold**. So if the hold falls
through, untick Reserved and it is back on sale immediately, with nothing to
relist. Ticking Sold clears Reserved for you, and a piece can never be both.

### Featuring a product on the homepage

The homepage shows three pieces, and they change by themselves every Monday at
midnight Irish time. Each week takes the next three from a fixed shuffle of
everything that can be bought now, so every piece gets its turn and a sold,
reserved or not-yet-dropped piece is never rotated in. The choice is the same
on every page load that week.

If a homepage piece sells or is reserved mid-week, only its slot changes: the
next piece in the rotation steps in and the other two stay. New stock joins the
rotation from the following Monday.

To override it for a launch or a gifting date, tick **Pin to homepage** on the
admin page (`"featured": true`). Pinned pieces take the first slots and the
rotation fills whatever is left; pin three and the rotation pauses until one
is unpinned. A pinned piece with a drop is shown ahead of it, badged, as in
the shop. Unpin it afterwards, or it stays there.

The convert-videos Action reruns the build every Monday so the pre-rendered
grid crawlers see moves on too. Shoppers' browsers work the week out for
themselves, so a late run changes nothing for them.

### Running a sale

**Discounts** tab → a percentage, a name shoppers see, an optional start and a
required end (both Irish time). Every available piece then shows the reduced
price with the old one struck through, a band appears above the header, and
checkout charges the reduced price.

The sale stops itself at the end time. No piece's own price is changed, so
there is nothing to undo and no risk of prices staying low — "End it now" just
clears the setting early.

### Changing the banner

**Discounts** tab → **Banner message**: the text in the band across the top of every page, with an
optional start and end (Irish time). With an end it comes down by itself;
without one it stays until you press "Take it down". There is one message at a
time, and it shows on the site two or three minutes after saving. A running
sale announces itself in its own band above this one.

### Reducing one piece

On the admin page, open the piece and fill in **Price reduction**: either a
percentage or the new price, and the other fills itself in. Leave Price as the
original figure. Shoppers see the old price struck through, the percentage off
and the new price, and checkout charges the new price. Clear both boxes to end
it; there is no end date.

To end them all together, use **Remove all reductions** on the **Discounts**
tab. It says how many pieces will go back to their old price before doing
anything. Sold pieces keep the price they sold at.

By hand in `products.json`, `price` is the new price and `wasPrice` the old one.

If a site-wide sale runs at the same time the two don't add together: the sale
is worked out on the original price and the shopper gets whichever is lower.

Irish price reduction rules require the old price shown to be the lowest one
charged for that piece in the previous 30 days. The site doesn't check this.

### Scheduling a drop

Tick **Schedule this piece as a drop** on the admin page and set the date and
time (Irish time). The piece goes on the site straight away with a
&ldquo;Drops&rdquo; tag and no way to buy it, and becomes buyable by itself at
the moment you set — nothing to publish again.

Untick **Show it on the site before it drops** if you'd rather keep it hidden
until then. Either way you can copy a VIP link from the same screen to let one
person buy it early.

### Creating a promo code

**Discounts** tab → code, percentage, optional expiry (Irish time) and optional
maximum uses. The code lives in Stripe, and shoppers enter it on the payment
page; Stripe checks it, applies the discount and counts the uses. Switching a
code off stops it working immediately. Nothing on the site needs republishing.

Codes and a sale never combine: while a sale is running the payment page
doesn't offer the code field, so nobody can take a code off a sale price. The
same applies when a piece with its own reduction is in the bag.

### Changing the postage rates

All three live in one place: `SHIPPING_ZONES` at the top of
`worker/shipping.js`. Amounts are in cents, so `1500` is €15 and `0` is free.

Currently: **€10 within Ireland**, €15 to the UK and Europe, €35 to the rest
of the world.

Editing that one object updates the cart's quote, the total it shows, what
Stripe charges, and the webhook's check that an order didn't underpay its
postage. The prose rates on the FAQ and Terms pages are the one thing it does
*not* update — `npm run test:unit` fails if those stop matching, and tells you
which page to edit.

### Recording what a piece cost you

Fill in **What you paid** on the admin page. It's saved to the Worker's
database, never to `products.json` — the repository and the catalogue are both
public, so a cost field there would publish your margins. The Sales tab uses it
for profit and margin; pieces without one are left out of those figures rather
than counted as free, so you can fill them in gradually.

### Putting a piece in the Keepsake collection

Tick **Keepsake collection** on the admin page (or set `"keepsake": true` in
the JSON). The piece then also lists on `/pages/keepsake-collection.html` —
it stays in the shop as well. Until the first piece is ticked, that page shows
the "coming soon" dictionary card; it turns into the collection on its own once
a piece is in it, and back again if the last one sells. There's no price rule —
the admin page just nudges you when a piece is over €1,000.

---

## Stripe

- **Keys**: Dashboard → Developers → API keys. Set `STRIPE_SECRET_KEY` on the
  Worker (see `CLOUDFLARE.md`).
- **Webhook**: Dashboard → Developers → Webhooks → endpoint
  `https://robynandgold.com/api/webhook`, events `checkout.session.completed`
  (marks items sold + sends the order confirmation) and
  `checkout.session.expired` (sends the abandoned-checkout recovery email).
  Put the signing secret in the Worker's `STRIPE_WEBHOOK_SECRET`.
- **Payment methods** (cards, Apple Pay, Google Pay, Klarna, …) are managed in
  Dashboard → Settings → Payment methods; the checkout offers whatever is
  enabled there.

### Test cards (test mode only)

| Card Number | Scenario |
|-------------|----------|
| `4242 4242 4242 4242` | Successful payment |
| `4000 0000 0000 0002` | Card declined |
| `4000 0025 0000 3155` | Requires authentication |

- **Expiry:** any future date · **CVC:** any 3 digits · **ZIP:** any 5 digits

---

## Project Structure

```
robynandgold/
├── worker/
│   ├── index.js                    # Worker entry / router
│   ├── checkout.js                 # Stripe Checkout endpoint
│   ├── webhook.js                  # Stripe webhook (marks items sold)
│   └── admin-token.js              # Admin login for the publish page
├── incoming/                       # Staged raw videos (converted by CI)
├── scripts/
│   ├── build.js                    # Generates product pages + sitemap
│   └── optimize-media.sh           # One-off media optimizer
├── .github/workflows/
│   ├── convert-videos.yml          # Publish pipeline (convert, shrink, build)
│   └── deploy.yml                  # Manual failsafe deploy
├── src/
│   ├── index.html                  # Homepage
│   ├── css/styles.css              # All styles
│   ├── js/                         # Cart, products, Stripe integration
│   ├── data/products.json          # Product catalog ← SOURCE OF TRUTH
│   ├── pages/                      # Shop, cart, policies, admin, product pages
│   └── images/products/            # Product photos & converted videos
├── wrangler.toml                   # Cloudflare Worker config
├── CLOUDFLARE.md                   # Hosting & operations guide
└── README.md                       # This file
```

---

## Troubleshooting

### Products not displaying
- Check `/src/data/products.json` for syntax errors (missing commas, brackets)
- Verify image paths in products.json match actual files (case-sensitive)
- Open the browser console (F12) for JavaScript errors

### Publish fails with "Bad credentials"
The Worker's `GITHUB_TOKEN` secret is invalid, revoked, or the wrong type.
Generate a new **classic** token with the `repo` scope (fine-grained tokens
pass basic checks but fail the large-file API used for video uploads),
update the secret on the Worker, then log in to the admin page again.

### A new product isn't appearing on the live site
Give the pipeline 2–3 minutes (convert → build → deploy). Then check the
repo's Actions tab and the Worker's build list for a failed run.

### Cart not working
- localStorage must be enabled (not in some private-browsing modes)
- Check the console for JavaScript errors

---

## Support Resources

- **Stripe Documentation:** https://stripe.com/docs
- **Cloudflare Workers Documentation:** https://developers.cloudflare.com/workers/
- **Stripe Support:** https://support.stripe.com

---

## License

© 2026 Robyn & Gold. All rights reserved.
