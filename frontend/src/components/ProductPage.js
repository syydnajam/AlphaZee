import { fetchProductBySlug, fetchProducts, subscribeStockStream } from '../utils/api.js';
import { cart } from '../utils/cart.js';
import { formatVariantStockStatus, formatAggregateStockStatus } from '../utils/stockStatus.js';
import { capabilities } from '../utils/capabilities.js';
import { extractPriceMinor, formatDisplayPrice } from '../utils/money.js';
import { escapeHtml, sanitizeMediaUrl } from '../utils/dom.js';
import { mountProductGallery } from './ProductGallery.js';
import { variantImage, resolveDistinctHoverUrl } from '../utils/productMedia.js';
import { buildLiveLogistics, getCachedStoreSettings, loadPublicStoreSettings } from '../utils/storeLogistics.js';
import { animate } from 'motion';
import { flyToCart } from '../utils/flyToCart.js';
import { trackFunnelEvent } from '../utils/funnelTracker.js';
import { getCustomerAuthState } from '../utils/customerAuth.js';

function safeAnimate(el, keyframes, options) {
  if (!el || typeof el.animate !== 'function') return;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  try {
    animate(el, keyframes, options);
  } catch {}
}

export function createProductPage({ onAddedToCart, onNavigate }) {
  const container = document.createElement('div');
  container.className = 'product-page-container container';

  let currentProduct = null;
  let relatedProducts = [];
  let storeSettings = getCachedStoreSettings();
  let capsState = capabilities.getState();
  let selectedSize = null;
  let selectedColor = null;
  let quantity = 1;
  let isLoading = false;
  let errorMessage = null;
  let gallery = null;
  let ctaObserver = null;
  let mobileBar = null;
  let mobileScrollListener = null;
  let addedTimer = null;
  let loadGeneration = 0;
  let openAccordions = new Set(['description']);

  let unsubscribeCaps = null;
  let unsubscribeStockStream = null;
  let unsubscribeHoldError = null;

  function ensureCapsSubscribed() {
    if (unsubscribeCaps) return;
    unsubscribeCaps = capabilities.subscribe((next) => {
      capsState = next;
      updateLogisticsBlocks();
    });
  }
  ensureCapsSubscribed();

  function ensureHoldErrorSubscribed() {
    if (unsubscribeHoldError) return;
    unsubscribeHoldError = cart.onHoldError(({ variantId, message }) => {
      if (!currentProduct?.variants?.some(v => String(v.id) === String(variantId))) return;
      const errEl = container.querySelector('#pdp-hold-error');
      if (errEl) {
        errEl.textContent = message;
        errEl.hidden = false;
        errEl.style.display = 'block';
      }
      // Refresh product availability from backend after 409 conflict
      if (currentProduct?.slug) {
        fetchProductBySlug(currentProduct.slug)
          .then((fresh) => {
            if (fresh && currentProduct && fresh.id === currentProduct.id) {
              currentProduct = fresh;
              patchLiveStockUI();
            }
          })
          .catch(() => {});
      }
    });
  }
  ensureHoldErrorSubscribed();

  function updateLogisticsBlocks() {
    if (!currentProduct) return;
    const logistics = buildLiveLogistics(storeSettings, capsState);
    const shipLine = container.querySelector('#pdp-logistics-shipping');
    const payLine = container.querySelector('#pdp-logistics-payment');
    const delBlock = container.querySelector('#pdp-accordion-delivery-body');
    if (shipLine) shipLine.textContent = logistics.shippingHeadline;
    if (payLine) payLine.textContent = logistics.paymentHeadline;
    if (delBlock) {
      delBlock.innerHTML = `<p class="product-spec-line"><strong>Dispatch:</strong> <span>${escapeHtml(logistics.dispatchDetail)}</span></p><p class="product-spec-line"><strong>Delivery:</strong> <span>${escapeHtml(logistics.deliveryDetail)}</span></p><p class="product-spec-line"><strong>Returns:</strong> <span>${escapeHtml(logistics.returnDetail)}</span></p>`;
    }
  }

  function updateMetadata(product) {
    if (typeof document === 'undefined') return;
    if (product) {
      document.title = `${product.title} — AlphaZee`;
      let descMeta = document.querySelector('meta[name="description"]');
      if (descMeta) {
        descMeta.setAttribute('content', product.description?.slice(0, 160) || `${product.title} by AlphaZee`);
      }
      let canonical = document.querySelector('link[rel="canonical"]');
      if (!canonical) {
        canonical = document.createElement('link');
        canonical.setAttribute('rel', 'canonical');
        document.head.appendChild(canonical);
      }
      if (typeof window !== 'undefined') {
        canonical.setAttribute('href', `${window.location.origin}/products/${encodeURIComponent(product.slug)}`);
      }
    } else {
      document.title = 'Piece Unavailable — AlphaZee';
      document.querySelector('meta[name="description"]')?.setAttribute('content', 'This product is currently unavailable. Browse the AlphaZee catalog.');
      document.querySelector('link[rel="canonical"]')?.remove();
    }
  }

  function getSelectedVariant() {
    if (!currentProduct?.variants || currentProduct.variants.length === 0) return null;
    if (currentProduct.variants.some(v => v.size) && !selectedSize) return null;
    return currentProduct.variants.find(v => {
      const sizeMatch = !selectedSize || v.size === selectedSize;
      const colorMatch = !selectedColor || v.color === selectedColor;
      return sizeMatch && colorMatch;
    }) || null;
  }

  function render() {
    gallery?.destroy();
    gallery = null;
    if (ctaObserver) {
      ctaObserver.disconnect();
      ctaObserver = null;
    }

    if (isLoading) {
      container.innerHTML = `
        <div class="product-breadcrumb">
          <a href="/" data-nav="/">Home</a>
          <span class="product-breadcrumb-sep">/</span>
          <span>Loading...</span>
        </div>
        <div class="product-page-grid" style="opacity: 0.6;">
          <div class="product-page-gallery">
            <div class="product-gallery-stage catalog-skeleton-card">
              <div class="catalog-skeleton-img" style="width: 100%; height: 100%;"></div>
            </div>
            <div class="product-gallery-thumbs" style="display: flex; gap: 8px; margin-top: 12px; min-height: 64px;">
              <div class="catalog-skeleton-img" style="width: 56px; height: 64px; border-radius: 4px; aspect-ratio: auto; flex-shrink: 0;"></div>
              <div class="catalog-skeleton-img" style="width: 56px; height: 64px; border-radius: 4px; aspect-ratio: auto; flex-shrink: 0;"></div>
              <div class="catalog-skeleton-img" style="width: 56px; height: 64px; border-radius: 4px; aspect-ratio: auto; flex-shrink: 0;"></div>
            </div>
          </div>
          <div class="product-page-details">
            <div class="catalog-skeleton-text" style="width: 30%; height: 20px; margin-bottom: 12px;"></div>
            <div class="catalog-skeleton-text" style="width: 80%; height: 36px; margin-bottom: 16px;"></div>
            <div class="catalog-skeleton-text" style="width: 40%; height: 24px; margin-bottom: 24px;"></div>
            <div class="catalog-skeleton-text" style="width: 100%; height: 48px;"></div>
          </div>
        </div>
      `;
      return;
    }

    if (errorMessage || !currentProduct) {
      container.innerHTML = `
        <div class="product-breadcrumb">
          <a href="/" data-nav="/">Home</a>
          <span class="product-breadcrumb-sep">/</span>
          <span class="product-breadcrumb-current">Product Unavailable</span>
        </div>
        <div class="product-unavailable-view">
          <svg class="product-unavailable-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
          <h1 class="product-unavailable-title">Piece Unavailable</h1>
          <p class="product-unavailable-desc">${escapeHtml(errorMessage || 'The piece you requested could not be found or is no longer active in our catalog.')}</p>
          <a href="/" data-nav="/" class="btn btn-primary" style="display: inline-flex;">
            Explore Available Collection
          </a>
        </div>
      `;
      attachNavLinks();
      return;
    }

    const product = currentProduct;
    const variants = product.variants || [];
    const sizes = variants.some(v => v.size) ? [...new Set(variants.map(v => v.size || '').filter(Boolean))] : [];
    const colors = variants.some(v => v.color) ? [...new Set(variants.map(v => v.color || '').filter(Boolean))] : [];
    const activeVariant = getSelectedVariant();

    const candidates = variants.filter(v => !selectedColor || v.color === selectedColor);
    const availableCandidates = candidates.filter(v => v.availability === 'available');
    const candidatePrices = availableCandidates.map(v => extractPriceMinor(v.price_minor ?? v.price)).filter(p => p !== null);
    const needsSize = sizes.length > 0 && !selectedSize;
    const priceMinor = activeVariant
      ? extractPriceMinor(activeVariant.price_minor ?? activeVariant.price)
      : needsSize && candidatePrices.length ? Math.min(...candidatePrices) : null;
    const displayPrice = formatDisplayPrice(priceMinor);
    const stockInfo = activeVariant
      ? formatVariantStockStatus(activeVariant)
      : (needsSize ? formatAggregateStockStatus(candidates) : formatVariantStockStatus(null));
    const isAvailable = stockInfo.canAdd;

    const safeTitle = escapeHtml(product.title);
    const safeCollection = product.collection_name ? escapeHtml(product.collection_name) : null;
    const shortDesc = typeof product.short_description === 'string' ? product.short_description.trim() : '';
    const fullDesc = typeof product.description === 'string' ? product.description.trim() : '';
    const showShortDesc = Boolean(shortDesc && shortDesc.toLowerCase() !== fullDesc.toLowerCase());
    const logistics = buildLiveLogistics(storeSettings, capsState);
    const hasSizeInfo = Boolean(product.sizing || (Array.isArray(product.measurements) && product.measurements.length > 0));

    const accordionPanel = (key, title, bodyHtml) => {
      const isOpen = openAccordions.has(key);
      return `<div class="product-accordion-item ${isOpen ? 'is-open' : ''}" data-accordion-key="${key}">` +
        `<button type="button" class="product-accordion-trigger" id="pdp-accordion-trigger-${key}" aria-expanded="${isOpen}" aria-controls="pdp-accordion-panel-${key}">` +
          `<span class="product-accordion-title">${title}</span>` +
          `<span class="product-accordion-icon" aria-hidden="true">` +
            `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">` +
              `<line x1="5" y1="12" x2="19" y2="12"></line>` +
              `<line class="accordion-plus-vertical" x1="12" y1="5" x2="12" y2="19"></line>` +
            `</svg>` +
          `</span>` +
        `</button>` +
        `<div class="product-accordion-panel" id="pdp-accordion-panel-${key}" ${isOpen ? '' : 'hidden'}>` +
          `<div class="product-info-content" id="pdp-accordion-${key}-body">${bodyHtml}</div>` +
        `</div>` +
      `</div>`;
    };

    const descBody = `<div class="product-spec-prose">${escapeHtml(fullDesc)}</div>`;
    const materialBody = `<p class="product-spec-line"><strong>Material:</strong> ${product.material ? `<span class="product-spec-prose">${escapeHtml(product.material)}</span>` : '<span class="product-spec-muted">Material composition not verified yet.</span>'}</p>` +
      `<p class="product-spec-line"><strong>Care:</strong> ${product.care ? `<span class="product-spec-prose">${escapeHtml(product.care)}</span>` : '<span class="product-spec-muted">Care instructions not verified yet.</span>'}</p>`;
    const sizingBody = `<p class="product-spec-line">${product.sizing ? `<span class="product-spec-prose">${escapeHtml(product.sizing)}</span>` : '<span class="product-spec-muted">Garment measurements not verified yet. Product-specific sizing table will be published once verified.</span>'}</p>` +
      (Array.isArray(product.measurements) && product.measurements.length > 0 ? `<div class="size-guide-scroll"><table class="size-guide-table"><thead><tr><th>Size</th><th>Chest (in)</th><th>Length (in)</th><th>Shoulder (in)</th></tr></thead><tbody>${product.measurements.map(m => `<tr><td>${escapeHtml(m.size || '')}</td><td>${escapeHtml(m.chest || '—')}</td><td>${escapeHtml(m.length || '—')}</td><td>${escapeHtml(m.shoulder || '—')}</td></tr>`).join('')}</tbody></table></div>` : '');
    const deliveryBody = `<p class="product-spec-line"><strong>Dispatch:</strong> <span>${escapeHtml(logistics.dispatchDetail)}</span></p>` +
      `<p class="product-spec-line"><strong>Delivery:</strong> <span>${escapeHtml(logistics.deliveryDetail)}</span></p>` +
      `<p class="product-spec-line"><strong>Returns:</strong> <span>${escapeHtml(logistics.returnDetail)}</span></p>`;

    container.innerHTML = `
      <nav class="product-breadcrumb" aria-label="Breadcrumb">
        <a href="/" data-nav="/">Home</a>
        <span class="product-breadcrumb-sep">/</span>
        ${safeCollection ? `
          <a href="/#featured" data-nav="/#featured">${safeCollection}</a>
          <span class="product-breadcrumb-sep">/</span>
        ` : ''}
        <span class="product-breadcrumb-current" aria-current="page">${safeTitle}</span>
      </nav>

      <div class="product-page-grid">
        <!-- 58% Gallery Stage -->
        <div class="product-page-gallery" id="product-gallery-host">
          <!-- Mount Product Gallery -->
        </div>

        <!-- 42% Purchase Details -->
        <div class="product-page-details is-sticky">
          ${safeCollection ? `<div class="product-collection-eyebrow">${safeCollection}</div>` : ''}
          <h1 class="product-page-title">${safeTitle}</h1>
          ${showShortDesc ? `<p class="product-short-desc">${escapeHtml(shortDesc)}</p>` : ''}

          <div class="product-price-row">
            <span class="product-page-price price-tabular" id="product-detail-price">${displayPrice}</span>
            <span class="stock-status-pill stock-status-${stockInfo.tone}" id="product-detail-stock" data-stock-status="${stockInfo.status}">
              <span class="stock-status-dot" aria-hidden="true"></span>
              <span class="stock-status-text">${escapeHtml(stockInfo.label)}</span>
            </span>
            ${activeVariant?.sku ? `<span class="product-variant-sku" id="product-detail-sku">SKU: ${escapeHtml(activeVariant.sku)}</span>` : ''}
          </div>

          <!-- Options -->
          <div class="product-options-container">
            ${colors.length > 0 ? `
              <div class="option-group" data-option="color">
                <div class="option-group-header">
                  <span class="option-group-title">Color</span>
                  <span class="option-group-value" id="selected-color-name">${escapeHtml(selectedColor || '')}</span>
                </div>
                <div class="option-chips" role="radiogroup" aria-label="Select color">
                  ${colors.map(col => `
                    <button type="button" 
                      class="option-chip ${selectedColor === col ? 'is-selected' : ''}" 
                      data-option-color="${escapeHtml(col)}"
                      role="radio"
                      aria-checked="${selectedColor === col}"
                      aria-label="Color ${escapeHtml(col)}">
                      <span>${escapeHtml(col)}</span>
                    </button>
                  `).join('')}
                </div>
              </div>
            ` : ''}

            ${sizes.length > 0 ? `
              <div class="option-group" data-option="size">
                <div class="option-group-header">
                  <span class="option-group-title">Size</span>
                  <div class="option-group-meta-right">
                    <span class="option-group-value" id="selected-size-name">${escapeHtml(selectedSize || (sizes.length > 1 ? 'Select a size' : (sizes[0] || '')))}</span>
                    ${hasSizeInfo ? `<button type="button" class="btn-inline-link" id="btn-jump-size-guide">Size guide</button>` : ''}
                  </div>
                </div>
                <div class="option-chips" role="radiogroup" aria-label="Select size">
                  ${sizes.map(sz => {
                    const variantForSize = variants.find(v => v.size === sz && (!selectedColor || v.color === selectedColor));
                    const szAvailable = variantForSize ? variantForSize.availability === 'available' : false;
                    return `
                      <button type="button" 
                        class="option-chip ${selectedSize === sz ? 'is-selected' : ''} ${!szAvailable ? 'is-unavailable' : ''}" 
                        data-option-size="${escapeHtml(sz)}"
                        role="radio"
                        aria-checked="${selectedSize === sz}"
                        aria-label="Size ${escapeHtml(sz)}">
                        ${escapeHtml(sz)}
                      </button>
                    `;
                  }).join('')}
                </div>
                <div id="size-selection-prompt" class="form-error" role="alert" hidden style="margin-top: 8px; font-size: 0.8125rem;">
                  Please select a size before adding to bag.
                </div>
              </div>
            ` : ''}
          </div>

          <!-- Unified Quantity + Primary CTA Row -->
          <div class="product-buy-row">
            <div class="qty-stepper" aria-label="Quantity selector">
              <button type="button" class="qty-btn" id="btn-qty-minus" aria-label="Decrease quantity" ${quantity <= 1 ? 'disabled' : ''}>−</button>
              <input type="text" class="qty-value" id="qty-input" value="${quantity}" readonly aria-label="Quantity" />
              <button type="button" class="qty-btn" id="btn-qty-plus" aria-label="Increase quantity" ${quantity >= 99 ? 'disabled' : ''}>+</button>
            </div>
            <button 
              type="button" 
              class="btn btn-primary btn-add-to-cart" 
              id="btn-add-to-cart"
              ${!isAvailable || priceMinor === null ? 'disabled' : ''}>
              ${isAvailable ? 'Add to Shopping Bag' : stockInfo.ctaLabel}
            </button>
          </div>
          <div id="pdp-hold-error" class="form-error" role="alert" hidden style="margin-top: 8px; font-size: 0.8125rem;"></div>

          <!-- Verified Store Logistics Card -->
          <div class="product-logistics-card" id="product-logistics-summary">
            <div class="product-logistics-row">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                <rect x="1" y="3" width="15" height="13"></rect>
                <polygon points="16 8 20 8 23 11 23 16 16 16 16 8"></polygon>
                <circle cx="5.5" cy="18.5" r="2.5"></circle>
                <circle cx="18.5" cy="18.5" r="2.5"></circle>
              </svg>
              <span id="pdp-logistics-shipping">${escapeHtml(logistics.shippingHeadline)}</span>
            </div>
            <div class="product-logistics-row">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                <polyline points="9 12 11 14 15 10"></polyline>
              </svg>
              <span id="pdp-logistics-payment">${escapeHtml(logistics.paymentHeadline)}</span>
            </div>
          </div>

          <!-- Editorial Hairline Accordions: Description, Material & Care, Sizing, Delivery -->
          <div class="product-info-sections" id="product-accordions">
            ${fullDesc ? accordionPanel('description', 'Description &amp; Details', descBody) : ''}
            ${accordionPanel('material', 'Material &amp; Garment Care', materialBody)}
            ${accordionPanel('sizing', 'Sizing &amp; Fit', sizingBody)}
            ${accordionPanel('delivery', 'Delivery &amp; Returns', deliveryBody)}
          </div>
        </div>
      </div>

      <!-- Related Pieces Host Container -->
      <div id="product-related-host">
        ${renderRelatedHtml()}
      </div>

      <!-- Mobile Sticky Purchase Bar -->
      <div class="mobile-purchase-bar" id="mobile-purchase-bar" aria-hidden="true">
        <div class="mobile-bar-info">
          <span class="mobile-bar-title">${safeTitle}${selectedSize ? ` (${escapeHtml(selectedSize)})` : ''}</span>
          <span class="mobile-bar-price price-tabular">${displayPrice}</span>
        </div>
        <button type="button" class="btn btn-primary mobile-bar-btn" id="btn-mobile-add-to-cart" ${!isAvailable || priceMinor === null ? 'disabled' : ''}>
          ${isAvailable ? 'Add to Bag' : stockInfo.ctaLabel}
        </button>
      </div>
    `;

    // Mount media gallery
    const galleryHost = container.querySelector('#product-gallery-host');
    if (galleryHost) {
      gallery = mountProductGallery(galleryHost, product, activeVariant?.id);
    }

    // Attach option handlers
    attachOptionHandlers();

    // Attach quantity stepper
    attachQuantityHandlers();

    // Attach Add to Cart
    attachAddToCartHandlers();

    // Attach editorial accordions & size guide link
    attachAccordionHandlers();

    // Attach breadcrumb and related links
    attachNavLinks();

    // Setup Mobile Bar Intersection Observer
    setupMobileBarObserver();
  }

  function renderRelatedHtml() {
    if (!relatedProducts || relatedProducts.length === 0) return '';
    return `
      <section class="product-related-section" aria-labelledby="related-products-title">
        <div class="product-related-header">
          <div class="product-related-eyebrow">Curated Pieces</div>
          <h2 class="product-related-title" id="related-products-title">Complete the Silhouette</h2>
        </div>
        <div class="product-related-grid">
          ${relatedProducts.map(p => {
            const pPrice = extractPriceMinor(p.min_price_minor ?? p.min_price);
            const pDisplayPrice = formatDisplayPrice(pPrice);
            const pImg = sanitizeMediaUrl(p.image_url, '');
            const distinctHover = resolveDistinctHoverUrl(p);
            const pHoverImg = distinctHover ? sanitizeMediaUrl(distinctHover, '') : '';
            return `
              <a href="/products/${encodeURIComponent(p.slug)}" data-nav="/products/${encodeURIComponent(p.slug)}" class="product-related-card">
                <div class="product-related-media ${pHoverImg ? 'has-hover' : ''}">
                  ${pImg ? `<img src="${pImg}" alt="${escapeHtml(p.title)}" class="product-related-img product-related-img-primary ${pHoverImg ? 'has-hover' : ''}" loading="lazy" decoding="async" />` : '<div class="product-gallery-neutral-fallback"><span>AZ</span></div>'}
                  ${pHoverImg ? `<img src="${pHoverImg}" alt="${escapeHtml(p.title)} alternate view" class="product-related-img product-related-img-hover" loading="lazy" decoding="async" />` : ''}
                </div>
                <div class="product-related-meta">
                  <h3 class="product-related-card-title">${escapeHtml(p.title)}</h3>
                  <span class="product-related-price price-tabular">${pDisplayPrice}</span>
                </div>
              </a>
            `;
          }).join('')}
        </div>
      </section>
    `;
  }

  function updateRelatedSection() {
    const host = container.querySelector('#product-related-host');
    if (!host) return;
    host.innerHTML = renderRelatedHtml();
    host.querySelectorAll('a[data-nav]').forEach(link => {
      link.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const target = link.getAttribute('data-nav') || link.getAttribute('href');
        if (target && onNavigate) {
          e.preventDefault();
          onNavigate(target);
        }
      });
    });
  }

  function attachNavLinks() {
    container.querySelectorAll('a[data-nav]').forEach(link => {
      link.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const target = link.getAttribute('data-nav') || link.getAttribute('href');
        if (target && onNavigate) {
          e.preventDefault();
          onNavigate(target);
        }
      });
    });
  }

  function attachOptionHandlers() {
    container.querySelectorAll('[data-option-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedColor = btn.dataset.optionColor;
        onVariantOptionsChanged();
      });
    });

    container.querySelectorAll('[data-option-size]').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedSize = btn.dataset.optionSize;
        const prompt = container.querySelector('#size-selection-prompt');
        if (prompt) {
          prompt.hidden = true;
          if (prompt.style && typeof prompt.style === 'object') prompt.style.display = 'none';
        }
        onVariantOptionsChanged();
      });
    });
  }

  function onVariantOptionsChanged() {
    const active = getSelectedVariant();
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (active) url.searchParams.set('variant', String(active.id));
      else url.searchParams.delete('variant');
      window.history.replaceState(null, '', url.pathname + url.search);
    }
    render();
  }

  function attachQuantityHandlers() {
    const minus = container.querySelector('#btn-qty-minus');
    const plus = container.querySelector('#btn-qty-plus');
    const input = container.querySelector('#qty-input');

    minus?.addEventListener('click', () => {
      if (quantity > 1) {
        quantity--;
        if (input) input.value = quantity;
        minus.disabled = quantity <= 1;
        if (plus) plus.disabled = false;
      }
    });

    plus?.addEventListener('click', () => {
      if (quantity < 99) {
        quantity++;
        if (input) input.value = quantity;
        plus.disabled = quantity >= 99;
        if (minus) minus.disabled = false;
      }
    });
  }

  function handleAddToCart(event) {
    const product = currentProduct;
    if (!product) return;
    const holdErrEl = container.querySelector('#pdp-hold-error');
    if (holdErrEl) {
      holdErrEl.hidden = true;
      holdErrEl.style.display = 'none';
      holdErrEl.textContent = '';
    }
    const variants = product.variants || [];
    const sizes = variants.some(v => v.size) ? [...new Set(variants.map(v => v.size || '').filter(Boolean))] : [];

    if (sizes.length > 1 && !selectedSize) {
      const prompt = container.querySelector('#size-selection-prompt');
      if (prompt) {
        prompt.hidden = false;
        if (prompt.style && typeof prompt.style === 'object') prompt.style.display = 'block';
      }
      const sizeGroup = container.querySelector('[data-option="size"]');
      sizeGroup?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      safeAnimate(sizeGroup, { x: [0, -5, 5, -3, 3, 0] }, { duration: 0.26, ease: [0.23, 1, 0.32, 1] });
      return;
    }

    const active = getSelectedVariant();
    if (!active || active.availability !== 'available') return;
    const priceMinor = extractPriceMinor(active.price_minor ?? active.price);
    if (priceMinor === null) return;

    const img = variantImage(currentProduct, active.id);
    const resolvedImageUrl = typeof img === 'string' ? img : (img?.url || currentProduct.image_url || '');

    const added = cart.addItem({
      product_id: currentProduct.id,
      variant_id: active.id,
      title: currentProduct.title,
      slug: currentProduct.slug,
      sku: active.sku,
      price_minor: priceMinor,
      size: active.size,
      color: active.color,
      image_url: resolvedImageUrl,
    }, {}, quantity);

    if (added) {
      trackFunnelEvent('add_to_cart', { productId: currentProduct.id, variantId: active.id });
      const sourceEl = event?.currentTarget || container.querySelector('#btn-add-to-cart');
      flyToCart({ sourceEl, imageUrl: resolvedImageUrl });
    }

    const desktopBtn = container.querySelector('#btn-add-to-cart');
    const mobileBtn = container.querySelector('#btn-mobile-add-to-cart');
    if (desktopBtn) {
      desktopBtn.classList.add('is-added');
      desktopBtn.textContent = 'Added to Bag ✓';
    }
    if (mobileBtn) {
      mobileBtn.classList.add('is-added');
      mobileBtn.textContent = 'Added ✓';
    }
    if (addedTimer) clearTimeout(addedTimer);
    addedTimer = setTimeout(() => {
      addedTimer = null;
      if (desktopBtn) {
        desktopBtn.classList.remove('is-added');
        desktopBtn.textContent = 'Add to Shopping Bag';
      }
      if (mobileBtn) {
        mobileBtn.classList.remove('is-added');
        mobileBtn.textContent = 'Add to Bag';
      }
    }, 1500);

    if (onAddedToCart) {
      onAddedToCart();
    }
  }

  function attachAddToCartHandlers() {
    container.querySelector('#btn-add-to-cart')?.addEventListener('click', handleAddToCart);
    container.querySelector('#btn-mobile-add-to-cart')?.addEventListener('click', handleAddToCart);
  }

  function toggleAccordion(key, forceOpen = null) {
    const item = container.querySelector(`.product-accordion-item[data-accordion-key="${key}"]`);
    if (!item) return;
    const trigger = item.querySelector('.product-accordion-trigger');
    const panel = item.querySelector('.product-accordion-panel');
    const nextOpen = forceOpen !== null ? forceOpen : !item.classList.contains('is-open');
    if (nextOpen) {
      openAccordions.add(key);
      item.classList.add('is-open');
    } else {
      openAccordions.delete(key);
      item.classList.remove('is-open');
    }
    trigger?.setAttribute('aria-expanded', String(nextOpen));
    if (panel) {
      panel.hidden = !nextOpen;
      if (panel.style && typeof panel.style === 'object') {
        panel.style.display = nextOpen ? 'block' : 'none';
      }
    }
  }

  function attachAccordionHandlers() {
    container.querySelectorAll('.product-accordion-trigger').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.closest('.product-accordion-item')?.dataset?.accordionKey;
        if (key) toggleAccordion(key);
      });
    });
    container.querySelector('#btn-jump-size-guide')?.addEventListener('click', () => {
      toggleAccordion('sizing', true);
      const sizingEl = container.querySelector('.product-accordion-item[data-accordion-key="sizing"]');
      sizingEl?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    });
  }

  function setupMobileBarObserver() {
    const mainBtn = container.querySelector('#btn-add-to-cart');
    mobileBar = container.querySelector('#mobile-purchase-bar');
    if (!mainBtn || !mobileBar) return;

    if (typeof window !== 'undefined' && mobileScrollListener) {
      window.removeEventListener?.('scroll', mobileScrollListener);
      mobileScrollListener = null;
    }

    const checkVisibility = () => {
      if (!mainBtn || !mobileBar || typeof mainBtn.getBoundingClientRect !== 'function') return;
      const rect = mainBtn.getBoundingClientRect();
      const scrollY = typeof window !== 'undefined' ? (window.scrollY || 0) : 0;
      const isPast = rect.bottom <= 60 || (rect.top <= 80 && scrollY > 300);
      if (isPast) {
        mobileBar.classList.add('is-visible');
        mobileBar.setAttribute('aria-hidden', 'false');
      } else {
        mobileBar.classList.remove('is-visible');
        mobileBar.setAttribute('aria-hidden', 'true');
      }
    };

    if (typeof IntersectionObserver !== 'undefined') {
      ctaObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (!entry.isIntersecting && entry.boundingClientRect.top <= 100) {
            mobileBar.classList.add('is-visible');
            mobileBar.setAttribute('aria-hidden', 'false');
          } else if (entry.isIntersecting) {
            mobileBar.classList.remove('is-visible');
            mobileBar.setAttribute('aria-hidden', 'true');
          }
        });
      }, { threshold: [0, 0.1] });

      ctaObserver.observe(mainBtn);
    }

    if (typeof window !== 'undefined') {
      mobileScrollListener = checkVisibility;
      window.addEventListener?.('scroll', mobileScrollListener, { passive: true });
    }
    checkVisibility();
  }

  // Bind once: rendering options must not accumulate container listeners.
  container.addEventListener('focusin', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) mobileBar?.classList.add('is-suppressed');
  });
  container.addEventListener('focusout', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) mobileBar?.classList.remove('is-suppressed');
  });

  function patchLiveStockUI() {
    if (!currentProduct) return;
    const variants = currentProduct.variants || [];
    const sizes = variants.some(v => v.size) ? [...new Set(variants.map(v => v.size || '').filter(Boolean))] : [];
    const activeVariant = getSelectedVariant();
    const candidates = variants.filter(v => !selectedColor || v.color === selectedColor);
    const availableCandidates = candidates.filter(v => v.availability === 'available');
    const candidatePrices = availableCandidates.map(v => extractPriceMinor(v.price_minor ?? v.price)).filter(p => p !== null);
    const needsSize = sizes.length > 0 && !selectedSize;
    const priceMinor = activeVariant
      ? extractPriceMinor(activeVariant.price_minor ?? activeVariant.price)
      : needsSize && candidatePrices.length ? Math.min(...candidatePrices) : null;

    const stockInfo = activeVariant
      ? formatVariantStockStatus(activeVariant)
      : (needsSize ? formatAggregateStockStatus(candidates) : formatVariantStockStatus(null));

    const badge = container.querySelector('#product-detail-stock');
    if (badge) {
      badge.className = `stock-status-pill stock-status-${stockInfo.tone}`;
      badge.setAttribute('data-stock-status', stockInfo.status);
      const textEl = badge.querySelector('.stock-status-text');
      if (textEl) textEl.textContent = stockInfo.label;
      else badge.textContent = stockInfo.label;
    }

    const desktopBtn = container.querySelector('#btn-add-to-cart');
    if (desktopBtn) {
      desktopBtn.disabled = !stockInfo.canAdd || priceMinor === null;
      if (!desktopBtn.classList.contains('is-added')) {
        desktopBtn.textContent = stockInfo.canAdd ? 'Add to Shopping Bag' : stockInfo.ctaLabel;
      }
    }

    const mobileBtn = container.querySelector('#btn-mobile-add-to-cart');
    if (mobileBtn) {
      mobileBtn.disabled = !stockInfo.canAdd || priceMinor === null;
      if (!mobileBtn.classList.contains('is-added')) {
        mobileBtn.textContent = stockInfo.canAdd ? 'Add to Bag' : stockInfo.ctaLabel;
      }
    }

    container.querySelectorAll('[data-option-size]').forEach(btn => {
      const sz = btn.dataset.optionSize;
      const variantForSize = variants.find(v => v.size === sz && (!selectedColor || v.color === selectedColor));
      const szAvailable = variantForSize ? variantForSize.availability === 'available' : false;
      btn.classList.toggle('is-unavailable', !szAvailable);
    });
  }

  function handleStockStreamEvent(payload) {
    if (!currentProduct || !Array.isArray(currentProduct.variants) || !payload) return;
    const updates = Array.isArray(payload.variants)
      ? payload.variants
      : (Array.isArray(payload.updates) ? payload.updates : (payload.variant_id ? [payload] : []));
    if (updates.length === 0) return;

    let changed = false;
    for (const upd of updates) {
      if (!upd || upd.variant_id === undefined) continue;
      const target = currentProduct.variants.find(v => String(v.id) === String(upd.variant_id));
      if (!target) continue;
      if (upd.availability !== undefined) target.availability = upd.availability;
      if (upd.stock_status !== undefined) target.stock_status = upd.stock_status;
      else if (upd.stock_tier !== undefined) target.stock_status = upd.stock_tier;
      if (upd.low_stock_count !== undefined) target.low_stock_count = upd.low_stock_count;
      if (upd.cart_held_any !== undefined) target.cart_held_any = upd.cart_held_any;
      changed = true;
    }

    if (changed) {
      patchLiveStockUI();
    }
  }

  async function load(slug, variantIdQuery = null) {
    ensureCapsSubscribed();
    ensureHoldErrorSubscribed();
    capsState = capabilities.getState();
    const currentGen = ++loadGeneration;
    const isSameProduct = Boolean(currentProduct && currentProduct.slug === slug);
    if (!isSameProduct) {
      if (unsubscribeStockStream) {
        unsubscribeStockStream();
        unsubscribeStockStream = null;
      }
      isLoading = true;
      errorMessage = null;
      currentProduct = null;
      relatedProducts = [];
      quantity = 1;
      render();
    }

    try {
      const prod = await fetchProductBySlug(slug);
      if (currentGen !== loadGeneration) return;
      currentProduct = prod;
      if (prod?.id) {
        trackFunnelEvent('product_view', { productId: prod.id });
        if (unsubscribeStockStream) {
          unsubscribeStockStream();
        }
        unsubscribeStockStream = subscribeStockStream(
          `/storefront/stock-stream?product_id=${encodeURIComponent(prod.id)}`,
          handleStockStreamEvent
        );
      }

      // Select initial variant
      const variants = prod.variants || [];
      const sizes = variants.some(v => v.size) ? [...new Set(variants.map(v => v.size || '').filter(Boolean))] : [];
      const colors = variants.some(v => v.color) ? [...new Set(variants.map(v => v.color || '').filter(Boolean))] : [];

      let initialVariant = null;
      if (variantIdQuery) {
        initialVariant = variants.find(v => String(v.id) === String(variantIdQuery));
      }

      if (initialVariant) {
        selectedSize = initialVariant.size || null;
        selectedColor = initialVariant.color || null;
      } else if (!isSameProduct) {
        selectedColor = colors[0] || null;
        const preferredSize = getCustomerAuthState()?.customer?.preferred_size;
        if (preferredSize && sizes.includes(preferredSize)) {
          selectedSize = preferredSize;
        } else {
          // Require deliberate size choice if multiple sizes exist
          selectedSize = sizes.length === 1 ? sizes[0] : null;
        }
      }

      // Fetch related products in background (updates only related container without unmounting stage/gallery)
      fetchProducts({ collectionId: prod.collection_id || null, pageSize: 5 })
        .then(res => {
          if (currentGen !== loadGeneration) return;
          const raw = res?.products || [];
          relatedProducts = raw.filter(p => p.id !== prod.id && p.slug !== prod.slug).slice(0, 4);
          updateRelatedSection();
        })
        .catch(() => {
          // Non-blocking: related products failure does not block primary product view
        });

      // Fetch live store settings and storefront capabilities in background so shipping/COD copy stays accurate
      capabilities.ensureLoaded?.()?.catch?.(() => {});
      if (!storeSettings) {
        loadPublicStoreSettings()
          .then(settings => {
            if (currentGen !== loadGeneration) return;
            if (settings) {
              storeSettings = settings;
              updateLogisticsBlocks();
            }
          })
          .catch(() => {});
      }

      isLoading = false;
      updateMetadata(prod);
      render();
    } catch (err) {
      if (currentGen !== loadGeneration) return;
      isLoading = false;
      errorMessage = err.message || 'Unable to load product information.';
      updateMetadata(null);
      render();
    }
  }

  return {
    element: container,
    load,
    destroy() {
      loadGeneration++;
      if (unsubscribeCaps) {
        unsubscribeCaps();
        unsubscribeCaps = null;
      }
      if (unsubscribeStockStream) {
        unsubscribeStockStream();
        unsubscribeStockStream = null;
      }
      if (unsubscribeHoldError) {
        unsubscribeHoldError();
        unsubscribeHoldError = null;
      }
      if (addedTimer) {
        clearTimeout(addedTimer);
        addedTimer = null;
      }
      gallery?.destroy();
      gallery = null;
      if (ctaObserver) {
        ctaObserver.disconnect();
        ctaObserver = null;
      }
      if (typeof window !== 'undefined' && mobileScrollListener) {
        window.removeEventListener?.('scroll', mobileScrollListener);
        mobileScrollListener = null;
      }
      container.innerHTML = '';
      currentProduct = null;
      mobileBar = null;
    }
  };
}
