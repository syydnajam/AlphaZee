import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { formatPkr, parseCatalogPkr } from '../../utils/money.js';
import { openStockStream } from '../../utils/stockStream.js';
import { fmtDateTimeText, fmtPhoneText, fmtLabelText, fmtCount } from '../../utils/adminFormat.js';
import { adminPath, storefrontHomeUrl } from '../../utils/adminRouting.js';
import {
  fetchAdminInventoryDetail,
  adjustAdminInventory,
  assignSupplierVariant,
  resolveShortage,
  reviewStockOwnership,
} from '../../utils/api.js';
import {
  azPageHeader,
  azKpiStrip,
  azSectionCard,
  azStatusBadge,
  azKeyValueList,
  azEntityCell,
} from './AdminKit.js';
import {
  ADMIN_BATCH_SIZE,
  dedupeAppendById,
  renderLoadMoreBar,
  scrollToElementTop,
} from '../../utils/adminLoadMore.js';

function formatWhatsAppUrl(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return '#';
  const intl = digits.startsWith('0') ? `92${digits.slice(1)}` : digits;
  return `https://wa.me/${intl}`;
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

function stockTone(avail) {
  if (avail <= 0) return 'bad';
  if (avail < 3) return 'warn';
  return 'good';
}

function deltaBadgeHtml(delta) {
  const num = Number(delta) || 0;
  const cls = num > 0 ? 'is-pos' : num < 0 ? 'is-neg' : 'is-zero';
  const prefix = num > 0 ? '+' : '';
  return `<span class="invd-delta ${cls}">${prefix}${num}</span>`;
}

function reasonLabel(reason) {
  const map = {
    manual_count: 'Manual count',
    supplier_receipt: 'Supplier receipt',
    reservation_fulfilled: 'Order fulfilled',
    reservation_cancelled: 'Hold released',
    rto_return: 'RTO restock',
    dispatch: 'Dispatched',
    customer_return: 'Customer return',
    adjustment_correction: 'Correction',
  };
  return map[reason] || fmtLabelText(null, reason);
}

export function mountInventoryDetailPage(
  container,
  supplierVariantId,
  {
    isCurrent = () => true,
    onBack,
    onSelectVariant,
    onOpenOrder,
    onSelectCustomer,
    onSelectSupplier,
    onSelectSupplierLedger,
    onOpenCatalog,
    showAlert = () => {},
  } = {},
) {
  let alive = true;
  let data = null;
  let loading = true;
  let loadError = null;
  let eventsPage = 1;
  let eventsReason = 'all';
  let eventsLoadingMore = false;
  let adjustMode = 'set'; // 'set' | 'delta'
  let activeImageIdx = 0;
  let lightboxUrl = null;
  let busy = false;

  const current = () => alive && isCurrent();

  async function load({ keepImage = false, appendEvents = false } = {}) {
    if (appendEvents) {
      eventsLoadingMore = true;
      updateEventsFooter();
    } else {
      eventsPage = 1;
      loading = !data;
      loadError = null;
      if (!keepImage) activeImageIdx = 0;
      render();
    }
    try {
      const targetPage = appendEvents ? eventsPage + 1 : 1;
      const result = await fetchAdminInventoryDetail(supplierVariantId, {
        eventsPage: targetPage,
        eventsPageSize: ADMIN_BATCH_SIZE,
        eventsReason,
      });
      if (!current()) return;
      if (appendEvents && data) {
        eventsPage = targetPage;
        const { merged, added } = dedupeAppendById(
          data.stock_events || [],
          result.stock_events || [],
          (ev) => ev.id || `${ev.occurred_at}-${ev.new_on_hand}-${ev.delta}`,
        );
        data.stock_events = merged;
        data.events_total = result.events_total ?? data.events_total;
        eventsLoadingMore = false;
        if (added.length) {
          container.querySelector('#invd-events-tbody')?.insertAdjacentHTML('beforeend', added.map(renderEventRowHtml).join(''));
          container.querySelector('#invd-events-mobile')?.insertAdjacentHTML('beforeend', added.map(renderEventCardHtml).join(''));
        }
        updateEventsFooter();
      } else {
        data = result;
        loading = false;
        eventsLoadingMore = false;
        render();
      }
    } catch (err) {
      if (!current()) return;
      loading = false;
      eventsLoadingMore = false;
      if (appendEvents) {
        showAlert(err.message || 'Failed to load more events.');
        updateEventsFooter();
      } else {
        loadError = err;
        render();
      }
    }
  }

  function renderEventRowHtml(ev) {
    return `
      <tr class="az-virtual-row">
        <td class="invd-sub-meta">${escapeHtml(fmtDateTimeText(ev.occurred_at))}</td>
        <td class="az-num">${deltaBadgeHtml(ev.delta)}</td>
        <td class="az-num az-mono">${ev.previous_on_hand} → <strong>${ev.new_on_hand}</strong></td>
        <td><span class="invd-reason-pill">${escapeHtml(reasonLabel(ev.reason))}</span></td>
        <td>${escapeHtml(ev.actor_name || 'System')}</td>
        <td class="invd-sub-meta">${escapeHtml(ev.notes || ev.source_ref || '—')}</td>
      </tr>
    `;
  }

  function renderEventCardHtml(ev) {
    return `
      <div class="invd-mobile-card az-virtual-card">
        <div class="invd-mobile-card-top">
          <span class="invd-reason-pill">${escapeHtml(reasonLabel(ev.reason))}</span>
          ${deltaBadgeHtml(ev.delta)}
        </div>
        <div class="invd-mobile-card-row">
          <span class="az-mono">${ev.previous_on_hand} → <strong>${ev.new_on_hand}</strong></span>
          <span class="invd-sub-meta">${escapeHtml(ev.actor_name || 'System')}</span>
        </div>
        ${ev.notes || ev.source_ref ? `<div class="invd-sub-meta">${escapeHtml(ev.notes || ev.source_ref)}</div>` : ''}
        <div class="invd-sub-meta">${escapeHtml(fmtDateTimeText(ev.occurred_at))}</div>
      </div>
    `;
  }

  function updateEventsFooter() {
    const footer = container.querySelector('#invd-events-footer');
    if (!footer || !data) return;
    footer.innerHTML = renderLoadMoreBar({
      shown: (data.stock_events || []).length,
      total: data.events_total || 0,
      batchSize: ADMIN_BATCH_SIZE,
      loading: eventsLoadingMore,
      noun: 'events',
      buttonId: 'invd-events-load-more',
      resetId: 'invd-events-collapse',
      topId: 'invd-events-top',
    });
    footer.querySelector('#invd-events-load-more')?.addEventListener('click', () => {
      if (!eventsLoadingMore && (data.stock_events || []).length < (data.events_total || 0)) {
        load({ keepImage: true, appendEvents: true });
      }
    });
    footer.querySelector('#invd-events-collapse')?.addEventListener('click', () => {
      load({ keepImage: true, appendEvents: false });
      scrollToElementTop(container.querySelector('#invd-events-tbody') || container);
    });
    footer.querySelector('#invd-events-top')?.addEventListener('click', () => scrollToElementTop(container));
  }

  function renderHoldsTable(rows, emptyText, { showStage = true } = {}) {
    if (!rows.length) {
      return `<p class="az-empty-inline">${escapeHtml(emptyText)}</p>`;
    }
    const desktopRows = rows.map(h => {
      const custLink = h.customer_id
        ? `<button type="button" class="invd-entity-link" data-open-customer="${escapeHtml(h.customer_id)}">${escapeHtml(h.customer_name || 'Customer')}</button>`
        : `<span>${escapeHtml(h.customer_name || 'Guest / Unlinked')}</span>`;
      const phoneHtml = h.customer_phone
        ? `<div class="invd-sub-meta">
            <span class="az-mono">${escapeHtml(fmtPhoneText(h.customer_phone))}</span>
            <a class="invd-wa-link" href="${escapeHtml(formatWhatsAppUrl(h.customer_phone))}" target="_blank" rel="noopener noreferrer" title="WhatsApp customer">WA</a>
          </div>`
        : '';
      const orderLink = h.order_id
        ? `<button type="button" class="invd-entity-link az-mono" data-open-order="${escapeHtml(h.order_id)}">#${escapeHtml(h.order_number || h.order_id)}</button>`
        : '<span class="az-muted">Legacy hold (no order link)</span>';
      const payMeta = h.payment_method
        ? `<div class="invd-sub-meta">${escapeHtml(fmtLabelText('payment_method', h.payment_method))} · ${escapeHtml(fmtLabelText('payment', h.payment_status))}</div>`
        : '';
      return `
        <tr>
          <td>
            <div class="invd-cell-primary">${custLink}</div>
            ${phoneHtml}
            ${h.customer_city ? `<div class="invd-sub-meta">${escapeHtml(h.customer_city)}</div>` : ''}
          </td>
          <td>
            <div class="invd-cell-primary">${orderLink}</div>
            ${h.order_status ? `<div class="invd-sub-meta">${azStatusBadge(h.order_status, { domain: 'order' })}</div>` : ''}
            ${payMeta}
          </td>
          <td class="az-num"><strong>${fmtCount(h.quantity)}</strong>${h.owned_lot_units > 0 ? `<div class="invd-sub-meta">${h.owned_lot_units} owned</div>` : ''}</td>
          ${showStage ? `<td>${azStatusBadge(h.stage)}${h.legacy_stock_hold ? '<div class="invd-sub-meta">Legacy hold</div>' : ''}</td>` : ''}
          <td>
            <div class="invd-sub-meta">${escapeHtml(fmtDateTimeText(h.created_at))}</div>
            ${h.closed_at ? `<div class="invd-sub-meta">Closed: ${escapeHtml(fmtDateTimeText(h.closed_at))}</div>` : ''}
          </td>
        </tr>
      `;
    }).join('');

    const mobileCards = rows.map(h => `
      <div class="invd-mobile-card">
        <div class="invd-mobile-card-top">
          <div>
            ${h.customer_id
              ? `<button type="button" class="invd-entity-link" data-open-customer="${escapeHtml(h.customer_id)}">${escapeHtml(h.customer_name || 'Customer')}</button>`
              : `<strong>${escapeHtml(h.customer_name || 'Guest / Unlinked')}</strong>`}
            ${h.customer_city ? `<span class="invd-sub-meta"> · ${escapeHtml(h.customer_city)}</span>` : ''}
          </div>
          <span class="invd-qty-pill">${fmtCount(h.quantity)} units</span>
        </div>
        <div class="invd-mobile-card-row">
          ${h.order_id
            ? `<button type="button" class="invd-entity-link az-mono" data-open-order="${escapeHtml(h.order_id)}">Order #${escapeHtml(h.order_number || h.order_id)}</button>`
            : '<span class="az-muted">Legacy hold</span>'}
          ${azStatusBadge(h.stage)}
        </div>
        ${h.customer_phone ? `<div class="invd-sub-meta az-mono">${escapeHtml(fmtPhoneText(h.customer_phone))} · <a class="invd-wa-link" href="${escapeHtml(formatWhatsAppUrl(h.customer_phone))}" target="_blank" rel="noopener noreferrer">WhatsApp</a></div>` : ''}
        <div class="invd-sub-meta">${escapeHtml(fmtDateTimeText(h.created_at))}</div>
      </div>
    `).join('');

    return `
      <div class="invd-table-desktop">
        <table class="az-table">
          <thead>
            <tr>
              <th>Customer</th>
              <th>Order</th>
              <th class="az-num">Qty</th>
              ${showStage ? '<th>Stage</th>' : ''}
              <th>Timestamp</th>
            </tr>
          </thead>
          <tbody>${desktopRows}</tbody>
        </table>
      </div>
      <div class="invd-cards-mobile">${mobileCards}</div>
    `;
  }

  function render() {
    if (!current()) return;

    if (loading) {
      container.innerHTML = `<div class="az-detail-loading">Loading inventory details…</div>`;
      return;
    }

    if (loadError) {
      container.innerHTML = `
        <div class="az-section-card">
          <h3>Unable to load inventory item</h3>
          <p class="az-muted">${escapeHtml(loadError.message || 'Inventory item could not be retrieved.')}</p>
          <div class="az-page-actions" style="margin-top: 12px;">
            <button type="button" class="btn btn-secondary" id="invd-back-err">Back to Inventory</button>
            <button type="button" class="btn btn-primary" id="invd-retry-err">Retry</button>
          </div>
        </div>
      `;
      container.querySelector('#invd-back-err')?.addEventListener('click', () => onBack?.());
      container.querySelector('#invd-retry-err')?.addEventListener('click', () => load());
      return;
    }

    if (!data) return;

    const d = data;
    const gallery = d.gallery_urls?.length ? d.gallery_urls : (d.image_url ? [d.image_url] : []);
    const mainPhoto = sanitizeMediaUrl(gallery[activeImageIdx] || d.image_url, '/images/storefront-empty.svg');
    const optionSummary = [d.color, d.size].filter(Boolean).join(' · ') || 'Standard';
    const storefrontUrl = d.product_slug
      ? `${storefrontHomeUrl()}products/${encodeURIComponent(d.product_slug)}?variant=${encodeURIComponent(d.variant_id)}`
      : null;

    const headerHtml = azPageHeader({
      title: d.product_title,
      subtitle: `<span class="az-code-pill">${escapeHtml(d.sku)}</span> <button type="button" class="invd-copy-btn" id="invd-copy-sku" title="Copy SKU">Copy</button> · <span>${escapeHtml(optionSummary)}</span> · <span>${escapeHtml(d.supplier?.name || '')}</span>`,
      back: { id: 'invd-back-btn', label: 'Inventory', tooltip: 'Back to Inventory & Stock' },
      badgesHtml: `
        ${azStatusBadge(d.public_availability, { label: `Storefront: ${fmtLabelText(null, d.public_availability)}` })}
        ${azStatusBadge(d.product_status, { domain: 'product' })}
      `,
      actionsHtml: `
        <button type="button" class="btn btn-secondary" id="invd-refresh-btn">Refresh</button>
        ${storefrontUrl ? `<a class="btn btn-secondary" href="${escapeHtml(storefrontUrl)}" target="_blank" rel="noopener noreferrer">View on Storefront ↗</a>` : ''}
        <button type="button" class="btn btn-primary" id="invd-open-catalog-btn">Edit in Catalog</button>
      `,
    });

    const marginSub = d.unit_margin_minor !== null && d.unit_margin_minor !== undefined
      ? `Margin: ${formatPkr(d.unit_margin_minor)}${d.margin_percent !== null ? ` (${d.margin_percent}%)` : ''}`
      : 'Set retail & wholesale cost for margin';
    const stockValDisplay = d.stock_value_cost_minor !== null && d.stock_value_cost_minor !== undefined
      ? formatPkr(d.stock_value_cost_minor)
      : '—';

    const cartHeld = d.cart_held_quantity ?? d.cart_held ?? 0;
    const orderHeld = d.order_held_quantity ?? d.order_held ?? Math.max(0, (d.held_reservations || 0) - cartHeld);
    const heldSub = `${orderHeld} in orders · ${cartHeld} in carts (temp)`;

    const kpiHtml = azKpiStrip([
      {
        label: 'Physical On Hand',
        valueHtml: `<span id="invd-kpi-physical">${fmtCount(d.physical_on_hand)}</span>`,
        sub: `${d.last_counted_at ? `Counted ${fmtDateTimeText(d.last_counted_at)}` : 'Never manually counted'} · v${d.version}`,
      },
      {
        label: 'Held Stock',
        valueHtml: `<span id="invd-kpi-held">${fmtCount(d.held_reservations)}</span>`,
        tone: d.held_reservations > 0 ? 'warn' : undefined,
        sub: heldSub,
      },
      {
        label: 'Available to Sell',
        valueHtml: `<span id="invd-kpi-available">${fmtCount(d.available_to_sell)}</span>`,
        tone: stockTone(d.available_to_sell),
        sub: d.open_shortages.length
          ? 'Blocked by open shortage'
          : d.ownership_review_required
            ? 'Blocked by ownership review'
            : d.available_to_sell === 0
              ? 'Out of stock'
              : d.available_to_sell < 3
                ? 'Low stock alert'
                : 'Ready for checkout',
      },
      {
        label: 'Stock Value (at Cost)',
        value: stockValDisplay,
        sub: marginSub,
      },
    ], { columns: 4 });

    // Shortage & Ownership Alert Banners
    const shortageBannersHtml = d.open_shortages.map(s => `
      <div class="invd-alert-banner is-danger" data-shortage-id="${escapeHtml(s.id)}">
        <div class="invd-alert-head">
          <strong>Open Vendor Stock Shortage Reported</strong>
          <span class="invd-sub-meta">${escapeHtml(fmtDateTimeText(s.reported_at))}</span>
        </div>
        <p>Vendor reported <strong>${s.reported_count}</strong> physical units, while <strong>${s.held_reservations}</strong> units are reserved in active orders (snapshot was ${s.physical_on_hand_snapshot}). New sales are blocked until resolved.</p>
        ${s.notes ? `<p class="invd-sub-meta">Vendor note: ${escapeHtml(s.notes)}</p>` : ''}
        <form class="invd-inline-resolve-form" data-resolve-shortage-form="${escapeHtml(s.id)}">
          <select name="resolution_action" aria-label="Resolution action">
            <option value="accept_vendor_count">Accept vendor count (${s.reported_count})</option>
            <option value="override_keep_owner_count">Override & keep owner count</option>
            <option value="cancel_shortage">Dismiss / cancel shortage</option>
          </select>
          <input type="text" name="resolution_note" placeholder="Resolution note (min 5 chars)…" required minlength="5" maxlength="500" />
          <button type="submit" class="btn btn-primary">Resolve Shortage</button>
        </form>
      </div>
    `).join('');

    const ownershipBannerHtml = d.ownership_review_required ? `
      <div class="invd-alert-banner is-warn">
        <div class="invd-alert-head">
          <strong>Legacy Ownership Review Required</strong>
        </div>
        <p>New sales are blocked until you confirm how many of the <strong>${d.physical_on_hand}</strong> physical units are already owned by AlphaZee.</p>
        <form class="invd-inline-resolve-form" id="invd-ownership-form">
          <input type="number" name="owned_quantity" min="0" max="${d.physical_on_hand}" value="0" placeholder="Owned units" aria-label="Already owned units" />
          <input type="text" name="owned_cost" inputmode="decimal" placeholder="Original cost PKR (if > 0)" aria-label="Original cost PKR" />
          <input type="text" name="owned_note" placeholder="Evidence / review note (min 5 chars)…" required minlength="5" maxlength="500" />
          <button type="submit" class="btn btn-primary">Confirm Ownership</button>
        </form>
      </div>
    ` : '';

    // Product & Sibling Variants Card
    const siblingsHtml = d.sibling_variants.length > 1
      ? `<div class="invd-siblings-wrap">
          <div class="invd-field-label">Other Variants of This Product (${d.sibling_variants.length})</div>
          <div class="invd-sibling-pills">
            ${d.sibling_variants.map(sib => `
              <button type="button" class="invd-sibling-pill ${sib.supplier_variant_id === d.supplier_variant_id ? 'is-current' : ''}" data-open-sibling="${escapeHtml(sib.supplier_variant_id)}">
                <span>${escapeHtml([sib.color, sib.size].filter(Boolean).join(' / ') || sib.sku)}</span>
                <span class="invd-sib-stock ${stockTone(sib.available_to_sell)}">${sib.available_to_sell} avail</span>
              </button>
            `).join('')}
          </div>
        </div>`
      : '';

    const productCardBody = `
      <div class="invd-product-layout">
        <div class="invd-media-col">
          <button type="button" class="invd-main-photo-btn" id="invd-zoom-photo" title="Click to enlarge photo">
            <img src="${escapeHtml(mainPhoto.includes('/api/v1/media/') && !mainPhoto.includes('variant=') ? `${mainPhoto}?variant=card` : mainPhoto)}" alt="${escapeHtml(d.product_title)}" class="invd-main-photo" loading="lazy" decoding="async" />
          </button>
          ${gallery.length > 1 ? `
            <div class="invd-thumbs-row">
              ${gallery.map((url, idx) => `
                <button type="button" class="invd-thumb-btn ${idx === activeImageIdx ? 'is-active' : ''}" data-gallery-idx="${idx}">
                  <img src="${escapeHtml(sanitizeMediaUrl(url.includes('/api/v1/media/') && !url.includes('variant=') ? `${url}?variant=thumb` : url, '/images/storefront-empty.svg'))}" alt="Thumbnail ${idx + 1}" loading="lazy" decoding="async" />
                </button>
              `).join('')}
            </div>
          ` : ''}
        </div>
        <div class="invd-specs-col">
          ${azKeyValueList([
            { label: 'Retail Price', value: d.retail_price_minor !== null ? formatPkr(d.retail_price_minor) : 'Not set' },
            { label: 'Wholesale Cost', value: d.supplier_cost_minor !== null ? formatPkr(d.supplier_cost_minor) : 'Not set' },
            { label: 'Collection', value: d.collection_name ? `${d.collection_name}${d.collection_is_active === false ? ' (Inactive)' : ''}` : 'Unassigned' },
            { label: 'Stock Mode', value: d.stock_management_source === 'vendor_managed' ? 'Vendor Managed' : 'AlphaZee Managed' },
            { label: 'Owner Availability', value: fmtLabelText(null, d.owner_availability) },
            { label: 'Readiness', value: d.readiness_reasons.length ? d.readiness_reasons.join('; ') : 'Ready for sale on Storefront' },
          ])}
          ${siblingsHtml}
        </div>
      </div>
    `;

    // Stock Movement Audit History
    const reasons = ['all', 'manual_count', 'supplier_receipt', 'dispatch', 'reservation_fulfilled', 'reservation_cancelled', 'rto_return', 'customer_return', 'adjustment_correction'];
    const eventsTableHtml = d.stock_events.length
      ? `
        <div class="invd-table-desktop">
          <table class="az-table">
            <thead>
              <tr>
                <th>Date</th>
                <th class="az-num">Change</th>
                <th class="az-num">Balance</th>
                <th>Reason</th>
                <th>Actor</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody id="invd-events-tbody">
              ${d.stock_events.map(renderEventRowHtml).join('')}
            </tbody>
          </table>
        </div>
        <div class="invd-cards-mobile" id="invd-events-mobile">
          ${d.stock_events.map(renderEventCardHtml).join('')}
        </div>
        <div id="invd-events-footer"></div>
      `
      : '<p class="az-empty-inline">No stock movement events recorded for this filter.</p>';

    const eventsBody = `
      <div class="invd-reason-filters">
        ${reasons.map(r => `
          <button type="button" class="az-filter-pill ${eventsReason === r ? 'is-active' : ''}" data-event-reason="${escapeHtml(r)}">
            ${escapeHtml(r === 'all' ? 'All movements' : reasonLabel(r))}
          </button>
        `).join('')}
      </div>
      ${eventsTableHtml}
    `;

    // Quick Stock Adjust Card (Right Column)
    const adjustCardBody = `
      <div class="invd-mode-tabs">
        <button type="button" class="az-filter-pill ${adjustMode === 'set' ? 'is-active' : ''}" data-adjust-mode="set">Set Exact Count</button>
        <button type="button" class="az-filter-pill ${adjustMode === 'delta' ? 'is-active' : ''}" data-adjust-mode="delta">Add / Subtract</button>
      </div>
      <form id="invd-adjust-form" class="invd-form-stack">
        <label class="invd-field">
          <span>${adjustMode === 'set' ? 'New Physical Stock Count' : 'Quantity Change (+ received / − damaged)'}</span>
          <input type="number" step="1" ${adjustMode === 'set' ? 'min="0"' : ''} id="invd-adjust-value" value="${adjustMode === 'set' ? d.physical_on_hand : ''}" placeholder="${adjustMode === 'set' ? String(d.physical_on_hand) : '+5 or -2'}" required />
        </label>
        <div class="invd-preview-strip" id="invd-adjust-preview">
          Current: <strong>${d.physical_on_hand}</strong> physical · <strong>${d.available_to_sell}</strong> available
        </div>
        <label class="invd-field">
          <span>Reason</span>
          <select id="invd-adjust-reason">
            <option value="manual_count">Physical count / manual update</option>
            <option value="supplier_receipt">Supplier stock receipt</option>
            <option value="adjustment_correction">Damage / correction</option>
          </select>
        </label>
        <label class="invd-field">
          <span>Invoice / Reference (optional)</span>
          <input type="text" id="invd-adjust-ref" maxlength="100" placeholder="e.g. PO-104 or Count #2" />
        </label>
        <label class="invd-field">
          <span>Note (optional)</span>
          <textarea id="invd-adjust-notes" rows="2" maxlength="500" placeholder="Reason for stock change…"></textarea>
        </label>
        <button type="submit" class="btn btn-primary" id="invd-adjust-submit">Save Stock Adjustment</button>
      </form>
    `;

    // Supplier Card (Right Column)
    const sup = d.supplier;
    const costInputVal = d.supplier_cost_minor !== null && d.supplier_cost_minor !== undefined
      ? `${Math.floor(d.supplier_cost_minor / 100)}.${String(d.supplier_cost_minor % 100).padStart(2, '0')}`
      : '';
    const supplierBody = `
      <div class="invd-supplier-head">
        <div>
          <button type="button" class="invd-entity-link" id="invd-open-supplier">${escapeHtml(sup.name)}</button>
          <div class="invd-sub-meta az-mono">@${escapeHtml(sup.handle)} · ${escapeHtml(sup.supplier_type === 'alphazee_internal' ? 'AlphaZee Internal' : 'External Vendor')}</div>
        </div>
        ${azStatusBadge(sup.status)}
      </div>
      ${azKeyValueList([
        { label: 'Contact', value: sup.contact_name || '—' },
        { label: 'WhatsApp', valueHtml: sup.whatsapp_number ? `<a class="invd-wa-link" href="${escapeHtml(formatWhatsAppUrl(sup.whatsapp_number))}" target="_blank" rel="noopener noreferrer">${escapeHtml(fmtPhoneText(sup.whatsapp_number))}</a>` : '—' },
        { label: 'City', value: sup.city || '—' },
      ])}
      <div class="invd-supplier-actions">
        <button type="button" class="btn btn-secondary" id="invd-open-supplier-btn">Supplier Profile</button>
        <button type="button" class="btn btn-secondary" id="invd-open-ledger-btn">Financial Ledger</button>
      </div>
      <form id="invd-cost-form" class="invd-cost-form">
        <label class="invd-field">
          <span>Wholesale Cost (PKR)</span>
          <div class="invd-cost-row">
            <input type="text" id="invd-cost-input" inputmode="decimal" value="${escapeHtml(costInputVal)}" placeholder="0.00" required />
            <button type="submit" class="btn btn-secondary" id="invd-cost-save">Update Cost</button>
          </div>
        </label>
      </form>
      ${sup.vendor_users.length ? `
        <div class="invd-vendor-users">
          <div class="invd-field-label">Vendor Portal Access</div>
          ${sup.vendor_users.map(vu => `
            <div class="invd-vu-row">
              <span class="az-mono">@${escapeHtml(vu.username)}</span>
              <span class="invd-sub-meta">${vu.is_active ? 'Active' : 'Disabled'} · ${vu.last_login_at ? `Last login ${fmtDateTimeText(vu.last_login_at)}` : 'Never logged in'}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
      ${d.historical_mappings.length ? `
        <details class="invd-details">
          <summary>Historical Suppliers (${d.historical_mappings.length})</summary>
          <ul>
            ${d.historical_mappings.map(h => `
              <li>
                <strong>${escapeHtml(h.supplier_name)}</strong> (@${escapeHtml(h.supplier_handle)}) —
                ${h.physical_on_hand} physical / ${h.held_reservations} reserved
              </li>
            `).join('')}
          </ul>
        </details>
      ` : ''}
    `;

    // Owned Stock Lots Card (Right Column)
    const ownedLotsCard = d.owned_lots.length ? azSectionCard({
      title: `AlphaZee-Owned Stock Lots (${d.owned_units_total} units)`,
      bodyHtml: `
        <div class="invd-lots-list">
          ${d.owned_lots.map(lot => `
            <div class="invd-lot-row">
              <div>
                <strong>${lot.remaining_quantity} units</strong> @ ${escapeHtml(formatPkr(lot.unit_cost_minor))}
                <div class="invd-sub-meta az-mono">${escapeHtml(lot.source_ref)}</div>
              </div>
              <span class="invd-sub-meta">${escapeHtml(fmtDateTimeText(lot.created_at))}</span>
            </div>
          `).join('')}
        </div>
      `,
    }) : '';

    const lightboxHtml = lightboxUrl ? `
      <div class="invd-lightbox" id="invd-lightbox" role="dialog" aria-modal="true">
        <button type="button" class="invd-lightbox-close" id="invd-lightbox-close" aria-label="Close image">✕</button>
        <img src="${escapeHtml(lightboxUrl)}" alt="${escapeHtml(d.product_title)}" />
      </div>
    ` : '';

    container.innerHTML = `
      <div class="invd-page">
        ${headerHtml}
        ${shortageBannersHtml}
        ${ownershipBannerHtml}
        ${kpiHtml}
        <div class="invd-grid">
          <div class="invd-col-main">
            ${azSectionCard({ title: 'Product, Variant & Media', bodyHtml: productCardBody })}
            ${azSectionCard({
              title: `Active Reservations — Reserved By Whom (${d.active_holds.length})`,
              bodyHtml: renderHoldsTable(d.active_holds, 'No units are currently reserved in open orders.'),
            })}
            ${azSectionCard({ title: 'Stock Movement Audit Log', bodyHtml: eventsBody })}
            ${azSectionCard({
              title: `Recent Order Activity (${d.recent_orders.length})`,
              bodyHtml: renderHoldsTable(d.recent_orders, 'No recent dispatched, fulfilled, or cancelled orders for this variant.'),
            })}
          </div>
          <div class="invd-col-side">
            ${azSectionCard({ title: 'Adjust Physical Stock', bodyHtml: adjustCardBody })}
            ${azSectionCard({ title: 'Linked Supplier & Cost', bodyHtml: supplierBody })}
            ${ownedLotsCard}
          </div>
        </div>
      </div>
      ${lightboxHtml}
    `;

    // Wire navigation & copy
    container.querySelector('#invd-back-btn')?.addEventListener('click', () => onBack?.());
    container.querySelector('#invd-refresh-btn')?.addEventListener('click', () => load({ keepImage: true }));
    container.querySelector('#invd-open-catalog-btn')?.addEventListener('click', () => onOpenCatalog?.(d.product_id));
    container.querySelector('#invd-copy-sku')?.addEventListener('click', async () => {
      await copyText(d.sku);
      showAlert(`Copied SKU ${d.sku}`);
    });

    // Gallery & lightbox
    container.querySelectorAll('[data-gallery-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeImageIdx = Number(btn.getAttribute('data-gallery-idx')) || 0;
        render();
      });
    });
    container.querySelector('#invd-zoom-photo')?.addEventListener('click', () => {
      lightboxUrl = mainPhoto;
      render();
    });
    container.querySelector('#invd-lightbox')?.addEventListener('click', e => {
      if (e.target.id === 'invd-lightbox' || e.target.id === 'invd-lightbox-close') {
        lightboxUrl = null;
        render();
      }
    });

    // Cross-links (Customer, Order, Supplier, Sibling Variant)
    container.querySelectorAll('[data-open-customer]').forEach(btn => {
      btn.addEventListener('click', () => onSelectCustomer?.(btn.getAttribute('data-open-customer')));
    });
    container.querySelectorAll('[data-open-order]').forEach(btn => {
      btn.addEventListener('click', () => onOpenOrder?.(btn.getAttribute('data-open-order')));
    });
    container.querySelectorAll('[data-open-sibling]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextId = btn.getAttribute('data-open-sibling');
        if (nextId && nextId !== d.supplier_variant_id) onSelectVariant?.(nextId);
      });
    });
    container.querySelector('#invd-open-supplier')?.addEventListener('click', () => onSelectSupplier?.(sup.handle));
    container.querySelector('#invd-open-supplier-btn')?.addEventListener('click', () => onSelectSupplier?.(sup.handle));
    container.querySelector('#invd-open-ledger-btn')?.addEventListener('click', () => onSelectSupplierLedger?.(sup.handle));

    // Audit log filters & Load More
    container.querySelectorAll('[data-event-reason]').forEach(btn => {
      btn.addEventListener('click', () => {
        eventsReason = btn.getAttribute('data-event-reason') || 'all';
        eventsPage = 1;
        load({ keepImage: true });
      });
    });
    updateEventsFooter();

    // Adjust mode toggle & live preview
    container.querySelectorAll('[data-adjust-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        adjustMode = btn.getAttribute('data-adjust-mode') || 'set';
        render();
      });
    });
    const valInput = container.querySelector('#invd-adjust-value');
    const previewEl = container.querySelector('#invd-adjust-preview');
    valInput?.addEventListener('input', () => {
      const raw = parseInt(valInput.value, 10);
      if (isNaN(raw)) return;
      const nextPhysical = adjustMode === 'set' ? Math.max(0, raw) : Math.max(0, d.physical_on_hand + raw);
      const nextAvail = Math.max(0, nextPhysical - d.held_reservations);
      if (previewEl) {
        previewEl.innerHTML = `New: <strong>${nextPhysical}</strong> physical · <strong>${nextAvail}</strong> available`;
      }
    });

    container.querySelector('#invd-adjust-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const raw = parseInt(valInput?.value, 10);
      if (!Number.isSafeInteger(raw)) {
        showAlert('Enter a valid whole number.');
        return;
      }
      const reason = container.querySelector('#invd-adjust-reason')?.value || 'manual_count';
      const delta = adjustMode === 'set' ? (raw - d.physical_on_hand) : raw;
      if (delta === 0 && reason !== 'manual_count') {
        showAlert('Stock did not change. Choose "Physical count" to log a zero-delta recount.');
        return;
      }
      if (d.physical_on_hand + delta < 0) {
        showAlert('Physical stock cannot go below zero.');
        return;
      }
      busy = true;
      const submitBtn = container.querySelector('#invd-adjust-submit');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await adjustAdminInventory({
          supplier_variant_id: d.supplier_variant_id,
          quantity_delta: delta,
          expected_version: d.version,
          reason,
          reference_id: container.querySelector('#invd-adjust-ref')?.value?.trim() || null,
          notes: container.querySelector('#invd-adjust-notes')?.value?.trim() || null,
        });
        showAlert(`Stock updated to ${d.physical_on_hand + delta} physical units.`);
        eventsPage = 1;
        await load({ keepImage: true });
      } catch (err) {
        if (err.status === 409) {
          showAlert('Stock changed concurrently. Reloaded latest numbers.');
          await load({ keepImage: true });
        } else {
          showAlert(err.message || 'Unable to adjust stock.');
          if (submitBtn) submitBtn.disabled = false;
        }
      } finally {
        busy = false;
      }
    });

    // Wholesale cost update
    container.querySelector('#invd-cost-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const rawCost = container.querySelector('#invd-cost-input')?.value?.trim() || '';
      const costMinor = parseCatalogPkr(rawCost);
      if (costMinor === null) {
        showAlert('Enter a valid non-negative PKR cost (up to 2 decimal places).');
        return;
      }
      busy = true;
      const btn = container.querySelector('#invd-cost-save');
      if (btn) btn.disabled = true;
      try {
        await assignSupplierVariant(sup.id, {
          variant_id: d.variant_id,
          supplier_cost_minor: costMinor,
          active: true,
        });
        showAlert(`Wholesale cost updated to ${formatPkr(costMinor)}.`);
        await load({ keepImage: true });
      } catch (err) {
        showAlert(err.message || 'Unable to update wholesale cost.');
        if (btn) btn.disabled = false;
      } finally {
        busy = false;
      }
    });

    // Shortage resolution
    container.querySelectorAll('[data-resolve-shortage-form]').forEach(form => {
      form.addEventListener('submit', async e => {
        e.preventDefault();
        if (busy) return;
        const sid = form.getAttribute('data-resolve-shortage-form');
        const action = form.querySelector('[name="resolution_action"]')?.value;
        const note = form.querySelector('[name="resolution_note"]')?.value?.trim() || '';
        if (note.length < 5) {
          showAlert('Enter a resolution note of at least 5 characters.');
          return;
        }
        busy = true;
        try {
          await resolveShortage(sid, { resolution_action: action, resolution_note: note });
          showAlert('Shortage resolved and inventory refreshed.');
          await load({ keepImage: true });
        } catch (err) {
          showAlert(err.message || 'Unable to resolve shortage.');
        } finally {
          busy = false;
        }
      });
    });

    // Ownership review
    container.querySelector('#invd-ownership-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const qty = Number(e.target.querySelector('[name="owned_quantity"]')?.value || 0);
      const costStr = e.target.querySelector('[name="owned_cost"]')?.value?.trim() || '';
      const note = e.target.querySelector('[name="owned_note"]')?.value?.trim() || '';
      const costMinor = qty > 0 ? parseCatalogPkr(costStr) : 0;
      if (!Number.isSafeInteger(qty) || qty < 0 || (qty > 0 && costMinor === null)) {
        showAlert('Enter a valid owned unit count and original cost.');
        return;
      }
      if (note.length < 5) {
        showAlert('Enter an evidence note of at least 5 characters.');
        return;
      }
      busy = true;
      try {
        const lots = qty > 0 ? [{ quantity: qty, unit_cost_minor: costMinor }] : [];
        await reviewStockOwnership(d.supplier_variant_id, { expected_version: d.version, owned_lots: lots, note });
        showAlert('Legacy ownership review confirmed.');
        await load({ keepImage: true });
      } catch (err) {
        showAlert(err.message || 'Unable to confirm ownership review.');
      } finally {
        busy = false;
      }
    });
  }

  const stockStream = openStockStream('/api/v1/admin/stock-stream', evt => {
    if (!current() || !data) return;
    const matches = (evt.supplier_variant_id && evt.supplier_variant_id === data.supplier_variant_id) ||
      (evt.variant_id != null && evt.variant_id === data.variant_id);
    if (!matches) return;
    if (evt.physical != null) data.physical_on_hand = evt.physical;
    data.order_held_quantity = evt.order_held;
    data.cart_held_quantity = evt.cart_held;
    data.held_reservations = evt.held;
    data.available_to_sell = evt.available != null
      ? evt.available
      : Math.max(0, (data.physical_on_hand || 0) - data.held_reservations);
    if (evt.version != null) data.version = evt.version;

    // Patch KPIs in-place without clobbering active inputs or scroll position
    const physEl = container.querySelector('#invd-kpi-physical');
    const heldEl = container.querySelector('#invd-kpi-held');
    const availEl = container.querySelector('#invd-kpi-available');
    if (physEl) physEl.innerHTML = fmtCount(data.physical_on_hand);
    if (heldEl) heldEl.innerHTML = fmtCount(data.held_reservations);
    if (availEl) availEl.innerHTML = fmtCount(data.available_to_sell);
    const kpiSubs = container.querySelectorAll('.az-kpi-sub');
    if (kpiSubs[1]) {
      kpiSubs[1].textContent = `${data.order_held_quantity ?? 0} in orders · ${data.cart_held_quantity ?? 0} in carts (temp)`;
    }
  });

  const ready = load();

  return {
    ready,
    destroy() {
      alive = false;
      stockStream.close();
    },
  };
}
