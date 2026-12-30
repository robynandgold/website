/**
 * PRODUCT-PAGE.JS — interactivity for pre-rendered product pages
 * ================================================================
 *
 * Each product page (src/pages/product/<slug>.html) is generated as static
 * HTML by scripts/build.js, with all SEO (title, meta, Open Graph, JSON-LD)
 * and the visible product content baked into the markup. That means search
 * engines and AI crawlers — which often don't run JavaScript — see the full
 * page immediately.
 *
 * This script only *rehydrates* the already-rendered page: it wires up the
 * image/video carousel, the add-to-cart buttons and the "you might also
 * like" row. The product's own data is embedded in the page as JSON
 * (#product-data), so no fetch is needed to render the page itself.
 */
(function () {
  const dataEl = document.getElementById('product-data');
  if (!dataEl) return;

  let currentProduct;
  try {
    currentProduct = JSON.parse(dataEl.textContent);
  } catch (e) {
    return;
  }

  // "Back to shop" names the listing the shopper actually came from: the Sale
  // page, the Keepsake collection or the Archive. Remembered while the
  // shopper hops on through "you might also like", so it still leads back.
  // Falls back to the shop, which is what the pre-rendered link says.
  (function backLink() {
    const link = document.getElementById('back-link');
    if (!link) return;
    const LISTS = {
      shop: 'Back to shop',
      sale: 'Back to sale',
      'keepsake-collection': 'Back to keepsake collection',
      archive: 'Back to archive',
    };
    let from = '';
    try {
      const ref = document.referrer ? new URL(document.referrer) : null;
      const own = ref && ref.origin === location.origin;
      const m = own && ref.pathname.match(/\/pages\/([a-z-]+?)(?:\.html)?$/);
      if (m && LISTS[m[1]]) {
        from = ref.pathname + ref.search;
        sessionStorage.setItem('rg_back', from);
      } else if (own && ref.pathname.includes('/pages/product/')) {
        from = sessionStorage.getItem('rg_back') || '';
      } else {
        // Arrived from anywhere else (homepage, search, Instagram): the shop.
        sessionStorage.removeItem('rg_back');
      }
    } catch (e) { /* no storage or odd referrer: keep the shop */ }
    const m = from.match(/\/pages\/([a-z-]+?)(?:\.html)?(?:\?|$)/);
    if (!m || !LISTS[m[1]]) return;
    link.href = from;
    link.textContent = `← ${LISTS[m[1]]}`;
  })();

  // A `?vip=<token>` link grants early access: it lets this one scheduled piece
  // be bought before its public drop. The token is carried into the cart and
  // re-verified server-side at checkout, so a bogus value just fails there.
  const vipParam = new URLSearchParams(window.location.search).get('vip') || '';
  if (vipParam) currentProduct.vipToken = vipParam;
  const hasEarlyAccess = !!vipParam;

  function formatPrice(price, currency = 'EUR') {
    const symbol = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
    return `${symbol}${Number(price).toFixed(2)}`;
  }

  // A piece scheduled as a drop is not yet purchasable — its drop time is
  // still in the future. dropAt is a UTC instant, so this comparison is
  // timezone-proof; only the displayed wall-clock is Irish.
  function isScheduled(product) {
    if (!product || !product.dropAt) return false;
    const t = Date.parse(product.dropAt);
    return !isNaN(t) && t > Date.now();
  }

  function formatDropTime(iso) {
    const d = new Date(iso);
    return d.toLocaleString('en-GB', {
      timeZone: 'Europe/Dublin', weekday: 'short', day: 'numeric', month: 'long',
      hour: '2-digit', minute: '2-digit'
    }) + ' Irish time';
  }

  // Insert an "early access" note above the buy button for a VIP visitor
  // reaching a scheduled piece before its public drop.
  function markEarlyAccess() {
    const btn = document.getElementById('add-to-cart-btn');
    if (!btn) return;
    const note = document.createElement('p');
    note.className = 'product-detail-oneoff';
    note.style.marginTop = '1.5rem';
    note.style.marginBottom = '0';
    note.textContent = `✦ Early access — yours before the ${formatDropTime(currentProduct.dropAt)} drop`;
    btn.parentNode.insertBefore(note, btn);
  }

  // If this piece hasn't dropped yet, replace the buy controls with a
  // "coming soon" note so it can't be added to the cart before its time —
  // unless the visitor arrived with a valid early-access (VIP) link.
  function applyDropGate() {
    // A reserved piece is not waiting on a date, so the drop note would be
    // the wrong thing to show; its own panel is already on the page.
    if (currentProduct && currentProduct.reserved === true && currentProduct.available !== false) return true;
    if (!isScheduled(currentProduct)) return false;
    // A previewed piece keeps its hint (the email says when it drops) and its
    // question form; one held back with previewDrop: false isn't on show, and
    // /api/hint and /api/ask refuse it.
    if (currentProduct.previewDrop === false) {
      for (const id of ['product-hint', 'product-ask']) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
    }
    if (hasEarlyAccess) { markEarlyAccess(); return false; }
    const label = `Available ${formatDropTime(currentProduct.dropAt)}`;

    const btn = document.getElementById('add-to-cart-btn');
    if (btn) {
      const note = document.createElement('p');
      note.className = 'product-detail-oneoff';
      note.style.marginTop = '1.5rem';
      note.textContent = '✦ ' + label;
      btn.replaceWith(note);
    }
    const message = document.getElementById('cart-message');
    if (message) message.style.display = 'none';

    return true;
  }

  // ---- Carousel (images + videos) ---------------------------------------
  let currentSlideIndex = 0;
  function setupCarousel() {
    const track = document.getElementById('carousel-track');
    if (!track) return;
    const slides = Array.from(track.querySelectorAll('.carousel-slide'));
    if (slides.length === 0) return;

    // Keep the visible slide's video looping. Mobile browsers pause off-screen
    // videos as you scroll; resume the active video whenever the carousel is
    // back in view so it just loops (only the arrows/dots change the slide).
    if ('IntersectionObserver' in window) {
      const keepPlaying = new IntersectionObserver((entries) => {
        entries.forEach(e => {
          if (!e.isIntersecting) return;
          const slide = slides[currentSlideIndex];
          const v = slide && slide.querySelector('video');
          if (v) { const p = v.play(); if (p) p.catch(() => {}); }
        });
      }, { threshold: 0.15 });
      keepPlaying.observe(track);
    }

    if (slides.length <= 1) return;

    const prevBtn = document.getElementById('carousel-prev');
    const nextBtn = document.getElementById('carousel-next');
    const dotBtns = Array.from(document.querySelectorAll('#carousel-dots .carousel-dot'));
    let isAnimating = false;
    const ANIM_MS = 280;

    function updateActive(nextIndex, direction) {
      const prevIndex = currentSlideIndex;
      currentSlideIndex = nextIndex;

      slides.forEach(s => s.classList.remove('active', 'enter-left', 'enter-right', 'exit-left', 'exit-right'));
      dotBtns.forEach((d, i) => d.classList.toggle('active', i === nextIndex));

      const prevSlide = slides[prevIndex];
      const nextSlide = slides[nextIndex];

      const outVideo = prevSlide && prevSlide.querySelector('video');
      if (outVideo) outVideo.pause();

      if (prevSlide && nextSlide) {
        prevSlide.classList.add(direction === 'next' ? 'exit-left' : 'exit-right');
        nextSlide.classList.add(direction === 'next' ? 'enter-right' : 'enter-left');
      }
      if (nextSlide) {
        nextSlide.classList.add('active');
        const inVideo = nextSlide.querySelector('video');
        if (inVideo) inVideo.play();
      }
    }

    function goTo(index, directionHint) {
      if (isAnimating) return;
      isAnimating = true;
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;

      let nextIndex = (index + slides.length) % slides.length;
      const direction = directionHint || (nextIndex > currentSlideIndex ? 'next' : 'prev');

      updateActive(nextIndex, direction);
      setTimeout(() => {
        isAnimating = false;
        if (prevBtn) prevBtn.disabled = false;
        if (nextBtn) nextBtn.disabled = false;
        slides.forEach(s => s.classList.remove('enter-left', 'enter-right', 'exit-left', 'exit-right'));
      }, ANIM_MS);
    }

    if (prevBtn) prevBtn.addEventListener('click', () => goTo(currentSlideIndex - 1, 'prev'));
    if (nextBtn) nextBtn.addEventListener('click', () => goTo(currentSlideIndex + 1, 'next'));
    dotBtns.forEach(d => d.addEventListener('click', () => goTo(parseInt(d.dataset.index))));

    let startX = 0;
    track.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; }, { passive: true });
    track.addEventListener('touchend', (e) => {
      const delta = e.changedTouches[0].clientX - startX;
      if (Math.abs(delta) > 30) goTo(currentSlideIndex + (delta > 0 ? -1 : 1));
    });

    track.setAttribute('tabindex', '0');
    track.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(currentSlideIndex - 1, 'prev'); }
      if (e.key === 'ArrowRight') { e.preventDefault(); goTo(currentSlideIndex + 1, 'next'); }
    });
  }

  // ---- Add to cart ------------------------------------------------------
  function setupAddToCart() {
    // The generated page already leaves the button out for a reserved piece;
    // this is the belt to that's braces, for a page served from cache before
    // the hold was published. Buying is refused server-side regardless.
    if (currentProduct && currentProduct.reserved === true && currentProduct.available !== false) return;
    if (isScheduled(currentProduct) && !hasEarlyAccess) return;
    const btn = document.getElementById('add-to-cart-btn');
    const message = document.getElementById('cart-message');
    if (!btn || !window.CartAPI) return;

    btn.addEventListener('click', () => {
      const result = window.CartAPI.addToCart(currentProduct);
      if (message) {
        message.textContent = result.message;
        message.style.display = 'block';
        message.style.color = result.success ? 'var(--accent)' : 'var(--muted)';
      }
      if (result.success) {
        btn.textContent = 'Go to checkout';
        btn.onclick = () => window.location.href = '../cart.html';
      }
    });
  }

  function setupStickyBar() {
    if (isScheduled(currentProduct) && !hasEarlyAccess) return;
    const bar = document.getElementById('product-sticky-bar');
    if (!bar) return;
    const addBtn = document.getElementById('psb-add-btn');
    // A held piece keeps the bar — it still shows the name and price, as a
    // sold one does — but the button becomes the same label the build would
    // have written. This only bites on a page cached from before the hold was
    // published; buying is refused on the server either way.
    if (currentProduct && currentProduct.reserved === true && currentProduct.available !== false) {
      if (addBtn) {
        const held = document.createElement('span');
        held.className = 'psb-sold';
        held.id = 'psb-reserved';
        held.textContent = 'Reserved';
        addBtn.replaceWith(held);
      }
      bar.hidden = false;
      return;
    }
    if (addBtn && window.CartAPI) {
      addBtn.onclick = () => {
        const result = window.CartAPI.addToCart(currentProduct);
        if (result.success) {
          window.location.href = '../cart.html';
        } else {
          addBtn.textContent = 'In your bag — view';
          addBtn.onclick = () => window.location.href = '../cart.html';
        }
      };
    }
    bar.hidden = false;
  }

  // ---- "You might also like" -------------------------------------------
  async function renderRelated() {
    const section = document.getElementById('related-section');
    const grid = document.getElementById('related-grid');
    if (!section || !grid) return;

    let products = [];
    try {
      const res = await fetch('/data/products.json');
      if (res.ok) products = await res.json();
    } catch (e) { return; }

    const sale = await loadSale();

    // Same category first, then anything else listed. Mirrors relatedTo() in
    // scripts/build.js so this matches the links already in the markup. A
    // piece awaiting its drop belongs here — it's on the shop shelf too — but
    // one held back with previewDrop: false does not.
    const pool = products
      .filter(p => p.slug !== currentProduct.slug && p.available !== false &&
        (!isScheduled(p) || p.previewDrop !== false));
    const others = [
      ...pool.filter(p => p.category === currentProduct.category),
      ...pool.filter(p => p.category !== currentProduct.category)
    ].slice(0, 3);

    if (others.length === 0) { section.hidden = true; return; }

    grid.innerHTML = others.map(product => {
      const price = priceMarkup(priceNow(product, sale), product.currency);
      const video = product.videos && product.videos[0];
      const image = product.images && product.images[0];
      const media = video
        ? `<video src="${video}" class="product-card-image" muted loop playsinline preload="none" ${image ? `poster="${image}"` : ''}></video>`
        : image
          ? `<img src="${image}" alt="${product.name}" class="product-card-image" width="600" height="600" loading="lazy" onerror="this.style.display='none'" />`
          : '';
      return `
        <article class="product-card">
          <a class="product-card-link-wrap" href="${product.slug}.html">
            ${media}
            <div class="product-card-body">
              <h3 class="product-card-title">${product.name}</h3>
              <p class="product-card-price">${price}</p>
              <span class="product-card-link">View details</span>
            </div>
          </a>
        </article>`;
    }).join('');

    grid.querySelectorAll('video').forEach(v => {
      v.muted = true;
      const p = v.play();
      if (p) p.catch(() => {});
    });

    section.hidden = false;
  }

  // Fire-and-forget first-party view ping (no cookies, no personal data) that
  // powers the admin "Most viewed" tab. No-ops server-side until the views
  // database is set up.
  function recordView() {
    try {
      const slug = currentProduct && currentProduct.slug;
      if (!slug) return;
      const body = JSON.stringify({ slug });
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/api/view', new Blob([body], { type: 'application/json' }));
      } else {
        fetch('/api/view', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        }).catch(() => {});
      }
    } catch (e) { /* analytics must never break the page */ }
  }

  // ---- Drop a hint ----------------------------------------------------------
  // Posts the two first names and one address to /api/hint, which checks them
  // again, checks the piece is still for sale, and sends the email.
  function setupHint() {
    const form = document.getElementById('hint-form');
    if (!form) return;
    const status = document.getElementById('hint-status');
    const submit = document.getElementById('hint-submit');
    const say = (text, isError) => {
      status.textContent = text;
      status.classList.toggle('is-error', !!isError);
    };

    // Characters left on the note. The limit is taken from the field itself
    // so the page and the counter can't disagree; the Worker enforces it too.
    const note = form.elements.message;
    const countEl = document.getElementById('hint-count');
    const countN = document.getElementById('hint-count-n');
    const showCount = () => {
      const n = note.value.length;
      countN.textContent = n;
      countEl.classList.toggle('is-near', n >= note.maxLength - 20);
    };
    note.addEventListener('input', showCount);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      if (!data.fromName.trim() || !data.toName.trim()) {
        return say('Please fill in both first names.', true);
      }
      if (!form.elements.toEmail.checkValidity() || !data.toEmail.trim()) {
        return say('Please enter a valid email address for them.', true);
      }

      submit.disabled = true;
      say('Sending…');
      try {
        const res = await fetch('/api/hint', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...data, slug: currentProduct.slug }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || 'Your hint could not be sent. Please try again later.');
        form.reset();
        showCount();
        say(`Hint dropped. We've emailed ${data.toName.trim()} a link to this piece.`);
      } catch (err) {
        say(err.message, true);
      } finally {
        submit.disabled = false;
      }
    });
  }

  // ---- Ask about this piece -------------------------------------------------
  // Posts a name, an address to reply to and a question to /api/ask, which
  // checks them again and emails the shop.
  function setupAsk() {
    const form = document.getElementById('ask-form');
    if (!form) return;
    const status = document.getElementById('ask-status');
    const submit = document.getElementById('ask-submit');
    const say = (text, isError) => {
      status.textContent = text;
      status.classList.toggle('is-error', !!isError);
    };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      if (!data.name.trim()) return say('Please enter your first name.', true);
      if (!form.elements.email.checkValidity() || !data.email.trim()) {
        return say('Please enter a valid email address.', true);
      }
      if (!data.question.trim()) return say('Please type your question.', true);

      submit.disabled = true;
      say('Sending…');
      try {
        const res = await fetch('/api/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...data, slug: currentProduct.slug }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || 'Your question could not be sent. Please email info@robynandgold.com instead.');
        form.reset();
        say(`Thank you. We'll reply to ${data.email.trim()}.`);
      } catch (err) {
        say(err.message, true);
      } finally {
        submit.disabled = false;
      }
    });
  }

  // ---- Reductions and sales -------------------------------------------------
  // A piece's own reduction (`wasPrice`) is baked into the page. A site-wide
  // sale can't be, because it starts and ends on a clock rather than at build
  // time, so when one is running we rewrite the visible prices here — and the
  // JSON-LD offer with them, so a crawler that runs JavaScript doesn't see a
  // price that disagrees with the page. checkout.js charges the same figure.
  let salePromise = null;
  function loadSale() {
    salePromise = salePromise || fetch('/data/sale.json', { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .catch(() => null);
    return salePromise;
  }

  // The percentage off everything right now, or 0. Mirrors saleActive() in
  // products.js, which product pages don't load.
  function salePercent(sale) {
    const percent = Number(sale && sale.percent);
    if (!isFinite(percent) || percent <= 0 || percent >= 100) return 0;
    const now = Date.now();
    if (sale.startsAt && !isNaN(Date.parse(sale.startsAt)) && Date.parse(sale.startsAt) > now) return 0;
    if (sale.endsAt && !isNaN(Date.parse(sale.endsAt)) && Date.parse(sale.endsAt) <= now) return 0;
    return percent;
  }

  // Mirrors priceNow() in products.js: a sale comes off the original price and
  // never stacks on a piece's own reduction; the lower of the two is charged.
  function priceNow(product, sale) {
    let price = Number(product.price) || 0;
    const wasPrice = Number(product.wasPrice);
    const full = isFinite(wasPrice) && wasPrice > price ? wasPrice : price;
    const percent = salePercent(sale);
    if (percent) price = Math.min(price, Math.round(full * (1 - percent / 100)));
    return { price, was: price < full ? full : null };
  }

  function priceMarkup({ price, was }, currency) {
    if (was === null) return formatPrice(price, currency);
    const off = Math.round((1 - price / was) * 100);
    return `<span class="price-was">${formatPrice(was, currency)}</span> ` +
      (off > 0 ? `<span class="price-off">${off}% off</span> ` : '') +
      `<span class="price-now">${formatPrice(price, currency)}</span>`;
  }

  async function applySale() {
    // A sold piece keeps the price it sold at.
    if (currentProduct.available === false) return;
    const current = priceNow(currentProduct, await loadSale());
    // Nothing further off than the page already says.
    if (current.price >= Number(currentProduct.price)) return;

    const currency = currentProduct.currency || 'EUR';
    const reduced = current.price;
    const priceEl = document.querySelector('.product-detail-price');
    if (priceEl) priceEl.innerHTML = priceMarkup(current, currency);
    const psbPrice = document.getElementById('psb-price');
    if (psbPrice) psbPrice.innerHTML = `<span class="price-now">${formatPrice(reduced, currency)}</span>`;

    // Keep the piece's own data in step, so anything added to the cart from
    // this page carries the sale price rather than the printed one.
    currentProduct.price = reduced;

    document.querySelectorAll('script[type="application/ld+json"]').forEach(el => {
      try {
        const ld = JSON.parse(el.textContent);
        if (ld && ld['@type'] === 'Product' && ld.offers) {
          ld.offers.price = reduced;
          el.textContent = JSON.stringify(ld);
        }
      } catch (e) { /* leave malformed blocks alone */ }
    });

    // The sale band itself is rendered by js/banners.js, which this page also
    // loads; only the prices are this file's business.
  }

  function init() {
    const yearEl = document.getElementById('year');
    if (yearEl) yearEl.textContent = new Date().getFullYear();
    setupCarousel();
    applyDropGate();
    // Prices are adjusted before the cart buttons are wired, so a piece added
    // to the basket carries the sale price from the first click.
    applySale().finally(() => {
      setupAddToCart();
      setupStickyBar();
    });
    setupHint();
    setupAsk();
    renderRelated();
    recordView();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
