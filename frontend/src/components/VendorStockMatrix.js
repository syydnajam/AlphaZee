import { groupVendorHierarchy, MAX_VENDOR_COUNT, parseVendorCount } from '../utils/vendorMatrix.js';
import { escapeHtml, sanitizeMediaUrl } from '../utils/dom.js';
import { formatPkr } from '../utils/money.js';

const icons = {
  edit: '<path d="m16 3 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14l-1 7Z"/>',
  alert: '<path d="m10.3 3-8 14a2 2 0 0 0 1.7 3h16a2 2 0 0 0 1.7-3l-8-14a2 2 0 0 0-3.4 0Z"/><path d="M12 8v4m0 4h.01"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  chevron: '<polyline points="9 18 15 12 9 6"/>',
};
function icon(type) { return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[type]}</svg>`; }

export function createVendorStockMatrix({
  items, totalItems, limit, drafts, saving,
  folderState, onNavigateFolder,
  onSave, onCount, onShortage, onDiscard,
}) {
  const localFolder = folderState || { productId: null, color: null, variantId: null };
  const setFolder = (next) => {
    Object.assign(localFolder, next);
    if (onNavigateFolder) {
      onNavigateFolder(localFolder);
    } else {
      renderWorkspace();
    }
  };

  const root = document.createElement('div');
  root.className = 'vp-matrix-workspace';

  const hierarchy = groupVendorHierarchy(items);

  // Auto-drill single-item lists (e.g. narrow search or single SKU) directly to detail view
  if (!localFolder.productId && hierarchy.length === 1 && hierarchy[0].colors.length === 1 && hierarchy[0].colors[0].items.length === 1) {
    localFolder.productId = hierarchy[0].product_id;
    localFolder.color = hierarchy[0].colors[0].color;
    localFolder.variantId = hierarchy[0].colors[0].items[0].variant_id;
  }

  let activeDetail = null;

  function countPendingForIds(ids) {
    return drafts.pending(ids).length;
  }

  function renderWorkspace() {
    activeDetail = null;
    root.innerHTML = `
      <div class="vp-draft-summary">
        <p class="vp-draft-total" role="status"></p>
        <button type="button" class="vp-btn vp-btn-subtle vp-discard-drafts">Discard pending edits</button>
      </div>
    `;
    root.querySelector('.vp-discard-drafts').addEventListener('click', onDiscard);

    const selectedProd = localFolder.productId
      ? hierarchy.find(p => p.product_id === String(localFolder.productId)) || null
      : null;
    if (localFolder.productId && !selectedProd) {
      localFolder.productId = null;
      localFolder.color = null;
      localFolder.variantId = null;
    }

    const selectedCol = selectedProd && localFolder.color
      ? selectedProd.colors.find(c => c.color === localFolder.color) || null
      : null;
    if (selectedProd && localFolder.color && !selectedCol) {
      localFolder.color = null;
      localFolder.variantId = null;
    }

    let selectedItem = selectedCol && localFolder.variantId != null
      ? selectedCol.items.find(i => i.variant_id === localFolder.variantId) || null
      : null;
    if (selectedCol && !selectedItem && selectedCol.items.length > 0) {
      selectedItem = selectedCol.items[0];
      localFolder.variantId = selectedItem.variant_id;
    }

    // Breadcrumb navigation when inside any folder
    if (selectedProd) {
      const nav = document.createElement('nav');
      nav.className = 'vp-breadcrumb';
      nav.setAttribute('aria-label', 'Inventory folder path');
      nav.innerHTML = `
        <button type="button" class="vp-crumb-btn" data-crumb="root">All Products</button>
        <span class="vp-crumb-sep" aria-hidden="true">${icon('chevron')}</span>
        <button type="button" class="vp-crumb-btn ${!selectedCol ? 'is-current' : ''}" data-crumb="product">${escapeHtml(selectedProd.title)}</button>
        ${selectedCol ? `
          <span class="vp-crumb-sep" aria-hidden="true">${icon('chevron')}</span>
          <button type="button" class="vp-crumb-btn ${!selectedItem ? 'is-current' : ''}" data-crumb="color">${escapeHtml(selectedCol.color)}</button>
        ` : ''}
        ${selectedItem ? `
          <span class="vp-crumb-sep" aria-hidden="true">${icon('chevron')}</span>
          <span class="vp-crumb-btn is-current">${escapeHtml(selectedItem.size || 'One size')}</span>
        ` : ''}
      `;
      nav.querySelector('[data-crumb="root"]')?.addEventListener('click', () => setFolder({ productId: null, color: null, variantId: null }));
      nav.querySelector('[data-crumb="product"]')?.addEventListener('click', () => setFolder({ productId: selectedProd.product_id, color: null, variantId: null }));
      nav.querySelector('[data-crumb="color"]')?.addEventListener('click', () => setFolder({ productId: selectedProd.product_id, color: selectedCol.color, variantId: selectedCol.items[0]?.variant_id ?? null }));
      root.appendChild(nav);
    }

    // LEVEL 1: Product Folders Grid
    if (!selectedProd) {
      const grid = document.createElement('div');
      grid.className = 'vp-folder-grid';
      for (const prod of hierarchy) {
        const allIds = prod.colors.flatMap(c => c.items.map(i => i.variant_id));
        const pendingCount = countPendingForIds(allIds);
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'vp-folder-card';
        card.dataset.productFolder = prod.product_id;
        card.innerHTML = `
          <div class="vp-folder-head">
            <img src="${escapeHtml(sanitizeMediaUrl(prod.thumbnail, '/images/storefront-empty.svg'))}" width="48" height="62" loading="lazy" alt="" class="vp-folder-thumb" />
            <div class="vp-folder-meta">
              <div class="vp-folder-title-row">
                <span class="vp-folder-icon">${icon('folder')}</span>
                <strong class="vp-folder-title">${escapeHtml(prod.title)}</strong>
              </div>
              <span class="vp-folder-sub">${prod.colors.length} ${prod.colors.length === 1 ? 'color' : 'colors'} · ${allIds.length} ${allIds.length === 1 ? 'size' : 'sizes'}</span>
              ${pendingCount > 0 ? `<span class="vp-folder-pending-pill">${pendingCount} unsaved</span>` : ''}
            </div>
            <span class="vp-folder-arrow" aria-hidden="true">${icon('chevron')}</span>
          </div>
          <div class="vp-folder-stats">
            <div><span>Physical</span><strong>${prod.totalPhysical}</strong></div>
            <div><span>Holds</span><strong class="is-warn">${prod.totalHeld}</strong></div>
            <div><span>Available</span><strong class="is-accent">${prod.totalAvailable}</strong></div>
          </div>
        `;
        card.addEventListener('click', () => {
          const singleCol = prod.colors.length === 1 ? prod.colors[0] : null;
          setFolder({
            productId: prod.product_id,
            color: singleCol ? singleCol.color : null,
            variantId: singleCol ? singleCol.items[0]?.variant_id ?? null : null,
          });
        });
        grid.appendChild(card);
      }
      root.appendChild(grid);
      refreshDraftStatus();
      return;
    }

    // LEVEL 2: Color Folders Grid (inside selected Product)
    if (!selectedCol) {
      const header = document.createElement('div');
      header.className = 'vp-folder-section-head';
      header.innerHTML = `
        <img src="${escapeHtml(sanitizeMediaUrl(selectedProd.thumbnail, '/images/storefront-empty.svg'))}" width="44" height="56" alt="" class="vp-folder-thumb" />
        <div>
          <h2>${escapeHtml(selectedProd.title)}</h2>
          <p>Select a color folder to manage sizes and stock counts</p>
        </div>
      `;
      root.appendChild(header);

      const grid = document.createElement('div');
      grid.className = 'vp-folder-grid';
      for (const col of selectedProd.colors) {
        const colIds = col.items.map(i => i.variant_id);
        const pendingCount = countPendingForIds(colIds);
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'vp-folder-card vp-color-folder-card';
        card.dataset.colorFolder = col.color;
        card.innerHTML = `
          <div class="vp-folder-head">
            <div class="vp-folder-meta">
              <div class="vp-folder-title-row">
                <span class="vp-folder-icon">${icon('folder')}</span>
                <strong class="vp-folder-title">${escapeHtml(col.color)}</strong>
              </div>
              <span class="vp-folder-sub">${col.items.length} ${col.items.length === 1 ? 'size' : 'sizes'}: ${escapeHtml(col.items.map(i => i.size || 'One size').join(', '))}</span>
              ${pendingCount > 0 ? `<span class="vp-folder-pending-pill">${pendingCount} unsaved</span>` : ''}
            </div>
            <span class="vp-folder-arrow" aria-hidden="true">${icon('chevron')}</span>
          </div>
          <div class="vp-folder-stats">
            <div><span>Physical</span><strong>${col.totalPhysical}</strong></div>
            <div><span>Holds</span><strong class="is-warn">${col.totalHeld}</strong></div>
            <div><span>Available</span><strong class="is-accent">${col.totalAvailable}</strong></div>
          </div>
        `;
        card.addEventListener('click', () => {
          setFolder({
            productId: selectedProd.product_id,
            color: col.color,
            variantId: col.items[0]?.variant_id ?? null,
          });
        });
        grid.appendChild(card);
      }
      root.appendChild(grid);
      refreshDraftStatus();
      return;
    }

    // LEVEL 3 (Size Pills) + LEVEL 4 (Focused Variant Detail & Actions Card)
    const section = document.createElement('section');
    section.className = 'vp-stock-group';
    const colIds = selectedCol.items.map(i => i.variant_id);

    section.innerHTML = `
      <header class="vp-group-header">
        <img src="${escapeHtml(sanitizeMediaUrl(selectedProd.thumbnail, '/images/storefront-empty.svg'))}" width="44" height="56" loading="lazy" alt="" />
        <div>
          <h2>${escapeHtml(selectedProd.title)} — ${escapeHtml(selectedCol.color)}</h2>
          <p>Choose a size below to view cost, holds, and update stock</p>
        </div>
      </header>
      <div class="vp-size-selector-bar" role="tablist" aria-label="Sizes for ${escapeHtml(selectedCol.color)}">
        ${selectedCol.items.map(v => {
          const isSelected = v.variant_id === selectedItem.variant_id;
          const isDirty = Boolean(drafts.get(v.variant_id)?.dirty);
          return `
            <button type="button" role="tab" aria-selected="${isSelected}" class="vp-size-pill ${isSelected ? 'is-active' : ''}" data-size-variant="${v.variant_id}">
              <strong>${escapeHtml(v.size || 'One size')}</strong>
              <span>Avail: ${v.available_quantity}</span>
              ${isDirty ? '<span class="vp-size-dirty-dot" title="Unsaved edit"></span>' : ''}
            </button>
          `;
        }).join('')}
      </div>
      <div class="vp-variant-detail-host"></div>
      <footer class="vp-group-footer">
        <p class="vp-group-pending"></p>
        <button type="button" class="vp-btn vp-btn-primary vp-save-all-btn" id="vp-save-group-active">Save all edited sizes in ${escapeHtml(selectedCol.color)}</button>
      </footer>
    `;

    section.querySelectorAll('[data-size-variant]').forEach(btn => {
      btn.addEventListener('click', () => {
        const vid = Number(btn.dataset.sizeVariant);
        setFolder({ productId: selectedProd.product_id, color: selectedCol.color, variantId: vid });
      });
    });

    const item = selectedItem;
    const id = item.variant_id;
    const label = `${item.product_title}, ${item.color || 'Standard'}, ${item.size || 'One size'}, ${item.variant_sku}`;
    const cartHeld = item.cart_held_quantity ?? item.cart_held ?? 0;
    const orderHeld = item.order_held_quantity ?? item.order_held ?? Math.max(0, (item.held_quantity || 0) - cartHeld);
    const cartPill = cartHeld > 0
      ? `<span class="vp-cart-held-pill is-live" title="Temporarily in customer carts">${cartHeld} in cart${cartHeld === 1 ? '' : 's'}</span>`
      : `<span class="vp-cart-held-pill is-zero">0 in carts</span>`;

    const detailCard = document.createElement('div');
    detailCard.className = 'vp-detail-card vp-matrix-row';
    detailCard.id = `vp-card-${id}`;
    detailCard.innerHTML = `
      <div class="vp-detail-top">
        <div>
          <span class="vp-detail-eyebrow">Selected Variant</span>
          <h3 class="vp-detail-title">Size ${escapeHtml(item.size || 'One size')} · ${escapeHtml(selectedCol.color)}</h3>
          <span class="vp-matrix-sku">SKU: ${escapeHtml(item.variant_sku)}</span>
        </div>
        <div class="vp-detail-cost-box">
          <span>Unit Cost</span>
          <strong class="vp-matrix-cost">${item.supplier_cost_minor == null ? '<span class="vp-unagreed-cost">Not agreed</span>' : escapeHtml(formatPkr(item.supplier_cost_minor))}</strong>
        </div>
      </div>

      <div class="vp-detail-metrics">
        <div class="vp-detail-metric">
          <span>Your Stock (Physical)</span>
          <div class="vp-inline-stepper vp-inline-stepper-visible">
            <button type="button" class="vp-step-btn vp-inline-minus" aria-label="Decrease count for ${escapeHtml(label)}">−</button>
            <label class="vp-sr-only" for="vp-matrix-count-${id}">Your stock for ${escapeHtml(label)}</label>
            <input id="vp-matrix-count-${id}" class="vp-input vp-matrix-stock-input" type="text" inputmode="numeric" pattern="[0-9]*" aria-describedby="vp-row-status-${id}" />
            <button type="button" class="vp-step-btn vp-inline-plus" aria-label="Increase count for ${escapeHtml(label)}">+</button>
          </div>
          <span class="vp-recorded-count">Recorded: ${item.allocated_on_hand}</span>
        </div>

        <div class="vp-detail-metric vp-matrix-held">
          <span>Committed Holds</span>
          <strong class="vp-held-total">${item.held_quantity}</strong>
          <div class="vp-held-breakdown" title="${orderHeld} in orders · ${cartHeld} in customer carts">
            <span class="vp-order-held-tag">${orderHeld} order${orderHeld === 1 ? '' : 's'}</span> ${cartPill}
          </div>
        </div>

        <div class="vp-detail-metric vp-matrix-available">
          <span>Available to Sell</span>
          <strong class="vp-available-val">${item.available_quantity}</strong>
          <span class="vp-detail-sub">Live synced</span>
        </div>
      </div>

      <div class="vp-detail-actions">
        <div class="vp-row-buttons">
          <button type="button" class="vp-btn vp-btn-primary vp-save-row" id="vp-save-row-${id}" aria-label="Save count for ${escapeHtml(label)}">Save Stock</button>
          <button type="button" class="vp-btn vp-btn-outline vp-update-btn" id="vp-count-open-${id}" title="Detailed count and notes" aria-label="Detailed count for ${escapeHtml(label)}">${icon('edit')} <span>Count with note</span></button>
          <button type="button" class="vp-btn vp-btn-outline vp-shortage-btn" id="vp-shortage-open-${id}" title="Report shortage or damage" aria-label="Report shortage for ${escapeHtml(label)}">${icon('alert')} <span>Report shortage</span></button>
          <button type="button" class="vp-btn vp-btn-subtle vp-use-latest" title="Discard this edit and use the recorded server count">Use latest</button>
        </div>
        <p id="vp-row-status-${id}" class="vp-row-status" role="status"></p>
      </div>
    `;

    const input = detailCard.querySelector('.vp-matrix-stock-input');
    const edit = value => { drafts.edit(item, value); refreshDraftStatus(); };
    input.addEventListener('input', () => edit(input.value));
    detailCard.querySelector('.vp-inline-minus').addEventListener('click', () => { const value = parseVendorCount(input.value); if (value !== null) edit(String(Math.max(0, value - 1))); });
    detailCard.querySelector('.vp-inline-plus').addEventListener('click', () => { const value = parseVendorCount(input.value); if (value !== null && value < MAX_VENDOR_COUNT) edit(String(value + 1)); });
    detailCard.querySelector('.vp-save-row').addEventListener('click', () => onSave([id], `vp-save-row-${id}`));
    detailCard.querySelector('.vp-update-btn').addEventListener('click', () => onCount(item));
    detailCard.querySelector('.vp-shortage-btn').addEventListener('click', () => onShortage(item));
    detailCard.querySelector('.vp-use-latest').addEventListener('click', () => { drafts.reset(id); refreshDraftStatus(); });

    section.querySelector('.vp-variant-detail-host').appendChild(detailCard);

    const saveAllBtn = section.querySelector('.vp-save-all-btn');
    saveAllBtn.addEventListener('click', () => onSave(colIds, saveAllBtn.id));

    activeDetail = { row: detailCard, input, item, saveAllBtn, section, colIds };
    root.appendChild(section);
    refreshDraftStatus();
  }

  function refreshDraftStatus() {
    const pending = drafts.pending().length;
    const totalEl = root.querySelector('.vp-draft-total');
    if (totalEl) {
      totalEl.textContent = pending
        ? `${pending} unsaved ${pending === 1 ? 'count' : 'counts'} · edits stay while you browse folders`
        : 'Browse Product → Color → Size to inspect holds and update stock';
    }
    const discardBtn = root.querySelector('.vp-discard-drafts');
    if (discardBtn) {
      discardBtn.hidden = !pending;
      discardBtn.disabled = saving;
    }

    if (activeDetail) {
      const { row, input, item, saveAllBtn, section, colIds } = activeDetail;
      const draft = drafts.get(item.variant_id);
      const value = draft?.value ?? String(item.allocated_on_hand);
      if (input.value !== value) input.value = value;
      const valid = parseVendorCount(value) !== null;
      input.disabled = saving;
      input.setAttribute('aria-invalid', String(!valid));
      row.dataset.status = draft?.status || 'clean';
      const warning = draft?.dirty && valid && Number(value) < item.held_quantity;
      row.querySelector('.vp-row-status').textContent = !valid
        ? 'Enter a whole number from 0 to 2,147,483,647'
        : draft?.message || (draft?.needsReview
          ? 'Server count changed · use latest before editing again'
          : warning
            ? `Below ${item.held_quantity} customer holds · review required before saving`
            : draft?.dirty ? 'Unsaved count' : '');
      row.querySelector('.vp-save-row').disabled = saving || !draft?.dirty || !valid || draft.needsReview;
      row.querySelector('.vp-recorded-count').hidden = !draft?.dirty && draft?.status !== 'reported';
      row.querySelector('.vp-use-latest').hidden = !draft?.dirty;
      row.querySelectorAll('.vp-inline-minus,.vp-inline-plus,.vp-update-btn,.vp-shortage-btn,.vp-use-latest').forEach(btn => { btn.disabled = saving; });

      const changes = drafts.snapshot(colIds);
      saveAllBtn.disabled = saving || !changes.length || changes.some(d => d.count === null || d.needsReview);
      section.querySelector('.vp-group-pending').textContent = changes.length
        ? `${changes.length} changed in this color · saves only edited sizes`
        : 'Only changed sizes are sent';
    }
  }

  renderWorkspace();
  return root;
}
