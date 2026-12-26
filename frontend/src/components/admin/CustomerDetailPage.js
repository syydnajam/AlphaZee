import { escapeHtml } from '../../utils/dom.js';
import { formatPkr } from '../../utils/money.js';
import {
  fetchAdminCustomerDetail,
  updateAdminCustomer,
  fetchAdminCustomerEvents,
  createAdminCustomerEvent,
  updateAdminCustomerAddress,
  adminResetCustomerPassword,
  adminToggleCustomerAccount,
} from '../../utils/api.js';

const VALID_TABS = new Set(['overview', 'orders', 'items', 'returns', 'addresses', 'activity']);
const ORDER_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'active', label: 'Active' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'rto', label: 'RTO' },
  { key: 'cancelled', label: 'Cancelled' },
];

const ACTIVE_ORDER_STATUSES = new Set([
  'pending', 'awaiting_payment', 'payment_submitted', 'payment_verified',
  'confirmed', 'supplier_confirmed', 'processing', 'packed', 'shipped',
  'in_transit', 'out_for_delivery',
]);
const DELIVERED_ORDER_STATUSES = new Set(['delivered', 'completed']);
const RTO_ORDER_STATUSES = new Set(['rto', 'returned_to_origin', 'rto_initiated', 'rto_delivered']);
const CANCELLED_ORDER_STATUSES = new Set(['cancelled', 'canceled', 'refunded']);

function getInitialTab() {
  if (typeof window === 'undefined' || !window.location?.search) return 'overview';
  const tab = new URLSearchParams(window.location.search).get('tab');
  return VALID_TABS.has(tab) ? tab : 'overview';
}

function syncTabUrl(tab) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore in restricted environments
  }
}

function formatDate(val) {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatDateTime(val) {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-PK', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatWhatsAppUrl(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return '#';
  const intl = digits.startsWith('0') ? `92${digits.slice(1)}` : digits;
  return `https://wa.me/${intl}`;
}

function formatTelUrl(phone) {
  const clean = String(phone || '').replace(/[^+\d]/g, '');
  return clean ? `tel:${clean}` : '#';
}

function getInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'C';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

function riskBadgeHtml(flag) {
  if (flag === 'vip') {
    return '<span class="cust-badge is-vip" data-tooltip="VIP customer">VIP</span>';
  }
  if (flag === 'watchlist') {
    return '<span class="cust-badge is-watchlist" data-tooltip="Watchlist customer">Watchlist</span>';
  }
  return '<span class="cust-badge is-normal" data-tooltip="Normal risk status">Normal</span>';
}

function zoneBadgeHtml(zone) {
  return zone === 'karachi'
    ? '<span class="cust-zone-pill is-khi" data-tooltip="Karachi delivery zone">Karachi</span>'
    : '<span class="cust-zone-pill is-other" data-tooltip="Other city delivery zone">Other City</span>';
}

function matchesOrderFilter(order, filter) {
  if (filter === 'all') return true;
  const st = String(order?.order_status || '').toLowerCase();
  if (filter === 'delivered') return DELIVERED_ORDER_STATUSES.has(st);
  if (filter === 'rto') return RTO_ORDER_STATUSES.has(st);
  if (filter === 'cancelled') return CANCELLED_ORDER_STATUSES.has(st);
  if (filter === 'active') return ACTIVE_ORDER_STATUSES.has(st);
  return true;
}

function buildOrderStatusBadge(status) {
  const st = String(status || 'unknown').toLowerCase();
  let cls = 'is-neutral';
  if (DELIVERED_ORDER_STATUSES.has(st)) cls = 'is-success';
  else if (RTO_ORDER_STATUSES.has(st) || CANCELLED_ORDER_STATUSES.has(st)) cls = 'is-danger';
  else if (ACTIVE_ORDER_STATUSES.has(st)) cls = 'is-info';
  return `<span class="cust-detail-page-status-badge ${cls}">${escapeHtml(st.replace(/_/g, ' '))}</span>`;
}

function formatPaymentMethod(method) {
  if (!method) return '—';
  if (method === 'cod') return 'COD';
  if (method === 'bank_transfer') return 'Bank Transfer';
  return String(method).replace(/_/g, ' ');
}

function createDraftFromCustomer(c) {
  return {
    full_name: c?.full_name || '',
    email: c?.email || '',
    alternate_phone: c?.alternate_phone || '',
    risk_flag: c?.risk_flag || 'normal',
    cod_blocked: Boolean(c?.cod_blocked),
    preferred_payment_method: c?.preferred_payment_method || '',
    preferred_channel: c?.preferred_channel || '',
    preferred_size: c?.preferred_size || '',
    marketing_opt_in: Boolean(c?.marketing_opt_in),
    tags: Array.isArray(c?.tags) ? [...c.tags] : [],
    admin_notes: c?.admin_notes || '',
  };
}

export function mountCustomerDetailPage(container, customerId, context = {}) {
  let destroyed = false;
  let reqSeq = 0;
  let eventsReqSeq = 0;

  let customer = null;
  let events = [];
  let loading = true;
  let error = null;
  let activeTab = getInitialTab();

  // Overview CRM form state
  let draft = null;
  let dirty = false;
  let savingProfile = false;
  let tagInputVal = '';
  let quickNoteVal = '';
  let savingQuickNote = false;

  // Orders tab state
  let orderFilter = 'all';
  const expandedOrderIds = new Set();

  // Addresses tab state
  let editingAddressId = null;
  let addressEditLabel = '';
  let addressEditInstructions = '';
  let savingAddressId = null;

  // Activity tab state
  let eventTypeVal = 'note';
  let eventOrderIdVal = '';
  let eventSummaryVal = '';
  let eventBodyVal = '';
  let savingEvent = false;

  function isAlive() {
    if (destroyed) return false;
    if (typeof context.isCurrent === 'function' && !context.isCurrent()) return false;
    return true;
  }

  function setDirtyState(next) {
    dirty = Boolean(next);
    context.setDirty?.(dirty);
  }

  function getAddresses() {
    if (!customer) return [];
    return Array.isArray(customer.addresses)
      ? customer.addresses
      : Array.isArray(customer.customer_addresses)
        ? customer.customer_addresses
        : [];
  }

  function getOrders() {
    if (!customer || !Array.isArray(customer.orders)) return [];
    return customer.orders;
  }

  function getItemsPurchased() {
    if (!customer) return [];
    if (Array.isArray(customer.items_purchased)) return customer.items_purchased;
    if (Array.isArray(customer.items)) return customer.items;
    return [];
  }

  function getReturns() {
    if (!customer) return [];
    if (Array.isArray(customer.returns)) return customer.returns;
    if (Array.isArray(customer.order_returns)) return customer.order_returns;
    return [];
  }

  async function loadEvents() {
    const seq = ++eventsReqSeq;
    try {
      const res = await fetchAdminCustomerEvents(customerId, { page: 1, pageSize: 50 });
      if (!isAlive() || seq !== eventsReqSeq) return;
      events = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
      render();
    } catch {
      // Fall back to events embedded on customer detail if events endpoint fails
      if (!isAlive() || seq !== eventsReqSeq) return;
      if (Array.isArray(customer?.events)) {
        events = customer.events;
      } else if (Array.isArray(customer?.customer_events)) {
        events = customer.customer_events;
      }
      render();
    }
  }

  async function loadAll({ preserveDraft = false } = {}) {
    const seq = ++reqSeq;
    loading = !customer;
    error = null;
    render();
    try {
      const [detail, eventsRes] = await Promise.all([
        fetchAdminCustomerDetail(customerId),
        fetchAdminCustomerEvents(customerId, { page: 1, pageSize: 50 }).catch(() => null),
      ]);
      if (!isAlive() || seq !== reqSeq) return;
      customer = detail;
      if (!preserveDraft || !dirty) {
        draft = createDraftFromCustomer(detail);
        setDirtyState(false);
      }
      if (eventsRes) {
        events = Array.isArray(eventsRes?.items)
          ? eventsRes.items
          : Array.isArray(eventsRes)
            ? eventsRes
            : [];
      } else {
        events = Array.isArray(detail?.events)
          ? detail.events
          : Array.isArray(detail?.customer_events)
            ? detail.customer_events
            : [];
      }
      loading = false;
      render();
    } catch (err) {
      if (!isAlive() || seq !== reqSeq) return;
      loading = false;
      error = err?.message || 'Failed to load customer profile.';
      render();
    }
  }

  async function handleSaveProfile(e) {
    e.preventDefault();
    if (savingProfile || !draft) return;
    savingProfile = true;
    render();
    try {
      const payload = {
        full_name: draft.full_name.trim(),
        email: draft.email.trim() || null,
        alternate_phone: draft.alternate_phone.trim() || null,
        risk_flag: draft.risk_flag,
        cod_blocked: Boolean(draft.cod_blocked),
        preferred_payment_method: draft.preferred_payment_method || null,
        preferred_channel: draft.preferred_channel || null,
        preferred_size: draft.preferred_size.trim() || null,
        marketing_opt_in: Boolean(draft.marketing_opt_in),
        tags: draft.tags,
        admin_notes: draft.admin_notes.trim() || null,
      };
      const updated = await updateAdminCustomer(customerId, payload);
      if (!isAlive()) return;
      customer = updated;
      draft = createDraftFromCustomer(updated);
      setDirtyState(false);
      savingProfile = false;
      context.showAlert?.('Customer profile updated.');
      await loadEvents();
    } catch (err) {
      if (!isAlive()) return;
      savingProfile = false;
      context.showAlert?.(err?.message || 'Failed to update customer profile.', 'error');
      render();
    }
  }

  async function handleQuickNoteSubmit(e) {
    e.preventDefault();
    const summary = quickNoteVal.trim();
    if (!summary || savingQuickNote) return;
    savingQuickNote = true;
    render();
    try {
      await createAdminCustomerEvent(customerId, {
        event_type: 'note',
        summary,
      });
      if (!isAlive()) return;
      quickNoteVal = '';
      savingQuickNote = false;
      context.showAlert?.('Note logged.');
      await loadEvents();
    } catch (err) {
      if (!isAlive()) return;
      savingQuickNote = false;
      context.showAlert?.(err?.message || 'Failed to log note.', 'error');
      render();
    }
  }

  async function handleActivitySubmit(e) {
    e.preventDefault();
    const summary = eventSummaryVal.trim();
    if (!summary || savingEvent) return;
    savingEvent = true;
    render();
    try {
      const payload = {
        event_type: eventTypeVal || 'note',
        summary,
        body: eventBodyVal.trim() || null,
        order_id: eventOrderIdVal || null,
      };
      await createAdminCustomerEvent(customerId, payload);
      if (!isAlive()) return;
      eventSummaryVal = '';
      eventBodyVal = '';
      eventOrderIdVal = '';
      savingEvent = false;
      context.showAlert?.('Interaction logged.');
      await loadEvents();
    } catch (err) {
      if (!isAlive()) return;
      savingEvent = false;
      context.showAlert?.(err?.message || 'Failed to log interaction.', 'error');
      render();
    }
  }

  async function handleSetDefaultAddress(addressId) {
    if (savingAddressId) return;
    savingAddressId = addressId;
    render();
    try {
      await updateAdminCustomerAddress(customerId, addressId, { is_default: true });
      if (!isAlive()) return;
      savingAddressId = null;
      context.showAlert?.('Default address updated.');
      await loadAll({ preserveDraft: true });
    } catch (err) {
      if (!isAlive()) return;
      savingAddressId = null;
      context.showAlert?.(err?.message || 'Failed to update default address.', 'error');
      render();
    }
  }

  async function handleSaveAddressEdit(addressId) {
    if (savingAddressId) return;
    savingAddressId = addressId;
    render();
    try {
      await updateAdminCustomerAddress(customerId, addressId, {
        label: addressEditLabel.trim() || null,
        delivery_instructions: addressEditInstructions.trim() || null,
      });
      if (!isAlive()) return;
      savingAddressId = null;
      editingAddressId = null;
      context.showAlert?.('Address updated.');
      await loadAll({ preserveDraft: true });
    } catch (err) {
      if (!isAlive()) return;
      savingAddressId = null;
      context.showAlert?.(err?.message || 'Failed to update address.', 'error');
      render();
    }
  }

  function switchTab(nextTab) {
    if (!VALID_TABS.has(nextTab) || nextTab === activeTab) return;
    activeTab = nextTab;
    syncTabUrl(nextTab);
    render();
  }

  function renderHeader() {
    const c = customer;
    const tags = Array.isArray(c.tags) ? c.tags : [];
    const reliability = c.delivery_reliability_pct;
    const reliabilityBadge = reliability !== null && reliability !== undefined
      ? `<span class="cust-detail-page-rel-badge" data-tooltip="Delivery reliability across completed/RTO orders">${escapeHtml(String(Math.round(Number(reliability))))}% Reliable</span>`
      : '';

    return `
      <header class="cust-detail-page-header">
        <div class="cust-detail-page-nav">
          <button type="button" class="btn btn-secondary btn-sm cust-detail-page-back-btn" id="cust-back-btn" data-tooltip="Back to Customers directory" title="Back to Customers" aria-label="Back to Customers">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
            <span>Customers</span>
          </button>
          <div class="cust-detail-page-identity">
            <div class="cust-detail-page-avatar" aria-hidden="true">${escapeHtml(getInitials(c.full_name))}</div>
            <div class="cust-detail-page-title-wrap">
              <div class="cust-detail-page-title-row">
                <h2 class="cust-detail-page-title">${escapeHtml(c.full_name || 'Unnamed Customer')}</h2>
                <div class="cust-detail-page-badges">
                  ${riskBadgeHtml(c.risk_flag)}
                  ${c.cod_blocked ? '<span class="cust-badge is-cod-blocked" data-tooltip="Cash on Delivery blocked for this customer">COD Blocked</span>' : ''}
                  ${zoneBadgeHtml(c.city_zone)}
                  ${reliabilityBadge}
                  ${tags.map((t) => `<span class="cust-detail-page-tag-pill">${escapeHtml(t)}</span>`).join('')}
                </div>
              </div>
              <div class="cust-detail-page-submeta">
                <span class="cust-detail-page-phone">${escapeHtml(c.phone || '—')}</span>
                ${c.alternate_phone ? `<span>Alt: ${escapeHtml(c.alternate_phone)}</span>` : ''}
                <span>${escapeHtml(c.email || 'No email')}</span>
                ${c.city ? `<span>${escapeHtml([c.city, c.province].filter(Boolean).join(', '))}</span>` : ''}
              </div>
            </div>
          </div>
        </div>
        <div class="cust-detail-page-actions">
          <a class="cust-detail-page-icon-btn" href="${escapeHtml(formatWhatsAppUrl(c.phone))}" target="_blank" rel="noopener noreferrer" data-tooltip="Message on WhatsApp" title="Message on WhatsApp" aria-label="Message on WhatsApp">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
          </a>
          <button type="button" class="cust-detail-page-icon-btn" id="cust-copy-phone-btn" data-tooltip="Copy phone number" title="Copy phone number" aria-label="Copy phone number">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
          <a class="cust-detail-page-icon-btn" href="${escapeHtml(formatTelUrl(c.phone))}" data-tooltip="Call customer" title="Call customer" aria-label="Call customer">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
          </a>
          <button type="button" class="cust-detail-page-icon-btn" id="cust-log-note-btn" data-tooltip="Log interaction note" title="Log interaction note" aria-label="Log interaction note">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
          </button>
          <button type="button" class="cust-detail-page-icon-btn" id="cust-refresh-btn" data-tooltip="Refresh customer data" title="Refresh customer data" aria-label="Refresh customer data">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
          </button>
        </div>
      </header>
    `;
  }

  function renderKpis() {
    const c = customer;
    const orderCount = Number(c.order_count || 0);
    const deliveredCount = Number(c.delivered_count || 0);
    const rtoCount = Number(c.rto_count || 0);
    const cancelledCount = Number(c.cancelled_count || 0);
    const totalSpent = Number(c.total_spent_minor || 0);
    const aovMinor = c.aov_minor !== undefined && c.aov_minor !== null
      ? Number(c.aov_minor)
      : (orderCount > 0 ? Math.round(totalSpent / orderCount) : 0);
    const reliability = c.delivery_reliability_pct;
    const reliabilityStr = reliability !== null && reliability !== undefined
      ? `${Math.round(Number(reliability))}%`
      : '—';
    const totalRefunded = Number(c.total_refunded_minor || 0);
    const totalRtoCost = Number(c.total_rto_cost_minor || 0);
    const estContribution = Number(c.estimated_contribution_minor || 0);
    const daysSince = c.days_since_last_order;

    return `
      <section class="cust-detail-page-kpis" aria-label="Customer key metrics">
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">Total Orders</span>
          <strong class="cust-detail-page-kpi-value">${orderCount}</strong>
          <span class="cust-detail-page-kpi-sub">${deliveredCount} delivered · ${cancelledCount} cancelled</span>
        </div>
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">Total Spent &amp; AOV</span>
          <strong class="cust-detail-page-kpi-value">${escapeHtml(formatPkr(totalSpent))}</strong>
          <span class="cust-detail-page-kpi-sub">AOV: ${escapeHtml(formatPkr(aovMinor))}</span>
        </div>
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">Delivery Reliability</span>
          <strong class="cust-detail-page-kpi-value">${escapeHtml(reliabilityStr)}</strong>
          <span class="cust-detail-page-kpi-sub">${deliveredCount} delivered / ${rtoCount} RTO</span>
        </div>
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">RTO &amp; Refunds</span>
          <strong class="cust-detail-page-kpi-value ${rtoCount > 0 ? 'is-warn' : ''}">${rtoCount} RTO · ${escapeHtml(formatPkr(totalRefunded))}</strong>
          <span class="cust-detail-page-kpi-sub">RTO cost: ${escapeHtml(formatPkr(totalRtoCost))}</span>
        </div>
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">Est. Contribution</span>
          <strong class="cust-detail-page-kpi-value">${escapeHtml(formatPkr(estContribution))}</strong>
          <span class="cust-detail-page-kpi-sub">Not final net profit</span>
        </div>
        <div class="cust-detail-page-kpi-card">
          <span class="cust-detail-page-kpi-label">Last Active</span>
          <strong class="cust-detail-page-kpi-value cust-detail-page-kpi-date">${escapeHtml(formatDate(c.last_order_at))}</strong>
          <span class="cust-detail-page-kpi-sub">${daysSince !== null && daysSince !== undefined ? `${daysSince}d since last order` : 'No orders yet'}</span>
        </div>
      </section>
    `;
  }

  function renderTabs() {
    const ordersCount = getOrders().length;
    const itemsCount = getItemsPurchased().length;
    const returnsCount = getReturns().length;
    const addressesCount = getAddresses().length;
    const eventsCount = events.length;

    const tabs = [
      { key: 'overview', label: 'Overview' },
      { key: 'orders', label: 'Orders', badge: ordersCount },
      { key: 'items', label: 'Items Purchased', badge: itemsCount },
      { key: 'returns', label: 'Returns & Refunds', badge: returnsCount, danger: returnsCount > 0 },
      { key: 'addresses', label: 'Addresses', badge: addressesCount },
      { key: 'activity', label: 'Activity & Notes', badge: eventsCount },
    ];

    return `
      <nav class="cust-detail-page-tabs" role="tablist" aria-label="Customer 360 sections">
        ${tabs.map((t) => `
          <button
            type="button"
            role="tab"
            class="cust-detail-page-tab ${activeTab === t.key ? 'is-active' : ''}"
            data-tab="${t.key}"
            aria-selected="${activeTab === t.key ? 'true' : 'false'}"
          >
            <span>${escapeHtml(t.label)}</span>
            ${t.badge !== undefined ? `<span class="cust-detail-page-tab-badge ${t.danger ? 'is-danger' : ''}">${t.badge}</span>` : ''}
          </button>
        `).join('')}
      </nav>
    `;
  }

  function renderOverviewTab() {
    const c = customer;
    const d = draft || createDraftFromCustomer(c);
    const addresses = getAddresses();
    const defaultAddr = addresses.find((a) => a.is_default) || addresses[0] || null;
    const recentEvents = events.slice(0, 4);

    const paymentMix = c.payment_mix && typeof c.payment_mix === 'object' ? c.payment_mix : {};
    const topSizes = Array.isArray(c.top_sizes) ? c.top_sizes : [];
    const topColors = Array.isArray(c.top_colors) ? c.top_colors : [];
    const couponsUsed = Array.isArray(c.coupons_used) ? c.coupons_used : [];

    const formatUtm = (utm) => {
      if (!utm || typeof utm !== 'object') return '—';
      const parts = [utm.utm_source || utm.source, utm.utm_medium || utm.medium, utm.utm_campaign || utm.campaign].filter(Boolean);
      return parts.length ? parts.join(' / ') : '—';
    };

    return `
      <div class="cust-detail-page-overview-grid">
        <section class="cust-detail-page-card cust-detail-page-profile-card">
          <div class="cust-detail-page-card-head">
            <h3 class="cust-detail-page-card-title">Profile &amp; CRM</h3>
            ${dirty ? '<span class="cust-detail-page-dirty-pill">Unsaved changes</span>' : ''}
          </div>
          <form id="cust-profile-form" class="cust-detail-page-form">
            <div class="cust-detail-page-form-grid">
              <label class="cust-detail-page-field">
                <span>Full Name</span>
                <input type="text" name="full_name" value="${escapeHtml(d.full_name)}" required maxlength="200" />
              </label>
              <label class="cust-detail-page-field">
                <span>Primary Mobile Number</span>
                <input type="text" value="${escapeHtml(c.phone || '—')}" readonly aria-readonly="true" title="Primary mobile number submitted at checkout/signup" />
              </label>
              <label class="cust-detail-page-field">
                <span>Email</span>
                <input type="email" name="email" value="${escapeHtml(d.email)}" maxlength="200" placeholder="customer@example.com" />
              </label>
              <label class="cust-detail-page-field">
                <span>Alternate Phone</span>
                <input type="text" name="alternate_phone" value="${escapeHtml(d.alternate_phone)}" maxlength="50" placeholder="03XX-XXXXXXX" />
              </label>
              <label class="cust-detail-page-field">
                <span>City &amp; Province</span>
                <input type="text" value="${escapeHtml([c.city, c.province, c.postal_code].filter(Boolean).join(', ') || '—')}" readonly aria-readonly="true" />
              </label>
              <label class="cust-detail-page-field">
                <span>Latest Delivery Address</span>
                <input type="text" value="${escapeHtml([c.last_address_line1, c.last_address_line2].filter(Boolean).join(', ') || defaultAddr?.address_line1 || '—')}" readonly aria-readonly="true" />
              </label>
              <label class="cust-detail-page-field">
                <span>Risk Flag</span>
                <select name="risk_flag">
                  <option value="normal" ${d.risk_flag === 'normal' ? 'selected' : ''}>Normal</option>
                  <option value="vip" ${d.risk_flag === 'vip' ? 'selected' : ''}>VIP</option>
                  <option value="watchlist" ${d.risk_flag === 'watchlist' ? 'selected' : ''}>Watchlist</option>
                </select>
              </label>
              <label class="cust-detail-page-field">
                <span>Preferred Payment</span>
                <select name="preferred_payment_method">
                  <option value="" ${!d.preferred_payment_method ? 'selected' : ''}>Not set</option>
                  <option value="cod" ${d.preferred_payment_method === 'cod' ? 'selected' : ''}>COD</option>
                  <option value="bank_transfer" ${d.preferred_payment_method === 'bank_transfer' ? 'selected' : ''}>Bank Transfer</option>
                </select>
              </label>
              <label class="cust-detail-page-field">
                <span>Preferred Channel</span>
                <select name="preferred_channel">
                  <option value="" ${!d.preferred_channel ? 'selected' : ''}>Not set</option>
                  <option value="whatsapp" ${d.preferred_channel === 'whatsapp' ? 'selected' : ''}>WhatsApp</option>
                  <option value="phone" ${d.preferred_channel === 'phone' ? 'selected' : ''}>Phone Call</option>
                  <option value="email" ${d.preferred_channel === 'email' ? 'selected' : ''}>Email</option>
                  <option value="instagram" ${d.preferred_channel === 'instagram' ? 'selected' : ''}>Instagram</option>
                </select>
              </label>
              <label class="cust-detail-page-field">
                <span>Preferred Size</span>
                <input type="text" name="preferred_size" value="${escapeHtml(d.preferred_size)}" maxlength="32" placeholder="e.g. M, L, XL" />
              </label>
              <div class="cust-detail-page-field cust-detail-page-toggles">
                <label class="cust-detail-page-checkbox">
                  <input type="checkbox" name="cod_blocked" ${d.cod_blocked ? 'checked' : ''} />
                  <span>Block COD orders</span>
                </label>
                <label class="cust-detail-page-checkbox">
                  <input type="checkbox" name="marketing_opt_in" ${d.marketing_opt_in ? 'checked' : ''} />
                  <span>Marketing opt-in</span>
                </label>
              </div>
            </div>

            <div class="cust-detail-page-field">
              <span>Tags</span>
              <div class="cust-detail-page-tags-editor">
                <div class="cust-detail-page-tag-chips">
                  ${d.tags.length === 0
                    ? '<span class="cust-muted">No tags</span>'
                    : d.tags.map((tag, idx) => `
                      <span class="cust-detail-page-tag-chip">
                        ${escapeHtml(tag)}
                        <button type="button" class="cust-detail-page-tag-remove" data-tag-index="${idx}" title="Remove tag" aria-label="Remove tag ${escapeHtml(tag)}">×</button>
                      </span>
                    `).join('')}
                </div>
                <div class="cust-detail-page-tag-input-row">
                  <input type="text" id="cust-tag-input" value="${escapeHtml(tagInputVal)}" placeholder="Add tag and press Enter…" maxlength="40" />
                  <button type="button" class="btn btn-secondary btn-sm" id="cust-tag-add-btn">Add Tag</button>
                </div>
              </div>
            </div>

            <label class="cust-detail-page-field">
              <span>Admin Notes</span>
              <textarea name="admin_notes" rows="3" maxlength="2000" placeholder="Private internal notes about sizing, delivery preferences, or payment history…">${escapeHtml(d.admin_notes)}</textarea>
            </label>

            <div class="cust-detail-page-form-actions">
              <button type="submit" class="btn btn-primary btn-sm" id="cust-save-profile-btn" ${savingProfile ? 'disabled' : ''}>
                ${savingProfile ? 'Saving…' : 'Save Profile'}
              </button>
              ${dirty ? '<button type="button" class="btn btn-secondary btn-sm" id="cust-discard-profile-btn">Discard</button>' : ''}
            </div>
          </form>
        </section>

        <div class="cust-detail-page-side-col">
          <section class="cust-detail-page-card" id="cust-login-account-card">
            <h3 class="cust-detail-page-card-title">Customer Login Account</h3>
            <dl class="cust-detail-page-dl">
              <div>
                <dt>Status</dt>
                <dd>
                  ${c.has_account
                    ? (c.account_active !== false
                      ? '<span class="cust-detail-page-tag-pill">Active</span>'
                      : '<span class="cust-detail-page-tag-pill">Suspended</span>')
                    : '<span class="cust-muted">No login account yet</span>'}
                </dd>
              </div>
              <div><dt>Account Email</dt><dd>${escapeHtml(c.account_email || c.email || '—')}</dd></div>
              <div><dt>Last Login</dt><dd>${c.last_login_at ? escapeHtml(formatDateTime(c.last_login_at)) : 'Never'}</dd></div>
            </dl>
            ${c.has_account ? `
              <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 12px;">
                <div style="display: flex; gap: 6px;">
                  <input type="text" id="cust-reset-pwd-input" placeholder="New password (min 8 chars)" minlength="8" maxlength="128" style="flex: 1; min-width: 0;" />
                  <button type="button" class="btn btn-secondary btn-sm" id="cust-reset-pwd-btn">Reset Password</button>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" id="cust-toggle-account-btn" data-next-active="${c.account_active === false ? 'true' : 'false'}">
                  ${c.account_active === false ? 'Activate Customer Login' : 'Suspend Customer Login'}
                </button>
              </div>
            ` : ''}
          </section>

          <section class="cust-detail-page-card">
            <h3 class="cust-detail-page-card-title">Attribution &amp; Insights</h3>
            <dl class="cust-detail-page-dl">
              <div><dt>Acquisition Source</dt><dd>${escapeHtml(c.acquisition_source || '—')}</dd></div>
              <div><dt>First UTM</dt><dd>${escapeHtml(formatUtm(c.utm_first))}</dd></div>
              <div><dt>Last UTM</dt><dd>${escapeHtml(formatUtm(c.utm_last))}</dd></div>
              <div><dt>Total Discounts</dt><dd>${escapeHtml(formatPkr(c.total_discount_minor || 0))}</dd></div>
              <div>
                <dt>Coupons Used</dt>
                <dd>${couponsUsed.length ? couponsUsed.map((cp) => `<span class="cust-detail-page-tag-pill">${escapeHtml(typeof cp === 'string' ? cp : cp.code || '')}</span>`).join(' ') : '—'}</dd>
              </div>
              <div>
                <dt>Payment Mix</dt>
                <dd>${Object.keys(paymentMix).length
                  ? Object.entries(paymentMix).map(([k, v]) => `${escapeHtml(formatPaymentMethod(k))}: ${escapeHtml(String(v))}`).join(' · ')
                  : '—'}</dd>
              </div>
              <div>
                <dt>Top Sizes</dt>
                <dd>${topSizes.length ? topSizes.map((s) => escapeHtml(typeof s === 'string' ? s : `${s.size || s.label} (${s.count ?? s.qty ?? ''})`)).join(', ') : '—'}</dd>
              </div>
              <div>
                <dt>Top Colors</dt>
                <dd>${topColors.length ? topColors.map((col) => escapeHtml(typeof col === 'string' ? col : `${col.color || col.label} (${col.count ?? col.qty ?? ''})`)).join(', ') : '—'}</dd>
              </div>
            </dl>
          </section>

          <section class="cust-detail-page-card">
            <div class="cust-detail-page-card-head">
              <h3 class="cust-detail-page-card-title">Default Address</h3>
              <button type="button" class="btn btn-secondary btn-sm" id="cust-goto-addresses-btn">Manage</button>
            </div>
            ${defaultAddr ? `
              <div class="cust-detail-page-addr-preview">
                ${defaultAddr.label ? `<div class="cust-detail-page-addr-label">${escapeHtml(defaultAddr.label)}</div>` : ''}
                <div>${escapeHtml([defaultAddr.address_line1, defaultAddr.address_line2].filter(Boolean).join(', '))}</div>
                <div class="cust-muted">${escapeHtml([defaultAddr.city, defaultAddr.province, defaultAddr.postal_code].filter(Boolean).join(', '))}</div>
                ${defaultAddr.delivery_instructions ? `<div class="cust-detail-page-addr-instr">Instructions: ${escapeHtml(defaultAddr.delivery_instructions)}</div>` : ''}
                <div class="cust-detail-page-addr-stats">
                  <span>Used ${Number(defaultAddr.use_count || 1)}×</span>
                  <span>${Number(defaultAddr.delivered_count || 0)} delivered</span>
                  <span>${Number(defaultAddr.rto_count || 0)} RTO</span>
                </div>
              </div>
            ` : `
              <div class="cust-detail-page-addr-preview">
                <div>${escapeHtml([c.last_address_line1, c.last_address_line2].filter(Boolean).join(', ') || 'No saved address yet.')}</div>
                ${c.city ? `<div class="cust-muted">${escapeHtml([c.city, c.province, c.postal_code].filter(Boolean).join(', '))}</div>` : ''}
              </div>
            `}
          </section>

          <section class="cust-detail-page-card">
            <div class="cust-detail-page-card-head">
              <h3 class="cust-detail-page-card-title">Recent Activity</h3>
              <button type="button" class="btn btn-secondary btn-sm" id="cust-goto-activity-btn">All (${events.length})</button>
            </div>
            <form id="cust-quick-note-form" class="cust-detail-page-quick-note">
              <input type="text" id="cust-quick-note-input" value="${escapeHtml(quickNoteVal)}" placeholder="Quick internal note…" maxlength="280" />
              <button type="submit" class="btn btn-primary btn-sm" ${savingQuickNote ? 'disabled' : ''}>${savingQuickNote ? '…' : 'Log'}</button>
            </form>
            ${recentEvents.length === 0
              ? '<p class="cust-muted">No recorded activity yet.</p>'
              : `<ul class="cust-detail-page-mini-timeline">
                  ${recentEvents.map((ev) => `
                    <li>
                      <span class="cust-detail-page-ev-type">${escapeHtml(String(ev.event_type || 'note').replace(/_/g, ' '))}</span>
                      <span class="cust-detail-page-ev-sum">${escapeHtml(ev.summary || '')}</span>
                      <span class="cust-detail-page-ev-date">${escapeHtml(formatDate(ev.created_at))}</span>
                    </li>
                  `).join('')}
                </ul>`}
          </section>
        </div>
      </div>
    `;
  }

  function renderOrderExpandedDetails(order) {
    const lines = Array.isArray(order.lines)
      ? order.lines
      : Array.isArray(order.items)
        ? order.items
        : Array.isArray(order.order_lines)
          ? order.order_lines
          : [];
    const shipments = Array.isArray(order.shipments) ? order.shipments : [];
    const utmParts = [order.utm_source, order.utm_medium, order.utm_campaign].filter(Boolean);

    return `
      <div class="cust-detail-page-order-expand">
        <div class="cust-detail-page-order-expand-grid">
          <div>
            <h4>Line Items (${lines.length})</h4>
            ${lines.length === 0 ? '<p class="cust-muted">No line item details.</p>' : `
              <table class="cust-detail-page-subtable">
                <thead><tr><th>Item</th><th>SKU</th><th>Variant</th><th class="num">Qty</th><th class="num">Total</th></tr></thead>
                <tbody>
                  ${lines.map((ln) => `
                    <tr>
                      <td>${escapeHtml(ln.product_title || ln.title || 'Item')}</td>
                      <td><code>${escapeHtml(ln.sku || '—')}</code></td>
                      <td>${escapeHtml([ln.size, ln.color].filter(Boolean).join(' / ') || ln.variant_label || '—')}</td>
                      <td class="num">${Number(ln.quantity || ln.qty || 1)}</td>
                      <td class="num">${escapeHtml(formatPkr(ln.line_total_minor ?? ((ln.unit_price_minor || 0) * (ln.quantity || 1))))}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            `}
          </div>
          <div class="cust-detail-page-order-meta-col">
            <div class="cust-detail-page-order-meta-block">
              <h4>Pricing &amp; Payment</h4>
              <div>Subtotal: ${escapeHtml(formatPkr(order.subtotal_minor ?? order.total_minor ?? 0))}</div>
              ${order.discount_minor ? `<div>Discount: -${escapeHtml(formatPkr(order.discount_minor))}</div>` : ''}
              <div>Shipping: ${escapeHtml(formatPkr(order.shipping_fee_minor || 0))}</div>
              <div><strong>Total: ${escapeHtml(formatPkr(order.total_minor || 0))}</strong></div>
              <div>Payment: ${escapeHtml(formatPaymentMethod(order.payment_method))} (${escapeHtml(order.payment_status || '—')})</div>
              ${order.payment_receipts_count !== undefined ? `<div>Receipts uploaded: ${Number(order.payment_receipts_count)}</div>` : ''}
            </div>
            <div class="cust-detail-page-order-meta-block">
              <h4>Shipment &amp; COD</h4>
              ${shipments.length === 0 ? '<div class="cust-muted">No shipment record yet.</div>' : shipments.map((sh) => `
                <div>
                  ${escapeHtml(sh.courier_name || sh.courier || 'Courier')}
                  ${sh.tracking_number ? ` · <code>${escapeHtml(sh.tracking_number)}</code>` : ''}
                  · ${escapeHtml(sh.status || '—')}
                  ${sh.cod_remitted ? ' · COD Remitted' : ''}
                </div>
              `).join('')}
              ${order.customer_notes ? `<div class="cust-detail-page-note-quote">Note: "${escapeHtml(order.customer_notes)}"</div>` : ''}
              ${utmParts.length ? `<div class="cust-muted">UTM: ${escapeHtml(utmParts.join(' / '))}</div>` : ''}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderOrdersTab() {
    const allOrders = getOrders();
    const filtered = allOrders.filter((o) => matchesOrderFilter(o, orderFilter));

    return `
      <section class="cust-detail-page-card">
        <div class="cust-detail-page-toolbar">
          <div class="cust-filter-pills" role="group" aria-label="Filter customer orders">
            ${ORDER_FILTERS.map((f) => {
              const count = allOrders.filter((o) => matchesOrderFilter(o, f.key)).length;
              return `<button type="button" class="cust-pill ${orderFilter === f.key ? 'is-active' : ''}" data-order-filter="${f.key}">${escapeHtml(f.label)} (${count})</button>`;
            }).join('')}
          </div>
        </div>
        ${filtered.length === 0 ? '<p class="cust-muted">No orders match this filter.</p>' : `
          <div class="cust-detail-page-orders-list">
            ${filtered.map((o) => {
              const expanded = expandedOrderIds.has(String(o.id));
              return `
                <article class="cust-detail-page-order-row ${expanded ? 'is-expanded' : ''}">
                  <div class="cust-detail-page-order-summary" data-toggle-order="${escapeHtml(String(o.id))}">
                    <div class="cust-detail-page-order-main">
                      <strong>${escapeHtml(o.order_number || o.id)}</strong>
                      <span class="cust-muted">${escapeHtml(formatDateTime(o.placed_at))}</span>
                      ${buildOrderStatusBadge(o.order_status)}
                      <span class="cust-detail-page-pay-pill">${escapeHtml(formatPaymentMethod(o.payment_method))} · ${escapeHtml(o.payment_status || '—')}</span>
                    </div>
                    <div class="cust-detail-page-order-right">
                      <strong class="cust-num">${escapeHtml(formatPkr(o.total_minor || 0))}</strong>
                      <button
                        type="button"
                        class="cust-detail-page-icon-btn cust-view-order-btn"
                        data-order-id="${escapeHtml(String(o.id))}"
                        data-order-number="${escapeHtml(o.order_number || '')}"
                        data-tooltip="Open order in Orders workspace"
                        title="View Order"
                        aria-label="View Order ${escapeHtml(o.order_number || '')}"
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                      </button>
                      <span class="cust-detail-page-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
                    </div>
                  </div>
                  ${expanded ? renderOrderExpandedDetails(o) : ''}
                </article>
              `;
            }).join('')}
          </div>
        `}
      </section>
    `;
  }

  function renderItemsTab() {
    const items = getItemsPurchased();
    return `
      <section class="cust-detail-page-card">
        <h3 class="cust-detail-page-card-title">Items Purchased</h3>
        ${items.length === 0 ? '<p class="cust-muted">No purchased items recorded for this customer.</p>' : `
          <div class="cust-detail-page-table-scroll">
            <table class="cust-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>SKU</th>
                  <th>Size / Color</th>
                  <th class="num">Qty</th>
                  <th class="num">Total Spent</th>
                  <th class="num">Orders</th>
                  <th class="num">Returned</th>
                  <th>Last Ordered</th>
                </tr>
              </thead>
              <tbody>
                ${items.map((it) => `
                  <tr>
                    <td><strong>${escapeHtml(it.product_title || it.title || '—')}</strong></td>
                    <td><code>${escapeHtml(it.sku || '—')}</code></td>
                    <td>${escapeHtml([it.size, it.color].filter(Boolean).join(' / ') || '—')}</td>
                    <td class="num">${Number(it.total_qty ?? it.quantity ?? 0)}</td>
                    <td class="num">${escapeHtml(formatPkr(it.total_spent_minor || 0))}</td>
                    <td class="num">${Number(it.order_count ?? it.orders_count ?? 0)}</td>
                    <td class="num">${Number(it.returned_qty || 0)}</td>
                    <td>${escapeHtml(formatDate(it.last_ordered_at))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </section>
    `;
  }

  function renderReturnsTab() {
    const returnsList = getReturns();
    return `
      <section class="cust-detail-page-card">
        <h3 class="cust-detail-page-card-title">Returns &amp; Refunds</h3>
        ${returnsList.length === 0 ? '<p class="cust-muted">No returns or refunds for this customer.</p>' : `
          <div class="cust-detail-page-table-scroll">
            <table class="cust-table">
              <thead>
                <tr>
                  <th>Order #</th>
                  <th>Type</th>
                  <th>Reason</th>
                  <th>Status</th>
                  <th>Inspection</th>
                  <th class="num">Sellable / Damaged</th>
                  <th class="num">Refund / Adj</th>
                  <th>Reference</th>
                  <th class="num">Action</th>
                </tr>
              </thead>
              <tbody>
                ${returnsList.map((r) => `
                  <tr>
                    <td><strong>${escapeHtml(r.order_number || r.order_id || '—')}</strong></td>
                    <td>${escapeHtml(r.return_type || r.type || '—')}</td>
                    <td>${escapeHtml(r.reason || '—')}</td>
                    <td>${escapeHtml(r.status || '—')}</td>
                    <td>${escapeHtml(r.inspection_outcome || r.inspection_status || '—')}</td>
                    <td class="num">${Number(r.sellable_qty || 0)} / ${Number(r.damaged_qty || 0)}</td>
                    <td class="num">${escapeHtml(formatPkr(r.refund_amount_minor ?? r.adjustment_minor ?? 0))}</td>
                    <td>${escapeHtml(r.refund_reference || r.reference || '—')}</td>
                    <td class="num">
                      ${r.order_id ? `
                        <button
                          type="button"
                          class="cust-detail-page-icon-btn cust-view-order-btn"
                          data-order-id="${escapeHtml(String(r.order_id))}"
                          data-order-number="${escapeHtml(r.order_number || '')}"
                          data-tooltip="View Order"
                          title="View Order"
                          aria-label="View Order"
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                        </button>
                      ` : '—'}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </section>
    `;
  }

  function renderAddressesTab() {
    const addresses = getAddresses();
    return `
      <section class="cust-detail-page-card">
        <h3 class="cust-detail-page-card-title">Saved Addresses (${addresses.length})</h3>
        ${addresses.length === 0 ? '<p class="cust-muted">No saved addresses yet.</p>' : `
          <div class="cust-detail-page-addr-grid">
            ${addresses.map((addr) => {
              const isEditing = editingAddressId === String(addr.id);
              const isBusy = savingAddressId === String(addr.id);
              return `
                <article class="cust-detail-page-addr-card ${addr.is_default ? 'is-default' : ''}">
                  <div class="cust-detail-page-addr-top">
                    <div class="cust-detail-page-addr-badges">
                      <strong>${escapeHtml(addr.label || 'Saved Address')}</strong>
                      ${addr.is_default ? '<span class="cust-badge is-vip">Default</span>' : ''}
                    </div>
                    <div class="cust-detail-page-addr-actions">
                      ${!addr.is_default ? `
                        <button type="button" class="btn btn-secondary btn-sm cust-set-default-addr-btn" data-address-id="${escapeHtml(String(addr.id))}" ${isBusy ? 'disabled' : ''}>
                          Set Default
                        </button>
                      ` : ''}
                      <button type="button" class="btn btn-secondary btn-sm cust-edit-addr-btn" data-address-id="${escapeHtml(String(addr.id))}" ${isBusy ? 'disabled' : ''}>
                        ${isEditing ? 'Cancel' : 'Edit'}
                      </button>
                    </div>
                  </div>
                  <div class="cust-detail-page-addr-body">
                    <div>${escapeHtml([addr.address_line1, addr.address_line2].filter(Boolean).join(', '))}</div>
                    <div class="cust-muted">${escapeHtml([addr.city, addr.province, addr.postal_code].filter(Boolean).join(', '))}</div>
                    ${addr.delivery_instructions ? `<div class="cust-detail-page-addr-instr">Instructions: ${escapeHtml(addr.delivery_instructions)}</div>` : ''}
                  </div>
                  <div class="cust-detail-page-addr-stats">
                    <span>Used ${Number(addr.use_count || 1)}×</span>
                    <span>${Number(addr.delivered_count || 0)} delivered</span>
                    <span>${Number(addr.rto_count || 0)} RTO</span>
                    <span>Last used: ${escapeHtml(formatDate(addr.last_used_at))}</span>
                  </div>
                  ${isEditing ? `
                    <form class="cust-detail-page-addr-edit-form" data-address-id="${escapeHtml(String(addr.id))}">
                      <label class="cust-detail-page-field">
                        <span>Label</span>
                        <input type="text" name="label" value="${escapeHtml(addressEditLabel)}" maxlength="64" placeholder="Home, Office…" />
                      </label>
                      <label class="cust-detail-page-field">
                        <span>Delivery Instructions</span>
                        <input type="text" name="delivery_instructions" value="${escapeHtml(addressEditInstructions)}" maxlength="300" placeholder="Gate code, landmark, call before delivery…" />
                      </label>
                      <div class="cust-detail-page-form-actions">
                        <button type="submit" class="btn btn-primary btn-sm" ${isBusy ? 'disabled' : ''}>${isBusy ? 'Saving…' : 'Save Address'}</button>
                      </div>
                    </form>
                  ` : ''}
                </article>
              `;
            }).join('')}
          </div>
        `}
      </section>
    `;
  }

  function renderActivityTab() {
    const orders = getOrders();
    return `
      <div class="cust-detail-page-activity-grid">
        <section class="cust-detail-page-card">
          <h3 class="cust-detail-page-card-title">Log Interaction</h3>
          <form id="cust-activity-form" class="cust-detail-page-form">
            <div class="cust-detail-page-form-grid">
              <label class="cust-detail-page-field">
                <span>Type</span>
                <select name="event_type">
                  <option value="note" ${eventTypeVal === 'note' ? 'selected' : ''}>Internal Note</option>
                  <option value="whatsapp" ${eventTypeVal === 'whatsapp' ? 'selected' : ''}>WhatsApp</option>
                  <option value="call" ${eventTypeVal === 'call' ? 'selected' : ''}>Phone Call</option>
                  <option value="email" ${eventTypeVal === 'email' ? 'selected' : ''}>Email</option>
                </select>
              </label>
              <label class="cust-detail-page-field">
                <span>Related Order (optional)</span>
                <select name="order_id">
                  <option value="">None</option>
                  ${orders.map((o) => `
                    <option value="${escapeHtml(String(o.id))}" ${eventOrderIdVal === String(o.id) ? 'selected' : ''}>
                      ${escapeHtml(o.order_number || String(o.id))}
                    </option>
                  `).join('')}
                </select>
              </label>
            </div>
            <label class="cust-detail-page-field">
              <span>Summary</span>
              <input type="text" name="summary" id="cust-event-summary-input" value="${escapeHtml(eventSummaryVal)}" required maxlength="280" placeholder="Confirmed COD order via WhatsApp…" />
            </label>
            <label class="cust-detail-page-field">
              <span>Details (optional)</span>
              <textarea name="body" rows="3" placeholder="Additional context…">${escapeHtml(eventBodyVal)}</textarea>
            </label>
            <div class="cust-detail-page-form-actions">
              <button type="submit" class="btn btn-primary btn-sm" id="cust-submit-event-btn" ${savingEvent ? 'disabled' : ''}>
                ${savingEvent ? 'Logging…' : 'Log Interaction'}
              </button>
            </div>
          </form>
        </section>

        <section class="cust-detail-page-card">
          <h3 class="cust-detail-page-card-title">Timeline (${events.length})</h3>
          ${events.length === 0 ? '<p class="cust-muted">No customer events logged yet.</p>' : `
            <ul class="cust-detail-page-timeline">
              ${events.map((ev) => `
                <li class="cust-detail-page-timeline-item">
                  <div class="cust-detail-page-timeline-head">
                    <span class="cust-detail-page-ev-type">${escapeHtml(String(ev.event_type || 'note').replace(/_/g, ' '))}</span>
                    <span class="cust-muted">${escapeHtml(formatDateTime(ev.created_at))}</span>
                  </div>
                  <div class="cust-detail-page-timeline-summary">${escapeHtml(ev.summary || '')}</div>
                  ${ev.body ? `<div class="cust-detail-page-timeline-body">${escapeHtml(ev.body)}</div>` : ''}
                  ${ev.order_id ? `
                    <div class="cust-detail-page-timeline-meta">
                      <button type="button" class="btn btn-secondary btn-sm cust-view-order-btn" data-order-id="${escapeHtml(String(ev.order_id))}" data-order-number="${escapeHtml(ev.order_number || '')}">
                        Order ${escapeHtml(ev.order_number || String(ev.order_id))}
                      </button>
                    </div>
                  ` : ''}
                </li>
              `).join('')}
            </ul>
          `}
        </section>
      </div>
    `;
  }

  function renderActiveTab() {
    if (activeTab === 'orders') return renderOrdersTab();
    if (activeTab === 'items') return renderItemsTab();
    if (activeTab === 'returns') return renderReturnsTab();
    if (activeTab === 'addresses') return renderAddressesTab();
    if (activeTab === 'activity') return renderActivityTab();
    return renderOverviewTab();
  }

  function bindEvents() {
    container.querySelector('#cust-back-btn')?.addEventListener('click', () => {
      if (typeof context.canLeave === 'function' && !context.canLeave()) return;
      context.onBackToCustomers?.();
    });

    container.querySelector('#cust-copy-phone-btn')?.addEventListener('click', async () => {
      if (!customer?.phone) return;
      const ok = await copyText(customer.phone).catch(() => false);
      context.showAlert?.(ok ? `Copied ${customer.phone}` : 'Clipboard unavailable.', ok ? 'success' : 'error');
    });

    container.querySelector('#cust-log-note-btn')?.addEventListener('click', () => {
      switchTab('activity');
      const input = container.querySelector('#cust-event-summary-input');
      input?.focus?.();
    });

    container.querySelector('#cust-refresh-btn')?.addEventListener('click', () => {
      loadAll({ preserveDraft: true });
    });

    container.querySelectorAll('.cust-detail-page-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Overview form bindings
    const profileForm = container.querySelector('#cust-profile-form');
    if (profileForm) {
      profileForm.addEventListener('input', (e) => {
        const el = e.target;
        if (!el || !el.name || !draft) return;
        if (el.type === 'checkbox') {
          draft[el.name] = Boolean(el.checked);
        } else {
          draft[el.name] = el.value;
        }
        setDirtyState(true);
      });
      profileForm.addEventListener('change', (e) => {
        const el = e.target;
        if (!el || !el.name || !draft) return;
        if (el.type === 'checkbox') {
          draft[el.name] = Boolean(el.checked);
        } else {
          draft[el.name] = el.value;
        }
        setDirtyState(true);
      });
      profileForm.addEventListener('submit', handleSaveProfile);
    }

    const addTag = () => {
      const val = tagInputVal.trim();
      if (!val || !draft) return;
      if (!draft.tags.includes(val)) {
        draft.tags.push(val);
        setDirtyState(true);
      }
      tagInputVal = '';
      render();
    };

    const tagInput = container.querySelector('#cust-tag-input');
    if (tagInput) {
      tagInput.addEventListener('input', (e) => { tagInputVal = e.target.value; });
      tagInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addTag();
        }
      });
    }
    container.querySelector('#cust-tag-add-btn')?.addEventListener('click', addTag);

    container.querySelectorAll('.cust-detail-page-tag-remove').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!draft) return;
        const idx = Number(btn.dataset.tagIndex);
        if (!Number.isNaN(idx)) {
          draft.tags.splice(idx, 1);
          setDirtyState(true);
          render();
        }
      });
    });

    container.querySelector('#cust-discard-profile-btn')?.addEventListener('click', () => {
      draft = createDraftFromCustomer(customer);
      setDirtyState(false);
      render();
    });

    container.querySelector('#cust-reset-pwd-btn')?.addEventListener('click', async () => {
      const input = container.querySelector('#cust-reset-pwd-input');
      const newPwd = (input?.value || '').trim();
      if (newPwd.length < 8) {
        context.showAlert?.('Password must be at least 8 characters.', 'error');
        return;
      }
      const btn = container.querySelector('#cust-reset-pwd-btn');
      if (btn) btn.disabled = true;
      try {
        await adminResetCustomerPassword(customerId, newPwd);
        if (input) input.value = '';
        context.showAlert?.('Customer password reset and existing sessions signed out.');
        await loadAll({ preserveDraft: true });
      } catch (err) {
        context.showAlert?.(err?.message || 'Failed to reset customer password.', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    container.querySelector('#cust-toggle-account-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const nextActive = btn?.dataset?.nextActive === 'true';
      btn.disabled = true;
      try {
        await adminToggleCustomerAccount(customerId, nextActive);
        context.showAlert?.(nextActive ? 'Customer login activated.' : 'Customer login suspended.');
        await loadAll({ preserveDraft: true });
      } catch (err) {
        context.showAlert?.(err?.message || 'Failed to update account status.', 'error');
      } finally {
        btn.disabled = false;
      }
    });

    container.querySelector('#cust-goto-addresses-btn')?.addEventListener('click', () => switchTab('addresses'));
    container.querySelector('#cust-goto-activity-btn')?.addEventListener('click', () => switchTab('activity'));

    const quickNoteInput = container.querySelector('#cust-quick-note-input');
    if (quickNoteInput) {
      quickNoteInput.addEventListener('input', (e) => { quickNoteVal = e.target.value; });
    }
    container.querySelector('#cust-quick-note-form')?.addEventListener('submit', handleQuickNoteSubmit);

    // Orders tab bindings
    container.querySelectorAll('[data-order-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        orderFilter = btn.dataset.orderFilter || 'all';
        render();
      });
    });

    container.querySelectorAll('[data-toggle-order]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.cust-view-order-btn')) return;
        const oid = row.dataset.toggleOrder;
        if (!oid) return;
        if (expandedOrderIds.has(oid)) expandedOrderIds.delete(oid);
        else expandedOrderIds.add(oid);
        render();
      });
    });

    container.querySelectorAll('.cust-view-order-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const oid = btn.dataset.orderId;
        const onum = btn.dataset.orderNumber || '';
        if (oid) context.onOpenOrder?.(oid, onum);
      });
    });

    // Addresses tab bindings
    container.querySelectorAll('.cust-set-default-addr-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.addressId;
        if (aid) handleSetDefaultAddress(aid);
      });
    });

    container.querySelectorAll('.cust-edit-addr-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.addressId;
        if (!aid) return;
        if (editingAddressId === aid) {
          editingAddressId = null;
        } else {
          const addr = getAddresses().find((a) => String(a.id) === aid);
          editingAddressId = aid;
          addressEditLabel = addr?.label || '';
          addressEditInstructions = addr?.delivery_instructions || '';
        }
        render();
      });
    });

    container.querySelectorAll('.cust-detail-page-addr-edit-form').forEach((form) => {
      const labelEl = form.querySelector('input[name="label"]');
      const instrEl = form.querySelector('input[name="delivery_instructions"]');
      labelEl?.addEventListener('input', (e) => { addressEditLabel = e.target.value; });
      instrEl?.addEventListener('input', (e) => { addressEditInstructions = e.target.value; });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const aid = form.dataset.addressId;
        if (aid) handleSaveAddressEdit(aid);
      });
    });

    // Activity tab bindings
    const actForm = container.querySelector('#cust-activity-form');
    if (actForm) {
      actForm.querySelector('select[name="event_type"]')?.addEventListener('change', (e) => {
        eventTypeVal = e.target.value;
      });
      actForm.querySelector('select[name="order_id"]')?.addEventListener('change', (e) => {
        eventOrderIdVal = e.target.value;
      });
      actForm.querySelector('input[name="summary"]')?.addEventListener('input', (e) => {
        eventSummaryVal = e.target.value;
      });
      actForm.querySelector('textarea[name="body"]')?.addEventListener('input', (e) => {
        eventBodyVal = e.target.value;
      });
      actForm.addEventListener('submit', handleActivitySubmit);
    }
  }

  function render() {
    if (!isAlive()) return;
    if (loading) {
      container.innerHTML = `
        <div class="cust-detail-page-workspace">
          <div class="cust-detail-page-loading">Loading customer 360° profile…</div>
        </div>
      `;
      return;
    }
    if (error || !customer) {
      container.innerHTML = `
        <div class="cust-detail-page-workspace">
          <div class="cust-detail-page-error">
            <p>${escapeHtml(error || 'Customer not found.')}</p>
            <div class="cust-detail-page-error-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="cust-error-back-btn">Back to Customers</button>
              <button type="button" class="btn btn-primary btn-sm" id="cust-error-retry-btn">Retry</button>
            </div>
          </div>
        </div>
      `;
      container.querySelector('#cust-error-back-btn')?.addEventListener('click', () => {
        context.onBackToCustomers?.();
      });
      container.querySelector('#cust-error-retry-btn')?.addEventListener('click', () => {
        loadAll();
      });
      return;
    }

    container.innerHTML = `
      <div class="cust-detail-page-workspace">
        ${renderHeader()}
        ${renderKpis()}
        ${renderTabs()}
        <div class="cust-detail-page-panel">
          ${renderActiveTab()}
        </div>
      </div>
    `;
    bindEvents();
  }

  loadAll();

  return {
    destroy() {
      destroyed = true;
      setDirtyState(false);
    },
  };
}
