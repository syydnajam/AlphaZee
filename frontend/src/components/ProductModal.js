import { createOverlay } from '../utils/overlay.js';
import { cart } from '../utils/cart.js';
import { capabilities } from '../utils/capabilities.js';
import { fetchProductBySlug, fetchProductById, subscribeStockStream } from '../utils/api.js';
import { formatVariantStockStatus } from '../utils/stockStatus.js';
import { mountProductGallery } from './ProductGallery.js';
import { variantImage } from '../utils/productMedia.js';
import { extractPriceMinor, formatDisplayPrice } from '../utils/money.js';
import { escapeHtml, sanitizeMediaUrl } from '../utils/dom.js';
import { buildLiveLogistics, getCachedStoreSettings, loadPublicStoreSettings } from '../utils/storeLogistics.js';
import { flyToCart } from '../utils/flyToCart.js';
import { trackFunnelEvent } from '../utils/funnelTracker.js';

export function createProductModal(onAddedToCart) {
  const modalContainer = document.createElement('div');
  modalContainer.className = 'modal-container';
  modalContainer.id = 'product-modal';
  modalContainer.setAttribute('role', 'dialog');
  modalContainer.setAttribute('aria-modal', 'true');
  modalContainer.setAttribute('aria-label', 'Product details');

  let currentProduct = null;
  let storeSettings = getCachedStoreSettings();
  let selectedSize = null;
  let selectedColor = null;
  let isLoading = false;
  let errorMessage = null;
  let activeModalRequestId = 0;
  let gallery = null;
  let unsubscribeModalStream = null;

  function bindModalStockStream(prod) {
    if (unsubscribeModalStream) {
      unsubscribeModalStream();
      unsubscribeModalStream = null;
    }
    if (!prod?.id) return;
    unsubscribeModalStream = subscribeStockStream(
      `/storefront/stock-stream?product_id=${encodeURIComponent(prod.id)}`,
      (ev) => {
        if (!currentProduct || !Array.isArray(ev?.variants)) return;
        let changed = false;
        for (const u of ev.variants) {
          const target = (currentProduct.variants || []).find(v => String(v.id) === String(u.variant_id));
          if (!target) continue;
          if (u.availability !== undefined && target.availability !== u.availability) {
            target.availability = u.availability;
            changed = true;
          }
          if (u.stock_status !== undefined && target.stock_status !== u.stock_status) {
            target.stock_status = u.stock_status;
            changed = true;
          }
          if (u.cart_held_any !== undefined && target.cart_held_any !== u.cart_held_any) {
            target.cart_held_any = u.cart_held_any;
            changed = true;
          }
        }
        if (changed && !modalContainer.hidden) {
          render();
        }
      }
    );
  }

  modalContainer.innerHTML = `
    <div class="drawer-backdrop" style="z-index: 1;"></div>
    <div class="modal-content" style="z-index: 2;">
      <button class="modal-close-btn" id="modal-close-btn" aria-label="Close product details">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </button>

      <div class="product-modal-grid" id="modal-body-content">
        <!-- Rendered dynamically -->
      </div>
    </div>
  `;

  function render() {
    gallery?.destroy(); gallery = null;
    const body = modalContainer.querySelector('#modal-body-content');

    if (isLoading) {
      body.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 48px; text-align: center;">
          <p style="color: var(--color-text-muted); font-size: 1rem;">Loading piece details...</p>
        </div>
      `;
      return;
    }

    if (errorMessage) {
      body.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 32px; text-align: center;">
          <h3 style="font-size: 1.25rem; font-weight: 600; margin-bottom: 8px;">Product Unavailable</h3>
          <p style="color: var(--color-text-muted); font-size: 0.875rem; margin-bottom: 16px;">${escapeHtml(errorMessage)}</p>
          <button class="btn btn-secondary" id="btn-modal-err-close">Close</button>
        </div>
      `;
      body.querySelector('#btn-modal-err-close')?.addEventListener('click', close);
      return;
    }

    if (!currentProduct) return;

    const variants = currentProduct.variants || [];
    const initialVariant = variants.find(v => v.availability === 'available') || variants[0];
    const sizes = variants.some(v => v.size) ? [...new Set(variants.map(v => v.size || ''))] : [];
    const colors = variants.some(v => v.color) ? [...new Set(variants.map(v => v.color || ''))] : [];

    if (variants.length > 0) {
      if (sizes.length > 0 && selectedSize === null) selectedSize = initialVariant.size || '';
      if (colors.length > 0 && selectedColor === null) selectedColor = initialVariant.color || '';
    } else {
      if (sizes.length > 0 && !selectedSize) selectedSize = sizes[0];
      if (colors.length > 0 && !selectedColor) selectedColor = colors[0];
    }

    // Find the active variant strictly matching selectedSize and selectedColor
    const activeVariant = variants.find(v => {
      const sizeMatch = sizes.length === 0 ? true : (v.size || '') === selectedSize;
      const colorMatch = colors.length === 0 ? true : (v.color || '') === selectedColor;
      return sizeMatch && colorMatch;
    }) || (sizes.length === 0 && colors.length === 0 ? variants[0] : null);

    const activePriceMinor = activeVariant
      ? extractPriceMinor(activeVariant.price ?? activeVariant.price_minor)
      : null;
    const hasValidPrice = activePriceMinor !== null;
    const stockInfo = formatVariantStockStatus(activeVariant);
    const isAvailable = stockInfo.canAdd;
    const priceText = activeVariant
      ? (hasValidPrice ? formatDisplayPrice(activeVariant.price ?? activePriceMinor) : 'Price unavailable')
      : 'Combination unavailable';
    const canAddToCart = Boolean(activeVariant && isAvailable && hasValidPrice);
    const statusText = !activeVariant
      ? 'Combination Unavailable'
      : (!hasValidPrice ? 'Price Unavailable' : stockInfo.label);
    const statusTone = !activeVariant || !hasValidPrice ? 'out-of-stock' : stockInfo.tone;
    const ctaText = !activeVariant
      ? 'Unavailable Combination'
      : (!isAvailable ? stockInfo.ctaLabel : (!hasValidPrice ? 'Price Unavailable' : `Add to Cart • ${priceText}`));
    const safeTitle = escapeHtml(currentProduct.title);
    const safeDesc = escapeHtml(currentProduct.description || '');

    body.innerHTML = `
      <div class="modal-img-wrapper"></div>

      <div class="modal-details">
        <span class="stock-status-pill stock-status-${statusTone}" id="modal-stock-status" data-stock-status="${activeVariant ? stockInfo.status : 'out_of_stock'}" style="align-self: flex-start; margin-bottom: 8px;">
          <span class="stock-status-dot" aria-hidden="true"></span>
          <span class="stock-status-text">${escapeHtml(statusText)}</span>
        </span>
        <h2 style="font-size: 1.5rem; font-weight: 700; margin-bottom: 4px;">${safeTitle}</h2>
        <div style="font-size: 1.35rem; font-weight: 700; color: var(--color-accent); margin-bottom: 12px;">
          ${priceText}
        </div>
        ${safeDesc ? `
          <p style="font-size: 0.875rem; color: var(--color-text-muted); line-height: 1.5; margin-bottom: 16px;">
            ${safeDesc}
          </p>
        ` : ''}
        ${['material','care','sizing'].filter(key => currentProduct[key]).map(key => `<div class="product-detail-fact"><h3>${{material:'Material',care:'Care',sizing:'Sizing'}[key]}</h3><p>${escapeHtml(currentProduct[key])}</p></div>`).join('')}

        <!-- Color selector -->
        ${colors.length > 0 ? `
          <div class="option-group">
            <label class="option-label">Color: <strong>${escapeHtml(selectedColor || 'Select color')}</strong></label>
            <div class="option-pills" id="modal-colors-list">
              ${colors.map(col => {
                const isComboAvailable = selectedSize
                  ? variants.some(v => v.size === selectedSize && v.color === col)
                  : true;
                const isSelected = col === selectedColor;
                return `
                  <button 
                    class="option-pill ${isSelected ? 'is-selected' : ''} ${!isComboAvailable ? 'is-unavailable' : ''}" 
                    data-color="${escapeHtml(col)}"
                    style="${!isComboAvailable ? 'opacity: 0.45; text-decoration: line-through;' : ''}">
                    <span>${escapeHtml(col || 'Default')}</span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}

        <!-- Size selector -->
        ${sizes.length > 0 ? `
          <div class="option-group">
            <div style="display: flex; justify-content: space-between; align-items: baseline;">
              <label class="option-label">Size: <strong>${escapeHtml(selectedSize || 'Select size')}</strong></label>
            </div>
            <div class="option-pills" id="modal-sizes-list">
              ${sizes.map(sz => {
                const isComboAvailable = selectedColor
                  ? variants.some(v => v.color === selectedColor && v.size === sz)
                  : true;
                const isSelected = sz === selectedSize;
                return `
                  <button 
                    class="option-pill ${isSelected ? 'is-selected' : ''} ${!isComboAvailable ? 'is-unavailable' : ''}" 
                    data-size="${escapeHtml(sz)}"
                    style="${!isComboAvailable ? 'opacity: 0.45; text-decoration: line-through;' : ''}">
                    ${escapeHtml(sz || 'Default')}
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}

        <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--color-border);">
          <button 
            class="btn ${canAddToCart ? 'btn-primary' : 'btn-secondary'}" 
            id="btn-modal-add-to-cart" 
            style="width: 100%; min-height: 48px;"
            ${!canAddToCart ? 'disabled' : ''}>
            ${escapeHtml(ctaText)}
          </button>
          <div style="display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 0.75rem; color: var(--color-text-muted);">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink: 0;">
              <rect x="1" y="3" width="15" height="13"></rect>
              <polygon points="16 8 20 8 23 11 23 16 16 16 8"></polygon>
            </svg>
            <span id="modal-logistics-line">${escapeHtml(buildLiveLogistics(storeSettings, capabilities.getState()).shippingHeadline)}</span>
          </div>
        </div>
      </div>
    `;

    const imgWrapper = body.querySelector('.modal-img-wrapper');
    if (imgWrapper) {
      gallery = mountProductGallery(imgWrapper, currentProduct, activeVariant?.id);
    }

    // Colors click handling
    body.querySelectorAll('#modal-colors-list .option-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedColor = btn.dataset.color;
        render();
      });
    });

    // Sizes click handling
    body.querySelectorAll('#modal-sizes-list .option-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedSize = btn.dataset.size;
        render();
      });
    });

    // Add to cart click handling
    const modalAddBtn = body.querySelector('#btn-modal-add-to-cart');
    modalAddBtn?.addEventListener('click', () => {
      if (!activeVariant || !isAvailable || !hasValidPrice) return;

      const resolvedImg = sanitizeMediaUrl(variantImage(currentProduct, activeVariant.id));
      const sourceRect = typeof modalAddBtn.getBoundingClientRect === 'function'
        ? modalAddBtn.getBoundingClientRect()
        : null;

      const added = cart.addItem(
        {
          product_id: currentProduct.id,
          slug: currentProduct.slug,
          title: currentProduct.title,
          image_url: resolvedImg,
          price_minor: activePriceMinor,
          variant_id: activeVariant.id,
          sku: activeVariant.sku,
          size: activeVariant.size,
          color: activeVariant.color,
        },
        {},
        1
      );

      close();
      if (added) {
        trackFunnelEvent('add_to_cart', { productId: currentProduct.id, variantId: activeVariant.id });
        flyToCart({ sourceRect, imageUrl: resolvedImg });
      }
      if (onAddedToCart) onAddedToCart();
    });
  }

  async function open(productOrSlug) {
    selectedSize = null;
    selectedColor = null;
    errorMessage = null;

    overlay.open();

    storeSettings = storeSettings || getCachedStoreSettings();
    capabilities.ensureLoaded?.()?.then?.(() => {
      const line = modalContainer.querySelector('#modal-logistics-line');
      if (line) line.textContent = buildLiveLogistics(storeSettings, capabilities.getState()).shippingHeadline;
    })?.catch?.(() => {});
    if (!storeSettings) {
      loadPublicStoreSettings()
        .then(s => {
          if (s) {
            storeSettings = s;
            const line = modalContainer.querySelector('#modal-logistics-line');
            if (line) line.textContent = buildLiveLogistics(storeSettings, capabilities.getState()).shippingHeadline;
          }
        })
        .catch(() => {});
    }

    // If it's a slug or product object missing variants, fetch from API
    const needsFetch = typeof productOrSlug === 'string' || !Array.isArray(productOrSlug?.variants);
    const slug = typeof productOrSlug === 'string' ? productOrSlug : productOrSlug?.slug;
    const thisReqId = ++activeModalRequestId;

    if (needsFetch && (slug || productOrSlug?.id)) {
      isLoading = true;
      render();

      try {
        const fetched = typeof productOrSlug === 'object' && productOrSlug?.id
          ? await fetchProductById(productOrSlug.id) : await fetchProductBySlug(slug);
        if (thisReqId !== activeModalRequestId) return; // Stale request discarded
        currentProduct = fetched;
        isLoading = false;
        bindModalStockStream(currentProduct);
        render();
      } catch (err) {
        if (thisReqId !== activeModalRequestId) return;
        isLoading = false;
        errorMessage = err.message || 'Unable to retrieve piece details.';
        render();
      }
    } else if (typeof productOrSlug === 'object') {
      currentProduct = productOrSlug;
      isLoading = false;
      bindModalStockStream(currentProduct);
      render();
    }
  }

  function close() {
    if (unsubscribeModalStream) {
      unsubscribeModalStream();
      unsubscribeModalStream = null;
    }
    overlay.close();
  }

  const overlay = createOverlay({ element: modalContainer, onClose: () => { activeModalRequestId++; if (unsubscribeModalStream) { unsubscribeModalStream(); unsubscribeModalStream = null; } gallery?.destroy(); gallery = null; } });

  modalContainer.querySelector('.drawer-backdrop').addEventListener('click', close);
  modalContainer.querySelector('#modal-close-btn').addEventListener('click', close);

  return {
    element: modalContainer,
    open,
    close,
    refresh() { if (!modalContainer.hidden && currentProduct) return open({id:currentProduct.id, slug:currentProduct.slug}); }
  };
}
