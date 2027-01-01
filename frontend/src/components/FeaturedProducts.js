import { fetchProducts, fetchProductById, fetchCollections, fetchPublicStoreSettings, subscribeStockStream } from '../utils/api.js';
import { formatDisplayPrice, extractPriceMinor } from '../utils/money.js';
import { escapeHtml, sanitizeMediaUrl } from '../utils/dom.js';
import { mountCardHoverMedia } from '../utils/productMedia.js';
import { animateCatalogCards, observeAndAnimateCards } from '../utils/catalogMotion.js';
import { createHorizontalRail } from '../utils/horizontalRail.js';

export function createFeaturedProducts(onOpenProductModal, { preview = false, pageSize: customPageSize = null, onNavigate } = {}) {
  const section = document.createElement('section');
  section.className = 'section';
  section.id = 'featured';

  let activeCategory = 'all';
  let activeSort = 'featured';
  try {
    const savedFilter = window?.sessionStorage?.getItem('alphazee_catalog_filter');
    if (savedFilter && !preview) activeCategory = savedFilter;
    const savedSort = window?.sessionStorage?.getItem('alphazee_catalog_sort');
    if (savedSort && !preview) activeSort = savedSort;
  } catch {}

  let currentPage = 1;
  const pageSize = customPageSize || (preview ? 24 : 12);
  let totalProducts = 0;
  let isLoading = false;
  let isLoadingMore = false;
  let animateStartIndex = 0;
  let errorState = null;
  let products = [];
  let collections = [];
  let activeRequestId = 0;

  const container = document.createElement('div');
  container.className = 'container';

  container.innerHTML = `
    <div class="section-header ${preview ? 'section-header-with-controls' : ''}" style="${preview ? '' : 'display: flex; flex-direction: column; gap: 16px;'}">
      <div>
        <h2 class="section-title">The current edit</h2>
        <p class="section-subtitle">${preview ? 'A curated selection of our latest pieces.' : 'Find a piece that feels like you. Choose a collection, then explore the details.'}</p>
      </div>
      ${preview ? `
        <div class="horizontal-rail-controls" id="products-rail-controls" hidden>
          <button type="button" class="rail-nav-btn" id="products-rail-prev" aria-label="Scroll featured pieces left" title="Previous">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <button type="button" class="rail-nav-btn" id="products-rail-next" aria-label="Scroll featured pieces right" title="Next">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
      ` : ''}
      
      <!-- Category Filter Tabs & Sorting Controls -->
      <div class="catalog-controls-bar" ${preview ? 'style="display: none;"' : ''}>
        <div class="filter-tabs" id="filter-tabs-container" role="tablist">
          <button class="option-pill is-selected" data-filter="all" role="tab" aria-selected="true">All pieces</button>
        </div>
        <div class="catalog-sort-group">
          <span class="catalog-count-meta" id="catalog-count-meta" aria-live="polite"></span>
          <label for="catalog-sort" class="form-label" style="margin: 0; font-size: 0.85rem; color: var(--color-text-muted);">Sort By</label>
          <select id="catalog-sort" class="form-select sort-select" aria-label="Sort catalog pieces">
            <option value="featured">Featured</option>
            <option value="price-asc">Price: Low to High</option>
            <option value="price-desc">Price: High to Low</option>
            <option value="name-asc">Name: A to Z</option>
          </select>
        </div>
      </div>
    </div>

    ${preview ? `
      <div class="horizontal-rail-wrap" id="products-rail-wrap">
        <div class="products-grid horizontal-rail-track products-rail-track" id="products-grid-container">
          <!-- Rendered dynamically -->
        </div>
      </div>
    ` : `
      <div class="products-grid" id="products-grid-container">
        <!-- Rendered dynamically -->
      </div>
    `}

    <div class="pagination-container" id="pagination-container" style="display: flex; justify-content: center; margin-top: 32px;">
      <!-- Load more button rendered dynamically -->
    </div>
  `;

  section.appendChild(container);

  // Load dynamic homepage headings if in preview mode
  if (preview) {
    fetchPublicStoreSettings().then(settings => {
      if (!settings) return;
      const titleEl = container.querySelector('.section-title');
      const subEl = container.querySelector('.section-subtitle');
      if (titleEl && settings.homepage_products_title) {
        titleEl.textContent = settings.homepage_products_title;
      }
      if (subEl && settings.homepage_products_subtitle) {
        subEl.textContent = settings.homepage_products_subtitle;
      }
    }).catch(() => {});
  }

  const grid = container.querySelector('#products-grid-container');
  const tabsContainer = container.querySelector('#filter-tabs-container');
  const paginationContainer = container.querySelector('#pagination-container');
  const sortSelect = container.querySelector('#catalog-sort');
  const rail = preview ? createHorizontalRail(grid, {
    prevBtn: container.querySelector('#products-rail-prev'),
    nextBtn: container.querySelector('#products-rail-next'),
    controlsEl: container.querySelector('#products-rail-controls'),
    wrapperEl: container.querySelector('#products-rail-wrap'),
  }) : null;
  if (sortSelect) {
    sortSelect.value = activeSort;
    sortSelect.addEventListener('change', () => {
      activeSort = sortSelect.value;
      try { window?.sessionStorage?.setItem('alphazee_catalog_sort', activeSort); } catch {}
      renderGrid();
    });
  }

  function sortProducts(items, sortKey) {
    const list = [...items];
    if (sortKey === 'price-asc') {
      list.sort((a, b) => {
        const pa = extractPriceMinor(a.min_price ?? a.min_price_minor) ?? 0;
        const pb = extractPriceMinor(b.min_price ?? b.min_price_minor) ?? 0;
        return pa - pb;
      });
    } else if (sortKey === 'price-desc') {
      list.sort((a, b) => {
        const pa = extractPriceMinor(a.min_price ?? a.min_price_minor) ?? 0;
        const pb = extractPriceMinor(b.min_price ?? b.min_price_minor) ?? 0;
        return pb - pa;
      });
    } else if (sortKey === 'name-asc') {
      list.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    }
    return list;
  }

  function renderTabs() {
    tabsContainer.innerHTML = `
      <button class="option-pill ${activeCategory === 'all' ? 'is-selected' : ''}" data-filter="all" role="tab" aria-selected="${activeCategory === 'all'}">All pieces</button>
      ${collections.map(col => `
        <button class="option-pill ${activeCategory === col.id ? 'is-selected' : ''}" data-filter="${escapeHtml(col.id)}" role="tab" aria-selected="${activeCategory === col.id}">
          ${escapeHtml(col.name)}
        </button>
      `).join('')}
    `;

    tabsContainer.querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', () => {
        const filter = btn.dataset.filter;
        if (activeCategory === filter) return;
        activeCategory = filter;
        try { window?.sessionStorage?.setItem('alphazee_catalog_filter', activeCategory); } catch {}
        renderTabs();
        loadProducts({ reset: true });
      });
    });
  }

  function renderPagination() {
    if (!paginationContainer) return;

    if (isLoading || errorState || !products || products.length === 0) {
      paginationContainer.innerHTML = '';
      return;
    }

    if (preview) {
      paginationContainer.innerHTML = `
        <a href="/products" class="btn btn-secondary btn-more-products" id="btn-more-products" style="min-width: 220px;">
          Explore all pieces →
        </a>
      `;
      paginationContainer.querySelector('#btn-more-products')?.addEventListener('click', (e) => {
        if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
        e.preventDefault();
        if (onNavigate) {
          onNavigate('/products');
        }
      });
      return;
    }

    if (products.length < totalProducts) {
      paginationContainer.innerHTML = `
        <button class="btn btn-secondary btn-load-more" id="btn-load-more" ${isLoadingMore ? 'disabled' : ''} style="min-width: 200px;">
          ${isLoadingMore ? 'Loading Pieces...' : `Load More Products (${products.length} of ${totalProducts})`}
        </button>
      `;

      paginationContainer.querySelector('#btn-load-more')?.addEventListener('click', () => {
        if (isLoadingMore) return;
        currentPage++;
        loadProducts({ reset: false });
      });
    } else if (totalProducts > 0) {
      paginationContainer.innerHTML = `
        <span class="catalog-status-desc" style="color: var(--color-text-muted); font-size: 0.85rem;">
          Showing all ${totalProducts} pieces
        </span>
      `;
    } else {
      paginationContainer.innerHTML = '';
    }
  }

  function renderGrid() {
    if (isLoading) {
      grid.innerHTML = Array.from({ length: 4 }).map(() => `
        <div class="catalog-skeleton-card">
          <div class="catalog-skeleton-img"></div>
          <div class="catalog-skeleton-text" style="width: 60%;"></div>
          <div class="catalog-skeleton-text" style="width: 40%;"></div>
        </div>
      `).join('');
      renderPagination();
      return;
    }

    if (errorState) {
      grid.innerHTML = `
        <div class="catalog-status-box is-error">
          <div class="catalog-status-title">Unable to load catalog products</div>
          <div class="catalog-status-desc">${escapeHtml(errorState)}</div>
          <button class="btn btn-secondary btn-retry" style="margin-top: 8px;">
            Retry Connection
          </button>
        </div>
      `;

      grid.querySelector('.btn-retry')?.addEventListener('click', () => {
        loadProducts({ reset: true });
      });
      renderPagination();
      return;
    }

    if (!products || products.length === 0) {
      grid.innerHTML = `
        <div class="catalog-status-box">
          <div class="catalog-status-title">No products found</div>
          <div class="catalog-status-desc">There are currently no active products in this collection.</div>
        </div>
      `;
      renderPagination();
      return;
    }

    const displayProducts = sortProducts(products, activeSort);

    grid.innerHTML = displayProducts.map(product => {
      const safeTitle = escapeHtml(product.title);
      const safeBadge = product.badge ? escapeHtml(product.badge) : null;
      const formattedPrice = formatDisplayPrice(product.min_price ?? product.min_price_minor);
      const productHref = `/products/${encodeURIComponent(product.slug)}`;

      return `
        <article class="product-card" id="product-${escapeHtml(product.id)}">
          <a href="${productHref}" data-slug="${escapeHtml(product.slug)}" class="product-card-media-link" aria-label="View ${safeTitle}">
            <div class="product-card-img-wrapper">
              ${safeBadge ? `<span class="badge badge-neutral product-card-badge">${safeBadge}</span>` : ''}
            </div>
          </a>
          <div class="product-card-info">
            <h3 class="product-card-title">
              <a href="${productHref}" data-slug="${escapeHtml(product.slug)}" class="product-card-title-link">${safeTitle}</a>
            </h3>
            <div class="product-card-price-row">
              <span class="product-card-price price-tabular">${formattedPrice}</span>
              ${product.availability === 'unavailable' ? '<span class="badge badge-neutral">Currently unavailable</span>' : ''}
            </div>
            <a 
              href="${productHref}"
              class="btn btn-secondary product-card-btn" 
              data-slug="${escapeHtml(product.slug)}"
              data-id="${escapeHtml(product.id)}"
              aria-label="View options for ${safeTitle}">
              View Options
            </a>
          </div>
        </article>
      `;
    }).join('');

    // Prepend safe images with 3:4 aspect ratio and hover crossfade via DOM properties
    displayProducts.forEach(product => {
      const wrapper = grid.querySelector(`#product-${product.id} .product-card-img-wrapper`);
      mountCardHoverMedia(wrapper, product, {
        baseClass: 'product-card-img',
        width: 600,
        height: 800,
        fallbackAlt: 'Product',
      });
    });

    // Attach quick view modal only to .product-card-btn; title and media links navigate to /products/:slug
    grid.querySelectorAll('.product-card-btn').forEach(link => {
      link.addEventListener('click', (e) => {
        if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
        const slug = link.dataset?.slug || (link.getAttribute ? link.getAttribute('data-slug') : null);
        const prod = products.find(p => p.slug === slug);
        if (onOpenProductModal) {
          if (e?.preventDefault) e.preventDefault();
          onOpenProductModal(prod || slug);
        }
      });
    });

    renderPagination();
    const countEl = container.querySelector('#catalog-count-meta');
    if (countEl) {
      countEl.textContent = totalProducts > 0 ? `${products.length} of ${totalProducts}` : '';
    }
    if (preview && animateStartIndex === 0) {
      observeAndAnimateCards(section, '.product-card');
      rail?.refresh();
    } else {
      animateCatalogCards(grid.querySelectorAll('.product-card'), { startIndex: animateStartIndex });
    }
    animateStartIndex = 0;
  }

  async function loadCollections() {
    try {
      const cols = await fetchCollections();
      collections = Array.isArray(cols) ? cols : (Array.isArray(cols?.collections) ? cols.collections : []);
      renderTabs();
    } catch {
      // If collections fail, keep the "All pieces" tab
    }
  }

  async function loadProducts({ reset = true } = {}) {
    if (reset) {
      currentPage = 1;
      products = [];
      totalProducts = 0;
      isLoading = true;
      isLoadingMore = false;
      errorState = null;
      renderGrid();
    } else {
      isLoadingMore = true;
      renderPagination();
    }

    const thisReqId = ++activeRequestId;

    try {
      let res = await fetchProducts({
        collectionId: activeCategory === 'all' ? null : activeCategory,
        featuredOnly: preview,
        page: currentPage,
        pageSize,
      });

      if (preview && (!res?.products || res.products.length === 0)) {
        res = await fetchProducts({
          collectionId: null,
          featuredOnly: false,
          page: 1,
          pageSize: 8,
        });
      }

      if (thisReqId !== activeRequestId) return; // Discard stale response

      const newItems = res?.products || [];
      if (reset) {
        animateStartIndex = 0;
        products = newItems;
      } else {
        const existingIds = new Set(products.map(p => p.id));
        const filteredNew = newItems.filter(p => !existingIds.has(p.id));
        animateStartIndex = products.length;
        products = [...products, ...filteredNew];
      }

      totalProducts = typeof res?.total === 'number' ? res.total : products.length;
      isLoading = false;
      isLoadingMore = false;
      renderGrid();
    } catch (err) {
      if (thisReqId !== activeRequestId) return;
      isLoading = false;
      isLoadingMore = false;
      errorState = err.message || 'Could not connect to product catalog.';
      renderGrid();
    }
  }

  function patchCardAvailabilityDom(prod) {
    const card = grid.querySelector(`#product-${prod.id}`);
    if (!card) return;
    const priceRow = card.querySelector('.product-card-price-row');
    if (!priceRow) return;
    const existing = priceRow.querySelector('.badge');
    if (prod.availability === 'unavailable') {
      if (!existing) {
        const badge = document.createElement('span');
        badge.className = 'badge badge-neutral';
        badge.textContent = 'Currently unavailable';
        priceRow.appendChild(badge);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  const unsubscribeGridStream = subscribeStockStream('/storefront/stock-stream', (ev) => {
    if (!Array.isArray(ev?.variants) || products.length === 0) return;
    const touchedProductIds = new Set();
    for (const u of ev.variants) {
      const prod = products.find(p => p.id === u.product_id);
      if (!prod) continue;
      if (u.availability === 'available' && prod.availability === 'unavailable') {
        prod.availability = 'available';
        patchCardAvailabilityDom(prod);
      } else if (u.availability !== 'available') {
        touchedProductIds.add(prod.id);
      }
    }
    for (const pid of touchedProductIds) {
      fetchProductById(pid)
        .then(fresh => {
          const prod = products.find(p => p.id === pid);
          if (!prod || !fresh) return;
          const anyAvail = Array.isArray(fresh.variants)
            ? fresh.variants.some(v => v.availability === 'available' && v.stock_status !== 'out_of_stock')
            : fresh.availability === 'available';
          const next = anyAvail ? 'available' : 'unavailable';
          if (prod.availability !== next) {
            prod.availability = next;
            patchCardAvailabilityDom(prod);
          }
        })
        .catch(() => {
          // Product unpublished/404 -> mark unavailable
          const prod = products.find(p => p.id === pid);
          if (prod && prod.availability !== 'unavailable') {
            prod.availability = 'unavailable';
            patchCardAvailabilityDom(prod);
          }
        });
    }
  });

  // Initial load
  loadCollections();
  loadProducts({ reset: true });

  return {
    element: section,
    setFilter: (category) => {
      activeCategory = category;
      renderTabs();
      loadProducts({ reset: true });
    },
    reload: () => {
      loadCollections();
      loadProducts({ reset: true });
    },
    destroy: () => {
      unsubscribeGridStream?.();
      rail?.destroy();
    }
  };
}

