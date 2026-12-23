import {
  fetchAdminCustomers,
  fetchAdminCustomerTags,
} from '../../utils/api.js';
import { adminPath } from '../../utils/adminRouting.js';
import { formatPkr } from '../../utils/money.js';
import { fmtDateText, fmtPhoneText } from '../../utils/adminFormat.js';
import { escapeHtml } from '../../utils/dom.js';
import {
  ADMIN_BATCH_SIZE,
  dedupeAppendById,
  renderLoadMoreBar,
  scrollToElementTop,
} from '../../utils/adminLoadMore.js';

function formatDateTime(iso) {
  return fmtDateText(iso);
}

function formatWhatsAppUrl(phone) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return '#';
  const intl = digits.startsWith('0') ? `92${digits.slice(1)}` : digits;
  return `https://wa.me/${intl}`;
}

function riskBadgeHtml(flag) {
  if (flag === 'vip') {
    return '<span class="cust-badge is-vip">VIP</span>';
  }
  if (flag === 'watchlist') {
    return '<span class="cust-badge is-watchlist">Watchlist</span>';
  }
  return '<span class="cust-badge is-normal">Normal</span>';
}

function zoneBadgeHtml(zone) {
  return zone === 'karachi'
    ? '<span class="cust-zone-pill is-khi">Karachi</span>'
    : '<span class="cust-zone-pill is-other">Other City</span>';
}

function formatReliability(customer) {
  if (customer?.delivery_reliability_pct != null && Number.isFinite(Number(customer.delivery_reliability_pct))) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(customer.delivery_reliability_pct))));
    return { label: `${pct}%`, pct };
  }
  const orders = Number(customer?.order_count || 0);
  const delivered = Number(customer?.delivered_count || 0);
  if (orders <= 0) return { label: '—', pct: null };
  const pct = Math.max(0, Math.min(100, Math.round((delivered / orders) * 100)));
  return { label: `${pct}%`, pct };
}

export function mountCustomersDirectory(container, { isCurrent, onOpenOrder: _onOpenOrder, onSelectCustomer, onNavigatePath, showAlert }) {
  const urlParams = typeof window !== 'undefined' && window.location?.search
    ? new URLSearchParams(window.location.search)
    : new URLSearchParams();
  const initialRisk = urlParams.get('risk') || urlParams.get('filter') || 'all';
  const validFilters = new Set(['all', 'repeat', 'karachi', 'other_cities', 'vip', 'watchlist']);
  const state = {
    search: urlParams.get('q') || '',
    filter: validFilters.has(initialRisk) ? initialRisk : 'all', // all | repeat | karachi | other_cities | vip | watchlist
    sort: 'last_order', // last_order | total_spent | orders | rto
    codBlocked: false,
    hasRto: false,
    marketingOptIn: false,
    tag: '',
    availableTags: [],
    page: 1,
    pageSize: ADMIN_BATCH_SIZE,
    items: [],
    total: 0,
    loadingMore: false,
    kpis: {
      total_customers: 0,
      repeat_customers: 0,
      karachi_customers: 0,
      other_city_customers: 0,
      vip_customers: 0,
      watchlist_customers: 0,
    },
    loadingList: true,
    error: null,
  };

  let listReqSeq = 0;
  let searchTimer = null;

  function queryParamsFromFilter() {
    const params = {
      search: state.search,
      sort: state.sort,
      page: state.page,
      pageSize: state.pageSize,
    };
    if (state.filter === 'repeat') params.repeatOnly = true;
    if (state.filter === 'karachi') params.cityZone = 'karachi';
    if (state.filter === 'other_cities') params.cityZone = 'other_cities';
    if (state.filter === 'vip') params.riskFlag = 'vip';
    if (state.filter === 'watchlist') params.riskFlag = 'watchlist';
    if (state.codBlocked) params.codBlocked = true;
    if (state.hasRto) params.hasRto = true;
    if (state.marketingOptIn) params.marketingOptIn = true;
    if (state.tag) params.tag = state.tag;
    return params;
  }

  function buildExportCsvUrl() {
    const query = new URLSearchParams();
    if (state.search && state.search.trim()) query.set('search', state.search.trim());
    if (state.filter === 'repeat') query.set('repeat_only', 'true');
    if (state.filter === 'karachi') query.set('city_zone', 'karachi');
    if (state.filter === 'other_cities') query.set('city_zone', 'other_cities');
    if (state.filter === 'vip') query.set('risk_flag', 'vip');
    if (state.filter === 'watchlist') query.set('risk_flag', 'watchlist');
    if (state.codBlocked) query.set('cod_blocked', 'true');
    if (state.hasRto) query.set('has_rto', 'true');
    if (state.marketingOptIn) query.set('marketing_opt_in', 'true');
    if (state.tag) query.set('tag', state.tag);
    if (state.sort) query.set('sort', state.sort);
    const qs = query.toString();
    return qs ? `/api/v1/admin/customers/export.csv?${qs}` : '/api/v1/admin/customers/export.csv';
  }

  function openCustomer(customerId) {
    if (!customerId) return;
    if (typeof onSelectCustomer === 'function') {
      onSelectCustomer(customerId);
      return;
    }
    const target = adminPath(`customers/${encodeURIComponent(customerId)}`);
    if (typeof onNavigatePath === 'function') {
      onNavigatePath(target);
    } else if (typeof window !== 'undefined' && window.history?.pushState) {
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  async function loadTags() {
    try {
      const res = await fetchAdminCustomerTags?.();
      if (!isCurrent()) return;
      const tags = Array.isArray(res) ? res : (Array.isArray(res?.tags) ? res.tags : []);
      state.availableTags = tags.map(t => (typeof t === 'string' ? t : (t?.tag || t?.name || ''))).filter(Boolean);
      render();
    } catch {
      // Tag list is optional; ignore failures so directory stays usable.
    }
  }

  async function loadCustomers({ append = false } = {}) {
    const seq = ++listReqSeq;
    if (append) {
      state.loadingMore = true;
      updateFooterOnly();
    } else {
      state.page = 1;
      state.loadingList = true;
      state.error = null;
      render();
    }
    try {
      const targetPage = append ? state.page + 1 : 1;
      const res = await fetchAdminCustomers({ ...queryParamsFromFilter(), page: targetPage, pageSize: ADMIN_BATCH_SIZE });
      if (!isCurrent() || seq !== listReqSeq) return;
      const incoming = Array.isArray(res?.items) ? res.items : [];
      state.total = Number(res?.total || 0);
      if (res?.kpis) state.kpis = res.kpis;
      if (append) {
        state.page = targetPage;
        const { merged, added } = dedupeAppendById(state.items, incoming);
        state.items = merged;
        state.loadingMore = false;
        const tbody = container.querySelector('#cust-table-body');
        if (tbody && added.length) {
          const rowHost = document.createElement('tbody');
          rowHost.innerHTML = added.map(renderCustomerRowHtml).join('');
          wireCustomerRows(rowHost);
          tbody.append(...rowHost.children);
        }
        updateFooterOnly();
      } else {
        state.items = incoming;
        state.loadingList = false;
        render();
      }
    } catch (err) {
      if (!isCurrent() || seq !== listReqSeq) return;
      state.loadingList = false;
      state.loadingMore = false;
      if (!append) {
        state.error = err?.message || 'Failed to load customers.';
        render();
      } else {
        showAlert?.(err?.message || 'Failed to load more customers.');
        updateFooterOnly();
      }
    }
  }

  function renderCustomerRowHtml(c) {
    const rel = formatReliability(c);
    const relClass = rel.pct === null ? '' : (rel.pct >= 85 ? 'is-good' : (rel.pct >= 60 ? 'is-warn' : 'is-bad'));
    return `
      <tr class="cust-row is-clickable az-virtual-row" data-customer-id="${escapeHtml(c.id)}" role="button" tabindex="0">
        <td>
          <div class="cust-name">${escapeHtml(c.full_name)}</div>
          <div class="cust-sub">${c.email ? escapeHtml(c.email) : `Last: ${formatDateTime(c.last_order_at)}`}</div>
        </td>
        <td>
          <div class="cust-phone">${escapeHtml(fmtPhoneText(c.phone))}</div>
          <div class="cust-sub">${escapeHtml(c.city || '—')} ${zoneBadgeHtml(c.city_zone)}</div>
        </td>
        <td class="cust-num">
          <strong>${c.order_count}</strong>
          ${c.rto_count > 0 ? `<span class="cust-rto-tag">${c.rto_count} RTO</span>` : ''}
        </td>
        <td class="cust-num">
          <span class="cust-reliability-pill ${relClass}" data-tooltip="Delivery reliability">${escapeHtml(rel.label)}</span>
        </td>
        <td class="cust-num">${formatPkr(c.total_spent_minor)}</td>
        <td>
          ${riskBadgeHtml(c.risk_flag)}
          ${c.cod_blocked ? '<span class="cust-badge is-watchlist" style="margin-left:4px;">COD Blocked</span>' : ''}
        </td>
        <td>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="cust-icon-btn cust-copy-phone-btn" data-copy-phone="${escapeHtml(c.phone)}" data-tooltip="Copy mobile number" title="Copy phone" aria-label="Copy mobile number for ${escapeHtml(c.full_name)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <a class="cust-icon-btn cust-wa-link" href="${escapeHtml(formatWhatsAppUrl(c.phone))}" target="_blank" rel="noopener noreferrer" data-tooltip="Message on WhatsApp" title="WhatsApp" aria-label="Message ${escapeHtml(c.full_name)} on WhatsApp">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
            </a>
          </div>
        </td>
      </tr>
    `;
  }

  function wireCustomerRows(scopeEl) {
    scopeEl.querySelectorAll('.cust-row').forEach(row => {
      const open = () => {
        const id = row.dataset.customerId;
        if (id) openCustomer(id);
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });

    scopeEl.querySelectorAll('.cust-copy-phone-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const phone = btn.dataset.copyPhone;
        if (!phone) return;
        try {
          await navigator.clipboard.writeText(phone);
          showAlert?.(`Copied ${phone}`);
        } catch {
          showAlert?.(phone);
        }
      });
    });

    scopeEl.querySelectorAll('.cust-wa-link').forEach(link => {
      link.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    });
  }

  function updateFooterOnly() {
    const footer = container.querySelector('#cust-load-more-footer');
    if (!footer) return;
    footer.innerHTML = renderLoadMoreBar({
      shown: state.items.length,
      total: state.total,
      batchSize: ADMIN_BATCH_SIZE,
      loading: state.loadingMore,
      noun: 'customers',
      buttonId: 'cust-load-more-btn',
      resetId: 'cust-collapse-btn',
      topId: 'cust-top-btn',
    });
    footer.querySelector('#cust-load-more-btn')?.addEventListener('click', () => {
      if (!state.loadingMore && state.items.length < state.total) {
        loadCustomers({ append: true });
      }
    });
    footer.querySelector('#cust-collapse-btn')?.addEventListener('click', () => {
      loadCustomers({ append: false });
      scrollToElementTop(container);
    });
    footer.querySelector('#cust-top-btn')?.addEventListener('click', () => scrollToElementTop(container));
  }

  function render() {
    if (!isCurrent()) return;
    const k = state.kpis;
    const activeSearch = container.querySelector('#cust-search-input');
    const searchHadFocus = activeSearch && document.activeElement === activeSearch;
    const selStart = activeSearch?.selectionStart ?? null;

    const filterPills = [
      { id: 'all', label: `All (${k.total_customers})` },
      { id: 'repeat', label: `Repeat (${k.repeat_customers})` },
      { id: 'karachi', label: `Karachi (${k.karachi_customers})` },
      { id: 'other_cities', label: `Other Cities (${k.other_city_customers})` },
      { id: 'vip', label: `VIP (${k.vip_customers})` },
      { id: 'watchlist', label: `Watchlist (${k.watchlist_customers})` },
    ];

    const exportUrl = buildExportCsvUrl();

    let listBody = '';
    if (state.loadingList && state.items.length === 0) {
      listBody = '<div class="cust-empty">Loading customers…</div>';
    } else if (state.error) {
      listBody = `<div class="cust-empty">${escapeHtml(state.error)}</div>`;
    } else if (state.items.length === 0) {
      listBody = '<div class="cust-empty">No customers match this search or filter.</div>';
    } else {
      listBody = `
        <div class="cust-table-wrap">
          <table class="cust-table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Phone &amp; City</th>
                <th>Orders</th>
                <th>Reliability</th>
                <th>Spent</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="cust-table-body">
              ${state.items.map(renderCustomerRowHtml).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="cust-workspace">
        <div class="cust-kpi-strip">
          <div class="cust-kpi-card"><span>Total Customers</span><strong>${k.total_customers}</strong></div>
          <div class="cust-kpi-card"><span>Repeat Buyers</span><strong>${k.repeat_customers}</strong></div>
          <div class="cust-kpi-card"><span>Karachi</span><strong>${k.karachi_customers}</strong></div>
          <div class="cust-kpi-card"><span>Other Cities</span><strong>${k.other_city_customers}</strong></div>
        </div>

        <div class="cust-toolbar">
          <div class="cust-filter-pills" role="tablist" aria-label="Customer filters">
            ${filterPills.map(p => `
              <button type="button" class="cust-pill ${state.filter === p.id ? 'is-active' : ''}" data-filter="${p.id}">${escapeHtml(p.label)}</button>
            `).join('')}
          </div>
          <div class="cust-search-wrap" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <input type="search" id="cust-search-input" class="admin-input" placeholder="Search name, 03..., city, email" value="${escapeHtml(state.search)}" aria-label="Search customers">
            <select id="cust-sort-select" class="admin-input" aria-label="Sort customers">
              <option value="last_order" ${state.sort === 'last_order' ? 'selected' : ''}>Sort: Last Order</option>
              <option value="total_spent" ${state.sort === 'total_spent' ? 'selected' : ''}>Sort: Total Spent</option>
              <option value="orders" ${state.sort === 'orders' ? 'selected' : ''}>Sort: Orders</option>
              <option value="rto" ${state.sort === 'rto' ? 'selected' : ''}>Sort: RTO</option>
            </select>
            <a id="cust-export-csv" class="cust-icon-btn" href="${escapeHtml(exportUrl)}" download="customers.csv" data-tooltip="Export filtered customers as CSV" title="Export CSV" aria-label="Export CSV">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </a>
          </div>
        </div>

        <div class="cust-toolbar cust-toolbar-secondary" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button type="button" id="cust-filter-cod-blocked" class="cust-pill ${state.codBlocked ? 'is-active' : ''}" aria-pressed="${state.codBlocked ? 'true' : 'false'}">COD Blocked</button>
          <button type="button" id="cust-filter-has-rto" class="cust-pill ${state.hasRto ? 'is-active' : ''}" aria-pressed="${state.hasRto ? 'true' : 'false'}">Has RTO</button>
          <button type="button" id="cust-filter-marketing-optin" class="cust-pill ${state.marketingOptIn ? 'is-active' : ''}" aria-pressed="${state.marketingOptIn ? 'true' : 'false'}">Marketing Opt-In</button>
          <select id="cust-tag-filter" class="admin-input" aria-label="Filter by customer tag">
            <option value="">All Tags</option>
            ${state.availableTags.map(tag => `
              <option value="${escapeHtml(tag)}" ${state.tag === tag ? 'selected' : ''}>${escapeHtml(tag)}</option>
            `).join('')}
          </select>
        </div>

        <div class="cust-list-pane">
          ${listBody}
          <div id="cust-load-more-footer"></div>
        </div>
      </div>
    `;

    const newSearch = container.querySelector('#cust-search-input');
    if (searchHadFocus && newSearch) {
      newSearch.focus();
      if (selStart !== null) newSearch.setSelectionRange(selStart, selStart);
    }

    newSearch?.addEventListener('input', () => {
      state.search = newSearch.value;
      state.page = 1;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        loadCustomers();
      }, 280);
    });

    container.querySelectorAll('.cust-pill[data-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter || 'all';
        state.page = 1;
        loadCustomers();
      });
    });

    container.querySelector('#cust-sort-select')?.addEventListener('change', (e) => {
      state.sort = e.target.value || 'last_order';
      state.page = 1;
      loadCustomers();
    });

    container.querySelector('#cust-filter-cod-blocked')?.addEventListener('click', () => {
      state.codBlocked = !state.codBlocked;
      state.page = 1;
      loadCustomers();
    });

    container.querySelector('#cust-filter-has-rto')?.addEventListener('click', () => {
      state.hasRto = !state.hasRto;
      state.page = 1;
      loadCustomers();
    });

    container.querySelector('#cust-filter-marketing-optin')?.addEventListener('click', () => {
      state.marketingOptIn = !state.marketingOptIn;
      state.page = 1;
      loadCustomers();
    });

    container.querySelector('#cust-tag-filter')?.addEventListener('change', (e) => {
      state.tag = e.target.value || '';
      state.page = 1;
      loadCustomers();
    });

    wireCustomerRows(container);
    updateFooterOnly();
  }

  loadTags();
  loadCustomers();

  return {
    destroy() {
      clearTimeout(searchTimer);
    },
  };
}
