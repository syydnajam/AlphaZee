import * as api from '../../utils/api.js';
import { escapeHtml as esc, sanitizeMediaUrl } from '../../utils/dom.js';
import { parseCatalogPkr } from '../../utils/money.js';
import { generateSku } from '../../utils/sku.js';
import { slugify } from '../../utils/slug.js';
import { mountVariantStock } from './VariantStock.js';
import { openFramingStudio } from './MediaFramingStudio.js';
import { openMediaPickerModal, openCollectionPickerModal } from './EntityPickerModal.js';
import {
  ADMIN_BATCH_SIZE,
  createClientLoadMore,
  createMediaMemoryGuard,
  dedupeAppendById,
  renderLoadMoreBar,
  scrollToElementTop,
} from '../../utils/adminLoadMore.js';

const button = (label, id = '', extra = '') => `<button type="button" class="btn btn-secondary" ${id ? `id="${id}"` : ''} ${extra}>${esc(label)}</button>`;
const options = (items, selected) => items.map(([value, label]) => `<option value="${esc(value)}" ${String(selected ?? '') === String(value) ? 'selected' : ''}>${esc(label)}</option>`).join('');
const field = (name, label, value, { textarea = false, type = 'text', max = 5000 } = {}) => `<label>${esc(label)}${textarea
  ? `<textarea name="${name}" maxlength="${max}" rows="3">${esc(value)}</textarea>`
  : `<input name="${name}" type="${type}" maxlength="${max}" value="${esc(value)}" ${type === 'number' ? 'min="0" step="1"' : ''}>`}</label>`;
const slugFieldMarkup = (value, { label = 'URL Slug', auto = false, idPrefix = 'catalog' } = {}) => `
  <label class="catalog-slug-field">
    <span class="catalog-slug-label-row">
      <span>${esc(label)}</span>
      <span class="catalog-slug-badge${auto ? ' is-auto' : ''}" id="${esc(idPrefix)}-slug-badge">${auto ? 'Auto' : 'Custom'}</span>
    </span>
    <span class="catalog-slug-row">
      <input name="slug" type="text" maxlength="100" value="${esc(value)}" placeholder="auto-generated-from-title">
      <button type="button" class="btn btn-secondary btn-icon-only catalog-slug-regen-btn" id="${esc(idPrefix)}-slug-regen" title="Regenerate slug from title" aria-label="Regenerate slug from title" data-tooltip="Regenerate slug from title">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="23 4 23 10 17 10"></polyline>
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
        </svg>
      </button>
    </span>
  </label>
`;
function wireAutoSlug(form, { sourceName, initialSlug, idPrefix, onMutate } = {}) {
  let slugAuto = !initialSlug;
  const sourceInput = form?.querySelector(`[name="${sourceName}"]`);
  const slugInput = form?.querySelector('[name="slug"]');
  const badge = form?.querySelector(`#${idPrefix}-slug-badge`);
  const regenBtn = form?.querySelector(`#${idPrefix}-slug-regen`);
  const syncBadge = () => {
    if (!badge) return;
    badge.textContent = slugAuto ? 'Auto' : 'Custom';
    badge.classList.toggle('is-auto', slugAuto);
  };
  if (slugAuto && sourceInput?.value && slugInput && !slugInput.value) {
    slugInput.value = slugify(sourceInput.value);
  }
  sourceInput?.addEventListener('input', () => {
    if (!slugAuto || !slugInput) return;
    slugInput.value = slugify(sourceInput.value);
  });
  slugInput?.addEventListener('input', () => {
    slugAuto = slugInput.value.trim() === '';
    syncBadge();
  });
  regenBtn?.addEventListener('click', () => {
    slugAuto = true;
    if (slugInput) slugInput.value = slugify(sourceInput?.value || '');
    syncBadge();
    onMutate?.();
  });
  return { isAuto: () => slugAuto };
}
const preview = asset => asset.kind === 'video'
  ? `<video controls preload="metadata" src="${esc(sanitizeMediaUrl(asset.url, ''))}" ${asset.poster_id ? `poster="/api/v1/media/${esc(asset.poster_id)}/content"` : ''} aria-label="Video preview"></video>`
  : `<img loading="lazy" src="${esc(sanitizeMediaUrl(asset.url))}" alt="${esc(asset.original_name || 'Catalog image')}">`;

export function catalogError(error) {
  const detail = error.data?.detail;
  const fields = Array.isArray(detail) ? detail.map(x => `${x.loc?.slice(1).join('.')}: ${x.msg}`)
    : (detail?.fields || []).map(x => `${x.field}: ${typeof x.message === 'string' ? x.message : 'This asset is still in use.'}`);
  const customMsg = detail?.code === 'reassignment_blocked' ? detail.message : null;
  return [customMsg || error.message || 'Unable to save', ...fields,
    error.status === 409 && detail?.code === 'edit_conflict' ? 'Your input is preserved. Reload the saved record to review the conflict.' : ''].filter(Boolean).join('\n');
}


export function collectVariant(row) {
  const value = name => row.querySelector(`[name="${name}"]`).value.trim();
  const price = value('price');
  const price_minor = price === '' ? null : parseCatalogPkr(price);
  if (price !== '' && price_minor === null) throw new Error('Variant price must be a nonnegative PKR amount with at most two decimal places.');
  const costInput = row.querySelector('[name="cost_price"]');
  const costPrice = (costInput && costInput.value !== undefined) ? String(costInput.value).trim() : '';
  const cost_price_minor = costPrice === '' ? null : parseCatalogPkr(costPrice);
  if (costPrice !== '' && cost_price_minor === null) throw new Error('Wholesale cost price must be a nonnegative PKR amount with at most two decimal places.');
  const sku = value('sku');
  if (!sku) throw new Error('Every saved variant needs a unique SKU. Remove an unfinished new row to save a draft without it.');
  const color = value('color');
  if (!color) throw new Error('Color is required for each variant. Please enter a color name.');
  const is_active = row.querySelector('[name="variant_active"]').checked;
  if (is_active && price_minor === null) throw new Error('Enter a price before activating this variant.');
  const stockInput = row.querySelector('[name="initial_stock"]');
  const rawStock = (stockInput && stockInput.value !== undefined) ? String(stockInput.value).trim() : '';
  const isExistingVariant = Boolean(row.dataset.variantId);
  const originalStock = stockInput?.dataset?.originalStock ?? '';
  const invVersionRaw = stockInput?.dataset?.inventoryVersion ?? '';
  const stockChanged = !isExistingVariant || (!stockInput?.readOnly && rawStock !== originalStock);
  let initial_stock = undefined;
  let expected_inventory_version = undefined;
  if (rawStock !== '' && stockChanged) {
    const parsed = Number(rawStock);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Variant stock must be a non-negative whole integer.');
    initial_stock = parsed;
    if (isExistingVariant && invVersionRaw !== '' && Number.isSafeInteger(Number(invVersionRaw))) {
      expected_inventory_version = Number(invVersionRaw);
    }
  }
  return { ...(row.dataset.variantId ? { id: Number(row.dataset.variantId) } : {}), sku,
    size: value('size') || null, color: color || null, price_minor,
    ...(costInput ? { cost_price_minor } : {}),
    is_active, availability: value('availability'),
    ...(initial_stock !== undefined ? { initial_stock } : {}),
    ...(expected_inventory_version !== undefined ? { expected_inventory_version } : {}) };
}

export function mountCatalogSection(section, container, context) {
  const parentContext = context;
  let catalogDirty = false;
  const dirtyStock = new Set();
  context = { ...parentContext, setDirty(value) { catalogDirty = value; parentContext.setDirty(catalogDirty || dirtyStock.size > 0); } };
  let stockViews = [];
  let alive = true, busy = false, currentProduct = null, currentCollection = null;
  let mediaPage = 1, assets = [], assetTotal = 0, collections = [], links = [];
  let mediaLibraryPage = 1, libraryAssets = [], mediaLibraryTotal = 0, mediaLibraryLoadingMore = false;
  let mediaMemoryGuard = null;
  let mediaSearch = '', mediaKind = '';
  let searchDebounceTimer = null;
  let editingAssetId = null;
  let editingName = '';
  let posterEditingAssetId = null;
  const knownAssets = new Map();
  const posterDrafts = new Map();
  let productsPage = 1, loadedProducts = [], productsTotal = 0, productsLoadingMore = false;
  let productFilter = { search: '', status: '', collection_id: '' };
  let collectionSearchText = '';
  let collectionShownCount = ADMIN_BATCH_SIZE;
  let colHeadingsOpen = false;
  let colScope = 'collections_page'; // 'collections_page' | 'homepage'
  let colPageTitle = 'All Collections';
  let colPageSubtitle = 'Explore our complete range of curated wardrobe edits.';
  let hpColTitle = 'Shop by collection';
  let hpColSubtitle = 'A place for every part of your wardrobe.';
  let colHeadingsLoaded = false;
  let colHeadingsSaving = false;
  let colHeadingsAlert = '';
  let prodHeadingsOpen = false;
  let prodScope = 'products_page'; // 'products_page' | 'homepage'
  let prodPageTitle = 'All Products';
  let prodPageSubtitle = 'Find a piece that feels like you. Explore our complete catalog.';
  let hpProdTitle = 'The current edit';
  let hpProdSubtitle = 'A curated selection of our latest pieces.';
  let prodHeadingsLoaded = false;
  let prodHeadingsSaving = false;
  let prodHeadingsAlert = '';
  const controllers = new Set();
  const queue = [];
  let uploading = false;
  const current = () => alive && context.isCurrent();
  const query = selector => container.querySelector(selector);
  const value = (form, name) => form.querySelector(`[name="${name}"]`).value;
  const status = (message, error = false) => {
    if (!current()) return;
    const node = query('#catalog-status');
    if (node) { node.textContent = message; node.setAttribute('role', error ? 'alert' : 'status'); node.classList.toggle('catalog-error', error); }
  };
  const shell = html => {
    if (!current()) return;
    container.innerHTML = `<div class="catalog-workspace"><p id="catalog-status" role="status" aria-live="polite"></p>${html}</div>`;
  };
  const markDirty = () => { context.setDirty(true); status('Unsaved changes.'); };
  function showCatalogErrorModal(title, message) {
    if (!current() || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function' || typeof document.body?.appendChild !== 'function') return;
    document.querySelectorAll('.catalog-error-backdrop').forEach(n => n.remove());
    const backdrop = document.createElement('div');
    backdrop.className = 'catalog-error-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', title || 'Error');
    backdrop.innerHTML = `
      <div class="catalog-error-modal">
        <div class="catalog-error-modal-head">
          <span class="catalog-error-modal-icon" aria-hidden="true">!</span>
          <h3>${esc(title || 'Action Blocked')}</h3>
        </div>
        <p class="catalog-error-modal-body">${esc(message)}</p>
        <div class="catalog-error-modal-actions">
          <button type="button" class="btn btn-primary btn-sm" id="catalog-error-modal-ok">Understood</button>
        </div>
      </div>
    `;
    const close = () => { backdrop.remove(); };
    backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
    backdrop.querySelector('#catalog-error-modal-ok')?.addEventListener('click', close);
    document.body.appendChild(backdrop);
    backdrop.querySelector('#catalog-error-modal-ok')?.focus();
  }
  function showCatalogSaveToast(message) {
    if (!current() || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function' || typeof document.body?.appendChild !== 'function') return;
    document.querySelectorAll('.catalog-save-toast').forEach(n => n.remove());
    const toast = document.createElement('div');
    toast.className = 'catalog-save-toast';
    toast.setAttribute('role', 'status');
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3200);
  }
  function fieldErrors(error) {
    container.querySelectorAll('[data-catalog-field-error]').forEach(node => node.remove());
    container.querySelectorAll('[aria-invalid]').forEach(node => node.removeAttribute('aria-invalid'));
    const detail = error.data?.detail;
    const items = Array.isArray(detail) ? detail.map(x => ({ field: x.loc?.at(-1), message: x.msg })) : detail?.fields || [];
    for (const item of items) {
      const name = String(item.field || '').split('.').at(-1);
      const mapped = name === 'price_minor' ? 'price' : name;
      const input = [...container.querySelectorAll('input, select, textarea')].find(node => node.name === mapped);
      if (!input || typeof item.message !== 'string') continue;
      input.setAttribute('aria-invalid', 'true');
      const label = input.closest('label');
      if (label) { const message = document.createElement('span'); message.setAttribute('data-catalog-field-error', ''); message.className = 'catalog-field-error'; message.textContent = item.message; label.appendChild(message); }
    }
  }
  function wireDirty(form) {
    form?.addEventListener('input', markDirty); form?.addEventListener('change', markDirty);
  }
  async function action(operation, success) {
    if (busy || !current()) return;
    busy = true;
    status('Working…');
    container.setAttribute('aria-busy', 'true');
    const controls = [...container.querySelectorAll('button, input, select, textarea')].map(node => [node, node.disabled]);
    controls.forEach(([node]) => { node.disabled = true; });
    try {
      const result = await operation();
      if (current()) await success?.(result);
      return result;
    } catch (error) {
      const msg = catalogError(error);
      status(msg, true);
      if (current()) {
        fieldErrors(error);
        const firstInvalid = container.querySelector('[aria-invalid="true"]');
        firstInvalid?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        showCatalogErrorModal('Could Not Save Product', msg);
      }
    }
    finally { busy = false; controls.forEach(([node, disabled]) => { node.disabled = disabled; }); if (current()) container.setAttribute('aria-busy', 'false'); }
  }
  function bind(id, fn) { query(id)?.addEventListener('click', fn); }
  async function loadAssets() {
    const data = await api.fetchOwnerMedia({ page: mediaPage, page_size: 100 });
    if (!current()) return;
    assets = data.assets || []; assetTotal = data.total || 0;
    assets.forEach(asset => knownAssets.set(asset.id, asset));
  }
  function assetLabel(assetId, fallbackLabel = '') {
    if (!assetId) return '';
    const asset = knownAssets.get(assetId);
    if (!asset) return fallbackLabel || 'Selected media';
    return asset.original_name || fallbackLabel || 'Selected media';
  }
  function mediaPickerControl({
    id = '',
    name = '',
    kind = '',
    selectedId = '',
    placeholder = 'Select media…',
    title = 'Select Media',
    allowClear = true,
    datasetAttr = '',
    fallbackLabel = '',
  }) {
    const asset = selectedId ? knownAssets.get(selectedId) : null;
    const label = selectedId ? assetLabel(selectedId, fallbackLabel) : placeholder;
    const thumbUrl = asset
      ? (asset.kind === 'video' ? sanitizeMediaUrl(asset.poster_url || '', '') : sanitizeMediaUrl(asset.url || '', ''))
      : '';
    return `
      <div class="picker-trigger-wrap" data-media-picker-wrap>
        <input type="hidden" ${id ? `id="${esc(id)}"` : ''} ${name ? `name="${esc(name)}"` : ''} ${datasetAttr} value="${esc(selectedId || '')}">
        <button type="button" class="picker-trigger-btn" data-media-picker-btn
          data-picker-kind="${esc(kind || '')}"
          data-picker-title="${esc(title)}"
          data-picker-placeholder="${esc(placeholder)}"
          data-picker-clear="${allowClear ? '1' : '0'}">
          <span class="picker-trigger-left">
            ${thumbUrl ? `<img src="${esc(thumbUrl)}" alt="" class="picker-trigger-thumb" loading="lazy" decoding="async">` : ''}
            <span class="picker-trigger-label">${esc(label)}</span>
          </span>
          <svg class="picker-trigger-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
      </div>
    `;
  }
  function syncMediaPickerTrigger(hiddenInput, assetOverride = null) {
    const wrap = typeof hiddenInput?.closest === 'function'
      ? hiddenInput.closest('[data-media-picker-wrap]')
      : hiddenInput?.parentElement;
    const btn = wrap?.querySelector('[data-media-picker-btn]');
    if (!btn) return;
    const id = hiddenInput.value || '';
    const asset = assetOverride || (id ? knownAssets.get(id) : null);
    const placeholder = btn.dataset.pickerPlaceholder || 'Select media…';
    const label = id ? (asset?.original_name || 'Selected media') : placeholder;
    const thumbUrl = asset
      ? (asset.kind === 'video' ? sanitizeMediaUrl(asset.poster_url || '', '') : sanitizeMediaUrl(asset.url || '', ''))
      : '';
    const left = btn.querySelector('.picker-trigger-left');
    if (left) {
      left.innerHTML = `${thumbUrl ? `<img src="${esc(thumbUrl)}" alt="" class="picker-trigger-thumb" loading="lazy" decoding="async">` : ''}<span class="picker-trigger-label">${esc(label)}</span>`;
    }
  }
  function wireMediaPickers(scopeNode) {
    if (!scopeNode) return;
    scopeNode.querySelectorAll('[data-media-picker-btn]').forEach(btn => {
      if (btn.dataset.pickerWired === '1') return;
      btn.dataset.pickerWired = '1';
      btn.addEventListener('click', () => {
        const wrap = typeof btn.closest === 'function'
          ? btn.closest('[data-media-picker-wrap]')
          : btn.parentElement;
        const hiddenInput = wrap?.querySelector('input[type="hidden"]');
        if (!hiddenInput) return;
        openMediaPickerModal({
          title: btn.dataset.pickerTitle || 'Select Media',
          kind: btn.dataset.pickerKind || null,
          selectedId: hiddenInput.value || '',
          allowClear: btn.dataset.pickerClear !== '0',
          fetchMedia: params => api.fetchOwnerMedia(params),
          knownAssets,
          onSelect: asset => {
            if (asset) knownAssets.set(asset.id, asset);
            hiddenInput.value = asset ? asset.id : '';
            syncMediaPickerTrigger(hiddenInput, asset);
            hiddenInput.dispatchEvent(new Event('change', { bubbles: true }));
          },
        });
      });
    });
  }

  async function products() {
    if (!prodHeadingsLoaded) {
      try {
        const settings = await api.fetchAdminStoreSettings();
        if (settings) {
          prodPageTitle = settings.products_page_title || 'All Products';
          prodPageSubtitle = settings.products_page_subtitle || 'Find a piece that feels like you. Explore our complete catalog.';
          hpProdTitle = settings.homepage_products_title || 'The current edit';
          hpProdSubtitle = settings.homepage_products_subtitle || 'A curated selection of our latest pieces.';
          prodHeadingsLoaded = true;
        }
      } catch (err) {
        console.warn('Could not load store settings for products page headings', err);
      }
    }

    productsPage = 1;
    productsLoadingMore = false;
    const pageSize = ADMIN_BATCH_SIZE;
    const [data, categories] = await Promise.all([
      api.fetchOwnerProducts({ ...productFilter, page: productsPage, page_size: pageSize }),
      api.fetchOwnerCollections()
    ]);
    if (!current()) return;
    currentProduct = null;
    collections = categories.collections || [];
    context.setDirty(false);

    loadedProducts = data.products || [];
    productsTotal = data.total || 0;
    const total = productsTotal;

    shell(`
      <div class="catalog-header-bar">
        <div class="catalog-title-group">
          <button type="button" class="btn btn-primary btn-icon-only btn-new-draft" id="catalog-new-product" aria-label="New draft" title="New draft">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          </button>
          <span class="catalog-total-pill" title="Total products">${total} products</span>
          <button type="button" class="btn btn-secondary btn-col-headings-toggle ${prodHeadingsOpen ? 'active' : ''}" id="btn-toggle-prod-headings" title="Edit storefront page headings and deck copy" aria-label="Edit storefront page headings" data-tooltip="Edit the title and subtitle displayed on alphazee.tech/products">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="4 7 4 4 20 4 20 7"></polyline>
              <line x1="9" y1="20" x2="15" y2="20"></line>
              <line x1="12" y1="4" x2="12" y2="20"></line>
            </svg>
            <span class="btn-col-headings-label">Page Headings</span>
          </button>
        </div>
        <form id="catalog-search" class="catalog-search-form">
          <div class="search-field-wrap">
            <svg class="search-field-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
            <input name="search" class="catalog-search-input" placeholder="Search title, slug, SKU…" value="${esc(productFilter.search || '')}" maxlength="200" aria-label="Search title, slug or SKU">
            ${productFilter.search ? '<button type="button" class="btn-clear-search" id="catalog-clear-search" title="Clear search">×</button>' : ''}
          </div>
          <div class="filter-select-wrap">
            <select name="status" class="catalog-filter-select" aria-label="Filter by status">
              ${options([['', 'All statuses'], ['draft', 'Draft'], ['published', 'Published'], ['archived', 'Archived']], productFilter.status)}
            </select>
          </div>
          <div class="filter-select-wrap">
            <select name="collection_id" class="catalog-filter-select" aria-label="Filter by collection">
              ${options([['', 'All collections'], ...collections.map(c => [c.id, c.name])], productFilter.collection_id)}
            </select>
          </div>
        </form>
      </div>

      ${prodHeadingsOpen ? `
        <div class="col-headings-studio" id="prod-headings-studio">
          <div class="col-headings-top-row">
            <div class="col-headings-title-wrap">
              <span class="col-headings-icon-badge">Aa</span>
              <div>
                <h4 class="col-headings-heading">Storefront Products & Section Headings</h4>
                <p class="col-headings-desc">Configure the titles and introductory deck text displayed on alphazee.tech/products and the main homepage.</p>
              </div>
            </div>
            <span class="col-headings-live-badge">${prodScope === 'homepage' ? 'Live on alphazee.tech (Home)' : 'Live on alphazee.tech/products'}</span>
          </div>

          <div class="col-headings-scope-bar" style="display: flex; gap: 8px; margin-bottom: 14px; border-bottom: 1px solid var(--color-border); padding-bottom: 10px;">
            <button type="button" class="btn btn-sm ${prodScope === 'products_page' ? 'btn-primary' : 'btn-secondary'} btn-scope-prod" data-scope="products_page" style="font-size: 0.75rem; padding: 4px 10px;">
              Catalog Page (/products)
            </button>
            <button type="button" class="btn btn-sm ${prodScope === 'homepage' ? 'btn-primary' : 'btn-secondary'} btn-scope-prod" data-scope="homepage" style="font-size: 0.75rem; padding: 4px 10px;">
              Homepage Section (The current edit)
            </button>
          </div>

          <div class="col-headings-body-grid">
            <div class="col-headings-inputs">
              <div class="form-group" style="margin-bottom: 12px;">
                <div class="col-headings-label-row">
                  <label for="input-prod-headings-title" class="col-headings-input-label">${prodScope === 'homepage' ? 'Homepage Section Heading' : 'Page Heading (H1)'}</label>
                  <span id="prod-title-counter" class="col-headings-char-counter">${(prodScope === 'homepage' ? hpProdTitle : prodPageTitle).length} / 100</span>
                </div>
                <input type="text" id="input-prod-headings-title" class="col-headings-input" maxlength="100" value="${esc(prodScope === 'homepage' ? hpProdTitle : prodPageTitle)}" placeholder="${prodScope === 'homepage' ? 'The current edit' : 'All Products'}" aria-label="Page Heading" />
              </div>

              <div class="form-group" style="margin-bottom: 14px;">
                <div class="col-headings-label-row">
                  <label for="input-prod-headings-subtitle" class="col-headings-input-label">${prodScope === 'homepage' ? 'Homepage Section Subtitle / Deck' : 'Page Subtitle / Deck Line'}</label>
                  <span id="prod-subtitle-counter" class="col-headings-char-counter">${(prodScope === 'homepage' ? hpProdSubtitle : prodPageSubtitle).length} / 255</span>
                </div>
                <textarea id="input-prod-headings-subtitle" rows="2" class="col-headings-textarea" maxlength="255" placeholder="${prodScope === 'homepage' ? 'A curated selection of our latest pieces.' : 'Find a piece that feels like you. Explore our complete catalog.'}" aria-label="Page Subtitle">${esc(prodScope === 'homepage' ? hpProdSubtitle : prodPageSubtitle)}</textarea>
              </div>

              <div class="col-headings-actions-row">
                <button type="button" id="btn-save-prod-headings" class="btn btn-primary btn-save-headings" ${prodHeadingsSaving ? 'disabled' : ''}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>
                  <span>${prodHeadingsSaving ? 'Saving…' : 'Save Headings'}</span>
                </button>
                <button type="button" id="btn-reset-prod-headings" class="btn btn-secondary btn-reset-headings" title="Reset to original brand defaults" aria-label="Reset to default headings">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path></svg>
                  <span>Reset Default</span>
                </button>
                <span class="col-headings-alert" id="prod-headings-alert">${esc(prodHeadingsAlert || '')}</span>
              </div>
            </div>

            <!-- Real-time Preview -->
            <div class="col-headings-preview-card">
              <div class="preview-header-bar">
                <span class="preview-tag">Live Storefront Preview</span>
                <span class="preview-url">${prodScope === 'homepage' ? 'alphazee.tech (Section)' : 'alphazee.tech/products'}</span>
              </div>
              <div class="preview-content">
                <div class="preview-breadcrumbs">
                  <span class="preview-crumb-home">Home</span>
                  <span class="preview-crumb-sep">/</span>
                  <span class="preview-crumb-curr">${prodScope === 'homepage' ? 'Featured Section' : 'Products'}</span>
                </div>
                <h3 id="preview-prod-title" class="preview-col-h1">${esc((prodScope === 'homepage' ? hpProdTitle : prodPageTitle) || (prodScope === 'homepage' ? 'The current edit' : 'All Products'))}</h3>
                <p id="preview-prod-subtitle" class="preview-col-p">${esc((prodScope === 'homepage' ? hpProdSubtitle : prodPageSubtitle) || (prodScope === 'homepage' ? 'A curated selection of our latest pieces.' : 'Find a piece that feels like you. Explore our complete catalog.'))}</p>
              </div>
            </div>
          </div>
        </div>
      ` : ''}

      ${loadedProducts.length ? `<div class="catalog-grid" id="catalog-products-grid">${loadedProducts.map(p => renderProductCardHtml(p)).join('')}</div>`
        : '<p>No products match. Create your first draft to begin.</p>'}

      <div id="catalog-products-footer">
        ${renderLoadMoreBar({
          shown: loadedProducts.length,
          total: productsTotal,
          batchSize: ADMIN_BATCH_SIZE,
          loading: productsLoadingMore,
          noun: 'products',
          buttonId: 'catalog-products-load-more',
          resetId: 'catalog-products-collapse',
          topId: 'catalog-products-top',
        })}
      </div>
    `);

    function renderProductCardHtml(p) {
      const thumbUrl = p.image_url || p.media?.find(m => m.role === 'primary')?.asset?.url || p.media?.[0]?.asset?.url || '';
      const statusClass = p.status === 'published' ? 'status-published' : (p.status === 'draft' ? 'status-draft' : 'status-archived');
      const statusLabel = p.status === 'published' ? 'Published' : (p.status === 'draft' ? 'Draft' : 'Archived');
      const displayTitle = p.title || 'Untitled draft';
      const displaySlug = p.slug || 'no-slug';
      return `
        <article class="catalog-card catalog-product-card az-virtual-card" data-product-card="${esc(p.id)}">
          <div class="catalog-card-body">
            <div class="catalog-card-media-wrapper">
              ${thumbUrl
                ? `<img src="${esc(thumbUrl)}" alt="${esc(displayTitle)}" class="catalog-card-thumb" loading="lazy" decoding="async">`
                : `<div class="catalog-card-thumb catalog-card-thumb-empty" title="No image uploaded">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                      <circle cx="8.5" cy="8.5" r="1.5"></circle>
                      <polyline points="21 15 16 10 5 21"></polyline>
                    </svg>
                  </div>`
              }
            </div>
            <div class="catalog-card-info">
              <div class="catalog-card-top-row">
                <span class="catalog-status-badge ${statusClass}">${statusLabel}</span>
                ${p.is_featured ? '<span class="catalog-status-badge status-featured">Featured</span>' : ''}
                <span class="catalog-variants-count">${p.variants?.length || 0} variant${(p.variants?.length || 0) === 1 ? '' : 's'}</span>
              </div>
              <h3 class="catalog-card-title" title="${esc(displayTitle)}">${esc(displayTitle)}</h3>
              <p class="catalog-card-slug" title="/${esc(displaySlug)}">/${esc(displaySlug)}</p>
            </div>
          </div>
          <div class="catalog-card-actions">
            <button type="button" class="btn-card-action btn-card-edit" data-edit-product="${esc(p.id)}" title="Edit product" aria-label="Edit product">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
              </svg>
            </button>
            <button type="button" class="btn-card-action btn-card-delete" data-delete-product="${esc(p.id)}" data-status="${esc(p.status)}" title="Delete product" aria-label="Delete product">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          </div>
        </article>
      `;
    }

    const productsGrid = query('#catalog-products-grid');
    mediaMemoryGuard?.disconnect();
    mediaMemoryGuard = createMediaMemoryGuard(productsGrid);
    mediaMemoryGuard.observeAll(productsGrid);

    const updateProductsFooter = () => {
      const footer = query('#catalog-products-footer');
      if (!footer) return;
      footer.innerHTML = renderLoadMoreBar({
        shown: loadedProducts.length,
        total: productsTotal,
        batchSize: ADMIN_BATCH_SIZE,
        loading: productsLoadingMore,
        noun: 'products',
        buttonId: 'catalog-products-load-more',
        resetId: 'catalog-products-collapse',
        topId: 'catalog-products-top',
      });
      bind('#catalog-products-load-more', async () => {
        if (productsLoadingMore || loadedProducts.length >= productsTotal) return;
        productsLoadingMore = true;
        updateProductsFooter();
        try {
          const nextPage = productsPage + 1;
          const nextData = await api.fetchOwnerProducts({ ...productFilter, page: nextPage, page_size: ADMIN_BATCH_SIZE });
          if (!current()) return;
          productsPage = nextPage;
          productsTotal = nextData.total ?? productsTotal;
          const { merged, added } = dedupeAppendById(loadedProducts, nextData.products || []);
          loadedProducts = merged;
          if (productsGrid && added.length) {
            const cardHost = document.createElement('div');
            cardHost.innerHTML = added.map(renderProductCardHtml).join('');
            wireProductCards(cardHost);
            productsGrid.append(...cardHost.children);
            mediaMemoryGuard?.observeAll(productsGrid);
          }
        } catch (err) {
          status(catalogError(err), true);
        } finally {
          productsLoadingMore = false;
          if (current()) updateProductsFooter();
        }
      });
      bind('#catalog-products-collapse', () => {
        productsPage = 1;
        action(products);
        scrollToElementTop(container);
      });
      bind('#catalog-products-top', () => scrollToElementTop(container));
    };

    bind('#catalog-new-product', () => action(() => api.createOwnerProduct(), product => editProduct(product)));
    bind('#catalog-clear-search', () => {
      productFilter.search = '';
      productsPage = 1;
      action(products);
    });
    function wireProductCards(scopeEl) {
      if (!scopeEl) return;
      scopeEl.querySelectorAll('[data-edit-product]').forEach(node => node.addEventListener('click', () => action(() => api.fetchOwnerProduct(node.dataset.editProduct), p => editProduct(p))));
      scopeEl.querySelectorAll('[data-delete-product]').forEach(node => node.addEventListener('click', () => {
        const id = node.dataset.deleteProduct;
        const prodStatus = node.dataset.status;
        if (prodStatus === 'published') {
          status('Make it unpublished first then delete', true);
          if (typeof window !== 'undefined' && typeof window.alert === 'function') {
            window.alert('Make it unpublished first then delete');
          }
          return;
        }
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('Delete this product permanently? This action cannot be undone.')) return;
        }
        action(() => api.deleteOwnerProduct(id), async () => {
          await products();
          status('Product deleted.');
        });
      }));
    }
    wireProductCards(productsGrid);

    const searchForm = query('#catalog-search');
    const triggerSearch = () => {
      productFilter = {
        search: (searchForm.querySelector('[name="search"]')?.value || '').trim(),
        status: searchForm.querySelector('[name="status"]')?.value || '',
        collection_id: searchForm.querySelector('[name="collection_id"]')?.value || '',
      };
      productsPage = 1;
      action(products);
    };

    searchForm.addEventListener('submit', event => {
      event.preventDefault();
      triggerSearch();
    });
    searchForm.querySelector('[name="status"]')?.addEventListener('change', triggerSearch);
    searchForm.querySelector('[name="collection_id"]')?.addEventListener('change', triggerSearch);

    updateProductsFooter();

    bind('#btn-toggle-prod-headings', () => {
      prodHeadingsOpen = !prodHeadingsOpen;
      products();
    });

    if (prodHeadingsOpen) {
      container.querySelectorAll('.btn-scope-prod').forEach(btn => {
        btn.addEventListener('click', () => {
          prodScope = btn.dataset.scope || 'products_page';
          products();
        });
      });

      const titleInput = query('#input-prod-headings-title');
      const subtitleInput = query('#input-prod-headings-subtitle');
      const previewTitle = query('#preview-prod-title');
      const previewSubtitle = query('#preview-prod-subtitle');
      const titleCounter = query('#prod-title-counter');
      const subtitleCounter = query('#prod-subtitle-counter');

      titleInput?.addEventListener('input', e => {
        if (prodScope === 'homepage') {
          hpProdTitle = e.target.value;
          if (titleCounter) titleCounter.textContent = `${hpProdTitle.length} / 100`;
          if (previewTitle) previewTitle.textContent = hpProdTitle || 'The current edit';
        } else {
          prodPageTitle = e.target.value;
          if (titleCounter) titleCounter.textContent = `${prodPageTitle.length} / 100`;
          if (previewTitle) previewTitle.textContent = prodPageTitle || 'All Products';
        }
      });

      subtitleInput?.addEventListener('input', e => {
        if (prodScope === 'homepage') {
          hpProdSubtitle = e.target.value;
          if (subtitleCounter) subtitleCounter.textContent = `${hpProdSubtitle.length} / 255`;
          if (previewSubtitle) previewSubtitle.textContent = hpProdSubtitle || 'A curated selection of our latest pieces.';
        } else {
          prodPageSubtitle = e.target.value;
          if (subtitleCounter) subtitleCounter.textContent = `${prodPageSubtitle.length} / 255`;
          if (previewSubtitle) previewSubtitle.textContent = prodPageSubtitle || 'Find a piece that feels like you. Explore our complete catalog.';
        }
      });

      bind('#btn-reset-prod-headings', () => {
        if (prodScope === 'homepage') {
          hpProdTitle = 'The current edit';
          hpProdSubtitle = 'A curated selection of our latest pieces.';
          if (titleInput) titleInput.value = hpProdTitle;
          if (subtitleInput) subtitleInput.value = hpProdSubtitle;
          if (titleCounter) titleCounter.textContent = `${hpProdTitle.length} / 100`;
          if (subtitleCounter) subtitleCounter.textContent = `${hpProdSubtitle.length} / 255`;
          if (previewTitle) previewTitle.textContent = hpProdTitle;
          if (previewSubtitle) previewSubtitle.textContent = hpProdSubtitle;
        } else {
          prodPageTitle = 'All Products';
          prodPageSubtitle = 'Find a piece that feels like you. Explore our complete catalog.';
          if (titleInput) titleInput.value = prodPageTitle;
          if (subtitleInput) subtitleInput.value = prodPageSubtitle;
          if (titleCounter) titleCounter.textContent = `${prodPageTitle.length} / 100`;
          if (subtitleCounter) subtitleCounter.textContent = `${prodPageSubtitle.length} / 255`;
          if (previewTitle) previewTitle.textContent = prodPageTitle;
          if (previewSubtitle) previewSubtitle.textContent = prodPageSubtitle;
        }
      });

      bind('#btn-save-prod-headings', async () => {
        if (prodHeadingsSaving) return;
        prodHeadingsSaving = true;
        const saveBtn = query('#btn-save-prod-headings');
        if (saveBtn) {
          saveBtn.disabled = true;
          const labelSpan = saveBtn.querySelector('span');
          if (labelSpan) labelSpan.textContent = 'Saving…';
        }
        try {
          const payload = {
            products_page_title: (prodPageTitle || '').trim() || 'All Products',
            products_page_subtitle: (prodPageSubtitle || '').trim() || 'Find a piece that feels like you. Explore our complete catalog.',
            homepage_products_title: (hpProdTitle || '').trim() || 'The current edit',
            homepage_products_subtitle: (hpProdSubtitle || '').trim() || 'A curated selection of our latest pieces.'
          };
          await api.updateAdminStoreSettings(payload);
          prodHeadingsAlert = 'Headings saved successfully.';
          status('Storefront product headings saved.');
          setTimeout(() => {
            prodHeadingsAlert = '';
            const alertEl = query('#prod-headings-alert');
            if (alertEl) alertEl.textContent = '';
          }, 3500);
        } catch (err) {
          prodHeadingsAlert = err.message || 'Failed to save headings';
          status(err.message || 'Failed to save headings', true);
        } finally {
          prodHeadingsSaving = false;
          if (saveBtn) {
            saveBtn.disabled = false;
            const labelSpan = saveBtn.querySelector('span');
            if (labelSpan) labelSpan.textContent = 'Save Headings';
          }
          const alertEl = query('#prod-headings-alert');
          if (alertEl) alertEl.textContent = prodHeadingsAlert;
        }
      });
    }
  }

  const STANDARD_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', 'One Size'];

  function generateSkuSuggestion(colorName, size) {
    const titleInput = query('#catalog-product-form [name="title"]')?.value?.trim();
    const slugInput = query('#catalog-product-form [name="slug"]')?.value?.trim();
    const rawTitle = titleInput || currentProduct?.title || slugInput || currentProduct?.slug || 'Product';
    return generateSku(rawTitle, colorName, size);
  }

  function variantRowMarkup(v, colorName) {
    const price = v.price_minor === null || v.price_minor === undefined ? '' : `${Math.floor(v.price_minor / 100)}.${String(v.price_minor % 100).padStart(2, '0')}`;
    const costPrice = v.cost_price_minor === null || v.cost_price_minor === undefined ? '' : `${Math.floor(v.cost_price_minor / 100)}.${String(v.cost_price_minor % 100).padStart(2, '0')}`;
    const size = v.size || '';
    const stock = v.stock_on_hand !== undefined ? v.stock_on_hand : '';
    const held = v.held_reservations || 0;
    const avail = v.available_to_sell !== undefined ? v.available_to_sell : stock;
    const invVer = v.inventory_version ?? '';
    const isVendorManagedExisting = Boolean(v.id) && currentProduct?.stock_management_source === 'vendor_managed';
    const holdWarning = v.has_open_shortage ? ' · <strong style="color:#F87171;">Open Shortage</strong>' : (v.ownership_review_required ? ' · <strong style="color:#FBBF24;">Ownership Review</strong>' : '');
    return `<fieldset class="catalog-variant variant-size-card" ${v.id ? `data-variant-id="${v.id}"` : ''} data-size="${esc(size)}">
      <legend class="variant-size-legend">
        Size: <strong>${esc(size || 'Standard')}</strong>${v.id ? ` · Variant #${v.id}` : ' · new'}
        ${v.id ? `<span class="variant-stock-summary-tag" style="margin-left: 10px; font-size: 0.75rem; color: rgba(255, 255, 255, 0.6); font-weight: normal;">(Stock: <strong style="color: #FFFFFF;">${stock || 0}</strong> | Held: ${held} | Avail: <strong style="color: ${avail > 0 ? '#4ADE80' : '#F87171'};">${avail || 0}</strong>${holdWarning})</span>` : ''}
      </legend>
      <input type="hidden" name="color" value="${esc(colorName || v.color || '')}">
      <input type="hidden" name="size" value="${esc(size)}">
      <div class="catalog-fields variant-fields-row">
        ${field('sku', 'SKU (required)', v.sku || '', { max: 100 })}
        ${field('price', 'Retail price PKR', price, { max: 20 })}
        ${field('cost_price', 'Wholesale cost PKR', costPrice, { max: 20 })}
        <label>Stock (units)
          <input type="number" name="initial_stock" min="0" step="1" placeholder="e.g. 10" value="${esc(String(stock !== '' ? stock : ''))}" data-original-stock="${esc(String(stock !== '' ? stock : ''))}" data-inventory-version="${esc(String(invVer))}" ${isVendorManagedExisting ? 'readonly title="Vendor-managed stock is updated in Vendor Portal or the Stock panel below"' : ''}>
        </label>
        <label>Availability
          <select name="availability">${options([['available', 'Available'], ['unavailable', 'Unavailable'], ['unknown', 'Unknown']], v.availability || 'available')}</select>
        </label>
        <label class="variant-active-label">
          <input name="variant_active" type="checkbox" ${v.is_active ? 'checked' : ''}>
          <span>Active variant</span>
        </label>
        <div class="variant-action-wrap">
          ${v.id
            ? '<span class="variant-db-note" title="Saved in database">Saved in DB</span>'
            : '<button type="button" class="btn-card-action btn-remove-size" data-remove-variant title="Remove size" aria-label="Remove size" style="color: #f87171;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg></button>'}
        </div>
      </div>
      ${v.id ? `<div data-variant-stock="${v.id}"></div>` : ''}
    </fieldset>`;
  }

  function colorCardMarkup(colorName, variants, index) {
    const activeSizes = new Set(variants.map(v => v.size || '').filter(Boolean));
    const allPillSizes = [...new Set([...STANDARD_SIZES, ...activeSizes])];
    return `<div class="color-group-card" data-color-index="${index}">
      <div class="color-group-header">
        <div class="color-group-title-wrap">
          <label class="color-name-label">
            <span class="color-label-text">Color Name <strong style="color: #f87171;">*</strong></span>
            <input type="text" class="color-group-name" value="${esc(colorName)}" placeholder="e.g. Jet Black, Chalk White, Forest Green" maxlength="100" required>
          </label>
        </div>
        <div class="color-group-batch-wrap">
          <div class="batch-price-box">
            <input type="text" class="color-batch-price" placeholder="Batch price (PKR)" maxlength="20" title="Retail selling price for all sizes">
            <button type="button" class="btn-card-action btn-apply-batch-price" title="Apply retail price to all sizes of this color" aria-label="Apply retail price to all sizes">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            </button>
          </div>
          <div class="batch-cost-box">
            <input type="text" class="color-batch-cost" placeholder="Batch cost (PKR)" maxlength="20" title="Wholesale cost for all sizes">
            <button type="button" class="btn-card-action btn-apply-batch-cost" title="Apply wholesale cost to all sizes of this color" aria-label="Apply wholesale cost to all sizes">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            </button>
          </div>
          <div class="batch-stock-box">
            <input type="number" min="0" step="1" class="color-batch-stock" placeholder="Batch stock" title="Stock units for all sizes">
            <button type="button" class="btn-card-action btn-apply-batch-stock" title="Apply stock to all sizes of this color" aria-label="Apply stock to all sizes">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            </button>
          </div>
          <button type="button" class="btn-card-action btn-remove-color-group" title="Remove this color group" aria-label="Remove this color group" style="color: #f87171;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
          </button>
        </div>
      </div>
      <div class="color-sizes-selector-section">
        <div class="color-sizes-label">Available Sizes for this Color (click to enable/disable):</div>
        <div class="color-sizes-pills-bar">
          ${allPillSizes.map(sz => {
            const isActive = activeSizes.has(sz);
            return `<button type="button" class="size-pill ${isActive ? 'is-active' : 'is-inactive'}" data-size="${esc(sz)}">${isActive ? '✓' : '+'} ${esc(sz)}</button>`;
          }).join('')}
          <div class="custom-size-adder">
            <input type="text" class="custom-size-input" placeholder="Custom size" maxlength="50">
            <button type="button" class="btn btn-secondary btn-add-custom-size" style="font-size: 0.75rem; padding: 4px 8px;">+ Add Size</button>
          </div>
        </div>
      </div>
      <div class="color-variants-list">
        ${variants.map(v => variantRowMarkup(v, colorName)).join('')}
      </div>
    </div>`;
  }

  function variantMarkup(v, index) {
    return variantRowMarkup(v, v.color || '');
  }

  function wireColorGroup(card) {
    const nameInput = card.querySelector('.color-group-name');
    nameInput?.addEventListener('input', () => {
      const newColor = nameInput.value.trim();
      card.querySelectorAll('.catalog-variant input[name="color"]').forEach(inp => {
        inp.value = newColor;
      });
      markDirty();
    });

    const pillsBar = card.querySelector('.color-sizes-pills-bar');
    const variantsList = card.querySelector('.color-variants-list');

    function wirePill(pill) {
      pill.addEventListener('click', () => {
        const sz = pill.dataset.size;
        const isCurrentlyActive = pill.classList.contains('is-active');
        if (isCurrentlyActive) {
          const row = [...variantsList.querySelectorAll('.catalog-variant')].find(r => r.dataset.size === sz);
          if (row) {
            if (row.dataset.variantId) {
              if (!window.confirm(`Variant #${row.dataset.variantId} (Size ${sz}) is saved in catalog. Remove this variant?`)) return;
            }
            row.remove();
            pill.classList.remove('is-active');
            pill.classList.add('is-inactive');
            pill.textContent = `+ ${sz}`;
            markDirty();
          }
        } else {
          const cName = nameInput ? nameInput.value.trim() : '';
          const batchPrice = card.querySelector('.color-batch-price')?.value?.trim();
          const pMinor = batchPrice ? parseCatalogPkr(batchPrice) : null;
          const batchCost = card.querySelector('.color-batch-cost')?.value?.trim();
          const cMinor = batchCost ? parseCatalogPkr(batchCost) : null;
          const batchStock = card.querySelector('.color-batch-stock')?.value?.trim();
          const sUnits = batchStock && !isNaN(Number(batchStock)) && Number(batchStock) >= 0 ? parseInt(batchStock, 10) : undefined;
          const suggestedSku = generateSkuSuggestion(cName, sz);
          const wrapper = document.createElement('div');
          wrapper.innerHTML = variantRowMarkup({
            sku: suggestedSku,
            size: sz,
            color: cName,
            price_minor: pMinor,
            cost_price_minor: cMinor,
            stock_on_hand: sUnits,
            is_active: false,
            availability: 'available',
          }, cName);
          const newRow = wrapper.firstElementChild || wrapper;
          variantsList.appendChild(newRow);
          wireRemoveVariants();
          pill.classList.remove('is-inactive');
          pill.classList.add('is-active');
          pill.textContent = `✓ ${sz}`;
          markDirty();
        }
      });
    }

    card.querySelectorAll('.size-pill').forEach(wirePill);

    const customInput = card.querySelector('.custom-size-input');
    const addCustomBtn = card.querySelector('.btn-add-custom-size');
    const handleAddCustom = () => {
      const rawSz = customInput.value.trim();
      if (!rawSz) { customInput.focus(); return; }
      let pill = [...card.querySelectorAll('.size-pill')].find(p => p.dataset.size?.toUpperCase() === rawSz.toUpperCase());
      if (!pill) {
        pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'size-pill is-inactive';
        pill.setAttribute('data-size', rawSz);
        pill.textContent = `+ ${rawSz}`;
        const adder = card.querySelector('.custom-size-adder');
        if (adder) {
          pillsBar.insertBefore(pill, adder);
        } else {
          pillsBar.appendChild(pill);
        }
        wirePill(pill);
      }
      if (pill.classList.contains('is-inactive')) {
        pill.click();
      }
      customInput.value = '';
    };
    addCustomBtn?.addEventListener('click', handleAddCustom);
    customInput?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleAddCustom();
      }
    });

    const batchPriceBtn = card.querySelector('.btn-apply-batch-price');
    batchPriceBtn?.addEventListener('click', () => {
      const batchInput = card.querySelector('.color-batch-price');
      const batchVal = batchInput.value.trim();
      if (!batchVal) {
        status('Enter a price amount in PKR first.', true);
        return;
      }
      const pMinor = parseCatalogPkr(batchVal);
      if (pMinor === null) {
        status('Variant price must be a nonnegative PKR amount with at most two decimal places.', true);
        return;
      }
      const formatted = `${Math.floor(pMinor / 100)}.${String(pMinor % 100).padStart(2, '0')}`;
      variantsList.querySelectorAll('.catalog-variant input[name="price"]').forEach(inp => {
        inp.value = formatted;
      });
      markDirty();
      status(`Applied PKR ${formatted} to sizes in this color.`);
    });

    const batchCostBtn = card.querySelector('.btn-apply-batch-cost');
    batchCostBtn?.addEventListener('click', () => {
      const batchInput = card.querySelector('.color-batch-cost');
      const batchVal = batchInput.value.trim();
      if (!batchVal) {
        status('Enter a wholesale cost amount in PKR first.', true);
        return;
      }
      const cMinor = parseCatalogPkr(batchVal);
      if (cMinor === null) {
        status('Wholesale cost must be a nonnegative PKR amount with at most two decimal places.', true);
        return;
      }
      const formatted = `${Math.floor(cMinor / 100)}.${String(cMinor % 100).padStart(2, '0')}`;
      variantsList.querySelectorAll('.catalog-variant input[name="cost_price"]').forEach(inp => {
        inp.value = formatted;
      });
      markDirty();
      status(`Applied wholesale cost PKR ${formatted} to sizes in this color.`);
    });

    const batchStockBtn = card.querySelector('.btn-apply-batch-stock');
    batchStockBtn?.addEventListener('click', () => {
      const stockInput = card.querySelector('.color-batch-stock');
      const stockVal = stockInput.value.trim();
      if (!stockVal || isNaN(Number(stockVal)) || Number(stockVal) < 0) {
        status('Enter a non-negative whole unit stock number first.', true);
        return;
      }
      const val = parseInt(stockVal, 10);
      let updatedCount = 0;
      variantsList.querySelectorAll('.catalog-variant input[name="initial_stock"]').forEach(inp => {
        if (inp.readOnly) return;
        inp.value = val;
        updatedCount++;
      });
      if (updatedCount > 0) {
        markDirty();
        status(`Applied stock (${val} units) to ${updatedCount} editable size(s) in this color.`);
      } else {
        status('Vendor-managed stock is updated in Vendor Portal or the Stock panel below.', true);
      }
    });

    const removeColorBtn = card.querySelector('.btn-remove-color-group');
    removeColorBtn?.addEventListener('click', () => {
      const savedVariants = card.querySelectorAll('.catalog-variant[data-variant-id]');
      if (savedVariants.length > 0) {
        if (!window.confirm('This color has saved variants in the catalog. Deactivate all sizes in this color so shoppers cannot purchase them?')) return;
        savedVariants.forEach(row => {
          const activeCb = row.querySelector('[name="variant_active"]');
          if (activeCb) activeCb.checked = false;
          const availSel = row.querySelector('[name="availability"]');
          if (availSel) availSel.value = 'unavailable';
        });
        card.querySelectorAll('.catalog-variant:not([data-variant-id])').forEach(row => row.remove());
        card.style.opacity = '0.55';
        markDirty();
        status('Marked saved color variants inactive & unavailable. Click Save Product to apply.');
        return;
      }
      card.remove();
      markDirty();
    });
  }

  function renderStockMatrix(variants) {
    if (!variants || variants.length === 0) return '';
    const colors = [...new Set(variants.map(v => v.color || 'Standard'))];
    const sizes = [...new Set(variants.map(v => v.size || 'Standard'))];
    let grandStock = 0, grandAvail = 0;

    const rows = colors.map(col => {
      let colStock = 0;
      let colAvail = 0;
      const cells = sizes.map(sz => {
        const match = variants.find(v => (v.color || 'Standard') === col && (v.size || 'Standard') === sz);
        if (!match) return '<td style="padding: 6px 10px; text-align: center; color: rgba(255,255,255,0.25);">—</td>';
        const st = match.stock_on_hand || 0;
        const av = match.available_to_sell !== undefined ? match.available_to_sell : st;
        colStock += st;
        colAvail += av;
        grandStock += st;
        grandAvail += av;
        return `<td style="padding: 6px 10px; text-align: center;"><span style="color: #FFFFFF; font-weight: 600;">${st}</span> <span style="color: ${av > 0 ? '#4ADE80' : '#F87171'}; font-size: 0.75rem;">(${av} av)</span></td>`;
      }).join('');
      return `<tr style="border-bottom: 1px solid rgba(255,255,255,0.06);"><td style="padding: 6px 10px; font-weight: 600; color: #FFFFFF;">${esc(col)}</td>${cells}<td style="padding: 6px 10px; text-align: right; font-weight: 700; color: #F4F4F5;">${colStock} <span style="font-size: 0.75rem; color: #94A3B8;">(${colAvail} av)</span></td></tr>`;
    }).join('');

    return `
      <details class="catalog-stock-matrix-accordion" style="margin: 14px 0 20px 0; background: #161A18; border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; padding: 12px;" open>
        <summary style="font-weight: 700; cursor: pointer; color: #FFFFFF; font-size: 0.875rem; user-select: none;">
          Color × Size Stock Breakdown & Reorder Matrix (Total: ${grandStock} on hand · ${grandAvail} available to sell)
        </summary>
        <div style="overflow-x: auto; margin-top: 12px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.8125rem;">
            <thead>
              <tr style="border-bottom: 1px solid rgba(255,255,255,0.12); color: rgba(255,255,255,0.6);">
                <th style="padding: 6px 10px; text-align: left;">Color</th>
                ${sizes.map(sz => `<th style="padding: 6px 10px; text-align: center;">Size ${esc(sz)}</th>`).join('')}
                <th style="padding: 6px 10px; text-align: right;">Total Units</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>
      </details>
    `;
  }

  async function editProduct(product) {
    stockViews.forEach(v => v.destroy()); stockViews = [];
    const [supData] = await Promise.all([
      api.fetchAdminSuppliers().catch(() => ({ suppliers: [] })),
      loadAssets(),
    ]);
    if (!current()) return;
    const allExternalVendors = (supData?.suppliers || []).filter(s => s.supplier_type !== 'alphazee_internal');
    const activeVendors = allExternalVendors.filter(s => s.status === 'active');
    const vendorsForSelect = [...activeVendors];
    if (product.vendor_id && !vendorsForSelect.some(v => String(v.id) === String(product.vendor_id))) {
      const assignedVendor = allExternalVendors.find(v => String(v.id) === String(product.vendor_id));
      if (assignedVendor) {
        vendorsForSelect.unshift(assignedVendor);
      } else if (context.createForVendor && String(product.vendor_id) === String(context.createForVendor.id)) {
        vendorsForSelect.unshift(context.createForVendor);
      } else {
        vendorsForSelect.unshift({ id: product.vendor_id, name: 'Assigned Vendor', slug: String(product.vendor_id).slice(0, 8) });
      }
    }
    const vendorOptions = vendorsForSelect.map(v => `<option value="${esc(v.id)}" ${String(product.vendor_id || '') === String(v.id) ? 'selected' : ''}>${esc(v.name)} (${esc(v.slug || v.id)})</option>`).join('');
    const lockedSource = product.stock_management_source || 'alphazee_managed';
    const lockedVendorId = product.vendor_id ? String(product.vendor_id) : '';
    const isVendorLocked = Boolean(
      product.id && lockedSource === 'vendor_managed' && lockedVendorId
    );
    const vendorLockReason = product.status === 'published'
      ? 'Vendor assignment cannot be changed while this product is live (published). Inventory balances, active holds, and supplier settlement ledgers are tied to the current vendor.'
      : 'This product is already assigned to a vendor and cannot be reassigned to another vendor or switched to AlphaZee Internal. Create a new product under the new vendor instead.';

    currentProduct = product; links = (product.media || []).map(link => ({ ...link, asset_id: link.asset.id }));
    context.setDirty(false);
    const archived = product.status === 'archived';

    const colorMap = new Map();
    for (const v of product.variants || []) {
      const col = v.color ? v.color.trim() : '';
      if (!colorMap.has(col)) colorMap.set(col, []);
      colorMap.get(col).push(v);
    }
    let initialColorGroupsHtml = '';
    if (colorMap.size === 0) {
      initialColorGroupsHtml = colorCardMarkup('', [], 0);
    } else {
      let idx = 0;
      for (const [cName, vars] of colorMap.entries()) {
        initialColorGroupsHtml += colorCardMarkup(cName, vars, idx++);
      }
    }

    const activeColIds = new Set(product.collection_ids || (product.collection_id ? [product.collection_id] : []));

    const statusClass = product.status === 'published' ? 'status-published' : (product.status === 'draft' ? 'status-draft' : 'status-archived');
    const statusLabel = product.status === 'published' ? 'Published' : (product.status === 'draft' ? 'Draft' : 'Archived');
    const displayTitle = product.title || 'Untitled draft';

    shell(`
      <div class="draft-header-bar">
        <div class="draft-header-left">
          <button type="button" class="btn-action-icon" id="catalog-back-products" title="Back to products" aria-label="Back to products">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <line x1="19" y1="12" x2="5" y2="12"></line>
              <polyline points="12 19 5 12 12 5"></polyline>
            </svg>
          </button>
          ${typeof context.onReturn === 'function' ? `
            <button type="button" class="btn-action-pill" id="catalog-return-caller" title="Back to ${esc(context.returnLabel || 'previous view')}" aria-label="Back to ${esc(context.returnLabel || 'previous view')}">
              ← Back to ${esc(context.returnLabel || 'Supplier')}
            </button>
          ` : ''}
          <div class="draft-title-block">
            <h2 class="draft-page-title" title="${esc(displayTitle)}">${esc(displayTitle)}</h2>
            <div class="draft-meta-tags">
              <span class="catalog-status-badge ${statusClass}">${statusLabel}</span>
              <span id="catalog-product-state" class="catalog-version-pill" title="Version ${product.edit_version}">v${product.edit_version}</span>
            </div>
          </div>
        </div>

        <div class="draft-header-actions">
          <button type="button" class="btn-action-icon" id="catalog-reload-product" title="Reload saved product" aria-label="Reload saved product">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 4 23 10 17 10"></polyline>
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
            </svg>
          </button>

          ${!archived ? `
            <button type="button" class="btn-action-icon ${product.status === 'published' ? 'btn-action-unpublish' : 'btn-action-publish'}" id="catalog-publish" title="${product.status === 'published' ? 'Unpublish product (make private)' : 'Publish product (make live)'}" aria-label="${product.status === 'published' ? 'Unpublish product' : 'Publish product'}">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                ${product.status === 'published'
                  ? `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>`
                  : `<circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>`
                }
              </svg>
            </button>
            <button type="button" class="btn-action-icon btn-action-archive" id="catalog-archive" title="Archive product" aria-label="Archive product">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="21 8 21 21 3 21 3 8"></polyline>
                <rect x="1" y="3" width="22" height="5"></rect>
                <line x1="10" y1="12" x2="14" y2="12"></line>
              </svg>
            </button>
          ` : `
            <button type="button" class="btn-action-icon btn-action-restore" id="catalog-restore" title="Restore to draft" aria-label="Restore to draft">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="1 4 1 10 7 10"></polyline>
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
              </svg>
            </button>
          `}

          <button type="button" class="btn-action-icon btn-action-delete" id="catalog-delete-product" title="Delete product" aria-label="Delete product">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
          </button>

          <button type="submit" form="catalog-product-form" class="btn-action-icon btn-action-save" id="catalog-save-product" title="Save product and media" aria-label="Save product and media">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="17 21 17 13 7 13 7 21"></polyline>
              <polyline points="7 3 7 8 15 8"></polyline>
            </svg>
          </button>
        </div>
      </div>

      <form id="catalog-product-form" class="catalog-edit-form" novalidate>
        <fieldset ${archived ? 'disabled' : ''} class="catalog-edit-fieldset">

          <!-- Card 1: Basic Information (Row by row) -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header">
              <h3 class="catalog-form-card-title">Basic Information</h3>
              <p class="catalog-form-card-desc">Product title, URL slug, and customer descriptions.</p>
            </div>
            <div class="form-rows-stack">
              <div class="form-row-2col">
                ${field('title', 'Product Title', product.title, { max: 300 })}
                ${slugFieldMarkup(product.slug, { label: 'URL Slug', auto: !product.slug, idPrefix: 'product' })}
              </div>
              <div class="form-row">
                ${field('badge', 'Card Badge (e.g. New Season, Limited Edition)', product.badge, { max: 100 })}
              </div>
              <div class="form-row">
                ${field('short_description', 'Short Summary (appears in previews and lists)', product.short_description, { textarea: true, max: 2000 })}
              </div>
              <div class="form-row">
                ${field('description', 'Customer Detailed Description', product.description, { textarea: true, max: 20000 })}
              </div>
            </div>
          </div>

          <!-- Card 2: Organization & Inventory Responsibility -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header">
              <h3 class="catalog-form-card-title">Organization & Stock Responsibility</h3>
              <p class="catalog-form-card-desc">Categorization and vendor stock assignment.</p>
            </div>
            <div class="form-rows-stack">
              <div class="form-row">
                <label class="section-sublabel">Collections (multi-select)</label>
                <div class="collections-picker-summary" id="product-collections-summary"></div>
                <div id="product-collections-inputs" hidden>
                  ${collections.filter(c => activeColIds.has(c.id)).map(c => `<input type="hidden" name="collection_ids" value="${esc(c.id)}">`).join('')}
                </div>
                <div style="margin-top: 8px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-select-collections">Choose Collections</button>
                </div>
                <select name="collection_id" style="display: none;">
                  ${options([['', 'Choose later'], ...collections.map(c => [c.id, c.name])], product.collection_id)}
                </select>
                <p class="field-help-text">Choose all collections where this product should appear.</p>
              </div>

              <div class="form-row">
                <label style="display: inline-flex; align-items: center; gap: 8px; font-size: 0.875rem; color: #fff; cursor: pointer;">
                  <input type="checkbox" name="is_featured" id="catalog-product-is-featured" ${product.is_featured ? 'checked' : ''}>
                  <span>Feature on Homepage</span>
                </label>
                <p class="field-help-text">Display this product in the Homepage horizontal featured rail (separate from the top Hero Banner).</p>
              </div>

              <div class="form-row">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
                  <label class="section-sublabel" style="margin-bottom: 0;">Who manages this product's inventory?</label>
                  ${isVendorLocked ? `<span class="vendor-lock-badge" title="Vendor assignment is locked">Vendor locked</span>` : ''}
                </div>
                ${isVendorLocked ? `<p class="field-help-text" style="margin: 6px 0 8px;">You can edit title, price, variants, and media freely. Vendor assignment is locked to protect inventory and payout ledgers.</p>` : ''}
                <div class="stock-source-options">
                  <label class="stock-source-card ${(product.stock_management_source || 'alphazee_managed') === 'alphazee_managed' ? 'is-selected' : ''} ${isVendorLocked ? 'is-locked' : ''}">
                    <input type="radio" name="stock_management_source" value="alphazee_managed" ${(product.stock_management_source || 'alphazee_managed') === 'alphazee_managed' ? 'checked' : ''} id="source-alphazee">
                    <div class="source-card-content">
                      <strong class="source-card-title">AlphaZee Internal</strong>
                      <span class="source-card-desc">Stock counted and held directly in-house without an external vendor.</span>
                    </div>
                  </label>
                  <label class="stock-source-card ${product.stock_management_source === 'vendor_managed' ? 'is-selected' : ''} ${isVendorLocked ? 'is-locked' : ''}">
                    <input type="radio" name="stock_management_source" value="vendor_managed" ${product.stock_management_source === 'vendor_managed' ? 'checked' : ''} id="source-vendor">
                    <div class="source-card-content">
                      <strong class="source-card-title">Vendor Shop</strong>
                      <span class="source-card-desc">Inventory allocated and counted by an authorized vendor partner.</span>
                    </div>
                  </label>
                </div>
                <div id="vendor-selection-wrapper" style="display: ${product.stock_management_source === 'vendor_managed' ? 'block' : 'none'}; margin-top: 12px;">
                  <label>Assigned Vendor Shop
                    <select name="vendor_id" id="catalog-vendor-id" class="vendor-select-dropdown ${isVendorLocked ? 'is-locked' : ''}">
                      <option value="">-- Choose active vendor shop --</option>
                      ${vendorOptions}
                    </select>
                  </label>
                </div>
              </div>
            </div>
          </div>

          <!-- Card 3: Specifications & Care Instructions -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header">
              <h3 class="catalog-form-card-title">Fabric & Specifications</h3>
              <p class="catalog-form-card-desc">Material composition, wash care instructions, and sizing advice.</p>
            </div>
            <div class="form-rows-stack">
              <div class="form-row">
                ${field('material', 'Material & Fabric Composition', product.material, { textarea: true })}
              </div>
              <div class="form-row">
                ${field('care', 'Care Instructions', product.care, { textarea: true })}
              </div>
              <div class="form-row">
                ${field('sizing', 'Sizing Details & Fit Guide', product.sizing, { textarea: true })}
              </div>
            </div>
          </div>

          <!-- Card 5: Colors & Available Sizes -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header catalog-variants-card-header">
              <div>
                <h3 class="catalog-form-card-title">Colors & Available Sizes</h3>
                <p class="catalog-form-card-desc">Define each color variant and choose sizes offered. Each size creates an inventory-tracked variant.</p>
              </div>
              <button type="button" class="btn btn-secondary btn-add-color-head" id="catalog-add-color">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                <span>Add Color</span>
              </button>
            </div>
            ${product.id && product.variants?.length ? renderStockMatrix(product.variants) : ''}
            <div id="catalog-variants">${initialColorGroupsHtml}</div>
          </div>

          <!-- Card 6: Storefront Card Images -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header">
              <h3 class="catalog-form-card-title">Storefront Card Images</h3>
              <p class="catalog-form-card-desc">Explicitly select the Card Front image and Card Hover/Back image shown in product listings.</p>
            </div>
            <div class="role-selector-grid">
              <div class="role-selector-card" id="card-front-selector-card">
                <div class="role-thumbnail" id="card-front-thumb">No front image</div>
                <div class="role-selector-info">
                  <strong class="role-info-title">Card Front Image (Primary)</strong>
                  <p class="role-info-desc">Main image displayed on category pages, search results, and hero.</p>
                  <div class="role-select-label">Select front image:
                    ${mediaPickerControl({ id: 'catalog-select-front', kind: 'image', selectedId: links.find(l => l.role === 'primary')?.asset_id || '', placeholder: 'Choose front image…', title: 'Select Card Front Image' })}
                  </div>
                  <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px;">
                    <button type="button" class="btn btn-secondary btn-clear-role" id="catalog-frame-front" style="display: none;">Frame Card (3:4)</button>
                    <button type="button" class="btn btn-secondary btn-clear-role" id="catalog-clear-front">Clear front image</button>
                  </div>
                </div>
              </div>
              <div class="role-selector-card" id="card-hover-selector-card">
                <div class="role-thumbnail" id="card-hover-thumb">No hover image</div>
                <div class="role-selector-info">
                  <strong class="role-info-title">Card Hover / Back Image</strong>
                  <p class="role-info-desc">Revealed on desktop cursor hover. Defaults to front image if unset.</p>
                  <div class="role-select-label">Select hover image:
                    ${mediaPickerControl({ id: 'catalog-select-hover', kind: 'image', selectedId: links.find(l => l.role === 'hover_image')?.asset_id || '', placeholder: 'Choose hover image (optional)…', title: 'Select Card Hover Image' })}
                  </div>
                  <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px;">
                    <button type="button" class="btn btn-secondary btn-clear-role" id="catalog-frame-hover" style="display: none;">Frame Card (3:4)</button>
                    <button type="button" class="btn btn-secondary btn-clear-role" id="catalog-clear-hover">Clear hover image</button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Card 7: Product Gallery & Library Upload -->
          <div class="catalog-form-card">
            <div class="catalog-form-card-header">
              <h3 class="catalog-form-card-title">Product Gallery & Media</h3>
              <p class="catalog-form-card-desc">Uploaded files are securely stored. Detaching keeps the file available in your library.</p>
            </div>
            <div id="catalog-product-media"></div>
            <div class="media-library-toolbar">
              <div class="media-toolbar-selects">
                <div class="media-select-label">Library asset
                  ${mediaPickerControl({ id: 'catalog-attach-asset', kind: '', selectedId: '', placeholder: 'Choose library asset…', title: 'Attach Media Asset' })}
                </div>
                <label class="media-select-label">Role
                  <select id="catalog-attach-role">${options([['gallery', 'Gallery'], ['primary', 'Primary image (card front)'], ['hover_image', 'Hover image (card back)'], ['hero_image', 'Hero image'], ['hero_video', 'Hero video'], ['hero_poster', 'Hero poster']])}</select>
                </label>
                <button type="button" class="btn btn-secondary btn-icon-only" id="catalog-attach" title="Attach asset to product" aria-label="Attach asset">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                </button>
              </div>
            </div>
            <div id="catalog-upload-box"></div>
          </div>

          <!-- Invisible publication requirements container to satisfy existing JS methods -->
          <ul id="catalog-requirements" style="display: none;" hidden></ul>
        </fieldset>
      </form>
    `);
    requirements(product); renderLinks(); wireRoleSelectors(); updateRoleSelectors(); wireMediaPickers(container);
    if (!archived) mountUploadBox(() => loadAssets().then(updateAssetChoices));
    const form = query('#catalog-product-form'); wireDirty(form);
    const productSlugCtl = wireAutoSlug(form, { sourceName: 'title', initialSlug: product.slug, idPrefix: 'product', onMutate: markDirty });
    const renderSelectedCollections = () => {
      const summaryEl = query('#product-collections-summary');
      const inputsEl = query('#product-collections-inputs');
      if (!summaryEl || !inputsEl) return;
      const selectedList = collections.filter(c => activeColIds.has(c.id));
      inputsEl.innerHTML = selectedList.map(c => `<input type="hidden" name="collection_ids" value="${esc(c.id)}">`).join('');
      summaryEl.innerHTML = selectedList.length
        ? selectedList.map(c => `<span class="collections-picker-pill">${esc(c.name)}${c.is_active ? '' : ' <em class="chip-inactive">(inactive)</em>'}<button type="button" class="collections-picker-pill-remove" data-remove-collection="${esc(c.id)}" aria-label="Remove ${esc(c.name)}">×</button></span>`).join('')
        : '<span class="field-empty-note">No collections selected.</span>';
      summaryEl.querySelectorAll('[data-remove-collection]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeColIds.delete(btn.dataset.removeCollection);
          renderSelectedCollections();
          markDirty();
        });
      });
    };
    renderSelectedCollections();
    bind('#btn-select-collections', () => {
      openCollectionPickerModal({
        title: 'Select Collections',
        collections,
        selectedIds: [...activeColIds],
        onConfirm: nextIds => {
          activeColIds.clear();
          nextIds.forEach(id => activeColIds.add(id));
          renderSelectedCollections();
          markDirty();
        },
      });
    });
    const sourceAlphazee = query('#source-alphazee');
    const sourceVendor = query('#source-vendor');
    const vendorWrapper = query('#vendor-selection-wrapper');
    const vendorSelect = query('#catalog-vendor-id');
    const updateVendorVisibility = () => {
      if (isVendorLocked) {
        const nextSource = sourceVendor?.checked ? 'vendor_managed' : 'alphazee_managed';
        if (nextSource !== lockedSource) {
          if (sourceAlphazee) sourceAlphazee.checked = lockedSource === 'alphazee_managed';
          if (sourceVendor) sourceVendor.checked = lockedSource === 'vendor_managed';
          if (vendorWrapper) vendorWrapper.style.display = lockedSource === 'vendor_managed' ? 'block' : 'none';
          if (vendorSelect) vendorSelect.value = lockedVendorId;
          query('#source-alphazee')?.closest('.stock-source-card')?.classList.toggle('is-selected', lockedSource === 'alphazee_managed');
          query('#source-vendor')?.closest('.stock-source-card')?.classList.toggle('is-selected', lockedSource === 'vendor_managed');
          showCatalogErrorModal('Vendor Assignment Locked', vendorLockReason);
          return;
        }
      }
      const isVendor = sourceVendor?.checked;
      if (vendorWrapper) {
        vendorWrapper.style.display = isVendor ? 'block' : 'none';
      }
      if (!isVendor && vendorSelect) {
        vendorSelect.value = '';
      }
      query('#source-alphazee')?.closest('.stock-source-card')?.classList.toggle('is-selected', !isVendor);
      query('#source-vendor')?.closest('.stock-source-card')?.classList.toggle('is-selected', isVendor);
      markDirty();
    };
    sourceAlphazee?.addEventListener('change', updateVendorVisibility);
    sourceVendor?.addEventListener('change', updateVendorVisibility);
    vendorSelect?.addEventListener('change', () => {
      if (isVendorLocked && String(vendorSelect.value || '') !== lockedVendorId) {
        vendorSelect.value = lockedVendorId;
        showCatalogErrorModal('Vendor Assignment Locked', vendorLockReason);
      }
    });
    bind('#catalog-back-products', () => { if (context.canLeave()) action(products); });
    if (typeof context.onReturn === 'function') {
      bind('#catalog-return-caller', () => { if (context.canLeave()) context.onReturn(); });
    }
    bind('#catalog-reload-product', () => { if (context.canLeave()) action(() => api.fetchOwnerProduct(product.id), p => editProduct(p)); });

    container.querySelectorAll('.color-group-card').forEach(wireColorGroup);
    wireRemoveVariants();

    bind('#catalog-add-color', () => {
      const wrapper = document.createElement('div');
      wrapper.innerHTML = colorCardMarkup('', [], query('#catalog-variants').children.length);
      const newCard = wrapper.firstElementChild || wrapper;
      query('#catalog-variants').appendChild(newCard);
      wireColorGroup(newCard);
      newCard.querySelector('.color-group-name')?.focus();
      markDirty();
    });
    let supplierRequest;
    const suppliers = () => {
      // Refresh after creation, and share concurrent initial reads between variants.
      if (!supplierRequest) supplierRequest = api.fetchAdminSuppliers().finally(() => { supplierRequest = null; });
      return supplierRequest;
    };
    for (const variant of product.variants || []) {
      if (archived) continue;
      stockViews.push(mountVariantStock(query(`[data-variant-stock="${variant.id}"]`), variant, {
        isCurrent: current, suppliers, product,
        getProduct: () => ({
          ...product,
          stock_management_source: form.querySelector('input[name="stock_management_source"]:checked')?.value || product.stock_management_source || 'alphazee_managed',
          vendor_id: form.querySelector('#catalog-vendor-id')?.value || product.vendor_id || null,
        }),
        onDirty(id, value) { if (value) dirtyStock.add(id); else dirtyStock.delete(id); parentContext.setDirty(catalogDirty || dirtyStock.size > 0); },
      }));
    }
    bind('#catalog-attach', () => {
      const assetId = query('#catalog-attach-asset')?.value;
      const asset = knownAssets.get(assetId) || assets.find(a => a.id === assetId);
      const role = query('#catalog-attach-role').value;
      if (!asset) { status('Choose a library asset first.', true); return; }
      if ((role === 'hero_video') !== (asset.kind === 'video') && role !== 'gallery') { status('This role requires a different media type.', true); return; }
      syncLinks();
      if (role !== 'gallery') links = links.filter(l => l.role !== role);
      if (!links.some(l => l.asset_id === asset.id && l.role === role && !l.variant_id)) links.push({ asset, asset_id: asset.id, role, variant_id: null, alt_text: '', display_order: links.length });
      renderLinks(); updateRoleSelectors(); markDirty();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      action(async () => {
        if (dirtyStock.size) throw new Error('Save or reload the unsaved supplier/stock inputs before saving product details.');

        const colorCards = query('#catalog-variants')?.querySelectorAll('.color-group-card') || [];
        for (const card of colorCards) {
          const varRows = card.querySelectorAll('.catalog-variant');
          const nameInput = card.querySelector('.color-group-name');
          const cName = nameInput?.value?.trim();
          if (varRows.length > 0 && !cName) {
            nameInput?.focus();
            throw new Error('Color name is required for each color section with sizes.');
          }
        }

        const selectedColIds = [...form.querySelectorAll('input[name="collection_ids"]')].map(cb => cb.value);
        const fields = Object.fromEntries(['title', 'slug', 'badge', 'description', 'short_description', 'material', 'care', 'sizing'].map(name => [name, value(form, name).trim() || null]));
        if (!fields.title) {
          form.querySelector('[name="title"]')?.setAttribute('aria-invalid', 'true');
          form.querySelector('[name="title"]')?.focus();
          throw new Error('Product title is required before saving.');
        }
        if (productSlugCtl.isAuto()) fields.slug = null;
        fields.collection_ids = selectedColIds;
        fields.collection_id = selectedColIds[0] || null;
        fields.is_featured = Boolean(form.querySelector('[name="is_featured"]')?.checked);
        fields.is_hero = Boolean(product.is_hero);
        fields.hero_order = product.hero_order ?? null;
        fields.hero_benefit = product.hero_benefit ?? null;
        fields.variants = [...query('#catalog-variants').querySelectorAll('.catalog-variant')].map(collectVariant);
        const sourceVal = isVendorLocked
          ? lockedSource
          : (form.querySelector('input[name="stock_management_source"]:checked')?.value || 'alphazee_managed');
        fields.stock_management_source = sourceVal;
        if (sourceVal === 'vendor_managed') {
          const rawVid = isVendorLocked
            ? lockedVendorId
            : form.querySelector('[name="vendor_id"]')?.value?.trim();
          if (!rawVid) {
            throw new Error('Please choose an active vendor shop before saving.');
          }
          fields.vendor_id = rawVid;
        } else {
          fields.vendor_id = null;
        }
        syncLinks();
        const mediaItems = links.map((l, index) => ({
          asset_id: l.asset_id,
          role: l.role,
          variant_id: l.variant_id,
          alt_text: l.alt_text,
          display_order: index,
          focal_x: Number.isFinite(l.focal_x) ? l.focal_x : 50,
          focal_y: Number.isFinite(l.focal_y) ? l.focal_y : 50,
          zoom_scale: Number.isFinite(l.zoom_scale) ? l.zoom_scale : 1.0,
        }));
        const untouchedLegacyMedia = currentProduct.image_url && !currentProduct.media?.length && !mediaItems.length;
        return api.updateOwnerProduct(currentProduct.id, { ...fields, expected_version: currentProduct.edit_version,
          ...(!untouchedLegacyMedia ? { media: mediaItems } : {}) });
      }, async saved => { await editProduct(saved); status('Product and media saved.'); showCatalogSaveToast('Product saved ✓'); });
    });
    for (const [id, transition] of [['#catalog-publish', product.status === 'published' ? 'unpublish' : 'publish'], ['#catalog-archive', 'archive'], ['#catalog-restore', 'restore']]) {
      bind(id, () => {
        if (!context.canLeave()) return;
        if (transition === 'archive' && !window.confirm('Archive this product? Its history will remain available.')) return;
        action(() => api.transitionOwnerProduct(currentProduct.id, transition, currentProduct.edit_version), async saved => { await editProduct(saved); status(`Product ${saved.status}.`); });
      });
    }
    bind('#catalog-delete-product', () => {
      if (currentProduct.status === 'published') {
        status('Make it unpublished first then delete', true);
        if (typeof window !== 'undefined' && typeof window.alert === 'function') {
          window.alert('Make it unpublished first then delete');
        }
        return;
      }
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        if (!window.confirm('Delete this product permanently? This action cannot be undone.')) return;
      }
      action(() => api.deleteOwnerProduct(currentProduct.id), async () => {
        context.setDirty(false);
        await products();
        status('Product deleted.');
      });
    });
  }

  function requirements(product) {
    const list = query('#catalog-requirements');
    if (list) list.innerHTML = product.publication_requirements?.length ? product.publication_requirements.map(x => `<li>${esc(x.field)}: ${esc(x.message)}</li>`).join('') : '<li>All required fields are complete. Stock is managed separately.</li>';
  }

  function updateRoleSelectors() {
    const frontNode = query('#card-front-thumb');
    const hoverNode = query('#card-hover-thumb');
    const frontSelect = query('#catalog-select-front');
    const hoverSelect = query('#catalog-select-hover');
    const clearFrontBtn = query('#catalog-clear-front');
    const clearHoverBtn = query('#catalog-clear-hover');
    const frameFrontBtn = query('#catalog-frame-front');
    const frameHoverBtn = query('#catalog-frame-hover');

    const frontLink = links.find(l => l.role === 'primary');
    const frontAsset = frontLink?.asset || (frontLink?.asset_id ? knownAssets.get(frontLink.asset_id) : null);

    const hoverLink = links.find(l => l.role === 'hover_image');
    const hoverAsset = hoverLink?.asset || (hoverLink?.asset_id ? knownAssets.get(hoverLink.asset_id) : null);

    if (frontSelect) {
      frontSelect.value = frontAsset?.id || '';
      syncMediaPickerTrigger(frontSelect, frontAsset);
    }
    if (hoverSelect) {
      hoverSelect.value = hoverAsset?.id || '';
      syncMediaPickerTrigger(hoverSelect, hoverAsset);
    }

    if (frontNode) {
      const fx = frontLink?.focal_x ?? 50;
      const fy = frontLink?.focal_y ?? 50;
      const zm = frontLink?.zoom_scale ?? 1.0;
      frontNode.innerHTML = frontAsset ? `<img src="${esc(sanitizeMediaUrl(frontAsset.url))}" alt="Card front" style="width: 100%; height: 100%; object-fit: cover; object-position: ${fx}% ${fy}%; transform: scale(${zm}); transform-origin: ${fx}% ${fy}%; border-radius: 4px;">` : 'No front image';
    }
    if (hoverNode) {
      const hfx = hoverLink?.focal_x ?? 50;
      const hfy = hoverLink?.focal_y ?? 50;
      const hzm = hoverLink?.zoom_scale ?? 1.0;
      hoverNode.innerHTML = hoverAsset ? `<img src="${esc(sanitizeMediaUrl(hoverAsset.url))}" alt="Card hover" style="width: 100%; height: 100%; object-fit: cover; object-position: ${hfx}% ${hfy}%; transform: scale(${hzm}); transform-origin: ${hfx}% ${hfy}%; border-radius: 4px;">` : 'No hover image';
    }

    if (clearFrontBtn) clearFrontBtn.style.display = frontAsset ? 'inline-block' : 'none';
    if (clearHoverBtn) clearHoverBtn.style.display = hoverAsset ? 'inline-block' : 'none';
    if (frameFrontBtn) frameFrontBtn.style.display = frontAsset ? 'inline-block' : 'none';
    if (frameHoverBtn) frameHoverBtn.style.display = hoverAsset ? 'inline-block' : 'none';
  }

  function wireRoleSelectors() {
    query('#catalog-frame-front')?.addEventListener('click', () => {
      const frontLink = links.find(l => l.role === 'primary');
      const frontAsset = frontLink?.asset || (frontLink?.asset_id ? knownAssets.get(frontLink.asset_id) : null);
      if (!frontAsset || !frontAsset.url) {
        status('Select a front image first to adjust framing.', true);
        return;
      }
      openFramingStudio({
        mediaUrl: frontAsset.url,
        isVideo: false,
        title: 'Card Front (3:4 Portrait) Framing Studio',
        aspectRatio: '3:4',
        initialFocalX: frontLink.focal_x ?? 50,
        initialFocalY: frontLink.focal_y ?? 50,
        initialZoom: frontLink.zoom_scale ?? 1.0,
        cardData: {
          title: query('#catalog-title')?.value || currentProduct?.title || 'Product Title',
          badge: 'NEW ARRIVAL',
          priceFormatted: 'PKR 4,500',
        },
        onSave: ({ focalX, focalY, zoom }) => {
          frontLink.focal_x = focalX;
          frontLink.focal_y = focalY;
          frontLink.zoom_scale = zoom;
          updateRoleSelectors();
          markDirty();
          status(`Card front framing updated to (${focalX}%, ${focalY}%, ${zoom}x). Save product to persist.`);
        }
      });
    });

    query('#catalog-frame-hover')?.addEventListener('click', () => {
      const hoverLink = links.find(l => l.role === 'hover_image');
      const hoverAsset = hoverLink?.asset || (hoverLink?.asset_id ? knownAssets.get(hoverLink.asset_id) : null);
      if (!hoverAsset || !hoverAsset.url) {
        status('Select a hover image first to adjust framing.', true);
        return;
      }
      openFramingStudio({
        mediaUrl: hoverAsset.url,
        isVideo: false,
        title: 'Card Hover (3:4 Portrait) Framing Studio',
        aspectRatio: '3:4',
        initialFocalX: hoverLink.focal_x ?? 50,
        initialFocalY: hoverLink.focal_y ?? 50,
        initialZoom: hoverLink.zoom_scale ?? 1.0,
        cardData: {
          title: query('#catalog-title')?.value || currentProduct?.title || 'Product Title (Hover State)',
          badge: 'HOVER VIEW',
          priceFormatted: 'PKR 4,500',
        },
        onSave: ({ focalX, focalY, zoom }) => {
          hoverLink.focal_x = focalX;
          hoverLink.focal_y = focalY;
          hoverLink.zoom_scale = zoom;
          updateRoleSelectors();
          markDirty();
          status(`Card hover framing updated to (${focalX}%, ${focalY}%, ${zoom}x). Save product to persist.`);
        }
      });
    });

    query('#catalog-select-front')?.addEventListener('change', event => {
      const assetId = event.target.value;
      const asset = knownAssets.get(assetId) || assets.find(a => a.id === assetId) || links.find(l => l.asset_id === assetId)?.asset;
      syncLinks();
      links = links.filter(l => l.role !== 'primary');
      if (asset) {
        links.unshift({ asset, asset_id: asset.id, role: 'primary', variant_id: null, alt_text: '', display_order: 0 });
      }
      updateRoleSelectors();
      renderLinks();
      markDirty();
    });

    query('#catalog-clear-front')?.addEventListener('click', () => {
      if (currentProduct?.status === 'published') {
        status('Published products require a primary front image. Choose a replacement or unpublish first.', true);
        return;
      }
      syncLinks();
      links = links.filter(l => l.role !== 'primary');
      updateRoleSelectors();
      renderLinks();
      markDirty();
    });

    query('#catalog-select-hover')?.addEventListener('change', event => {
      const assetId = event.target.value;
      const asset = knownAssets.get(assetId) || assets.find(a => a.id === assetId) || links.find(l => l.asset_id === assetId)?.asset;
      syncLinks();
      links = links.filter(l => l.role !== 'hover_image');
      if (asset) {
        links.push({ asset, asset_id: asset.id, role: 'hover_image', variant_id: null, alt_text: '', display_order: links.length });
      }
      updateRoleSelectors();
      renderLinks();
      markDirty();
    });

    query('#catalog-clear-hover')?.addEventListener('click', () => {
      syncLinks();
      links = links.filter(l => l.role !== 'hover_image');
      updateRoleSelectors();
      renderLinks();
      markDirty();
    });
  }

  function wireRemoveVariants() {
    query('#catalog-variants')?.querySelectorAll('[data-remove-variant]').forEach(node => {
      node.onclick = () => {
        const row = node.closest('.catalog-variant');
        if (!row) return;
        if (row.dataset.variantId) {
          if (!window.confirm(`Variant #${row.dataset.variantId} is saved in catalog. Remove this variant?`)) return;
        }
        const size = row.dataset.size;
        const colorCard = row.closest('.color-group-card');
        row.remove();
        if (colorCard && size) {
          const pill = [...colorCard.querySelectorAll('.size-pill')].find(p => p.dataset.size === size);
          if (pill) {
            pill.classList.remove('is-active');
            pill.classList.add('is-inactive');
            pill.textContent = `+ ${size}`;
          }
        }
        markDirty();
      };
    });
  }
  function updateAssetChoices() {
    if (!current()) return;
    const picker = query('#catalog-attach-asset');
    if (picker) syncMediaPickerTrigger(picker);
    updateRoleSelectors();
  }
  function syncLinks() {
    query('#catalog-product-media')?.querySelectorAll('[data-link-index]').forEach(node => {
      const link = links[Number(node.dataset.linkIndex)];
      link.alt_text = node.querySelector('[name="alt_text"]').value;
      const variant = node.querySelector('[name="media_variant"]').value;
      link.variant_id = variant ? Number(variant) : null;
    });
  }
  function renderLinks() {
    const node = query('#catalog-product-media'); if (!node) return;
    node.innerHTML = links.length ? links.map((link, index) => `<article class="catalog-media-card" data-link-index="${index}">
      ${preview(link.asset)}<div><strong>${esc(link.role.replaceAll('_', ' '))}</strong>${field('alt_text', 'Alt text', link.alt_text, { max: 1000 })}
      <label>Variant association<select name="media_variant" ${link.role !== 'gallery' ? 'disabled' : ''}>${options([['', 'All variants'], ...(currentProduct.variants || []).map(v => [v.id, v.sku])], link.variant_id)}</select></label>
      <div class="media-card-actions">
        <button type="button" class="btn btn-secondary btn-icon-only" data-link-up="${index}" ${index === 0 ? 'disabled' : ''} title="Move up" aria-label="Move up">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>
        </button>
        <button type="button" class="btn btn-secondary btn-icon-only" data-link-down="${index}" ${index === links.length-1 ? 'disabled' : ''} title="Move down" aria-label="Move down">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </button>
        <button type="button" class="btn btn-secondary btn-icon-only" data-link-remove="${index}" title="Detach media" aria-label="Detach media" style="color: #f87171;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
        </button>
      </div>
      ${link.asset.kind === 'video' ? `
        <div style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed #344b3c;">
          <div style="margin-bottom: 6px;">
            <span style="display: block; font-size: 0.75rem; margin-bottom: 4px;">Video poster image (required for publish)</span>
            ${mediaPickerControl({ name: 'video_poster_id', kind: 'image', selectedId: link.asset.poster_id || '', placeholder: 'Choose poster image…', title: 'Select Video Poster Image', datasetAttr: `data-video-asset="${esc(link.asset.id)}"` })}
          </div>
          ${button('Save poster', '', `data-save-video-poster="${link.asset.id}" style="margin-top: 4px; padding: 4px 8px; font-size: 0.75rem;"`)}
        </div>
      ` : ''}</div></article>`).join('') : '<p>No attached media. Upload or choose from the library.</p>';
    wireMediaPickers(node);

    node.querySelectorAll('[data-save-video-poster]').forEach(btn => btn.addEventListener('click', () => {
      const vidId = btn.dataset.saveVideoPoster;
      const select = node.querySelector(`[data-video-asset="${vidId}"]`);
      const posterId = select?.value || null;
      const asset = knownAssets.get(vidId) || assets.find(a => a.id === vidId) || links.find(l => l.asset_id === vidId)?.asset;
      if (!asset) return;
      action(async () => {
        await api.saveMediaPoster(vidId, { expected_version: asset.edit_version, poster_id: posterId });
        asset.poster_id = posterId;
      }, async () => {
        status('Video poster saved.');
        renderLinks();
      });
    }));

    for (const [attribute, delta] of [['linkUp', -1], ['linkDown', 1], ['linkRemove', 0]]) {
      const kebab = attribute.replace(/[A-Z]/g, x => '-' + x.toLowerCase());
      node.querySelectorAll(`[data-${kebab}]`).forEach(control => control.addEventListener('click', () => {
        syncLinks(); const index = Number(control.dataset[attribute]);
        if (!delta) links.splice(index, 1); else [links[index], links[index + delta]] = [links[index + delta], links[index]];
        renderLinks(); updateRoleSelectors(); markDirty();
        const nextIndex = delta ? index + delta : Math.min(index, links.length - 1);
        const nextControl = query('#catalog-product-media')?.querySelector(`[data-${kebab}="${nextIndex}"]`);
        if (nextControl && !nextControl.disabled) nextControl.focus();
        else query('#catalog-product-media')?.querySelector(`[data-link-remove="${nextIndex}"]`)?.focus();
      }));
    }
  }

  async function collectionList() {
    const data = await api.fetchOwnerCollections(); await loadAssets();
    if (!current()) return;
    currentCollection = null; collections = data.collections || []; context.setDirty(false);

    if (!colHeadingsLoaded) {
      try {
        const settings = await api.fetchAdminStoreSettings();
        if (settings) {
          colPageTitle = settings.collections_page_title || 'All Collections';
          colPageSubtitle = settings.collections_page_subtitle || 'Explore our complete range of curated wardrobe edits.';
          hpColTitle = settings.homepage_collections_title || 'Shop by collection';
          hpColSubtitle = settings.homepage_collections_subtitle || 'A place for every part of your wardrobe.';
          colHeadingsLoaded = true;
        }
      } catch (err) {
        console.warn('Could not load store settings for collections page headings', err);
      }
    }

    const q = (collectionSearchText || '').toLowerCase().trim();
    const visibleCollections = q
      ? collections.filter(c => (c.name || '').toLowerCase().includes(q) || (c.slug || '').toLowerCase().includes(q))
      : collections;
    const collectionPager = createClientLoadMore(visibleCollections, ADMIN_BATCH_SIZE);
    if (collectionShownCount > ADMIN_BATCH_SIZE) {
      while (collectionPager.shown() < Math.min(collectionShownCount, visibleCollections.length) && collectionPager.hasMore()) {
        collectionPager.loadMore();
      }
    }
    const renderCollectionCardHtml = (c, index) => {
      const thumbUrl = c.image_url || '';
      const prodCount = c.product_count !== undefined ? c.product_count : 0;
      return `
        <article class="catalog-card catalog-collection-card az-virtual-card" data-collection-id="${esc(c.id)}">
          <div class="catalog-card-body">
            <div class="catalog-card-media-wrapper">
              ${thumbUrl
                ? `<img src="${esc(thumbUrl)}" alt="${esc(c.name)}" class="catalog-card-thumb" loading="lazy" decoding="async">`
                : `<div class="catalog-card-thumb catalog-card-thumb-empty" title="No collection image">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                    </svg>
                  </div>`
              }
            </div>
            <div class="catalog-card-info">
              <div class="catalog-card-top-row">
                <span class="catalog-status-badge ${c.is_active ? 'status-published' : 'status-archived'}">${c.is_active ? 'Active' : 'Inactive'}</span>
                ${c.is_featured ? '<span class="catalog-status-badge status-featured">Featured</span>' : ''}
                <span class="catalog-variants-count">${prodCount} product${prodCount === 1 ? '' : 's'}</span>
              </div>
              <h3 class="catalog-card-title" title="${esc(c.name)}">${esc(c.name)}</h3>
              <p class="catalog-card-slug" title="/${esc(c.slug)}">/${esc(c.slug)}</p>
              ${c.description ? `<p class="catalog-card-desc" title="${esc(c.description)}">${esc(c.description)}</p>` : ''}
            </div>
          </div>
          <div class="catalog-card-actions">
            <div class="catalog-card-reorder-group">
              ${index > 0 ? `
                <button type="button" class="btn-card-action btn-card-move" data-collection-move="${index}" data-delta="-1" title="Move up" aria-label="Move up">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="18 15 12 9 6 15"></polyline>
                  </svg>
                </button>
              ` : ''}
              ${index < visibleCollections.length - 1 ? `
                <button type="button" class="btn-card-action btn-card-move" data-collection-move="${index}" data-delta="1" title="Move down" aria-label="Move down">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="6 9 12 15 18 9"></polyline>
                  </svg>
                </button>
              ` : ''}
            </div>
            <div class="catalog-card-btn-group">
              <button type="button" class="btn-card-action btn-card-edit" data-edit-collection="${esc(c.id)}" title="Edit collection" aria-label="Edit collection">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                </svg>
              </button>
              <button type="button" class="btn-card-action btn-card-delete" data-delete-collection="${esc(c.id)}" title="Delete collection" aria-label="Delete collection">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                  <line x1="10" y1="11" x2="10" y2="17"></line>
                  <line x1="14" y1="11" x2="14" y2="17"></line>
                </svg>
              </button>
            </div>
          </div>
        </article>
      `;
    };

    shell(`
      <div class="catalog-header-bar">
        <div class="catalog-title-group">
          <button type="button" class="btn btn-primary btn-icon-only btn-new-draft" id="catalog-new-collection" aria-label="New collection" title="New collection">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          </button>
          <span class="catalog-total-pill" title="Total collections">${collections.length} collection${collections.length === 1 ? '' : 's'}</span>
          <button type="button" class="btn btn-secondary btn-col-headings-toggle ${colHeadingsOpen ? 'active' : ''}" id="btn-toggle-col-headings" title="Edit storefront page headings and deck copy" aria-label="Edit storefront page headings" data-tooltip="Edit the title and subtitle displayed on alphazee.tech/collections">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="4 7 4 4 20 4 20 7"></polyline>
              <line x1="9" y1="20" x2="15" y2="20"></line>
              <line x1="12" y1="4" x2="12" y2="20"></line>
            </svg>
            <span class="btn-col-headings-label">Page Headings</span>
          </button>
        </div>
        <div class="catalog-search-form" style="margin-left: auto;">
          <div class="search-field-wrap">
            <svg class="search-field-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
            <input id="catalog-collections-search" class="catalog-search-input" placeholder="Search collection name or slug…" value="${esc(collectionSearchText || '')}" maxlength="200" aria-label="Search collections">
            ${collectionSearchText ? '<button type="button" class="btn-clear-search" id="catalog-clear-col-search" title="Clear search">×</button>' : ''}
          </div>
        </div>
      </div>

      ${colHeadingsOpen ? `
        <div class="col-headings-studio" id="col-headings-studio">
          <div class="col-headings-top-row">
            <div class="col-headings-title-wrap">
              <span class="col-headings-icon-badge">Aa</span>
              <div>
                <h4 class="col-headings-heading">Storefront Collections & Section Headings</h4>
                <p class="col-headings-desc">Configure the titles and introductory deck text displayed on alphazee.tech/collections and the main homepage.</p>
              </div>
            </div>
            <span class="col-headings-live-badge">${colScope === 'homepage' ? 'Live on alphazee.tech (Home)' : 'Live on alphazee.tech/collections'}</span>
          </div>

          <div class="col-headings-scope-bar" style="display: flex; gap: 8px; margin-bottom: 14px; border-bottom: 1px solid var(--color-border); padding-bottom: 10px;">
            <button type="button" class="btn btn-sm ${colScope === 'collections_page' ? 'btn-primary' : 'btn-secondary'} btn-scope-col" data-scope="collections_page" style="font-size: 0.75rem; padding: 4px 10px;">
              Collections Page (/collections)
            </button>
            <button type="button" class="btn btn-sm ${colScope === 'homepage' ? 'btn-primary' : 'btn-secondary'} btn-scope-col" data-scope="homepage" style="font-size: 0.75rem; padding: 4px 10px;">
              Homepage Section (Shop by collection)
            </button>
          </div>

          <div class="col-headings-body-grid">
            <div class="col-headings-inputs">
              <div class="form-group" style="margin-bottom: 12px;">
                <div class="col-headings-label-row">
                  <label for="input-col-headings-title" class="col-headings-input-label">${colScope === 'homepage' ? 'Homepage Section Heading' : 'Page Heading (H1)'}</label>
                  <span id="col-title-counter" class="col-headings-char-counter">${(colScope === 'homepage' ? hpColTitle : colPageTitle).length} / 100</span>
                </div>
                <input type="text" id="input-col-headings-title" class="col-headings-input" maxlength="100" value="${esc(colScope === 'homepage' ? hpColTitle : colPageTitle)}" placeholder="${colScope === 'homepage' ? 'Shop by collection' : 'All Collections'}" aria-label="Page Heading" />
              </div>

              <div class="form-group" style="margin-bottom: 14px;">
                <div class="col-headings-label-row">
                  <label for="input-col-headings-subtitle" class="col-headings-input-label">${colScope === 'homepage' ? 'Homepage Section Subtitle / Deck' : 'Page Subtitle / Deck Line'}</label>
                  <span id="col-subtitle-counter" class="col-headings-char-counter">${(colScope === 'homepage' ? hpColSubtitle : colPageSubtitle).length} / 255</span>
                </div>
                <textarea id="input-col-headings-subtitle" rows="2" class="col-headings-textarea" maxlength="255" placeholder="${colScope === 'homepage' ? 'A place for every part of your wardrobe.' : 'Explore our complete range of curated wardrobe edits.'}" aria-label="Page Subtitle">${esc(colScope === 'homepage' ? hpColSubtitle : colPageSubtitle)}</textarea>
              </div>

              <div class="col-headings-actions-row">
                <button type="button" id="btn-save-col-headings" class="btn btn-primary btn-save-headings" ${colHeadingsSaving ? 'disabled' : ''}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>
                  <span>${colHeadingsSaving ? 'Saving…' : 'Save Headings'}</span>
                </button>
                <button type="button" id="btn-reset-col-headings" class="btn btn-secondary btn-reset-headings" title="Reset to original brand defaults" aria-label="Reset to default headings">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path></svg>
                  <span>Reset Default</span>
                </button>
                <span class="col-headings-alert" id="col-headings-alert">${esc(colHeadingsAlert || '')}</span>
              </div>
            </div>

            <!-- Real-time Preview -->
            <div class="col-headings-preview-card">
              <div class="preview-header-bar">
                <span class="preview-tag">Live Storefront Preview</span>
                <span class="preview-url">${colScope === 'homepage' ? 'alphazee.tech (Section)' : 'alphazee.tech/collections'}</span>
              </div>
              <div class="preview-content">
                <div class="preview-breadcrumbs">
                  <span class="preview-crumb-home">Home</span>
                  <span class="preview-crumb-sep">/</span>
                  <span class="preview-crumb-curr">${colScope === 'homepage' ? 'Collections Section' : 'Collections'}</span>
                </div>
                <h3 id="preview-col-title" class="preview-col-h1">${esc((colScope === 'homepage' ? hpColTitle : colPageTitle) || (colScope === 'homepage' ? 'Shop by collection' : 'All Collections'))}</h3>
                <p id="preview-col-subtitle" class="preview-col-p">${esc((colScope === 'homepage' ? hpColSubtitle : colPageSubtitle) || (colScope === 'homepage' ? 'A place for every part of your wardrobe.' : 'Explore our complete range of curated wardrobe edits.'))}</p>
              </div>
              <div class="preview-footer-bar">
                <span>Collections grid renders below</span>
                <span class="preview-status-pill">✓ Dynamic sync</span>
              </div>
            </div>
          </div>
        </div>
      ` : ''}

      <p class="catalog-hint-text">Deactivating a collection hides its products from customer catalog listings and checkout without deleting them.</p>

      ${visibleCollections.length ? `<div class="catalog-grid" id="catalog-collections-grid">${collectionPager.visible().map((c, index) => renderCollectionCardHtml(c, index)).join('')}</div>` : `<p class="catalog-empty-notice">No collections found.</p>`}
      <div id="catalog-collections-footer"></div>
      <div id="catalog-collection-editor"></div>
    `);

    bind('#catalog-new-collection', () => { if (context.canLeave()) collectionEditor({ is_active: true }); });

    bind('#btn-toggle-col-headings', () => {
      colHeadingsOpen = !colHeadingsOpen;
      collectionList();
    });

    if (colHeadingsOpen) {
      container.querySelectorAll('.btn-scope-col').forEach(btn => {
        btn.addEventListener('click', () => {
          colScope = btn.dataset.scope || 'collections_page';
          collectionList();
        });
      });

      const titleInput = query('#input-col-headings-title');
      const subtitleInput = query('#input-col-headings-subtitle');
      const previewTitle = query('#preview-col-title');
      const previewSubtitle = query('#preview-col-subtitle');
      const titleCounter = query('#col-title-counter');
      const subtitleCounter = query('#col-subtitle-counter');

      titleInput?.addEventListener('input', e => {
        if (colScope === 'homepage') {
          hpColTitle = e.target.value;
          if (titleCounter) titleCounter.textContent = `${hpColTitle.length} / 100`;
          if (previewTitle) previewTitle.textContent = hpColTitle || 'Shop by collection';
        } else {
          colPageTitle = e.target.value;
          if (titleCounter) titleCounter.textContent = `${colPageTitle.length} / 100`;
          if (previewTitle) previewTitle.textContent = colPageTitle || 'All Collections';
        }
      });

      subtitleInput?.addEventListener('input', e => {
        if (colScope === 'homepage') {
          hpColSubtitle = e.target.value;
          if (subtitleCounter) subtitleCounter.textContent = `${hpColSubtitle.length} / 255`;
          if (previewSubtitle) previewSubtitle.textContent = hpColSubtitle || 'A place for every part of your wardrobe.';
        } else {
          colPageSubtitle = e.target.value;
          if (subtitleCounter) subtitleCounter.textContent = `${colPageSubtitle.length} / 255`;
          if (previewSubtitle) previewSubtitle.textContent = colPageSubtitle || 'Explore our complete range of curated wardrobe edits.';
        }
      });

      bind('#btn-reset-col-headings', () => {
        if (colScope === 'homepage') {
          hpColTitle = 'Shop by collection';
          hpColSubtitle = 'A place for every part of your wardrobe.';
          if (titleInput) titleInput.value = hpColTitle;
          if (subtitleInput) subtitleInput.value = hpColSubtitle;
          if (titleCounter) titleCounter.textContent = `${hpColTitle.length} / 100`;
          if (subtitleCounter) subtitleCounter.textContent = `${hpColSubtitle.length} / 255`;
          if (previewTitle) previewTitle.textContent = hpColTitle;
          if (previewSubtitle) previewSubtitle.textContent = hpColSubtitle;
        } else {
          colPageTitle = 'All Collections';
          colPageSubtitle = 'Explore our complete range of curated wardrobe edits.';
          if (titleInput) titleInput.value = colPageTitle;
          if (subtitleInput) subtitleInput.value = colPageSubtitle;
          if (titleCounter) titleCounter.textContent = `${colPageTitle.length} / 100`;
          if (subtitleCounter) subtitleCounter.textContent = `${colPageSubtitle.length} / 255`;
          if (previewTitle) previewTitle.textContent = colPageTitle;
          if (previewSubtitle) previewSubtitle.textContent = colPageSubtitle;
        }
      });

      bind('#btn-save-col-headings', async () => {
        if (colHeadingsSaving) return;
        colHeadingsSaving = true;
        const saveBtn = query('#btn-save-col-headings');
        if (saveBtn) {
          saveBtn.disabled = true;
          const labelSpan = saveBtn.querySelector('span');
          if (labelSpan) labelSpan.textContent = 'Saving…';
        }
        try {
          const payload = {
            collections_page_title: (colPageTitle || '').trim() || 'All Collections',
            collections_page_subtitle: (colPageSubtitle || '').trim() || 'Explore our complete range of curated wardrobe edits.',
            homepage_collections_title: (hpColTitle || '').trim() || 'Shop by collection',
            homepage_collections_subtitle: (hpColSubtitle || '').trim() || 'A place for every part of your wardrobe.'
          };
          await api.updateAdminStoreSettings(payload);
          colHeadingsAlert = 'Headings saved successfully.';
          status('Storefront collection headings saved.');
          setTimeout(() => {
            colHeadingsAlert = '';
            const alertEl = query('#col-headings-alert');
            if (alertEl) alertEl.textContent = '';
          }, 3500);
        } catch (err) {
          colHeadingsAlert = err.message || 'Failed to save headings';
          status(err.message || 'Failed to save headings', true);
        } finally {
          colHeadingsSaving = false;
          if (saveBtn) {
            saveBtn.disabled = false;
            const labelSpan = saveBtn.querySelector('span');
            if (labelSpan) labelSpan.textContent = 'Save Headings';
          }
          const alertEl = query('#col-headings-alert');
          if (alertEl) alertEl.textContent = colHeadingsAlert;
        }
      });
    }

    const searchInput = query('#catalog-collections-search');
    searchInput?.addEventListener('input', e => {
      collectionSearchText = e.target.value;
      collectionShownCount = ADMIN_BATCH_SIZE;
      collectionList();
    });
    bind('#catalog-clear-col-search', () => {
      collectionSearchText = '';
      collectionShownCount = ADMIN_BATCH_SIZE;
      collectionList();
    });

    const collectionsGrid = query('#catalog-collections-grid');
    mediaMemoryGuard?.disconnect();
    mediaMemoryGuard = createMediaMemoryGuard(collectionsGrid);
    mediaMemoryGuard.observeAll(collectionsGrid);

    const updateCollectionsFooter = () => {
      const footer = query('#catalog-collections-footer');
      if (!footer) return;
      footer.innerHTML = renderLoadMoreBar({
        shown: collectionPager.shown(),
        total: collectionPager.total(),
        batchSize: ADMIN_BATCH_SIZE,
        noun: 'collections',
        buttonId: 'catalog-collections-load-more',
        resetId: 'catalog-collections-collapse',
        topId: 'catalog-collections-top',
      });
      bind('#catalog-collections-load-more', () => {
        const prevCount = collectionPager.shown();
        const added = collectionPager.loadMore();
        collectionShownCount = collectionPager.shown();
        if (collectionsGrid && added.length) {
          const cardHost = document.createElement('div');
          cardHost.innerHTML = added.map((c, offset) => renderCollectionCardHtml(c, prevCount + offset)).join('');
          wireCollectionCards(cardHost);
          collectionsGrid.append(...cardHost.children);
          mediaMemoryGuard?.observeAll(collectionsGrid);
        }
        updateCollectionsFooter();
      });
      bind('#catalog-collections-collapse', () => {
        collectionShownCount = ADMIN_BATCH_SIZE;
        collectionList();
        scrollToElementTop(container);
      });
      bind('#catalog-collections-top', () => scrollToElementTop(container));
    };

    function wireCollectionCards(scopeEl) {
      if (!scopeEl) return;
      scopeEl.querySelectorAll('[data-edit-collection]').forEach(node => node.addEventListener('click', () => {
        if (context.canLeave()) collectionEditor(collections.find(c => c.id === node.dataset.editCollection));
      }));

      scopeEl.querySelectorAll('[data-delete-collection]').forEach(node => node.addEventListener('click', () => {
        const col = collections.find(c => c.id === node.dataset.deleteCollection);
        if (col) confirmDeleteCollection(col);
      }));

      scopeEl.querySelectorAll('[data-collection-move]').forEach(node => node.addEventListener('click', () => {
        if (!context.canLeave()) return;
        const reordered = [...collections];
        const from = Number(node.dataset.collectionMove);
        const to = from + Number(node.dataset.delta);
        if (to < 0 || to >= reordered.length) return;
        [reordered[from], reordered[to]] = [reordered[to], reordered[from]];
        action(() => api.reorderOwnerCollections(reordered.map(c => ({ id: c.id, expected_version: c.edit_version }))), collectionList);
      }));
    }
    wireCollectionCards(collectionsGrid);
    updateCollectionsFooter();
  }

  const confirmDeleteCollection = (col) => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(`Are you sure you want to delete collection "${col.name}"? Products linked to this collection will not be deleted, but will simply be unlinked from this collection.`)) {
        return;
      }
    }
    action(async () => {
      await api.deleteOwnerCollection(col.id);
    }, async () => {
      query('#catalog-collection-editor').innerHTML = '';
      await collectionList();
      status(`Collection "${col.name}" deleted.`);
    });
  };

  async function collectionEditor(collection) {
    currentCollection = collection;
    context.setDirty(false);
    let colFocalX = Number.isFinite(collection.focal_x) ? collection.focal_x : 50;
    let colFocalY = Number.isFinite(collection.focal_y) ? collection.focal_y : 50;
    let colZoom = Number.isFinite(collection.zoom_scale) ? collection.zoom_scale : 1.0;
    let colHoverFocalX = Number.isFinite(collection.hover_focal_x) ? collection.hover_focal_x : 50;
    let colHoverFocalY = Number.isFinite(collection.hover_focal_y) ? collection.hover_focal_y : 50;
    let colHoverZoom = Number.isFinite(collection.hover_zoom_scale) ? collection.hover_zoom_scale : 1.0;
    let memberProducts = [];
    if (collection.id) {
      try {
        const memberRes = await api.fetchOwnerProducts({ collection_id: collection.id, page_size: 100 });
        memberProducts = memberRes.products || [];
      } catch (err) {
        console.warn('Could not load collection products', err);
      }
    }
    const publishedCount = memberProducts.filter(p => p.status === 'published').length;

    query('#catalog-collection-editor').innerHTML = `
      <form id="catalog-collection-form" class="collection-editor-card">
        <div class="collection-editor-header">
          <div class="collection-editor-title-group">
            <button type="button" class="btn btn-secondary btn-icon-only" id="catalog-close-collection" title="Back to collections" aria-label="Back to collections">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="19" y1="12" x2="5" y2="12"></line>
                <polyline points="12 19 5 12 12 5"></polyline>
              </svg>
            </button>
            <h3 class="collection-editor-title">${collection.id ? 'Edit Collection' : 'Create Collection'}</h3>
            ${collection.id ? `<span class="catalog-status-badge ${collection.is_active ? 'status-published' : 'status-archived'}">${collection.is_active ? 'Active' : 'Inactive'}</span>` : ''}
          </div>
          <div class="collection-editor-actions">
            ${collection.id ? `
              <button type="button" class="btn btn-danger btn-icon-only" id="catalog-delete-collection-btn" title="Delete collection" aria-label="Delete collection" style="background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3);">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
              </button>
            ` : ''}
            <button type="submit" class="btn btn-primary btn-icon-only" id="catalog-save-collection" title="Save collection" aria-label="Save collection">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
            </button>
          </div>
        </div>

        <div class="collection-fields-grid">
          ${field('name', 'Collection Name', collection.name, { max: 200 })}
          ${slugFieldMarkup(collection.slug, { label: 'URL Slug', auto: !collection.slug, idPrefix: 'collection' })}
        </div>

        <div class="collection-fields-row" style="margin-top: 14px;">
          ${field('description', 'Description', collection.description, { textarea: true })}
        </div>

        <div class="collection-images-grid">
          <div class="collection-image-field-wrap">
            <span class="catalog-field-label">Primary Image (Card Front)</span>
            ${mediaPickerControl({ id: 'col-primary-media-select', name: 'image_media_id', kind: 'image', selectedId: collection.image_media_id || '', placeholder: 'Select primary image…', title: 'Select Collection Primary Image', fallbackLabel: collection.image_media_id ? 'Current saved primary image' : '' })}
            <div class="collection-image-preview-box" id="col-primary-preview">
              ${collection.image_url ? `<img src="${esc(collection.image_url)}" class="collection-preview-thumb" style="object-position: ${colFocalX}% ${colFocalY}%; transform: scale(${colZoom}); transform-origin: ${colFocalX}% ${colFocalY}%;">` : '<span class="collection-preview-empty">No primary image</span>'}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-col-frame-primary" style="margin-top: 6px; display: inline-flex; align-items: center; gap: 6px; font-size: 0.75rem;">
              Frame Card Front (3:4)
            </button>
          </div>
          <div class="collection-image-field-wrap">
            <span class="catalog-field-label">Hover Image (Card Back)</span>
            ${mediaPickerControl({ id: 'col-hover-media-select', name: 'hover_image_media_id', kind: 'image', selectedId: collection.hover_image_media_id || '', placeholder: 'Select hover image (optional)…', title: 'Select Collection Hover Image', fallbackLabel: collection.hover_image_media_id ? 'Current saved hover image' : '' })}
            <div class="collection-image-preview-box" id="col-hover-preview">
              ${collection.hover_image_url ? `<img src="${esc(collection.hover_image_url)}" class="collection-preview-thumb" style="object-position: ${colHoverFocalX}% ${colHoverFocalY}%; transform: scale(${colHoverZoom}); transform-origin: ${colHoverFocalX}% ${colHoverFocalY}%;">` : '<span class="collection-preview-empty">No hover image</span>'}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-col-frame-hover" style="margin-top: 6px; display: inline-flex; align-items: center; gap: 6px; font-size: 0.75rem;">
              Frame Card Hover (3:4)
            </button>
          </div>
        </div>

        <div style="margin-top: 14px; display: flex; flex-wrap: wrap; gap: 18px;">
          <label style="display: inline-flex; align-items: center; gap: 8px; font-size: 0.875rem; color: #fff; cursor: pointer;">
            <input name="is_active" id="catalog-col-is-active" type="checkbox" ${collection.is_active ? 'checked' : ''}> Active collection (visible to customers)
          </label>
          <label style="display: inline-flex; align-items: center; gap: 8px; font-size: 0.875rem; color: #fff; cursor: pointer;">
            <input name="is_featured" id="catalog-col-is-featured" type="checkbox" ${collection.is_featured ? 'checked' : ''}> Feature on Homepage (horizontal rail)
          </label>
        </div>

        <div id="catalog-col-deactivation-warning" style="display: ${!collection.is_active && publishedCount > 0 ? 'block' : 'none'}; padding: 10px 14px; background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.25); border-radius: var(--admin-radius-sm); color: #f87171; font-size: 0.8125rem; margin-top: 12px;">
          Warning: Deactivating this collection will hide ${publishedCount} published product(s) from customer catalog listings and checkout, because published products require an active collection.
        </div>
      </form>

      ${collection.id ? `
        <section class="collection-products-section">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;">
            <h4 style="margin: 0; font-size: 0.95rem; font-weight: 600; color: #fff;">Products in this collection (${memberProducts.length})</h4>
            <span style="font-size: 0.75rem; color: rgba(255, 255, 255, 0.45);">All product assignments are managed in Products & Catalog</span>
          </div>
          <p style="font-size: 0.8rem; color: rgba(255, 255, 255, 0.6); margin-bottom: 16px;">
            To add products or change collection links, open the product in the Products & Catalog workspace.
          </p>

          <div class="collection-members-list">
            ${memberProducts.length ? memberProducts.map(p => {
              const pThumb = p.image_url || p.media?.find(m => m.role === 'primary')?.asset?.url || '';
              return `
                <div class="collection-member-item" data-product-id="${p.id}">
                  <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
                    ${pThumb
                      ? `<img src="${esc(pThumb)}" class="collection-member-thumb" alt="${esc(p.title || '')}" loading="lazy">`
                      : `<div class="collection-member-thumb-empty"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg></div>`
                    }
                    <div style="min-width: 0;">
                      <div style="display: flex; align-items: center; gap: 8px;">
                        <span class="collection-member-title" title="${esc(p.title || 'Untitled draft')}">${esc(p.title || 'Untitled draft')}</span>
                        <span class="catalog-status-badge status-${esc(p.status)}">${esc(p.status)}</span>
                      </div>
                      <div class="collection-member-meta">
                        /${esc(p.slug || 'no-slug')} · ${p.variants?.length || 0} variant${(p.variants?.length || 0) === 1 ? '' : 's'}
                      </div>
                    </div>
                  </div>
                  <div>
                    <button type="button" class="btn btn-secondary btn-icon-only" data-open-member-prod="${p.id}" title="Edit product in Catalog" aria-label="Edit product in Catalog">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                        <polyline points="15 3 21 3 21 9"></polyline>
                        <line x1="10" y1="14" x2="21" y2="3"></line>
                      </svg>
                    </button>
                  </div>
                </div>
              `;
            }).join('') : '<p class="catalog-empty-notice" style="padding: 16px 0;">No products currently assigned to this collection.</p>'}
          </div>
        </section>
      ` : ''}
    `;

    const form = query('#catalog-collection-form');
    wireDirty(form);
    const collectionSlugCtl = wireAutoSlug(form, { sourceName: 'name', initialSlug: collection.slug, idPrefix: 'collection', onMutate: markDirty });
    wireMediaPickers(form);
    form.querySelector('[name="name"]')?.focus();

    bind('#catalog-close-collection', () => {
      if (context.canLeave()) {
        query('#catalog-collection-editor').innerHTML = '';
        context.setDirty(false);
      }
    });

    bind('#catalog-delete-collection-btn', () => {
      confirmDeleteCollection(collection);
    });

    query('#catalog-col-is-active')?.addEventListener('change', event => {
      const warning = query('#catalog-col-deactivation-warning');
      if (warning) warning.style.display = (!event.target.checked && publishedCount > 0) ? 'block' : 'none';
      markDirty();
    });

    const wireImgPreview = (selectId, previewId) => {
      query(selectId)?.addEventListener('change', e => {
        const assetId = e.target.value;
        const preview = query(previewId);
        if (!preview) return;
        const asset = knownAssets.get(assetId);
        if (asset && asset.url) {
          preview.innerHTML = `<img src="${esc(asset.url)}" class="collection-preview-thumb">`;
        } else {
          preview.innerHTML = `<span class="collection-preview-empty">No image</span>`;
        }
        markDirty();
      });
    };
    wireImgPreview('#col-primary-media-select', '#col-primary-preview');
    wireImgPreview('#col-hover-media-select', '#col-hover-preview');

    query('#btn-col-frame-primary')?.addEventListener('click', () => {
      const assetId = form.querySelector('[name="image_media_id"]')?.value;
      const asset = knownAssets.get(assetId) || assets.find(a => a.id === assetId);
      const url = asset?.url || collection.image_url;
      if (!url) {
        status('Select a primary image first to adjust framing.', true);
        return;
      }
      openFramingStudio({
        mediaUrl: url,
        isVideo: false,
        title: 'Collection Front Card (3:4) Framing Studio',
        aspectRatio: '3:4',
        initialFocalX: colFocalX,
        initialFocalY: colFocalY,
        initialZoom: colZoom,
        cardData: {
          title: form.querySelector('[name="name"]')?.value?.trim() || collection.name || 'Collection Title',
          badge: 'COLLECTION',
          priceFormatted: '',
        },
        onSave: ({ focalX, focalY, zoom }) => {
          colFocalX = focalX;
          colFocalY = focalY;
          colZoom = zoom;
          const img = query('#col-primary-preview img');
          if (img) {
            img.style.objectPosition = `${focalX}% ${focalY}%`;
            img.style.transform = `scale(${zoom})`;
            img.style.transformOrigin = `${focalX}% ${focalY}%`;
          }
          markDirty();
          status(`Collection front framing set to (${focalX}%, ${focalY}%, ${zoom}x). Save to persist.`);
        }
      });
    });

    query('#btn-col-frame-hover')?.addEventListener('click', () => {
      const assetId = form.querySelector('[name="hover_image_media_id"]')?.value;
      const asset = knownAssets.get(assetId) || assets.find(a => a.id === assetId);
      const url = asset?.url || collection.hover_image_url;
      if (!url) {
        status('Select a hover image first to adjust framing.', true);
        return;
      }
      openFramingStudio({
        mediaUrl: url,
        isVideo: false,
        title: 'Collection Hover Card (3:4) Framing Studio',
        aspectRatio: '3:4',
        initialFocalX: colHoverFocalX,
        initialFocalY: colHoverFocalY,
        initialZoom: colHoverZoom,
        cardData: {
          title: form.querySelector('[name="name"]')?.value?.trim() || collection.name || 'Collection Title',
          badge: 'HOVER VIEW',
          priceFormatted: '',
        },
        onSave: ({ focalX, focalY, zoom }) => {
          colHoverFocalX = focalX;
          colHoverFocalY = focalY;
          colHoverZoom = zoom;
          const img = query('#col-hover-preview img');
          if (img) {
            img.style.objectPosition = `${focalX}% ${focalY}%`;
            img.style.transform = `scale(${zoom})`;
            img.style.transformOrigin = `${focalX}% ${focalY}%`;
          }
          markDirty();
          status(`Collection hover framing set to (${focalX}%, ${focalY}%, ${zoom}x). Save to persist.`);
        }
      });
    });

    container.querySelectorAll('[data-open-member-prod]').forEach(btn => btn.addEventListener('click', () => {
      if (!context.canLeave()) return;
      action(() => api.fetchOwnerProduct(btn.dataset.openMemberProd), p => editProduct(p));
    }));

    form.addEventListener('submit', event => {
      event.preventDefault();
      action(async () => {
        const fields = {
          name: value(form, 'name').trim(),
          slug: collectionSlugCtl.isAuto() ? null : (value(form, 'slug').trim() || null),
          description: value(form, 'description').trim() || null,
          is_active: form.querySelector('[name="is_active"]').checked,
          is_featured: Boolean(form.querySelector('[name="is_featured"]')?.checked),
          focal_x: colFocalX,
          focal_y: colFocalY,
          zoom_scale: colZoom,
          hover_focal_x: colHoverFocalX,
          hover_focal_y: colHoverFocalY,
          hover_zoom_scale: colHoverZoom,
        };
        if (!fields.name) throw new Error('Enter a collection name.');
        fields.image_media_id = value(form, 'image_media_id') || null;
        fields.hover_image_media_id = value(form, 'hover_image_media_id') || null;
        return currentCollection.id
          ? api.updateOwnerCollection(currentCollection.id, { ...fields, expected_version: currentCollection.edit_version })
          : api.createOwnerCollection(fields);
      }, async () => {
        await collectionList();
        status('Collection saved.');
      });
    });
  }

  function mountUploadBox(onAccepted) {
    const box = query('#catalog-upload-box'); if (!box) return;
    box.innerHTML = `
      <div class="custom-file-upload-wrap">
        <label class="custom-file-upload-box" for="catalog-file-input" tabindex="0">
          <svg class="upload-icon" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
          <div class="upload-text-group">
            <span class="upload-main-title">Click to choose image or video files</span>
            <span class="upload-sub-desc">JPEG, PNG, WebP, HEIC/HEIF, DNG · MP4, MOV, WebM. Use clips of 60 seconds or less.</span>
          </div>
          <input type="file" id="catalog-file-input" class="visually-hidden-file-input" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/x-adobe-dng,image/tiff,.heic,.heif,.dng,video/mp4,video/quicktime,video/webm,.mov" multiple>
        </label>
      </div>
      <div id="catalog-upload-queue"></div>`;
    const uploadBoxLabel = box.querySelector('.custom-file-upload-box');
    uploadBoxLabel?.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        query('#catalog-file-input')?.click();
      }
    });
    query('#catalog-file-input').addEventListener('change', event => {
      const files = [...(event.target.files || [])]; event.target.value = '';
      for (const file of files) {
        queue.push({ file, state: 'queued', progress: 0, controller: null, message: '' });
      }
      if (files.length) markDirty();
      renderQueue(); processQueue(onAccepted);
    });
    renderQueue();
  }
  function renderQueue() {
    const node = query('#catalog-upload-queue'); if (!node || !current()) return;
    node.innerHTML = queue.map((item, index) => `<article class="catalog-upload-row">${item.asset ? preview(item.asset) : ''}<span>${esc(item.file.name)}</span><progress max="100" value="${item.progress}" aria-label="Upload ${esc(item.file.name)}"></progress>
      <p class="catalog-upload-message" ${item.state === 'failed' ? 'role="alert"' : ''}>${esc(item.message || (item.state === 'uploading' && item.progress === 100 ? 'Processing on the server…' : item.state))}</p>
      ${['queued', 'uploading'].includes(item.state) ? button('Cancel upload', '', `data-upload-cancel="${index}"`) : ''}
      ${item.state === 'canceled' || (item.state === 'failed' && item.retryable) ? button('Retry upload', '', `data-upload-retry="${index}"`) : ''}</article>`).join('');
    node.querySelectorAll('[data-upload-cancel]').forEach(control => control.addEventListener('click', () => {
      const item = queue[Number(control.dataset.uploadCancel)];
      if (item.asset) return;
      item.state = 'canceled'; item.controller?.abort();
      renderQueue();
    }));
    node.querySelectorAll('[data-upload-retry]').forEach(control => control.addEventListener('click', () => {
      const item = queue[Number(control.dataset.uploadRetry)]; item.state = 'queued'; item.progress = 0; item.message = ''; renderQueue(); processQueue();
    }));
  }
  let afterUpload = null;
  async function pollQueuedMediaItem(item, endpoint) {
    while (alive && item.state !== 'accepted' && item.state !== 'failed' && item.state !== 'canceled') {
      try {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (!alive) return;
        const job = await api.fetchOwnerMediaUploadStatus(endpoint);
        if (!alive) return;
        if (job.state === 'ready' && job.asset?.id) {
          item.state = 'accepted';
          item.progress = 100;
          item.message = 'Saved in library';
          item.asset = job.asset;
          renderQueue();
          if (current()) {
            try { await afterUpload?.(job.asset); }
            catch (error) { status(`File was accepted. Library refresh failed: ${error.message}`, true); }
          }
          return;
        }
        if (job.state === 'failed') {
          item.state = 'failed';
          item.retryable = true;
          item.message = job.failure_reason || 'Media optimization failed';
          renderQueue();
          return;
        }
        if (job.state === 'queued') {
          item.state = 'waiting_queue';
          item.message = job.server_busy
            ? 'Uploaded — waiting in queue (yielding to live traffic)…'
            : 'Uploaded — waiting in queue for optimization…';
        } else if (job.state === 'processing') {
          item.state = 'processing_bg';
          item.message = 'Optimizing in background…';
        }
        renderQueue();
      } catch (error) {
        item.state = 'failed';
        item.retryable = true;
        item.message = catalogError(error);
        renderQueue();
        return;
      }
    }
  }

  async function processQueue(onAccepted) {
    if (onAccepted) afterUpload = onAccepted;
    if (uploading) return;
    uploading = true;
    try {
      while (current()) {
        const item = queue.find(x => x.state === 'queued'); if (!item) break;
        const ext = item.file.name ? (item.file.name.split('.').pop() || '').toLowerCase() : '';
        const supportedTypes = [
          'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif',
          'image/x-adobe-dng', 'image/tiff', 'video/mp4', 'video/quicktime', 'video/webm'
        ];
        const supportedExts = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'dng', 'mp4', 'mov', 'webm'];
        const isValidType = supportedTypes.includes(item.file.type) || supportedExts.includes(ext) || !item.file.type;
        if (!isValidType || !item.file.size) {
          item.state = 'failed'; item.message = 'Choose a supported nonempty file.'; renderQueue(); continue;
        }
        item.controller = new AbortController(); controllers.add(item.controller); item.state = 'uploading'; renderQueue();
        try {
          const accepted = await api.uploadCatalogMedia(item.file, {
            signal: item.controller.signal,
            waitForReady: false,
            onProgress: percent => { item.progress = percent; renderQueue(); },
            onQueued: st => {
              item.state = 'waiting_queue';
              item.message = st?.server_busy
                ? 'Uploaded — waiting in queue (yielding to live traffic)…'
                : 'Uploaded — waiting in queue for optimization…';
              renderQueue();
            },
            onProcessing: () => { item.state = 'processing_bg'; item.message = 'Optimizing in background…'; renderQueue(); },
          });
          if (accepted?._queuedEndpoint) {
            item.state = accepted.state === 'processing' ? 'processing_bg' : 'waiting_queue';
            item.progress = 100;
            item.message = accepted.state === 'processing'
              ? 'Optimizing in background…'
              : (accepted.server_busy
                ? 'Uploaded — waiting in queue (yielding to live traffic)…'
                : 'Uploaded — waiting in queue for optimization…');
            renderQueue();
            pollQueuedMediaItem(item, accepted._queuedEndpoint);
          } else {
            item.state = 'accepted'; item.progress = 100; item.message = 'Saved in library'; item.asset = accepted;
            renderQueue();
            if (current()) {
              try { await afterUpload?.(accepted); }
              catch (error) { status(`File was accepted. Library refresh failed: ${error.message}`, true); }
            }
          }
        } catch (error) {
          item.state = error.name === 'AbortError' ? 'canceled' : 'failed';
          item.retryable = error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
          item.message = catalogError(error);
        }
        finally { controllers.delete(item.controller); item.controller = null; renderQueue(); }
      }
    } finally { uploading = false; if (current() && section === 'media' && queue.every(item => ['accepted', 'waiting_queue', 'processing_bg'].includes(item.state))) context.setDirty(posterDrafts.size > 0); }
  }

  async function loadLibraryAssets({ append = false } = {}) {
    const params = { page: mediaLibraryPage, page_size: ADMIN_BATCH_SIZE };
    if (mediaSearch.trim()) params.q = mediaSearch.trim();
    if (mediaKind) params.kind = mediaKind;
    const data = await api.fetchOwnerMedia(params);
    if (!current()) return [];
    const incoming = data.assets || [];
    mediaLibraryTotal = data.total || 0;
    incoming.forEach(a => knownAssets.set(a.id, a));
    if (append) {
      const { merged, added } = dedupeAppendById(libraryAssets, incoming);
      libraryAssets = merged;
      return added;
    }
    libraryAssets = incoming;
    return incoming;
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return '0 B';
    const mb = bytes / (1024 * 1024);
    if (mb >= 1) return `${mb.toFixed(2)} MB`;
    const kb = bytes / 1024;
    return `${kb.toFixed(1)} KB`;
  }

  function renderMediaThumbnail(asset) {
    if (asset.kind === 'video') {
      const posterUrl = asset.poster_id ? `/api/v1/media/${esc(asset.poster_id)}/content?variant=thumb` : null;
      const durationText = asset.duration_ms ? `${(asset.duration_ms / 1000).toFixed(1)}s` : 'Video';
      if (posterUrl) {
        return `
          <div class="media-thumb-box">
            <img loading="lazy" decoding="async" src="${posterUrl}" alt="${esc(asset.original_name)}" class="media-thumb-img" />
            <span class="media-video-badge" title="Duration: ${durationText}">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              <span>${durationText}</span>
            </span>
          </div>`;
      }
      return `
        <div class="media-thumb-box media-thumb-video-placeholder">
          <svg class="media-placeholder-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="5 3 19 12 5 21 5 3"></polygon>
          </svg>
          <span class="media-video-badge">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            <span>${durationText}</span>
          </span>
        </div>`;
    }
    return `
      <div class="media-thumb-box">
        <img loading="lazy" decoding="async" src="${esc(sanitizeMediaUrl(asset.thumb_url || `${asset.url}?variant=thumb`))}" alt="${esc(asset.original_name || 'Media image')}" class="media-thumb-img" style="object-position: ${asset.focal_x ?? 50}% ${asset.focal_y ?? 50}%; transform: scale(${asset.zoom_scale ?? 1.0});" />
      </div>`;
  }

  function getMediaUsageInfo(asset) {
    const pCount = asset.usage?.products?.length || 0;
    const cCount = asset.usage?.collections?.length || 0;
    const posterCount = asset.usage?.posters_for?.length || 0;
    const total = pCount + cCount + posterCount;
    if (total === 0) {
      return { isUsed: false, total: 0, label: 'Unused', tooltip: 'Not used in any products, collections or posters' };
    }
    const details = [];
    if (pCount > 0) details.push(`${pCount} product${pCount === 1 ? '' : 's'}`);
    if (cCount > 0) details.push(`${cCount} collection${cCount === 1 ? '' : 's'}`);
    if (posterCount > 0) details.push(`${posterCount} video poster${posterCount === 1 ? '' : 's'}`);
    return {
      isUsed: true,
      total,
      label: `Used in ${total}`,
      tooltip: details.join(' · '),
    };
  }

  async function mediaLibrary() {
    await loadLibraryAssets();
    if (!current()) return;
    context.setDirty(false);
    shell(`
      <div class="media-library-container">
        <!-- Top Control Bar -->
        <div class="media-control-bar">
          <div class="media-control-left">
            <button type="button" class="btn btn-primary btn-media-upload" id="catalog-media-upload-btn" title="Upload new images or videos" aria-label="Upload files">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
              <span>Upload</span>
            </button>
            <input type="file" id="catalog-media-file-input" class="visually-hidden-file-input" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/x-adobe-dng,image/tiff,.heic,.heif,.dng,video/mp4,video/quicktime,video/webm,.mov" multiple>
          </div>

          <div class="media-control-search">
            <svg class="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input type="text" id="catalog-media-search" class="media-search-input" placeholder="Search files by name..." value="${esc(mediaSearch)}" autocomplete="off" />
            ${mediaSearch ? `<button type="button" class="media-search-clear" id="catalog-media-search-clear" title="Clear search" aria-label="Clear search">×</button>` : ''}
          </div>

          <div class="media-control-filter">
            <select id="catalog-media-kind" class="media-filter-select" aria-label="Filter media by type">
              <option value="" ${mediaKind === '' ? 'selected' : ''}>All Formats</option>
              <option value="image" ${mediaKind === 'image' ? 'selected' : ''}>Images Only</option>
              <option value="video" ${mediaKind === 'video' ? 'selected' : ''}>Videos Only</option>
            </select>
          </div>
        </div>

        <div id="media-server-capacity-bar" class="medd-capacity-strip" style="display:none;"></div>
        <div id="catalog-upload-box" style="display:none;"></div>
        <div id="catalog-upload-queue"></div>

        <div id="catalog-library-cards"></div>
      </div>
    `);

    const uploadBtn = query('#catalog-media-upload-btn');
    const fileInput = query('#catalog-media-file-input');
    uploadBtn?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', event => {
      const files = [...(event.target.files || [])];
      event.target.value = '';
      for (const file of files) {
        queue.push({ file, state: 'queued', progress: 0, controller: null, message: '' });
      }
      renderQueue();
      processQueue(async () => {
        mediaLibraryPage = 1;
        await loadLibraryAssets();
        renderLibraryCards();
      });
    });

    const searchInput = query('#catalog-media-search');
    searchInput?.addEventListener('input', e => {
      mediaSearch = e.target.value;
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(async () => {
        mediaLibraryPage = 1;
        await loadLibraryAssets();
        renderLibraryCards();
      }, 250);
    });

    query('#catalog-media-search-clear')?.addEventListener('click', async () => {
      mediaSearch = '';
      mediaLibraryPage = 1;
      await loadLibraryAssets();
      mediaLibrary();
    });

    query('#catalog-media-kind')?.addEventListener('change', async e => {
      mediaKind = e.target.value;
      mediaLibraryPage = 1;
      await loadLibraryAssets();
      renderLibraryCards();
    });

    renderLibraryCards();
    if (typeof api.fetchMediaStorageSummary === 'function') {
      api.fetchMediaStorageSummary().then(stats => {
        const bar = query('#media-server-capacity-bar');
        if (!bar || !current() || !stats) return;
        bar.style.display = 'flex';
        const freeStr = formatBytes(stats.disk_free_bytes || 0);
        const totalStr = formatBytes(stats.disk_total_bytes || 0);
        const libStr = formatBytes(stats.media_total_bytes || 0);
        const ramAvail = formatBytes(stats.ram_available_bytes || 0);
        bar.innerHTML = `
          <span><strong>Server Disk Free:</strong> ${esc(freeStr)} / ${esc(totalStr)} (${Number(100 - (stats.disk_used_pct || 0)).toFixed(1)}% free)</span>
          <span><strong>Media Library:</strong> ${esc(libStr)} (${stats.media_total_assets || 0} files)</span>
          <span><strong>RAM Available:</strong> ${esc(ramAvail)}</span>
        `;
      }).catch(() => {});
    }
  }

  function renderMediaRowHtml(asset) {
    const isEditing = editingAssetId === asset.id;
    const isEditingPoster = posterEditingAssetId === asset.id;
    const usageInfo = getMediaUsageInfo(asset);
    const isVideo = asset.kind === 'video';
    const ext = asset.original_name.split('.').pop()?.toUpperCase() || (isVideo ? 'MP4' : 'IMAGE');
    const sizeStr = formatBytes(asset.byte_size);
    const dimsStr = `${asset.width} × ${asset.height}`;

    return `
      <article class="media-row is-clickable az-virtual-row" data-library-asset="${asset.id}" tabindex="0" role="link" aria-label="Inspect ${esc(asset.original_name)}">
        <!-- Preview -->
        <div class="media-cell-preview">
          ${renderMediaThumbnail(asset)}
        </div>

        <!-- File Name & Details -->
        <div class="media-cell-details">
          ${isEditing ? `
            <div class="media-name-edit">
              <input type="text" class="media-rename-input" id="rename-input-${asset.id}" value="${esc(editingName)}" maxlength="200" autocomplete="off" />
              <button type="button" class="btn btn-secondary btn-icon-only btn-save-name" data-save-rename="${asset.id}" title="Save file name (Enter)" aria-label="Save name">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>
              </button>
              <button type="button" class="btn btn-secondary btn-icon-only btn-cancel-name" data-cancel-rename title="Cancel (Esc)" aria-label="Cancel rename">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              </button>
            </div>
          ` : `
            <div class="media-name-view">
              <span class="media-name-text" title="${esc(asset.original_name)}">${esc(asset.original_name)}</span>
              <button type="button" class="btn-edit-icon" data-start-rename="${asset.id}" title="Rename file" aria-label="Rename file">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                </svg>
              </button>
            </div>
          `}
          <div class="media-mobile-meta">
            <span>${dimsStr} · ${sizeStr} · ${ext}</span>
          </div>
        </div>

        <!-- Format & Dimensions (Desktop) -->
        <div class="media-cell-meta">
          <span class="media-meta-dim">${dimsStr}</span>
          <span class="media-meta-format">${sizeStr} · ${ext}</span>
        </div>

        <!-- Usage Status -->
        <div class="media-cell-usage">
          <span class="media-usage-badge ${usageInfo.isUsed ? 'is-used' : 'is-unused'}" title="${esc(usageInfo.tooltip)}">
            ${usageInfo.label}
          </span>
        </div>

        <!-- Actions -->
        <div class="media-cell-actions">
          <button type="button" class="btn btn-secondary btn-icon-only btn-row-action" data-frame-asset="${asset.id}" title="Adjust framing & focal point" aria-label="Adjust framing & focal point">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="22" y1="12" x2="18" y2="12"></line>
              <line x1="6" y1="12" x2="2" y2="12"></line>
              <line x1="12" y1="6" x2="12" y2="2"></line>
              <line x1="12" y1="22" x2="12" y2="18"></line>
            </svg>
          </button>

          <button type="button" class="btn btn-secondary btn-icon-only btn-row-action" data-start-rename="${asset.id}" title="Rename file" aria-label="Rename file">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
          </button>

          ${isVideo ? `
            <button type="button" class="btn btn-secondary btn-icon-only btn-row-action ${isEditingPoster ? 'is-active' : ''}" data-toggle-poster="${asset.id}" title="${asset.poster_id ? 'Change video poster' : 'Choose video poster'}" aria-label="Video poster">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                <circle cx="8.5" cy="8.5" r="1.5"></circle>
                <polyline points="21 15 16 10 5 21"></polyline>
              </svg>
            </button>
          ` : ''}

          ${usageInfo.isUsed ? `
            <button type="button" class="btn btn-secondary btn-icon-only btn-row-action is-disabled" disabled title="Cannot delete: file is in use" aria-label="Cannot delete file in use">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          ` : `
            <button type="button" class="btn btn-secondary btn-icon-only btn-row-action btn-action-delete" data-delete-asset="${asset.id}" title="Delete unused file" aria-label="Delete unused file">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          `}
        </div>

        ${isEditingPoster ? `
          <div class="media-poster-row">
            <div class="media-poster-label" style="min-width: 240px;">
              <span>Poster image:</span>
              ${mediaPickerControl({ name: 'poster_id', kind: 'image', selectedId: (posterDrafts.has(asset.id) ? posterDrafts.get(asset.id) : asset.poster_id) || '', placeholder: 'Select poster image…', title: 'Select Video Poster Image' })}
            </div>
            <div style="display: flex; gap: 8px;">
              <button type="button" class="btn btn-primary btn-sm" data-save-poster="${asset.id}">Save</button>
              <button type="button" class="btn btn-secondary btn-sm" data-cancel-poster>Cancel</button>
            </div>
          </div>
        ` : ''}
      </article>
    `;
  }

  function renderLibraryCards() {
    const node = query('#catalog-library-cards');
    if (!node || !current()) return;

    mediaMemoryGuard?.disconnect();
    mediaMemoryGuard = null;

    if (libraryAssets.length === 0) {
      node.innerHTML = `
        <div class="media-table-wrap">
          <div class="media-empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.2)" stroke-width="1.5">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
              <circle cx="8.5" cy="8.5" r="1.5"></circle>
              <polyline points="21 15 16 10 5 21"></polyline>
            </svg>
            <p>${mediaSearch ? `No media files matching "${esc(mediaSearch)}".` : 'No media files uploaded yet.'}</p>
            ${mediaSearch ? `<button type="button" class="btn btn-secondary btn-sm" id="empty-clear-search">Clear search</button>` : ''}
          </div>
        </div>
      `;
      query('#empty-clear-search')?.addEventListener('click', async () => {
        mediaSearch = '';
        mediaLibraryPage = 1;
        await loadLibraryAssets();
        mediaLibrary();
      });
      return;
    }

    const rowsHtml = libraryAssets.map(renderMediaRowHtml).join('');

    node.innerHTML = `
      <div class="media-table-wrap">
        <!-- Table Header (Desktop) -->
        <div class="media-table-header">
          <span>Preview</span>
          <span>File Name</span>
          <span>Format & Size</span>
          <span>Usage</span>
          <span style="text-align: right;">Actions</span>
        </div>

        <div class="media-table-body" id="catalog-media-table-body">
          ${rowsHtml}
        </div>

        <div id="catalog-media-footer"></div>
      </div>
    `;
    wireMediaPickers(node);

    const bodyEl = query('#catalog-media-table-body');
    mediaMemoryGuard = createMediaMemoryGuard(bodyEl);
    mediaMemoryGuard.observeAll(bodyEl);

    const updateMediaFooter = () => {
      const footer = query('#catalog-media-footer');
      if (!footer) return;
      footer.innerHTML = renderLoadMoreBar({
        shown: libraryAssets.length,
        total: mediaLibraryTotal,
        batchSize: ADMIN_BATCH_SIZE,
        loading: mediaLibraryLoadingMore,
        noun: 'files',
        buttonId: 'catalog-media-load-more',
        resetId: 'catalog-media-collapse',
        topId: 'catalog-media-top',
      });

      bind('#catalog-media-load-more', async () => {
        if (mediaLibraryLoadingMore || libraryAssets.length >= mediaLibraryTotal || !context.canLeave()) return;
        mediaLibraryLoadingMore = true;
        updateMediaFooter();
        try {
          mediaLibraryPage += 1;
          const added = await loadLibraryAssets({ append: true });
          if (!current()) return;
          if (bodyEl && added.length) {
            bodyEl.insertAdjacentHTML('beforeend', added.map(renderMediaRowHtml).join(''));
            wireMediaPickers(bodyEl);
            mediaMemoryGuard?.observeAll(bodyEl);
          }
        } catch (err) {
          mediaLibraryPage = Math.max(1, mediaLibraryPage - 1);
          status(catalogError(err), true);
        } finally {
          mediaLibraryLoadingMore = false;
          if (current()) updateMediaFooter();
        }
      });

      bind('#catalog-media-collapse', async () => {
        if (!context.canLeave()) return;
        mediaLibraryPage = 1;
        await action(() => loadLibraryAssets({ append: false }), () => {
          renderLibraryCards();
          scrollToElementTop(container);
        });
      });

      bind('#catalog-media-top', () => scrollToElementTop(container));
    };

    updateMediaFooter();

    // Delegated actions on #catalog-media-table-body (survives append-only Load More)
    bodyEl?.addEventListener('click', event => {
      const startRenameBtn = event.target?.closest?.('[data-start-rename]');
      if (startRenameBtn) {
        const id = startRenameBtn.dataset.startRename;
        const asset = libraryAssets.find(a => a.id === id);
        if (!asset) return;
        editingAssetId = id;
        editingName = asset.original_name;
        renderLibraryCards();
        const input = query(`#rename-input-${id}`);
        if (input) {
          input.focus();
          const dotIndex = input.value.lastIndexOf('.');
          if (dotIndex > 0) input.setSelectionRange(0, dotIndex);
          else input.select();
        }
        return;
      }

      const saveRenameBtn = event.target?.closest?.('[data-save-rename]');
      if (saveRenameBtn) {
        const id = saveRenameBtn.dataset.saveRename;
        const asset = libraryAssets.find(a => a.id === id);
        if (!asset) return;
        const input = query(`#rename-input-${id}`);
        const newName = input ? input.value.trim() : '';
        if (!newName) {
          status('File name cannot be blank', true);
          return;
        }
        if (newName === asset.original_name) {
          editingAssetId = null;
          renderLibraryCards();
          return;
        }
        action(
          () => api.renameOwnerMedia(asset.id, { expected_version: asset.edit_version, name: newName }),
          async updated => {
            asset.original_name = updated.original_name;
            asset.edit_version = updated.edit_version;
            editingAssetId = null;
            renderLibraryCards();
            status(`Renamed to "${updated.original_name}".`);
          }
        );
        return;
      }

      if (event.target?.closest?.('[data-cancel-rename]')) {
        editingAssetId = null;
        renderLibraryCards();
        return;
      }

      const togglePosterBtn = event.target?.closest?.('[data-toggle-poster]');
      if (togglePosterBtn) {
        const id = togglePosterBtn.dataset.togglePoster;
        posterEditingAssetId = posterEditingAssetId === id ? null : id;
        renderLibraryCards();
        return;
      }

      const savePosterBtn = event.target?.closest?.('[data-save-poster]');
      if (savePosterBtn) {
        const id = savePosterBtn.dataset.savePoster;
        const asset = libraryAssets.find(a => a.id === id);
        if (!asset) return;
        const card = savePosterBtn.closest('[data-library-asset]');
        const posterId = card?.querySelector('[name="poster_id"]')?.value || null;
        action(
          () => api.saveMediaPoster(asset.id, { expected_version: asset.edit_version, poster_id: posterId }),
          async updated => {
            posterDrafts.delete(asset.id);
            posterEditingAssetId = null;
            asset.poster_id = updated.poster_id;
            asset.edit_version = updated.edit_version;
            renderLibraryCards();
            status('Video poster saved.');
          }
        );
        return;
      }

      if (event.target?.closest?.('[data-cancel-poster]')) {
        posterEditingAssetId = null;
        renderLibraryCards();
        return;
      }

      const frameBtn = event.target?.closest?.('[data-frame-asset]');
      if (frameBtn) {
        const asset = libraryAssets.find(a => a.id === frameBtn.dataset.frameAsset);
        if (!asset || !asset.url) return;
        const isWidescreen = asset.kind === 'video' || (asset.width && asset.height && asset.width > asset.height * 1.15);
        const isSquare = !isWidescreen && asset.width && asset.height && Math.abs(asset.width - asset.height) / Math.max(asset.width, asset.height) < 0.08;
        openFramingStudio({
          mediaUrl: asset.url,
          isVideo: asset.kind === 'video',
          title: `Framing Studio: ${asset.original_name}`,
          aspectRatio: isWidescreen ? '16:9' : (isSquare ? '1:1' : '3:4'),
          initialFocalX: asset.focal_x ?? 50,
          initialFocalY: asset.focal_y ?? 50,
          initialZoom: asset.zoom_scale ?? 1.0,
          onSave: async ({ focalX, focalY, zoom }) => {
            try {
              const res = await api.updateOwnerMediaFraming(asset.id, {
                expected_version: asset.edit_version,
                focal_x: focalX,
                focal_y: focalY,
                zoom_scale: zoom,
              });
              asset.focal_x = focalX;
              asset.focal_y = focalY;
              asset.zoom_scale = zoom;
              asset.edit_version = res.edit_version || (asset.edit_version + 1);
              knownAssets.set(asset.id, asset);
              renderLibraryCards();
              status(`Saved framing (${focalX}%, ${focalY}%, ${zoom}x) for "${asset.original_name}".`);
            } catch (err) {
              status(catalogError(err), true);
            }
          }
        });
        return;
      }

      const delBtn = event.target?.closest?.('[data-delete-asset]');
      if (delBtn) {
        const asset = libraryAssets.find(a => a.id === delBtn.dataset.deleteAsset);
        if (!asset) return;
        if (!window.confirm(`Delete "${asset.original_name}"? Attached files cannot be deleted.`)) return;
        action(
          () => api.deleteOwnerMedia(asset.id, asset.edit_version),
          async () => {
            knownAssets.delete(asset.id);
            posterDrafts.delete(asset.id);
            libraryAssets = libraryAssets.filter(a => a.id !== asset.id);
            mediaLibraryTotal = Math.max(0, mediaLibraryTotal - 1);
            if (libraryAssets.length === 0 && mediaLibraryTotal > 0) {
              mediaLibraryPage = 1;
              await loadLibraryAssets();
            }
            renderLibraryCards();
            status('Unused file deleted.');
          }
        );
        return;
      }

      const row = event.target?.closest?.('.media-row[data-library-asset]');
      if (row && !event.target?.closest?.('button, input, select, a, .media-name-edit, .media-poster-editor')) {
        const assetId = row.getAttribute('data-library-asset');
        if (assetId) context.onOpenMediaDetail?.(assetId);
      }
    });

    bodyEl?.addEventListener('keydown', event => {
      const row = event.target?.closest?.('.media-row[data-library-asset]');
      if (!row || event.target !== row) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const assetId = row.getAttribute('data-library-asset');
        if (assetId) context.onOpenMediaDetail?.(assetId);
      }
    });

    // Wire rename input key events
    if (editingAssetId) {
      const input = query(`#rename-input-${editingAssetId}`);
      input?.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          query(`[data-save-rename="${editingAssetId}"]`)?.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          editingAssetId = null;
          renderLibraryCards();
        }
      });
    }
  }

  async function heroPlaylist() {
    await loadAssets();
    if (!current()) return;
    let slides = [];
    let allProds = [];
    let allCols = [];
    try {
      const [slidesRes, prodsRes, colsRes] = await Promise.all([
        api.fetchAdminHeroSlides(),
        api.fetchOwnerProducts({ page_size: 100 }),
        api.fetchOwnerCollections(),
      ]);
      slides = slidesRes.slides || [];
      allProds = prodsRes.products || [];
      allCols = colsRes.collections || [];
    } catch (err) {
      status(catalogError(err), true);
    }
    if (!current()) return;
    context.setDirty(false);

    shell(`
      <div class="catalog-header-bar">
        <div class="catalog-title-group">
          <button type="button" class="btn btn-primary btn-icon-only btn-new-draft" id="catalog-new-hero-slide" aria-label="Add hero slide" title="Add hero slide">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          </button>
          <span class="catalog-total-pill" title="Total hero slides">${slides.length} banner slide${slides.length === 1 ? '' : 's'}</span>
        </div>
        <div style="margin-left: auto;">
          <button type="button" class="btn btn-secondary btn-icon-only" id="catalog-reload-hero" aria-label="Reload playlist" title="Reload playlist">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 2v6h-6"></path><path d="M3 12a9 9 0 0 1 15-6.7L21 8"></path><path d="M3 22v-6h6"></path><path d="M21 12a9 9 0 0 1-15 6.7L3 16"></path></svg>
          </button>
        </div>
      </div>

      <div class="hero-guidelines-card" style="margin: 16px 0 20px 0; padding: 18px 20px; background: var(--admin-bg-card); border: 1px solid var(--admin-border-hairline); border-radius: var(--admin-radius-card); color: var(--admin-text-primary);">
        <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 10px;">
          <strong style="font-size: 0.9375rem; font-weight: 500; color: var(--admin-text-primary);">Homepage hero 16:9 banner specifications</strong>
        </div>
        <p style="margin: 0 0 12px 0; font-size: 0.8125rem; line-height: 1.5; color: var(--admin-text-secondary);">
          Upload 16:9 MP4 videos or images. Banners run edge-to-edge in full width without letterboxing. Once a video ends, or after 5 seconds on an image, the carousel automatically scrolls horizontally to the next slide.
        </p>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; font-size: 0.8125rem;">
          <div style="background: var(--admin-bg-raised); padding: 10px 14px; border-radius: var(--admin-radius-control); border: 1px solid var(--admin-border-hairline);">
            <strong style="color: var(--admin-text-primary); display: block; margin-bottom: 4px; font-weight: 500;">Aspect ratio & size</strong>
            <span style="color: var(--admin-text-secondary);"><strong>1920 × 1080 px</strong> (16:9 Full HD). Media fills the banner area edge-to-edge.</span>
          </div>
          <div style="background: var(--admin-bg-raised); padding: 10px 14px; border-radius: var(--admin-radius-control); border: 1px solid var(--admin-border-hairline);">
            <strong style="color: var(--admin-text-primary); display: block; margin-bottom: 4px; font-weight: 500;">Autoplay & loop</strong>
            <span style="color: var(--admin-text-secondary);">Continuous muted autoplay without posters. Plays to the end, then auto-advances.</span>
          </div>
          <div style="background: var(--admin-bg-raised); padding: 10px 14px; border-radius: var(--admin-radius-control); border: 1px solid var(--admin-border-hairline);">
            <strong style="color: var(--admin-text-primary); display: block; margin-bottom: 4px; font-weight: 500;">Automatic slide scroll</strong>
            <span style="color: var(--admin-text-secondary);">Smooth horizontal scroll transitions smoothly between active banners.</span>
          </div>
        </div>
      </div>

      <div id="catalog-hero-editor" style="margin-bottom: 20px;"></div>
      <div id="catalog-hero-slides"></div>
    `);

    function renderSlideList() {
      const containerNode = query('#catalog-hero-slides');
      if (!containerNode || !current()) return;
      if (!slides.length) {
        containerNode.innerHTML = `<div class="admin-empty-state"><p>No hero slides configured. Click "+" to create a new banner.</p></div>`;
        return;
      }
      containerNode.innerHTML = slides.map((slide, index) => {
        const dest = slide.product ? `Product: ${esc(slide.product.title)}` : slide.collection ? `Collection: ${esc(slide.collection.name)}` : 'None (Brand banner)';
        const isVid = !!slide.video_url;
        const mediaPreview = isVid
          ? `<video preload="metadata" muted playsinline src="${esc(sanitizeMediaUrl(slide.video_url, ''))}" class="hero-slide-preview"></video>`
          : slide.image_url
            ? `<img src="${esc(sanitizeMediaUrl(slide.image_url))}" class="hero-slide-preview" alt="Slide preview">`
            : `<div class="hero-slide-preview" style="display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.4);">No media</div>`;
        return `
          <article class="hero-slide-card" data-slide-id="${slide.id}">
            <div>${mediaPreview}</div>
            <div class="hero-slide-info">
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                <strong style="font-size: 1rem; color: #FFF;">Slide #${index + 1}: ${esc(slide.title || 'Untitled slide')}</strong>
                <div style="display: flex; align-items: center; gap: 6px;">
                  <span class="hero-slide-badge" style="background: rgba(255, 255, 255, 0.08); color: #F4F4F5; border: 1px solid rgba(255, 255, 255, 0.24);">
                    ${isVid ? '16:9 Video' : '16:9 Picture'}
                  </span>
                  <span class="hero-slide-badge ${slide.is_enabled ? 'hero-badge-enabled' : 'hero-badge-disabled'}">
                    ${slide.is_enabled ? 'Active' : 'Disabled'}
                  </span>
                </div>
              </div>
              ${slide.benefit ? `<p style="margin: 0; font-size: 0.85rem; color: #a1a1aa;">${esc(slide.benefit)}</p>` : ''}
              <p style="margin: 0; font-size: 0.75rem; color: rgba(255,255,255,0.5);">Destination: ${dest}</p>
              <div class="catalog-toolbar" style="margin-top: auto; padding-top: 8px; display: flex; align-items: center; gap: 6px;">
                ${index > 0 ? `<button type="button" class="btn btn-secondary btn-icon-only" data-slide-up="${index}" title="Move up" aria-label="Move up">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
                </button>` : ''}
                ${index < slides.length - 1 ? `<button type="button" class="btn btn-secondary btn-icon-only" data-slide-down="${index}" title="Move down" aria-label="Move down">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>
                </button>` : ''}
                <button type="button" class="btn btn-secondary btn-icon-only" data-slide-toggle="${slide.id}" title="${slide.is_enabled ? 'Disable slide' : 'Enable slide'}" aria-label="${slide.is_enabled ? 'Disable slide' : 'Enable slide'}">
                  ${slide.is_enabled
                    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`
                    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`}
                </button>
                <button type="button" class="btn btn-secondary btn-icon-only" data-slide-edit="${slide.id}" title="Edit slide" aria-label="Edit slide">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
                </button>
                <button type="button" class="btn btn-danger btn-icon-only" data-slide-delete="${slide.id}" title="Delete slide" aria-label="Delete slide" style="background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3);">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                </button>
              </div>
            </div>
          </article>
        `;
      }).join('');

      containerNode.querySelectorAll('[data-slide-up]').forEach(btn => btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.slideUp);
        if (idx <= 0) return;
        const reordered = [...slides];
        [reordered[idx], reordered[idx - 1]] = [reordered[idx - 1], reordered[idx]];
        action(() => api.reorderAdminHeroSlides({ expected_version: 1, slide_ids: reordered.map(s => s.id) }), updated => {
          slides = updated.slides || reordered;
          renderSlideList();
          status('Slide reordered.');
        });
      }));

      containerNode.querySelectorAll('[data-slide-down]').forEach(btn => btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.slideDown);
        if (idx >= slides.length - 1) return;
        const reordered = [...slides];
        [reordered[idx], reordered[idx + 1]] = [reordered[idx + 1], reordered[idx]];
        action(() => api.reorderAdminHeroSlides({ expected_version: 1, slide_ids: reordered.map(s => s.id) }), updated => {
          slides = updated.slides || reordered;
          renderSlideList();
          status('Slide reordered.');
        });
      }));

      containerNode.querySelectorAll('[data-slide-toggle]').forEach(btn => btn.addEventListener('click', () => {
        const slide = slides.find(s => s.id === btn.dataset.slideToggle);
        if (!slide) return;
        action(() => api.updateAdminHeroSlide(slide.id, { expected_version: slide.edit_version, is_enabled: !slide.is_enabled }), updated => {
          const idx = slides.findIndex(s => s.id === slide.id);
          if (idx !== -1) slides[idx] = updated;
          renderSlideList();
          status(`Slide ${updated.is_enabled ? 'enabled' : 'disabled'}.`);
        });
      }));

      containerNode.querySelectorAll('[data-slide-edit]').forEach(btn => btn.addEventListener('click', () => {
        const slide = slides.find(s => s.id === btn.dataset.slideEdit);
        if (slide) renderSlideEditor(slide);
      }));

      containerNode.querySelectorAll('[data-slide-delete]').forEach(btn => btn.addEventListener('click', () => {
        const slide = slides.find(s => s.id === btn.dataset.slideDelete);
        if (!slide) return;
        if (!window.confirm(`Delete hero slide "${slide.title || 'Untitled'}"?`)) return;
        action(() => api.deleteAdminHeroSlide(slide.id, slide.edit_version), () => {
          slides = slides.filter(s => s.id !== slide.id);
          renderSlideList();
          status('Hero slide deleted.');
        });
      }));
    }

    function renderSlideEditor(slide = null) {
      const editorNode = query('#catalog-hero-editor');
      if (!editorNode) return;
      const isNew = !slide;
      let activeType = (slide && !slide.video_asset_id && slide.image_asset_id) ? 'image' : 'video';
      let slideFocalX = Number.isFinite(slide?.focal_x) ? slide.focal_x : 50;
      let slideFocalY = Number.isFinite(slide?.focal_y) ? slide.focal_y : 50;
      let slideZoom = Number.isFinite(slide?.zoom_scale) ? slide.zoom_scale : 1.0;

      const videoAssets = [...knownAssets.values()].filter(a => a.kind === 'video');
      const imageAssets = [...knownAssets.values()].filter(a => a.kind === 'image');

      function updateEditorMarkup() {
        editorNode.innerHTML = `
          <form id="catalog-hero-form" style="padding: 20px; background: #121815; border: 1px solid var(--admin-border-hairline); border-radius: var(--admin-radius-card); margin-bottom: 24px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px;">
              <h3 style="margin: 0; font-size: 1.125rem; font-weight: 600; color: #FFF;">${isNew ? 'Create New Hero Banner' : 'Edit Hero Banner'}</h3>
              <button type="button" class="btn btn-secondary btn-icon-only" id="catalog-cancel-hero-slide" title="Close editor" aria-label="Close editor">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              </button>
            </div>

            <!-- Banner Media Type Selection -->
            <div style="margin-bottom: 18px;">
              <label style="display: block; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary); margin-bottom: 8px;">Banner Media Format</label>
              <div style="display: flex; gap: 10px;">
                <button type="button" id="btn-hero-type-video" class="btn ${activeType === 'video' ? 'btn-primary' : 'btn-secondary'}" style="flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 14px;">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>
                  16:9 Video Banner
                </button>
                <button type="button" id="btn-hero-type-image" class="btn ${activeType === 'image' ? 'btn-primary' : 'btn-secondary'}" style="flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 14px;">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>
                  16:9 Picture Banner
                </button>
              </div>
            </div>

            <!-- Side Title and Headline Inputs -->
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin-bottom: 18px;">
              <div>
                <label style="display: block; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary); margin-bottom: 6px;">Side Title</label>
                <input class="admin-input" name="title" value="${esc(slide?.title || '')}" placeholder="e.g. The Intro" maxlength="200" style="width: 100%;">
              </div>
              <div>
                <label style="display: block; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary); margin-bottom: 6px;">Headline / Tagline</label>
                <input class="admin-input" name="benefit" value="${esc(slide?.benefit || '')}" placeholder="e.g. Our 1st Exclusive Drop" maxlength="2000" style="width: 100%;">
              </div>
            </div>

            <!-- Media Selection -->
            <div id="hero-media-select-section" style="margin-bottom: 18px;">
              ${activeType === 'video' ? `
                <div>
                  <label style="display: block; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary); margin-bottom: 6px;">
                    16:9 MP4 Video Asset (Continuously runs edge-to-edge, then advances)
                  </label>
                  ${mediaPickerControl({ id: 'col-hero-video-select', name: 'video_asset_id', kind: 'video', selectedId: slide?.video_asset_id || '', placeholder: 'Select a video asset…', title: 'Select Hero Video Asset', allowClear: false })}
                  <div id="col-hero-video-preview" style="margin-top: 10px; border-radius: 8px; overflow: hidden; background: #000; max-height: 220px; display: flex; align-items: center; justify-content: center;">
                    ${(() => {
                      const curVid = slide?.video_asset_id ? knownAssets.get(slide.video_asset_id) : null;
                      return curVid && curVid.url
                        ? `<video src="${esc(curVid.url)}" muted playsinline controls style="max-height: 200px; width: 100%; object-fit: cover; object-position: ${slideFocalX}% ${slideFocalY}%; transform: scale(${slideZoom});"></video>`
                        : `<p style="padding: 24px; color: var(--admin-text-muted); font-size: 0.8125rem; margin: 0;">No video selected</p>`;
                    })()}
                  </div>
                  <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 10px; flex-wrap: wrap; gap: 8px;">
                    <span id="col-hero-framing-badge" style="font-size: 0.75rem; color: #F4F4F5; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.24); padding: 4px 10px; border-radius: 4px;">
                      🎯 Framing: (${slideFocalX}%, ${slideFocalY}%) · ${slideZoom}x
                    </span>
                    <button type="button" class="btn btn-secondary btn-sm" id="btn-adjust-hero-framing" style="display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem;">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="22" y1="12" x2="18" y2="12"></line><line x1="6" y1="12" x2="2" y2="12"></line><line x1="12" y1="6" x2="12" y2="2"></line><line x1="12" y1="22" x2="12" y2="18"></line></svg>
                      Adjust 16:9 Banner Framing & Live Preview
                    </button>
                  </div>
                  <p style="font-size: 0.75rem; color: var(--admin-text-muted); margin: 6px 0 0 0;">
                    ✓ No poster image required. The video autoplays muted in full width and advances to the next banner when completed.
                  </p>
                </div>
              ` : `
                <div>
                  <label style="display: block; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary); margin-bottom: 6px;">
                    16:9 Image Asset (Displays edge-to-edge for 5 seconds, then advances)
                  </label>
                  ${mediaPickerControl({ id: 'col-hero-image-select', name: 'image_asset_id', kind: 'image', selectedId: slide?.image_asset_id || '', placeholder: 'Select an image asset…', title: 'Select Hero Image Asset', allowClear: false })}
                  <div id="col-hero-image-preview" style="margin-top: 10px; border-radius: 8px; overflow: hidden; background: #000; max-height: 220px; display: flex; align-items: center; justify-content: center;">
                    ${(() => {
                      const curImg = slide?.image_asset_id ? knownAssets.get(slide.image_asset_id) : null;
                      return curImg && curImg.url
                        ? `<img src="${esc(curImg.url)}" style="max-height: 200px; width: 100%; object-fit: cover; object-position: ${slideFocalX}% ${slideFocalY}%; transform: scale(${slideZoom});">`
                        : `<p style="padding: 24px; color: var(--admin-text-muted); font-size: 0.8125rem; margin: 0;">No image selected</p>`;
                    })()}
                  </div>
                  <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 10px; flex-wrap: wrap; gap: 8px;">
                    <span id="col-hero-framing-badge" style="font-size: 0.75rem; color: #F4F4F5; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.24); padding: 4px 10px; border-radius: 4px;">
                      🎯 Framing: (${slideFocalX}%, ${slideFocalY}%) · ${slideZoom}x
                    </span>
                    <button type="button" class="btn btn-secondary btn-sm" id="btn-adjust-hero-framing" style="display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem;">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="22" y1="12" x2="18" y2="12"></line><line x1="6" y1="12" x2="2" y2="12"></line><line x1="12" y1="6" x2="12" y2="2"></line><line x1="12" y1="22" x2="12" y2="18"></line></svg>
                      Adjust 16:9 Banner Framing & Live Preview
                    </button>
                  </div>
                </div>
              `}
            </div>

            <!-- Optional Link Destination -->
            <details style="margin: 16px 0; border: 1px solid var(--admin-border-hairline); border-radius: 6px; padding: 12px 14px; background: rgba(255,255,255,0.01);">
              <summary style="cursor: pointer; font-size: 0.8125rem; font-weight: 500; color: var(--admin-text-secondary);">
                Link Destination (Optional click target)
              </summary>
              <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; margin-top: 12px;">
                <div>
                  <label style="display: block; font-size: 0.75rem; color: var(--admin-text-muted); margin-bottom: 4px;">Destination product</label>
                  <select name="target_product_id" class="admin-input" style="width: 100%;">
                    ${options([['', 'None (no product link)'], ...allProds.map(p => [p.id, `${p.title || 'Untitled'} (${p.status})`])], slide?.target_product_id)}
                  </select>
                </div>
                <div>
                  <label style="display: block; font-size: 0.75rem; color: var(--admin-text-muted); margin-bottom: 4px;">Destination collection</label>
                  <select name="target_collection_id" class="admin-input" style="width: 100%;">
                    ${options([['', 'None (no collection link)'], ...allCols.map(c => [c.id, c.name])], slide?.target_collection_id)}
                  </select>
                </div>
              </div>
            </details>

            <div style="margin: 16px 0;">
              <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 0.8125rem; color: #FFF;">
                <input name="is_enabled" type="checkbox" ${slide ? (slide.is_enabled ? 'checked' : '') : 'checked'} style="width: 16px; height: 16px; cursor: pointer;">
                Active in homepage carousel
              </label>
            </div>

            <div style="display: flex; align-items: center; gap: 10px; margin-top: 20px;">
              <button type="submit" class="btn btn-primary" id="catalog-save-hero-slide" style="padding: 9px 20px; font-weight: 500;">
                ${isNew ? 'Create Banner' : 'Save Changes'}
              </button>
              <button type="button" class="btn btn-secondary" id="catalog-cancel-hero-slide-btn" style="padding: 9px 16px;">
                Cancel
              </button>
            </div>
          </form>
        `;

        bind('#btn-hero-type-video', () => {
          activeType = 'video';
          updateEditorMarkup();
        });
        bind('#btn-hero-type-image', () => {
          activeType = 'image';
          updateEditorMarkup();
        });

        bind('#catalog-cancel-hero-slide', () => { editorNode.innerHTML = ''; });
        bind('#catalog-cancel-hero-slide-btn', () => { editorNode.innerHTML = ''; });

        query('#btn-adjust-hero-framing')?.addEventListener('click', () => {
          const form = query('#catalog-hero-form');
          const vidId = activeType === 'video' ? (value(form, 'video_asset_id') || null) : null;
          const imgId = activeType === 'image' ? (value(form, 'image_asset_id') || null) : null;
          const curAsset = activeType === 'video' ? (vidId ? knownAssets.get(vidId) : null) : (imgId ? knownAssets.get(imgId) : null);
          const mediaUrl = curAsset?.url || (activeType === 'video' ? slide?.video_url : slide?.image_url);

          if (!mediaUrl) {
            status(`Please select a ${activeType} asset first to adjust framing.`, true);
            return;
          }

          openFramingStudio({
            mediaUrl,
            isVideo: activeType === 'video',
            title: 'Banner 16:9 Smart Framing Studio',
            aspectRatio: '16:9',
            initialFocalX: slideFocalX,
            initialFocalY: slideFocalY,
            initialZoom: slideZoom,
            bannerData: {
              title: (form ? value(form, 'title').trim() : '') || slide?.title || 'AlphaZee Collection',
              headline: (form ? value(form, 'benefit').trim() : '') || slide?.benefit || 'Exclusive Drop',
            },
            onSave: ({ focalX, focalY, zoom }) => {
              slideFocalX = focalX;
              slideFocalY = focalY;
              slideZoom = zoom;
              const badge = query('#col-hero-framing-badge');
              if (badge) badge.textContent = `🎯 Framing: (${focalX}%, ${focalY}%) · ${zoom}x`;
              const previewMedia = query('#col-hero-video-preview video') || query('#col-hero-image-preview img');
              if (previewMedia) {
                previewMedia.style.objectPosition = `${focalX}% ${focalY}%`;
                previewMedia.style.transform = `scale(${zoom})`;
              }
              status(`Banner framing updated to (${focalX}%, ${focalY}%, ${zoom}x). Save banner to apply.`);
            }
          });
        });

        query('#col-hero-video-select')?.addEventListener('change', e => {
          const asset = knownAssets.get(e.target.value);
          const box = query('#col-hero-video-preview');
          if (box) {
            box.innerHTML = asset && asset.url
              ? `<video src="${esc(asset.url)}" muted playsinline controls style="max-height: 200px; width: 100%; object-fit: cover; object-position: ${slideFocalX}% ${slideFocalY}%; transform: scale(${slideZoom});"></video>`
              : `<p style="padding: 24px; color: var(--admin-text-muted); font-size: 0.8125rem; margin: 0;">No video selected</p>`;
          }
        });

        query('#col-hero-image-select')?.addEventListener('change', e => {
          const asset = knownAssets.get(e.target.value);
          const box = query('#col-hero-image-preview');
          if (box) {
            box.innerHTML = asset && asset.url
              ? `<img src="${esc(asset.url)}" style="max-height: 200px; width: 100%; object-fit: cover; object-position: ${slideFocalX}% ${slideFocalY}%; transform: scale(${slideZoom});">`
              : `<p style="padding: 24px; color: var(--admin-text-muted); font-size: 0.8125rem; margin: 0;">No image selected</p>`;
          }
        });

        const form = query('#catalog-hero-form');
        wireMediaPickers(form);
        form.addEventListener('submit', event => {
          event.preventDefault();
          action(async () => {
            const vidId = activeType === 'video' ? (value(form, 'video_asset_id') || null) : null;
            const imgId = activeType === 'image' ? (value(form, 'image_asset_id') || null) : null;

            if (activeType === 'video' && !vidId) {
              throw new Error('Please select a video asset for the video banner.');
            }
            if (activeType === 'image' && !imgId) {
              throw new Error('Please select an image asset for the picture banner.');
            }

            const payload = {
              title: value(form, 'title').trim() || null,
              benefit: value(form, 'benefit').trim() || null,
              video_asset_id: vidId,
              poster_asset_id: null,
              image_asset_id: imgId,
              target_product_id: value(form, 'target_product_id') || null,
              target_collection_id: value(form, 'target_collection_id') || null,
              is_enabled: form.querySelector('[name="is_enabled"]').checked,
              display_order: slides.length,
              focal_x: slideFocalX,
              focal_y: slideFocalY,
              zoom_scale: slideZoom,
            };

            if (isNew) {
              const created = await api.createAdminHeroSlide(payload);
              slides.push(created);
            } else {
              const updated = await api.updateAdminHeroSlide(slide.id, { ...payload, expected_version: slide.edit_version });
              const idx = slides.findIndex(s => s.id === slide.id);
              if (idx !== -1) slides[idx] = updated;
            }
          }, () => {
            editorNode.innerHTML = '';
            renderSlideList();
            status(`Hero banner ${isNew ? 'created' : 'saved'}.`);
          });
        });
      }

      updateEditorMarkup();
    }

    renderSlideList();
    bind('#catalog-new-hero-slide', () => renderSlideEditor(null));
    bind('#catalog-reload-hero', () => action(heroPlaylist));
  }

  async function startProductsSection() {
    if (context.initialProductId) {
      const product = await api.fetchOwnerProduct(context.initialProductId);
      if (!current()) return;
      await editProduct(product);
      return;
    }
    if (context.createForVendor) {
      const product = await api.createOwnerProduct();
      if (!current()) return;
      await editProduct({
        ...product,
        stock_management_source: 'vendor_managed',
        vendor_id: context.createForVendor.id,
      });
      return;
    }
    await products();
  }

  const ready = section === 'products' ? startProductsSection() : section === 'collections' ? collectionList() : section === 'hero' ? heroPlaylist() : mediaLibrary();
  return { ready, destroy() { alive = false; mediaMemoryGuard?.disconnect(); stockViews.forEach(v => v.destroy()); controllers.forEach(c => c.abort()); } };
}
