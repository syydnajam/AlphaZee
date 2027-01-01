import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { formatPkr as defaultFormatPkr, parseCatalogPkr as defaultParseCatalogPkr } from '../../utils/money.js';
import { vendorPortalUrl } from '../../utils/adminRouting.js';
import {
  fetchAdminSupplierByHandle,
  updateAdminSupplier,
  fetchOwnerProducts,
  transitionOwnerProduct,
  adjustAdminInventory,
  assignSupplierVariant,
  fetchSupplierVendorUsers,
  provisionVendorUser,
  resetVendorPassword,
  toggleVendorUserStatus,
  revokeVendorUserSessions,
  fetchShortages,
  resolveShortage,
  fetchSupplierLedgerSummary,
  fetchSupplierAgreement,
  fetchSupplierLedger,
} from '../../utils/api.js';
import { mountStockHolds } from './StockHolds.js';
import { createSupplierFinanceView } from './SupplierFinance.js';
import { openStockStream } from '../../utils/stockStream.js';

const VALID_TABS = new Set(['products', 'profile', 'access', 'shortages', 'finance']);

function getInitialTab() {
  if (typeof window === 'undefined' || !window.location?.search) return 'products';
  const tab = new URLSearchParams(window.location.search).get('tab');
  return VALID_TABS.has(tab) ? tab : 'products';
}

function generateStrongPassword(length = 16) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*-_+';
  const all = upper + lower + digits + symbols;
  const pick = (charset) => {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return charset[buf[0] % charset.length];
    }
    return charset[Math.floor(Math.random() * charset.length)];
  };
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < Math.max(12, length)) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function'
      ? crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1)
      : Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

function formatDate(val) {
  if (!val) return '—';
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? String(val) : d.toLocaleDateString();
}

function formatDateTime(val) {
  if (!val) return '—';
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? String(val) : d.toLocaleString();
}

function statusBadgeHtml(supplier) {
  const parts = [];
  if (supplier.status === 'active') {
    parts.push('<span class="badge sup-badge-active" data-tooltip="Supplier account is active">Active</span>');
  } else if (supplier.status === 'suspended') {
    parts.push('<span class="badge sup-badge-suspended" data-tooltip="Supplier account is suspended">Suspended</span>');
  } else {
    parts.push(`<span class="badge sup-badge-inactive" data-tooltip="Supplier account is inactive">${escapeHtml(supplier.status || 'inactive')}</span>`);
  }
  if (supplier.onboarding_status === 'pending_profile') {
    parts.push('<span class="badge sup-badge-pending" data-tooltip="Awaiting vendor profile completion on /vendor">Pending Profile</span>');
  } else if (supplier.onboarding_status === 'suspended') {
    parts.push('<span class="badge sup-badge-suspended" data-tooltip="Onboarding suspended">Onboarding Suspended</span>');
  }
  if (supplier.supplier_type === 'alphazee_internal') {
    parts.push('<span class="badge sup-badge-internal" data-tooltip="AlphaZee internal inventory source">Internal</span>');
  }
  return parts.join('');
}

export function renderSupplierDetailPage(container, handle, context = {}) {
  let destroyed = false;
  let supplier = null;
  let ledgerSummary = null;
  let activeTab = getInitialTab();
  let profileDirty = false;
  let holdViews = [];
  let financeModal = null;
  let ephemeralCredential = null; // In-memory only, never persisted

  // Tab caches
  let productsData = [];
  let productsSearch = '';
  let productsStatusFilter = 'all';
  let productsLowStockOnly = false;
  const expandedProducts = new Set();

  let usersData = [];
  let activeResetUserId = null;

  let shortagesData = [];
  let agreementData = null;
  let ledgerEntriesData = [];

  const isCurrentFn = typeof context.isCurrent === 'function' ? context.isCurrent : () => true;
  const active = () => !destroyed && isCurrentFn();
  const setDirty = typeof context.setDirty === 'function' ? context.setDirty : () => {};
  const canLeave = typeof context.canLeave === 'function' ? context.canLeave : () => true;
  const onBackToSuppliers = typeof context.onBackToSuppliers === 'function' ? context.onBackToSuppliers : () => {};
  const onOpenLedger = typeof context.onOpenLedger === 'function' ? context.onOpenLedger : () => {};
  const onOpenProductEditor = typeof context.onOpenProductEditor === 'function' ? context.onOpenProductEditor : () => {};
  const onNavigatePath = typeof context.onNavigatePath === 'function' ? context.onNavigatePath : null;
  const showSessionMessage = typeof context.showSessionMessage === 'function' ? context.showSessionMessage : () => {};
  const formatPkr = typeof context.formatPkr === 'function' ? context.formatPkr : defaultFormatPkr;
  const parseCatalogPkr = typeof context.parseCatalogPkr === 'function' ? context.parseCatalogPkr : defaultParseCatalogPkr;

  function cleanupMounts() {
    holdViews.forEach((v) => { try { v.destroy?.(); } catch {} });
    holdViews = [];
    if (financeModal) {
      try { financeModal.remove(); } catch {}
      financeModal = null;
    }
  }

  function syncTabUrl(tab) {
    if (typeof window === 'undefined' || !window.location) return;
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    const nextPath = `${url.pathname}${url.search}`;
    if (window.history?.replaceState) {
      window.history.replaceState({}, '', nextPath);
    }
    if (onNavigatePath) {
      onNavigatePath(nextPath);
    }
  }

  function renderLoading() {
    container.innerHTML = `
      <div class="sup-detail-workspace">
        <div class="sup-detail-loading" role="status">
          Loading supplier workspace for <strong>${escapeHtml(handle)}</strong>...
        </div>
      </div>
    `;
  }

  function renderLoadError(message) {
    container.innerHTML = `
      <div class="sup-detail-workspace">
        <div class="sup-detail-header">
          <div class="sup-detail-nav">
            <button type="button" class="sup-btn-back" id="btn-sup-detail-back" data-tooltip="Back to Suppliers" title="Back to Suppliers" aria-label="Back to Suppliers">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
              <span>Suppliers</span>
            </button>
          </div>
        </div>
        <div class="sup-detail-error" role="alert">
          <p>Unable to load supplier <strong>${escapeHtml(handle)}</strong>: ${escapeHtml(message || 'Not found')}</p>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-sup-detail-retry">Retry</button>
        </div>
      </div>
    `;
    container.querySelector('#btn-sup-detail-back')?.addEventListener('click', () => onBackToSuppliers());
    container.querySelector('#btn-sup-detail-retry')?.addEventListener('click', () => loadInitial());
  }

  function renderShell() {
    if (!active() || !supplier) return;
    cleanupMounts();

    const sHandle = supplier.portal_username || supplier.slug || handle;
    const initial = (supplier.name || 'S').trim().charAt(0).toUpperCase();
    const waClean = (supplier.whatsapp_number || '').replace(/\D/g, '');
    const waHtml = supplier.whatsapp_number
      ? `<a href="https://wa.me/${escapeHtml(waClean)}" target="_blank" rel="noopener noreferrer" class="sup-whatsapp-btn" data-tooltip="Chat on WhatsApp: ${escapeHtml(supplier.whatsapp_number)}" title="WhatsApp: ${escapeHtml(supplier.whatsapp_number)}" aria-label="WhatsApp ${escapeHtml(supplier.whatsapp_number)}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>
          <span>${escapeHtml(supplier.whatsapp_number)}</span>
        </a>`
      : '';

    const linkedCount = supplier.main_products_count ?? 0;
    const pubCount = supplier.published_products_count ?? 0;
    const draftCount = supplier.draft_products_count ?? 0;
    const stockCount = supplier.total_stock_count ?? 0;
    const activeLogins = supplier.active_logins_count ?? 0;
    const totalLogins = supplier.total_logins_count ?? 0;
    const shortagesCount = supplier.open_shortages_count ?? 0;
    const payableMinor = ledgerSummary?.outstanding_payable_minor ?? 0;

    container.innerHTML = `
      <div class="sup-detail-workspace">
        <header class="sup-detail-header">
          <div class="sup-detail-nav">
            <button type="button" class="sup-btn-back" id="btn-sup-detail-back" data-tooltip="Back to Registered Suppliers" title="Back to Suppliers" aria-label="Back to Suppliers">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
              <span>Suppliers</span>
            </button>
            <div class="sup-detail-identity">
              <div class="sup-detail-avatar" aria-hidden="true">${escapeHtml(initial)}</div>
              <div class="sup-detail-title-wrap">
                <div class="sup-detail-title-row">
                  <h2 class="sup-detail-title">${escapeHtml(supplier.name)}</h2>
                  <span class="sup-detail-handle">@${escapeHtml(sHandle)}</span>
                  <div class="sup-detail-badges">${statusBadgeHtml(supplier)}</div>
                </div>
                <div class="sup-detail-submeta">
                  ${supplier.city ? `<span>${escapeHtml(supplier.city)}</span>` : ''}
                  ${supplier.contact_person ? `<span>Contact: ${escapeHtml(supplier.contact_person)}</span>` : ''}
                  ${waHtml}
                </div>
              </div>
            </div>
          </div>

          <div class="sup-detail-actions">
            <button type="button" class="sup-detail-icon-btn" id="btn-hdr-edit-profile" data-tooltip="Edit Profile & Business Info" title="Edit Profile" aria-label="Edit Profile">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
            </button>
            <button type="button" class="sup-detail-icon-btn" id="btn-hdr-copy-portal" data-tooltip="Copy Vendor Portal URL" title="Copy Portal Link" aria-label="Copy Portal Link">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
            </button>
            <button type="button" class="sup-detail-icon-btn" id="btn-hdr-full-ledger" data-tooltip="Open Full Financial Ledger" title="Full Ledger" aria-label="Full Ledger">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line></svg>
            </button>
            <button type="button" class="sup-detail-icon-btn" id="btn-hdr-refresh" data-tooltip="Refresh Supplier Data" title="Refresh" aria-label="Refresh">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>
            </button>
          </div>
        </header>

        <section class="sup-detail-kpis" aria-label="Supplier summary metrics">
          <div class="sup-kpi-card">
            <div class="sup-kpi-label">Linked Products</div>
            <div class="sup-kpi-value">${linkedCount}</div>
            <div class="sup-kpi-sub">${pubCount} published &middot; ${draftCount} draft</div>
          </div>
          <div class="sup-kpi-card">
            <div class="sup-kpi-label">Stock on Hand</div>
            <div class="sup-kpi-value">${stockCount}</div>
            <div class="sup-kpi-sub">Total physical units</div>
          </div>
          <div class="sup-kpi-card">
            <div class="sup-kpi-label">Portal Access</div>
            <div class="sup-kpi-value">${activeLogins} / ${totalLogins}</div>
            <div class="sup-kpi-sub">${shortagesCount > 0 ? `<span class="sup-kpi-warn">${shortagesCount} open shortage${shortagesCount === 1 ? '' : 's'}</span>` : 'Active / total logins'}</div>
          </div>
          <div class="sup-kpi-card sup-kpi-highlight">
            <div class="sup-kpi-label">Outstanding Payable</div>
            <div class="sup-kpi-value sup-kpi-payable">${escapeHtml(formatPkr(payableMinor))}</div>
            <div class="sup-kpi-sub">Net liability due</div>
          </div>
        </section>

        <nav class="sup-detail-tabs" role="tablist" aria-label="Supplier sections">
          <button type="button" class="sup-detail-tab ${activeTab === 'products' ? 'is-active' : ''}" data-tab="products" role="tab" aria-selected="${activeTab === 'products'}">
            <span>Products &amp; Stock</span>
            <span class="sup-tab-badge">${linkedCount}</span>
          </button>
          <button type="button" class="sup-detail-tab ${activeTab === 'profile' ? 'is-active' : ''}" data-tab="profile" role="tab" aria-selected="${activeTab === 'profile'}">
            <span>Profile &amp; Business Info</span>
          </button>
          <button type="button" class="sup-detail-tab ${activeTab === 'access' ? 'is-active' : ''}" data-tab="access" role="tab" aria-selected="${activeTab === 'access'}">
            <span>Portal Access</span>
            <span class="sup-tab-badge">${activeLogins}</span>
          </button>
          <button type="button" class="sup-detail-tab ${activeTab === 'shortages' ? 'is-active' : ''}" data-tab="shortages" role="tab" aria-selected="${activeTab === 'shortages'}">
            <span>Shortages</span>
            ${shortagesCount > 0 ? `<span class="sup-tab-badge is-danger">${shortagesCount}</span>` : ''}
          </button>
          <button type="button" class="sup-detail-tab ${activeTab === 'finance' ? 'is-active' : ''}" data-tab="finance" role="tab" aria-selected="${activeTab === 'finance'}">
            <span>Finance &amp; Ledger</span>
          </button>
        </nav>

        <div id="sup-detail-tab-panel" class="sup-detail-panel" role="tabpanel"></div>
      </div>
    `;

    // Wire header actions
    container.querySelector('#btn-sup-detail-back')?.addEventListener('click', () => {
      if (profileDirty && !canLeave()) return;
      profileDirty = false;
      setDirty(false);
      onBackToSuppliers();
    });

    container.querySelector('#btn-hdr-edit-profile')?.addEventListener('click', () => switchTab('profile'));

    container.querySelector('#btn-hdr-copy-portal')?.addEventListener('click', async () => {
      const url = vendorPortalUrl();
      await copyText(url);
      showSessionMessage(`Copied vendor portal link: ${url}`);
    });

    container.querySelector('#btn-hdr-full-ledger')?.addEventListener('click', () => {
      if (profileDirty && !canLeave()) return;
      profileDirty = false;
      setDirty(false);
      onOpenLedger(sHandle);
    });

    container.querySelector('#btn-hdr-refresh')?.addEventListener('click', async () => {
      if (profileDirty && !canLeave()) return;
      profileDirty = false;
      setDirty(false);
      await refreshSupplierSummary();
      await loadActiveTab();
    });

    container.querySelectorAll('.sup-detail-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.getAttribute('data-tab');
        if (nextTab) switchTab(nextTab);
      });
    });

    loadActiveTab();
  }

  function switchTab(nextTab) {
    if (!VALID_TABS.has(nextTab) || nextTab === activeTab) return;
    if (activeTab === 'profile' && profileDirty && !canLeave()) return;
    profileDirty = false;
    setDirty(false);
    if (activeTab === 'access') {
      ephemeralCredential = null;
      activeResetUserId = null;
    }
    activeTab = nextTab;
    syncTabUrl(nextTab);
    renderShell();
  }

  async function refreshSupplierSummary() {
    try {
      const fresh = await fetchAdminSupplierByHandle(handle);
      if (!active()) return;
      supplier = fresh;
      const summary = await fetchSupplierLedgerSummary(supplier.id).catch(() => null);
      if (!active()) return;
      ledgerSummary = summary;
      renderShell();
    } catch {
      // Keep existing state if background refresh fails
    }
  }

  async function loadActiveTab() {
    const panel = container.querySelector('#sup-detail-tab-panel');
    if (!panel || !active()) return;

    if (activeTab === 'products') await loadProductsTab(panel);
    else if (activeTab === 'profile') renderProfileTab(panel);
    else if (activeTab === 'access') await loadAccessTab(panel);
    else if (activeTab === 'shortages') await loadShortagesTab(panel);
    else if (activeTab === 'finance') await loadFinanceTab(panel);
  }

  // ── Tab 1: Products & Stock ───────────────────────────────────────────────
  async function loadProductsTab(panel) {
    panel.innerHTML = '<div class="sup-detail-loading">Loading linked products &amp; stock...</div>';
    try {
      const res = await fetchOwnerProducts({ supplier_id: supplier.id, page_size: 100 });
      if (!active()) return;
      productsData = res?.products || [];
      renderProductsTab(panel);
    } catch (err) {
      if (!active()) return;
      panel.innerHTML = `<div class="sup-detail-error" role="alert">${escapeHtml(err.message || 'Failed to load products.')}</div>`;
    }
  }

  function renderProductsTab(panel) {
    cleanupMounts();
    const q = productsSearch.trim().toLowerCase();
    const filtered = productsData.filter((p) => {
      if (productsStatusFilter !== 'all' && p.status !== productsStatusFilter) return false;
      const variants = p.variants || [];
      if (productsLowStockOnly) {
        const hasLow = variants.some((v) => (v.available_to_sell ?? 0) <= 5);
        if (!hasLow) return false;
      }
      if (q) {
        const matchTitle = (p.title || '').toLowerCase().includes(q);
        const matchSlug = (p.slug || '').toLowerCase().includes(q);
        const matchSku = variants.some((v) => (v.sku || '').toLowerCase().includes(q));
        if (!matchTitle && !matchSlug && !matchSku) return false;
      }
      return true;
    });

    const rowsHtml = filtered.length
      ? filtered.map((p) => {
          const isExpanded = expandedProducts.has(p.id);
          const variants = p.variants || [];
          const totalPhysical = variants.reduce((sum, v) => sum + (v.stock_on_hand ?? 0), 0);
          const totalAvail = variants.reduce((sum, v) => sum + (v.available_to_sell ?? 0), 0);
          const thumbUrl = sanitizeMediaUrl(p.image_url || p.media?.[0]?.url);

          const transitionBtns = [];
          if (p.status === 'draft') {
            transitionBtns.push(`<button type="button" class="btn btn-sm btn-primary btn-prod-transition" data-prod-id="${escapeHtml(p.id)}" data-action="publish" data-version="${p.edit_version}" data-tooltip="Publish product" title="Publish">Publish</button>`);
            transitionBtns.push(`<button type="button" class="btn btn-sm btn-secondary btn-prod-transition" data-prod-id="${escapeHtml(p.id)}" data-action="archive" data-version="${p.edit_version}" data-tooltip="Archive product" title="Archive">Archive</button>`);
          } else if (p.status === 'published') {
            transitionBtns.push(`<button type="button" class="btn btn-sm btn-secondary btn-prod-transition" data-prod-id="${escapeHtml(p.id)}" data-action="unpublish" data-version="${p.edit_version}" data-tooltip="Unpublish to draft" title="Unpublish">Unpublish</button>`);
            transitionBtns.push(`<button type="button" class="btn btn-sm btn-secondary btn-prod-transition" data-prod-id="${escapeHtml(p.id)}" data-action="archive" data-version="${p.edit_version}" data-tooltip="Archive product" title="Archive">Archive</button>`);
          } else if (p.status === 'archived') {
            transitionBtns.push(`<button type="button" class="btn btn-sm btn-secondary btn-prod-transition" data-prod-id="${escapeHtml(p.id)}" data-action="restore" data-version="${p.edit_version}" data-tooltip="Restore to draft" title="Restore">Restore</button>`);
          }

          const variantsHtml = isExpanded ? `
            <div class="sup-detail-variants-wrap">
              <table class="sup-detail-variants-table">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Variant</th>
                    <th>Retail</th>
                    <th>Wholesale Cost (PKR)</th>
                    <th>Physical / Res / Avail</th>
                    <th>Stock Stepper</th>
                    <th style="text-align: right;">Holds</th>
                  </tr>
                </thead>
                <tbody>
                  ${variants.length ? variants.map((v) => {
                    const costVal = v.cost_price_minor !== null && v.cost_price_minor !== undefined
                      ? (v.cost_price_minor / 100).toFixed(2)
                      : '';
                    const hasMapping = Boolean(v.supplier_variant_id);
                    const ver = v.inventory_version ?? 0;
                    return `
                      <tr class="sup-variant-row" data-variant-id="${v.id}">
                        <td class="sup-td-mono">${escapeHtml(v.sku)}</td>
                        <td>${escapeHtml([v.size, v.color].filter(Boolean).join(' / ') || 'Default')}</td>
                        <td class="sup-td-mono">${escapeHtml(formatPkr(v.price_minor || 0))}</td>
                        <td>
                          <div class="sup-inline-cost-group">
                            <input type="number" step="0.01" min="0" class="sup-inline-input sup-cost-input" data-variant-id="${v.id}" value="${escapeHtml(costVal)}" placeholder="0.00" aria-label="Wholesale cost PKR for ${escapeHtml(v.sku)}" />
                            <button type="button" class="btn btn-sm btn-secondary btn-save-cost" data-variant-id="${v.id}" data-tooltip="Save wholesale cost" title="Save cost">Save</button>
                          </div>
                        </td>
                        <td class="sup-td-mono">
                          <strong>${v.stock_on_hand ?? 0}</strong> / ${v.held_reservations ?? 0} / <span class="${(v.available_to_sell ?? 0) <= 5 ? 'sup-stock-low' : 'sup-stock-ok'}">${v.available_to_sell ?? 0}</span>
                        </td>
                        <td>
                          ${hasMapping ? `
                            <div class="sup-stock-stepper" data-sv-id="${escapeHtml(v.supplier_variant_id)}" data-version="${ver}">
                              <button type="button" class="sup-step-btn" data-delta="-1" data-tooltip="Decrease stock by 1" title="-1" aria-label="Decrease stock by 1">-</button>
                              <input type="number" step="1" class="sup-step-delta-input" value="0" aria-label="Stock delta for ${escapeHtml(v.sku)}" />
                              <button type="button" class="sup-step-btn" data-delta="1" data-tooltip="Increase stock by 1" title="+1" aria-label="Increase stock by 1">+</button>
                              <button type="button" class="btn btn-sm btn-secondary btn-apply-delta" data-tooltip="Apply custom stock change" title="Apply">Apply</button>
                            </div>
                          ` : '<span class="sup-muted-hint">Save cost first</span>'}
                        </td>
                        <td style="text-align: right;">
                          ${hasMapping ? `<button type="button" class="btn btn-sm btn-secondary btn-toggle-holds" data-sv-id="${escapeHtml(v.supplier_variant_id)}" data-variant-id="${v.id}" data-tooltip="View stock holds">Holds (${v.held_reservations ?? 0})</button>` : '—'}
                        </td>
                      </tr>
                      <tr class="sup-holds-row" id="holds-row-${v.id}" style="display: none;">
                        <td colspan="7"><div class="sup-holds-host" id="holds-host-${v.id}"></div></td>
                      </tr>
                    `;
                  }).join('') : '<tr><td colspan="7" class="sup-td-empty">No variants configured.</td></tr>'}
                </tbody>
              </table>
            </div>
          ` : '';

          return `
            <div class="sup-detail-product-card" data-product-id="${escapeHtml(p.id)}">
              <div class="sup-detail-product-main">
                <div class="sup-detail-product-left">
                  <img src="${escapeHtml(thumbUrl.includes('/api/v1/media/') && !thumbUrl.includes('variant=') ? `${thumbUrl}?variant=thumb` : thumbUrl)}" alt="${escapeHtml(p.title)}" class="sup-detail-product-thumb" loading="lazy" decoding="async" />
                  <div>
                    <div class="sup-detail-product-title-row">
                      <strong>${escapeHtml(p.title)}</strong>
                      <span class="badge sup-status-${escapeHtml(p.status)}">${escapeHtml(p.status)}</span>
                    </div>
                    <div class="sup-detail-product-meta">
                      <code>${escapeHtml(p.slug)}</code>
                      <span>&bull; ${variants.length} variant${variants.length === 1 ? '' : 's'}</span>
                      <span>&bull; ${totalPhysical} physical / ${totalAvail} available</span>
                    </div>
                  </div>
                </div>
                <div class="sup-detail-product-actions">
                  <button type="button" class="btn btn-sm btn-secondary btn-toggle-variants" data-prod-id="${escapeHtml(p.id)}" aria-expanded="${isExpanded}">
                    ${isExpanded ? 'Hide Variants' : `Variants (${variants.length})`}
                  </button>
                  ${transitionBtns.join('')}
                  <button type="button" class="btn btn-sm btn-secondary btn-edit-product" data-prod-id="${escapeHtml(p.id)}" data-tooltip="Open in Product Editor">Edit Product</button>
                </div>
              </div>
              ${variantsHtml}
            </div>
          `;
        }).join('')
      : '<div class="sup-empty-state"><p>No products match your filters for this supplier.</p></div>';

    panel.innerHTML = `
      <div class="sup-detail-toolbar">
        <div class="sup-search-wrapper">
          <svg class="sup-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          <input type="text" id="sup-prod-search" class="sup-search-input" value="${escapeHtml(productsSearch)}" placeholder="Search title, slug, or SKU..." aria-label="Search supplier products" />
        </div>
        <select id="sup-prod-status" class="sup-detail-select" aria-label="Filter by product status">
          <option value="all" ${productsStatusFilter === 'all' ? 'selected' : ''}>All Statuses</option>
          <option value="published" ${productsStatusFilter === 'published' ? 'selected' : ''}>Published</option>
          <option value="draft" ${productsStatusFilter === 'draft' ? 'selected' : ''}>Draft</option>
          <option value="archived" ${productsStatusFilter === 'archived' ? 'selected' : ''}>Archived</option>
        </select>
        <button type="button" id="sup-prod-low-stock" class="sup-filter-pill ${productsLowStockOnly ? 'is-active' : ''}" aria-pressed="${productsLowStockOnly}">
          Low Stock (&le;5)
        </button>
        <button type="button" id="btn-sup-add-product" class="sup-add-btn" data-tooltip="Create a new product pre-linked to ${escapeHtml(supplier.name)}">
          + Add Product
        </button>
      </div>
      <div id="sup-prod-feedback" class="sup-detail-feedback" role="status" aria-live="polite"></div>
      <div class="sup-detail-products-list">${rowsHtml}</div>
    `;

    panel.querySelector('#sup-prod-search')?.addEventListener('input', (e) => {
      productsSearch = e.target.value;
      renderProductsTab(panel);
    });
    panel.querySelector('#sup-prod-status')?.addEventListener('change', (e) => {
      productsStatusFilter = e.target.value;
      renderProductsTab(panel);
    });
    panel.querySelector('#sup-prod-low-stock')?.addEventListener('click', () => {
      productsLowStockOnly = !productsLowStockOnly;
      renderProductsTab(panel);
    });
    panel.querySelector('#btn-sup-add-product')?.addEventListener('click', () => {
      onOpenProductEditor({
        createForVendor: supplier,
        returnLabel: supplier.name,
        onReturn: () => {
          refreshSupplierSummary();
          loadProductsTab(panel);
        },
      });
    });

    panel.querySelectorAll('.btn-toggle-variants').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-prod-id');
        if (expandedProducts.has(pid)) expandedProducts.delete(pid);
        else expandedProducts.add(pid);
        renderProductsTab(panel);
      });
    });

    panel.querySelectorAll('.btn-edit-product').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-prod-id');
        onOpenProductEditor({ productId: pid, returnLabel: supplier.name });
      });
    });

    panel.querySelectorAll('.btn-prod-transition').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pid = btn.getAttribute('data-prod-id');
        const action = btn.getAttribute('data-action');
        const version = Number(btn.getAttribute('data-version'));
        const fb = panel.querySelector('#sup-prod-feedback');
        btn.disabled = true;
        try {
          await transitionOwnerProduct(pid, action, version);
          if (!active()) return;
          showSessionMessage(`Product ${action} completed.`);
          await loadProductsTab(panel);
          refreshSupplierSummary();
        } catch (err) {
          if (!active()) return;
          if (fb) fb.textContent = err.message || `Failed to ${action} product.`;
          btn.disabled = false;
        }
      });
    });

    panel.querySelectorAll('.btn-save-cost').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const variantId = Number(btn.getAttribute('data-variant-id'));
        const input = panel.querySelector(`.sup-cost-input[data-variant-id="${variantId}"]`);
        const costMinor = parseCatalogPkr(input?.value ?? '');
        const fb = panel.querySelector('#sup-prod-feedback');
        if (costMinor === null) {
          if (fb) fb.textContent = 'Enter a valid nonnegative PKR wholesale cost.';
          return;
        }
        btn.disabled = true;
        try {
          await assignSupplierVariant(supplier.id, {
            variant_id: variantId,
            supplier_cost_minor: costMinor,
            active: true,
          });
          if (!active()) return;
          showSessionMessage('Wholesale cost saved.');
          await loadProductsTab(panel);
        } catch (err) {
          if (!active()) return;
          if (fb) fb.textContent = err.message || 'Failed to save wholesale cost.';
          btn.disabled = false;
        }
      });
    });

    const runStockDelta = async (stepperEl, delta) => {
      const svId = stepperEl.getAttribute('data-sv-id');
      const expectedVersion = Number(stepperEl.getAttribute('data-version'));
      const fb = panel.querySelector('#sup-prod-feedback');
      if (!Number.isSafeInteger(delta) || delta === 0) {
        if (fb) fb.textContent = 'Enter a non-zero whole number for stock adjustment.';
        return;
      }
      stepperEl.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
      try {
        await adjustAdminInventory({
          supplier_variant_id: svId,
          expected_version: expectedVersion,
          quantity_delta: delta,
          reason: 'manual_count',
          notes: 'Adjusted from supplier detail page',
        });
        if (!active()) return;
        showSessionMessage('Stock updated.');
        await loadProductsTab(panel);
        refreshSupplierSummary();
      } catch (err) {
        if (!active()) return;
        if (err.status === 409) {
          if (fb) fb.textContent = 'Stock changed concurrently. Reloading latest stock...';
          await loadProductsTab(panel);
        } else {
          if (fb) fb.textContent = err.message || 'Stock adjustment failed.';
          stepperEl.querySelectorAll('button, input').forEach((el) => { el.disabled = false; });
        }
      }
    };

    panel.querySelectorAll('.sup-step-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const stepper = btn.closest('.sup-stock-stepper');
        const delta = Number(btn.getAttribute('data-delta'));
        if (stepper) runStockDelta(stepper, delta);
      });
    });

    panel.querySelectorAll('.btn-apply-delta').forEach((btn) => {
      btn.addEventListener('click', () => {
        const stepper = btn.closest('.sup-stock-stepper');
        const input = stepper?.querySelector('.sup-step-delta-input');
        const delta = Number(input?.value ?? 0);
        if (stepper) runStockDelta(stepper, delta);
      });
    });

    panel.querySelectorAll('.btn-toggle-holds').forEach((btn) => {
      btn.addEventListener('click', () => {
        const variantId = btn.getAttribute('data-variant-id');
        const svId = btn.getAttribute('data-sv-id');
        const row = panel.querySelector(`#holds-row-${variantId}`);
        const host = panel.querySelector(`#holds-host-${variantId}`);
        if (!row || !host) return;
        const open = row.style.display !== 'none';
        if (open) {
          row.style.display = 'none';
          host.innerHTML = '';
        } else {
          row.style.display = 'table-row';
          holdViews.push(mountStockHolds(host, svId, null, active));
        }
      });
    });
  }

  // ── Tab 2: Profile & Business Info ────────────────────────────────────────
  function renderProfileTab(panel) {
    cleanupMounts();
    const isWarnStatus = supplier.status === 'suspended' || supplier.status === 'inactive';

    panel.innerHTML = `
      <form id="sup-profile-form" class="sup-detail-form">
        <div id="sup-status-warning" class="sup-detail-warning" style="display: ${isWarnStatus ? 'flex' : 'none'};" role="alert">
          <strong>Account Status Warning:</strong> This supplier is currently marked as <strong>${escapeHtml(supplier.status)}</strong>. Inactive or suspended suppliers cannot fulfill new orders.
        </div>

        <div class="sup-detail-form-grid">
          <div class="sup-field">
            <label for="sup-f-name">Supplier Name *</label>
            <input id="sup-f-name" name="name" type="text" required value="${escapeHtml(supplier.name || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-slug">Slug (Read-only)</label>
            <input id="sup-f-slug" type="text" readonly value="${escapeHtml(supplier.slug || '')}" class="is-readonly" />
          </div>
          <div class="sup-field">
            <label for="sup-f-status">Status</label>
            <select id="sup-f-status" name="status">
              <option value="active" ${supplier.status === 'active' ? 'selected' : ''}>Active</option>
              <option value="inactive" ${supplier.status === 'inactive' ? 'selected' : ''}>Inactive</option>
              <option value="suspended" ${supplier.status === 'suspended' ? 'selected' : ''}>Suspended</option>
            </select>
          </div>
          <div class="sup-field">
            <label for="sup-f-onboarding">Onboarding Status</label>
            <select id="sup-f-onboarding" name="onboarding_status">
              <option value="pending_profile" ${supplier.onboarding_status === 'pending_profile' ? 'selected' : ''}>Pending Profile</option>
              <option value="active" ${supplier.onboarding_status === 'active' ? 'selected' : ''}>Active</option>
              <option value="suspended" ${supplier.onboarding_status === 'suspended' ? 'selected' : ''}>Suspended</option>
            </select>
          </div>
          <div class="sup-field">
            <label for="sup-f-lead">Lead Time (Days, 0-60)</label>
            <input id="sup-f-lead" name="lead_time_days" type="number" min="0" max="60" value="${supplier.lead_time_days ?? 2}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-contact">Contact Person</label>
            <input id="sup-f-contact" name="contact_person" type="text" value="${escapeHtml(supplier.contact_person || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-wa">WhatsApp Number</label>
            <input id="sup-f-wa" name="whatsapp_number" type="text" value="${escapeHtml(supplier.whatsapp_number || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-email">Email</label>
            <input id="sup-f-email" name="email" type="email" value="${escapeHtml(supplier.email || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-city">City</label>
            <input id="sup-f-city" name="city" type="text" value="${escapeHtml(supplier.city || '')}" />
          </div>
          <div class="sup-field sup-field-wide">
            <label for="sup-f-addr">Warehouse Address</label>
            <input id="sup-f-addr" name="warehouse_address" type="text" value="${escapeHtml(supplier.warehouse_address || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-btype">Business Type</label>
            <input id="sup-f-btype" name="business_type" type="text" value="${escapeHtml(supplier.business_type || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-cnic">CNIC</label>
            <input id="sup-f-cnic" name="cnic" type="text" value="${escapeHtml(supplier.cnic || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-ntn">NTN</label>
            <input id="sup-f-ntn" name="ntn" type="text" value="${escapeHtml(supplier.ntn || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-bank">Bank Name</label>
            <input id="sup-f-bank" name="bank_name" type="text" value="${escapeHtml(supplier.bank_name || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-btitle">Bank Account Title</label>
            <input id="sup-f-btitle" name="bank_account_title" type="text" value="${escapeHtml(supplier.bank_account_title || '')}" />
          </div>
          <div class="sup-field">
            <label for="sup-f-iban">Bank IBAN</label>
            <input id="sup-f-iban" name="bank_iban" type="text" value="${escapeHtml(supplier.bank_iban || '')}" />
          </div>
          <div class="sup-field sup-field-full">
            <label for="sup-f-notes">Internal Notes</label>
            <textarea id="sup-f-notes" name="notes" rows="3">${escapeHtml(supplier.notes || '')}</textarea>
          </div>
        </div>

        <div class="sup-detail-form-actions">
          <button type="submit" id="btn-save-profile" class="btn btn-primary">Save Profile</button>
          <button type="button" id="btn-reset-profile" class="btn btn-secondary">Discard Changes</button>
          <span id="sup-profile-feedback" class="sup-detail-feedback" role="status" aria-live="polite"></span>
        </div>
      </form>
    `;

    const form = panel.querySelector('#sup-profile-form');
    const warnEl = panel.querySelector('#sup-status-warning');
    const statusSelect = panel.querySelector('#sup-f-status');

    form?.addEventListener('input', () => {
      profileDirty = true;
      setDirty(true);
    });
    form?.addEventListener('change', () => {
      profileDirty = true;
      setDirty(true);
      if (warnEl && statusSelect) {
        const val = statusSelect.value;
        warnEl.style.display = (val === 'suspended' || val === 'inactive') ? 'flex' : 'none';
      }
    });

    panel.querySelector('#btn-reset-profile')?.addEventListener('click', () => {
      profileDirty = false;
      setDirty(false);
      renderProfileTab(panel);
    });

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const saveBtn = panel.querySelector('#btn-save-profile');
      const fb = panel.querySelector('#sup-profile-feedback');
      const fd = new FormData(form);
      const leadRaw = Number(fd.get('lead_time_days'));
      const payload = {
        name: String(fd.get('name') || '').trim(),
        status: String(fd.get('status') || 'active'),
        onboarding_status: String(fd.get('onboarding_status') || 'pending_profile'),
        lead_time_days: Number.isFinite(leadRaw) ? Math.max(0, Math.min(60, Math.trunc(leadRaw))) : 2,
        contact_person: String(fd.get('contact_person') || '').trim(),
        whatsapp_number: String(fd.get('whatsapp_number') || '').trim(),
        email: String(fd.get('email') || '').trim(),
        city: String(fd.get('city') || '').trim(),
        warehouse_address: String(fd.get('warehouse_address') || '').trim(),
        business_type: String(fd.get('business_type') || '').trim(),
        cnic: String(fd.get('cnic') || '').trim(),
        ntn: String(fd.get('ntn') || '').trim(),
        bank_name: String(fd.get('bank_name') || '').trim(),
        bank_account_title: String(fd.get('bank_account_title') || '').trim(),
        bank_iban: String(fd.get('bank_iban') || '').trim(),
        notes: String(fd.get('notes') || '').trim(),
      };

      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
      if (fb) fb.textContent = '';

      try {
        const updated = await updateAdminSupplier(supplier.id, payload);
        if (!active()) return;
        supplier = { ...supplier, ...updated };
        profileDirty = false;
        setDirty(false);
        showSessionMessage('Supplier profile updated.');
        renderShell();
      } catch (err) {
        if (!active()) return;
        if (fb) fb.textContent = err.message || 'Failed to update supplier profile.';
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Profile'; }
      }
    });
  }

  // ── Tab 3: Portal Access ──────────────────────────────────────────────────
  async function loadAccessTab(panel) {
    panel.innerHTML = '<div class="sup-detail-loading">Loading vendor portal logins...</div>';
    try {
      const users = await fetchSupplierVendorUsers(supplier.id);
      if (!active()) return;
      usersData = users || [];
      renderAccessTab(panel);
    } catch (err) {
      if (!active()) return;
      panel.innerHTML = `<div class="sup-detail-error" role="alert">${escapeHtml(err.message || 'Failed to load portal logins.')}</div>`;
    }
  }

  function renderAccessTab(panel) {
    cleanupMounts();
    const portalUrl = vendorPortalUrl();

    const ephemeralHtml = ephemeralCredential ? `
      <div class="sup-credential-reveal" role="status">
        <div class="sup-credential-reveal-header">
          <strong>One-Time Credential Reveal (Not Saved)</strong>
          <button type="button" class="btn btn-sm btn-secondary" id="btn-dismiss-cred">Dismiss</button>
        </div>
        <p class="sup-credential-reveal-note">Copy and share these credentials securely now. Once dismissed or navigated away, the plaintext password cannot be recovered.</p>
        <div class="sup-credential-reveal-grid">
          <div><span>Portal URL:</span> <code>${escapeHtml(portalUrl)}</code></div>
          <div><span>Username:</span> <code>${escapeHtml(ephemeralCredential.username)}</code></div>
          <div><span>Password:</span> <code>${escapeHtml(ephemeralCredential.password)}</code></div>
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="btn-copy-all-cred">Copy All Credentials</button>
      </div>
    ` : '';

    const userRowsHtml = usersData.length
      ? usersData.map((u) => {
          const isResetting = activeResetUserId === u.id;
          return `
            <tr>
              <td><code>${escapeHtml(u.username)}</code></td>
              <td class="sup-td-mono sup-muted-hint">&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226; &middot; Set (hashed)</td>
              <td>
                <span class="badge ${u.is_active ? 'sup-badge-active' : 'sup-badge-inactive'}">
                  ${u.is_active ? 'Active' : 'Disabled'}
                </span>
              </td>
              <td class="sup-td-mono">${u.active_sessions_count ?? 0}</td>
              <td>${escapeHtml(u.last_login_at ? formatDateTime(u.last_login_at) : 'Never')}</td>
              <td>${escapeHtml(formatDate(u.created_at))}</td>
              <td style="text-align: right;">
                <div class="sup-access-actions">
                  <button type="button" class="btn btn-sm btn-secondary btn-open-reset-pwd" data-user-id="${escapeHtml(u.id)}">Reset Password</button>
                  <button type="button" class="btn btn-sm btn-secondary btn-toggle-user" data-user-id="${escapeHtml(u.id)}" data-active="${Boolean(u.is_active)}">${u.is_active ? 'Disable' : 'Enable'}</button>
                  <button type="button" class="btn btn-sm btn-secondary btn-revoke-sessions" data-user-id="${escapeHtml(u.id)}">Revoke Sessions</button>
                </div>
              </td>
            </tr>
            ${isResetting ? `
              <tr class="sup-inline-reset-row">
                <td colspan="7">
                  <form class="sup-inline-reset-form" data-user-id="${escapeHtml(u.id)}" data-username="${escapeHtml(u.username)}">
                    <label>New Password (12+ chars):</label>
                    <input type="password" class="sup-reset-pwd-input" minlength="12" required placeholder="At least 12 characters" />
                    <button type="button" class="btn btn-sm btn-secondary btn-toggle-reset-vis">Show</button>
                    <button type="button" class="btn btn-sm btn-secondary btn-gen-reset-pwd">Generate Strong</button>
                    <button type="submit" class="btn btn-sm btn-primary">Save Password</button>
                    <button type="button" class="btn btn-sm btn-secondary btn-cancel-reset">Cancel</button>
                  </form>
                </td>
              </tr>
            ` : ''}
          `;
        }).join('')
      : '<tr><td colspan="7" class="sup-td-empty">No portal logins provisioned yet.</td></tr>';

    panel.innerHTML = `
      <div class="sup-access-banner">
        <div>
          <strong>Vendor Portal URL:</strong>
          <code>${escapeHtml(portalUrl)}</code>
        </div>
        <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-portal-banner">Copy Link</button>
      </div>

      <div class="sup-access-notice">
        Passwords are protected with a one-way cryptographic hash. Existing passwords cannot be revealed; use <strong>Reset Password</strong> to issue a new credential.
      </div>

      ${ephemeralHtml}

      <div id="sup-access-feedback" class="sup-detail-feedback" role="status" aria-live="polite"></div>

      <div class="sup-access-grid">
        <div class="sup-ledger-table-wrap">
          <div class="sup-ledger-table-title">Provisioned Stock Logins</div>
          <div class="sup-detail-table-scroll">
            <table class="sup-ledger-table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Password</th>
                  <th>Status</th>
                  <th>Active Sessions</th>
                  <th>Last Login</th>
                  <th>Created</th>
                  <th style="text-align: right;">Actions</th>
                </tr>
              </thead>
              <tbody>${userRowsHtml}</tbody>
            </table>
          </div>
        </div>

        <div class="sup-detail-card">
          <h3 class="sup-detail-card-title">+ Provision New Login</h3>
          <form id="sup-provision-login-form" class="sup-detail-stack-form">
            <div class="sup-field">
              <label for="sup-prov-username">Username *</label>
              <input id="sup-prov-username" type="text" required placeholder="${escapeHtml(supplier.slug)}_stock_1" />
            </div>
            <div class="sup-field">
              <label for="sup-prov-password">Password (12+ chars) *</label>
              <div class="sup-pwd-input-group">
                <input id="sup-prov-password" type="password" minlength="12" required placeholder="At least 12 characters" />
                <button type="button" class="btn btn-sm btn-secondary" id="btn-prov-toggle-vis">Show</button>
                <button type="button" class="btn btn-sm btn-secondary" id="btn-prov-gen">Generate Strong</button>
              </div>
            </div>
            <button type="submit" id="btn-prov-submit" class="btn btn-primary">Create Stock Login</button>
          </form>
        </div>
      </div>
    `;

    const fb = panel.querySelector('#sup-access-feedback');

    panel.querySelector('#btn-copy-portal-banner')?.addEventListener('click', async () => {
      await copyText(portalUrl);
      showSessionMessage(`Copied ${portalUrl}`);
    });

    panel.querySelector('#btn-dismiss-cred')?.addEventListener('click', () => {
      ephemeralCredential = null;
      renderAccessTab(panel);
    });

    panel.querySelector('#btn-copy-all-cred')?.addEventListener('click', async () => {
      if (!ephemeralCredential) return;
      const text = `Portal: ${portalUrl}\nUsername: ${ephemeralCredential.username}\nPassword: ${ephemeralCredential.password}`;
      await copyText(text);
      showSessionMessage('Copied credentials to clipboard.');
    });

    panel.querySelectorAll('.btn-open-reset-pwd').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeResetUserId = btn.getAttribute('data-user-id');
        renderAccessTab(panel);
      });
    });

    panel.querySelector('.btn-cancel-reset')?.addEventListener('click', () => {
      activeResetUserId = null;
      renderAccessTab(panel);
    });

    panel.querySelector('.btn-toggle-reset-vis')?.addEventListener('click', (e) => {
      const inp = panel.querySelector('.sup-reset-pwd-input');
      if (!inp) return;
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      e.target.textContent = show ? 'Hide' : 'Show';
    });

    panel.querySelector('.btn-gen-reset-pwd')?.addEventListener('click', () => {
      const inp = panel.querySelector('.sup-reset-pwd-input');
      const visBtn = panel.querySelector('.btn-toggle-reset-vis');
      if (inp) {
        inp.value = generateStrongPassword(16);
        inp.type = 'text';
      }
      if (visBtn) visBtn.textContent = 'Hide';
    });

    panel.querySelector('.sup-inline-reset-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const userId = form.getAttribute('data-user-id');
      const username = form.getAttribute('data-username');
      const password = form.querySelector('.sup-reset-pwd-input')?.value || '';
      if (password.length < 12) {
        if (fb) fb.textContent = 'Password must be at least 12 characters.';
        return;
      }
      try {
        await resetVendorPassword(userId, { password });
        if (!active()) return;
        ephemeralCredential = { username, password };
        activeResetUserId = null;
        showSessionMessage(`Password reset for ${username}.`);
        await loadAccessTab(panel);
      } catch (err) {
        if (!active()) return;
        if (fb) fb.textContent = err.message || 'Failed to reset password.';
      }
    });

    panel.querySelectorAll('.btn-toggle-user').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const userId = btn.getAttribute('data-user-id');
        const isActive = btn.getAttribute('data-active') === 'true';
        btn.disabled = true;
        try {
          await toggleVendorUserStatus(userId, !isActive);
          if (!active()) return;
          showSessionMessage(`Login ${isActive ? 'disabled' : 'enabled'}.`);
          await loadAccessTab(panel);
          refreshSupplierSummary();
        } catch (err) {
          if (!active()) return;
          if (fb) fb.textContent = err.message || 'Failed to update login status.';
          btn.disabled = false;
        }
      });
    });

    panel.querySelectorAll('.btn-revoke-sessions').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const userId = btn.getAttribute('data-user-id');
        btn.disabled = true;
        try {
          await revokeVendorUserSessions(userId);
          if (!active()) return;
          showSessionMessage('Active sessions revoked.');
          await loadAccessTab(panel);
        } catch (err) {
          if (!active()) return;
          if (fb) fb.textContent = err.message || 'Failed to revoke sessions.';
          btn.disabled = false;
        }
      });
    });

    panel.querySelector('#btn-prov-toggle-vis')?.addEventListener('click', (e) => {
      const inp = panel.querySelector('#sup-prov-password');
      if (!inp) return;
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      e.target.textContent = show ? 'Hide' : 'Show';
    });

    panel.querySelector('#btn-prov-gen')?.addEventListener('click', () => {
      const inp = panel.querySelector('#sup-prov-password');
      const visBtn = panel.querySelector('#btn-prov-toggle-vis');
      if (inp) {
        inp.value = generateStrongPassword(16);
        inp.type = 'text';
      }
      if (visBtn) visBtn.textContent = 'Hide';
    });

    panel.querySelector('#sup-provision-login-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = panel.querySelector('#sup-prov-username')?.value.trim() || '';
      const password = panel.querySelector('#sup-prov-password')?.value || '';
      const submitBtn = panel.querySelector('#btn-prov-submit');
      if (password.length < 12) {
        if (fb) fb.textContent = 'Password must be at least 12 characters.';
        return;
      }
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating...'; }
      try {
        await provisionVendorUser(supplier.id, { username, password });
        if (!active()) return;
        ephemeralCredential = { username, password };
        showSessionMessage(`Provisioned login ${username}.`);
        await loadAccessTab(panel);
        refreshSupplierSummary();
      } catch (err) {
        if (!active()) return;
        if (fb) fb.textContent = err.message || 'Failed to provision login.';
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create Stock Login'; }
      }
    });
  }

  // ── Tab 4: Shortages ──────────────────────────────────────────────────────
  async function loadShortagesTab(panel) {
    panel.innerHTML = '<div class="sup-detail-loading">Loading reported shortages...</div>';
    try {
      const res = await fetchShortages(supplier.id);
      if (!active()) return;
      shortagesData = res || [];
      renderShortagesTab(panel);
    } catch (err) {
      if (!active()) return;
      panel.innerHTML = `<div class="sup-detail-error" role="alert">${escapeHtml(err.message || 'Failed to load shortages.')}</div>`;
    }
  }

  function renderShortagesTab(panel) {
    cleanupMounts();
    const rowsHtml = shortagesData.length
      ? shortagesData.map((s) => `
          <tr>
            <td>${escapeHtml(formatDateTime(s.reported_at))}</td>
            <td class="sup-td-mono">Variant #${escapeHtml(s.variant_id)}</td>
            <td class="sup-td-mono sup-stock-low">${escapeHtml(s.reported_count)}</td>
            <td class="sup-td-mono">${escapeHtml(s.held_reservations)}</td>
            <td>
              <span class="badge ${s.status === 'open' ? 'sup-badge-suspended' : 'sup-badge-active'}">${escapeHtml(s.status)}</span>
            </td>
            <td>
              <div>${escapeHtml(s.notes || '—')}</div>
              ${s.resolution_note ? `<div class="sup-resolution-note">Resolution: ${escapeHtml(s.resolution_note)}</div>` : ''}
            </td>
            <td style="text-align: right;">
              ${s.status === 'open' ? `
                <form class="sup-inline-resolve-form" data-shortage-id="${escapeHtml(s.id)}">
                  <select class="sup-resolve-action" aria-label="Resolution action">
                    <option value="resolved">Resolved</option>
                    <option value="cancelled">Dismiss / Cancelled</option>
                  </select>
                  <input type="text" class="sup-resolve-note" minlength="3" required placeholder="Resolution note (3+ chars)" aria-label="Resolution note" />
                  <button type="submit" class="btn btn-sm btn-primary">Resolve</button>
                </form>
              ` : '<span class="sup-muted-hint">Closed</span>'}
            </td>
          </tr>
        `).join('')
      : '<tr><td colspan="7" class="sup-td-empty">No stock shortages reported for this supplier.</td></tr>';

    panel.innerHTML = `
      <div id="sup-shortages-feedback" class="sup-detail-feedback" role="status" aria-live="polite"></div>
      <div class="sup-ledger-table-wrap">
        <div class="sup-ledger-table-title">Reported Stock Shortages</div>
        <div class="sup-detail-table-scroll">
          <table class="sup-ledger-table">
            <thead>
              <tr>
                <th>Reported At</th>
                <th>Variant</th>
                <th>Reported Count</th>
                <th>Held Reservations</th>
                <th>Status</th>
                <th>Notes</th>
                <th style="text-align: right;">Resolution</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    const fb = panel.querySelector('#sup-shortages-feedback');
    panel.querySelectorAll('.sup-inline-resolve-form').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const sId = form.getAttribute('data-shortage-id');
        const action = form.querySelector('.sup-resolve-action')?.value || 'resolved';
        const note = form.querySelector('.sup-resolve-note')?.value.trim() || '';
        if (note.length < 3) {
          if (fb) fb.textContent = 'Resolution note must be at least 3 characters.';
          return;
        }
        const btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
          await resolveShortage(sId, { resolution_action: action, resolution_note: note });
          if (!active()) return;
          showSessionMessage('Shortage resolved.');
          await loadShortagesTab(panel);
          refreshSupplierSummary();
        } catch (err) {
          if (!active()) return;
          if (fb) fb.textContent = err.message || 'Failed to resolve shortage.';
          if (btn) btn.disabled = false;
        }
      });
    });
  }

  // ── Tab 5: Finance & Ledger ───────────────────────────────────────────────
  async function loadFinanceTab(panel) {
    panel.innerHTML = '<div class="sup-detail-loading">Loading supplier financial summary...</div>';
    try {
      const [summary, agreement, ledger] = await Promise.all([
        fetchSupplierLedgerSummary(supplier.id).catch(() => null),
        fetchSupplierAgreement(supplier.id).catch(() => null),
        fetchSupplierLedger(supplier.id, 1, 10).catch(() => ({ entries: [] })),
      ]);
      if (!active()) return;
      ledgerSummary = summary;
      agreementData = agreement;
      ledgerEntriesData = ledger?.entries || [];
      renderFinanceTab(panel);
    } catch (err) {
      if (!active()) return;
      panel.innerHTML = `<div class="sup-detail-error" role="alert">${escapeHtml(err.message || 'Failed to load finance data.')}</div>`;
    }
  }

  function renderFinanceTab(panel) {
    cleanupMounts();
    const sum = ledgerSummary || {};
    const entriesHtml = ledgerEntriesData.length
      ? ledgerEntriesData.map((e) => `
          <tr>
            <td class="sup-td-date">${escapeHtml(e.entry_date || formatDate(e.created_at))}</td>
            <td><span class="sup-entry-type-tag">${escapeHtml(e.entry_type || 'ENTRY')}</span></td>
            <td>${escapeHtml(e.description || '—')}</td>
            <td class="sup-td-num ${e.debit_minor > 0 ? 'sup-debit-val' : ''}">${e.debit_minor > 0 ? escapeHtml(formatPkr(e.debit_minor)) : '—'}</td>
            <td class="sup-td-num ${e.credit_minor > 0 ? 'sup-credit-val' : ''}">${e.credit_minor > 0 ? escapeHtml(formatPkr(e.credit_minor)) : '—'}</td>
            <td class="sup-td-num sup-bal-val">${escapeHtml(formatPkr(e.running_balance_minor || 0))}</td>
          </tr>
        `).join('')
      : '<tr><td colspan="6" class="sup-td-empty">No recent ledger entries.</td></tr>';

    panel.innerHTML = `
      <div class="sup-finance-actions-bar">
        <button type="button" class="btn btn-primary" id="btn-open-finance-modal">Manage Agreement &amp; Record Payments</button>
        <button type="button" class="btn btn-secondary" id="btn-open-full-ledger-tab">Open Full Ledger</button>
      </div>

      <div class="sup-ledger-kpis">
        <div class="sup-kpi-card sup-kpi-highlight">
          <div class="sup-kpi-label">Outstanding Payable</div>
          <div class="sup-kpi-value sup-kpi-payable">${escapeHtml(formatPkr(sum.outstanding_payable_minor || 0))}</div>
        </div>
        <div class="sup-kpi-card">
          <div class="sup-kpi-label">Total Goods / Charges</div>
          <div class="sup-kpi-value">${escapeHtml(formatPkr(sum.total_charges_minor ?? sum.total_goods_supplied_minor ?? 0))}</div>
        </div>
        <div class="sup-kpi-card">
          <div class="sup-kpi-label">Total Paid Out</div>
          <div class="sup-kpi-value sup-kpi-positive">${escapeHtml(formatPkr(sum.total_payments_minor || 0))}</div>
        </div>
        <div class="sup-kpi-card">
          <div class="sup-kpi-label">Credits &amp; Returns</div>
          <div class="sup-kpi-value">${escapeHtml(formatPkr(sum.total_credits_minor ?? sum.total_returns_minor ?? 0))}</div>
        </div>
      </div>

      <div class="sup-detail-card">
        <h3 class="sup-detail-card-title">Settlement Agreement</h3>
        <div class="sup-agreement-grid">
          <div><span>Payable Trigger:</span> <strong>${escapeHtml(agreementData?.payable_trigger || 'Not configured')}</strong></div>
          <div><span>Payment Terms:</span> <strong>${agreementData?.payment_terms_days !== undefined ? `${agreementData.payment_terms_days} days` : '—'}</strong></div>
          <div class="sup-agreement-notes"><span>Notes:</span> ${escapeHtml(agreementData?.notes || '—')}</div>
        </div>
      </div>

      <div class="sup-ledger-table-wrap">
        <div class="sup-ledger-table-title">Recent Ledger Entries</div>
        <div class="sup-detail-table-scroll">
          <table class="sup-ledger-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Description</th>
                <th style="text-align: right;">Debit</th>
                <th style="text-align: right;">Credit</th>
                <th style="text-align: right;">Balance</th>
              </tr>
            </thead>
            <tbody>${entriesHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    panel.querySelector('#btn-open-finance-modal')?.addEventListener('click', () => {
      if (typeof document === 'undefined') return;
      financeModal = createSupplierFinanceView(supplier, {
        onClose: () => {
          financeModal = null;
          if (active()) {
            refreshSupplierSummary();
            loadFinanceTab(panel);
          }
        },
      });
      document.body.appendChild(financeModal);
    });

    panel.querySelector('#btn-open-full-ledger-tab')?.addEventListener('click', () => {
      onOpenLedger(supplier.portal_username || supplier.slug || handle);
    });
  }

  async function loadInitial() {
    renderLoading();
    try {
      const data = await fetchAdminSupplierByHandle(handle);
      if (!active()) return;
      supplier = data;
      ledgerSummary = await fetchSupplierLedgerSummary(supplier.id).catch(() => null);
      if (!active()) return;
      renderShell();
    } catch (err) {
      if (!active()) return;
      renderLoadError(err.message);
    }
  }

  loadInitial();

  const supplierStockStream = openStockStream('/api/v1/admin/stock-stream', (evt) => {
    if (!active() || !Array.isArray(evt?.variants)) return;
    let anyProductPatched = false;
    for (const u of evt.variants) {
      if (!u || u.variant_id == null) continue;
      for (const p of productsData) {
        const v = (p.variants || []).find(item => String(item.id) === String(u.variant_id));
        if (!v) continue;
        anyProductPatched = true;
        if (typeof u.physical === 'number') v.stock_on_hand = u.physical;
        if (typeof u.held === 'number') v.held_reservations = u.held;
        if (typeof u.available === 'number') v.available_to_sell = u.available;
        if (typeof u.version === 'number') v.inventory_version = u.version;

        const row = container.querySelector(`.sup-variant-row[data-variant-id="${v.id}"]`);
        if (row) {
          const cells = row.querySelectorAll('td');
          if (cells[4]) {
            const avail = v.available_to_sell ?? 0;
            cells[4].innerHTML = `<strong>${v.stock_on_hand ?? 0}</strong> / ${v.held_reservations ?? 0} / <span class="${avail <= 5 ? 'sup-stock-low' : 'sup-stock-ok'}">${avail}</span>`;
          }
          const stepper = row.querySelector('.sup-stock-stepper');
          if (stepper && v.inventory_version != null) {
            stepper.dataset.version = String(v.inventory_version);
          }
          const holdsBtn = row.querySelector('.btn-toggle-holds');
          if (holdsBtn) {
            holdsBtn.textContent = `Holds (${v.held_reservations ?? 0})`;
          }
        }

        const card = container.querySelector(`.sup-detail-product-card[data-product-id="${p.id}"]`);
        if (card) {
          const totalPhysical = (p.variants || []).reduce((sum, x) => sum + (x.stock_on_hand ?? 0), 0);
          const totalAvail = (p.variants || []).reduce((sum, x) => sum + (x.available_to_sell ?? 0), 0);
          const metaSpans = card.querySelectorAll('.sup-detail-product-meta span');
          const stockSpan = metaSpans[metaSpans.length - 1];
          if (stockSpan) {
            stockSpan.innerHTML = `&bull; ${totalPhysical} physical / ${totalAvail} available`;
          }
        }
      }
    }
    if (anyProductPatched && supplier && productsData.length > 0) {
      const totalAllPhysical = productsData.reduce(
        (acc, p) => acc + (p.variants || []).reduce((s, x) => s + (x.stock_on_hand ?? 0), 0),
        0
      );
      supplier.total_stock_count = totalAllPhysical;
      const kpiVals = container.querySelectorAll('.sup-kpi-card .sup-kpi-value');
      if (kpiVals[1]) kpiVals[1].textContent = String(totalAllPhysical);
    }
  });

  return {
    destroy() {
      destroyed = true;
      setDirty(false);
      supplierStockStream?.close();
      cleanupMounts();
    },
  };
}
