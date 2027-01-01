import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { formatPkr } from '../../utils/money.js';
import { fmtCount, fmtDateTimeText, fmtLabelText, fmtMoney } from '../../utils/adminFormat.js';
import {
  fetchAdminOverviewDashboard,
  fetchOverviewCodReceivables,
  fetchOverviewFunnelProducts,
  fetchOverviewRtoDiagnostics,
} from '../../utils/api.js';
import { azSectionCard, azStatusBadge } from './AdminKit.js';

const PRESET_OPTIONS = [
  ['today', 'Today'],
  ['7d', '7D'],
  ['30d', '30D'],
  ['this_month', 'This Month'],
  ['last_month', 'Last Month'],
  ['all_time', 'All Time'],
];

const PIPELINE_COLORS = {
  placed: '#FBBF24',
  confirmed: '#818CF8',
  dispatched: '#38BDF8',
  delivered: '#34D399',
  rto: '#F87171',
  cancelled: '#6B7280',
};

function deltaBadgeHtml(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return '';
  const n = Number(pct);
  const cls = n > 0 ? 'is-up' : n < 0 ? 'is-down' : 'is-flat';
  const sign = n > 0 ? '+' : '';
  return `<span class="ovw-delta ${cls}">${sign}${n.toFixed(1)}% vs prev</span>`;
}

function buildDailyTrendSvg(points, metricMode = 'revenue') {
  if (!points || !points.length) {
    return '<div class="ovw-empty-chart">No daily order activity in this period yet.</div>';
  }
  const W = 680;
  const H = 210;
  const padL = 12;
  const padR = 12;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = points.map(p => (metricMode === 'revenue' ? p.booked_minor : p.booked_orders));
  const delivVals = points.map(p => (metricMode === 'revenue' ? p.delivered_minor : p.delivered_orders));
  const maxVal = Math.max(1, ...vals, ...delivVals);
  const stepW = plotW / points.length;
  const barW = Math.max(4, Math.min(22, stepW * 0.62));

  const bars = points.map((p, idx) => {
    const v = metricMode === 'revenue' ? p.booked_minor : p.booked_orders;
    const h = Math.max(2, Math.round((v / maxVal) * plotH));
    const x = padL + idx * stepW + (stepW - barW) / 2;
    const y = padT + plotH - h;
    const tip = `${p.label}: Booked ${formatPkr(p.booked_minor)} (${p.booked_orders}) · Delivered ${formatPkr(p.delivered_minor)} (${p.delivered_orders})${p.rto_count ? ` · RTO ${p.rto_count}` : ''}`;
    return `
      <g class="ovw-bar-group" data-trend-date="${escapeHtml(p.date)}" data-tooltip="${escapeHtml(tip)}" tabindex="0" role="button" aria-label="View orders on ${escapeHtml(p.label)}">
        <rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${plotH}" fill="transparent"></rect>
        <rect class="ovw-trend-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h}" rx="3"></rect>
      </g>
    `;
  }).join('');

  const linePts = points.map((p, idx) => {
    const v = metricMode === 'revenue' ? p.delivered_minor : p.delivered_orders;
    const x = padL + idx * stepW + stepW / 2;
    const y = padT + plotH - Math.round((v / maxVal) * plotH);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const tickEvery = Math.max(1, Math.ceil(points.length / 6));
  const xLabels = points.map((p, idx) => {
    if (idx % tickEvery !== 0 && idx !== points.length - 1) return '';
    const x = padL + idx * stepW + stepW / 2;
    return `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" class="ovw-svg-label">${escapeHtml(p.label)}</text>`;
  }).join('');

  const gridLines = [0.25, 0.5, 0.75, 1].map(frac => {
    const y = padT + plotH * (1 - frac);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="ovw-svg-grid" />`;
  }).join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" class="ovw-svg-chart" role="img" aria-label="Daily trend chart">
      ${gridLines}
      ${bars}
      <polyline points="${linePts}" fill="none" stroke="#34D399" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" pointer-events="none" />
      ${xLabels}
    </svg>
  `;
}

function buildWaterfallHtml(bars) {
  if (!bars || !bars.length) return '';
  const maxAbs = Math.max(1, ...bars.map(b => Math.abs(b.amount_minor || 0)));
  return `
    <div class="ovw-waterfall">
      ${bars.map(b => {
        const pct = Math.max(4, Math.round((Math.abs(b.amount_minor || 0) / maxAbs) * 100));
        const isNeg = b.amount_minor < 0 || b.kind === 'negative';
        const toneCls = b.kind === 'subtotal' ? 'is-sub' : b.kind === 'total' ? (b.amount_minor >= 0 ? 'is-pos' : 'is-neg') : (isNeg ? 'is-neg' : 'is-pos');
        return `
          <button type="button" class="ovw-wf-row" data-teleport="${escapeHtml(b.target_section)}">
            <span class="ovw-wf-label">${escapeHtml(b.label)}</span>
            <span class="ovw-wf-track">
              <span class="ovw-wf-fill ${toneCls}" style="width: ${pct}%;"></span>
            </span>
            <span class="ovw-wf-val az-num ${toneCls}">${escapeHtml(formatPkr(b.amount_minor || 0))}</span>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

export function mountOverviewCommandCenter(
  container,
  {
    isCurrent = () => true,
    ownerPreferences = null,
    onTeleport,
    onOpenOrder,
    onSelectCustomer,
    onSelectSupplier,
    onSelectSupplierLedger,
    onOpenInventoryDetail,
    onOpenRemit,
    showAlert = () => {},
  } = {},
) {
  let alive = true;
  let preset = '30d';
  let trendMode = 'revenue'; // 'revenue' | 'orders'
  let data = null;
  let loading = true;
  let error = null;
  let activeDrawer = null; // null | { kind, title, loading, payload, error, courierFilter }

  const current = () => alive && isCurrent();

  function teleport(target) {
    if (!target) return;
    if (target.startsWith('reports:')) {
      const section = target.slice('reports:'.length);
      const q = new URLSearchParams();
      if (preset && preset !== 'custom') q.set('preset', preset);
      if (data?.start_date) q.set('start_date', data.start_date);
      if (data?.end_date) q.set('end_date', data.end_date);
      q.set('section', section);
      onTeleport?.(`reports?${q.toString()}`);
      return;
    }
    onTeleport?.(target);
  }

  function periodQuery(extra = {}) {
    const q = new URLSearchParams();
    if (preset && preset !== 'all_time' && preset !== 'custom') q.set('preset', preset);
    if (data?.start_date && preset !== 'all_time') q.set('start_date', data.start_date);
    if (data?.end_date && preset !== 'all_time') q.set('end_date', data.end_date);
    for (const [k, v] of Object.entries(extra)) {
      if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
    }
    const str = q.toString();
    return str ? `?${str}` : '';
  }

  async function load() {
    loading = true;
    error = null;
    render();
    try {
      const res = await fetchAdminOverviewDashboard({ preset });
      if (!current()) return;
      data = res;
      loading = false;
      render();
    } catch (err) {
      if (!current()) return;
      loading = false;
      error = err;
      render();
    }
  }

  async function openDrawer(kind, opts = {}) {
    activeDrawer = { kind, title: opts.title || 'Breakdown', loading: true, payload: null, error: null, courierFilter: opts.courier || null };
    render();
    try {
      let payload = null;
      if (kind === 'cod') {
        payload = await fetchOverviewCodReceivables({ courier: opts.courier || null });
      } else if (kind === 'funnel') {
        payload = await fetchOverviewFunnelProducts({ preset });
      } else if (kind === 'rto') {
        payload = await fetchOverviewRtoDiagnostics({ preset });
      } else if (kind === 'payables') {
        payload = { suppliers: data?.supplier_summaries || [], total_minor: data?.kpis?.supplier_payables_outstanding_minor || 0 };
      }
      if (!current() || activeDrawer?.kind !== kind) return;
      activeDrawer = { ...activeDrawer, loading: false, payload };
      render();
    } catch (err) {
      if (!current() || activeDrawer?.kind !== kind) return;
      activeDrawer = { ...activeDrawer, loading: false, error: err };
      render();
    }
  }

  function renderDrawerHtml() {
    if (!activeDrawer) return '';
    let bodyHtml = '<div class="az-detail-loading">Loading breakdown…</div>';
    if (activeDrawer.error) {
      bodyHtml = `<p class="az-muted">${escapeHtml(activeDrawer.error.message || 'Unable to load breakdown.')}</p>`;
    } else if (!activeDrawer.loading && activeDrawer.payload) {
      const p = activeDrawer.payload;
      if (activeDrawer.kind === 'cod') {
        bodyHtml = `
          <div class="ovw-drawer-summary">
            <div><span>Total Unremitted COD</span><strong>${escapeHtml(formatPkr(p.total_outstanding_minor || 0))}</strong></div>
            <div><span>Delivered Shipments</span><strong>${fmtCount(p.total_shipments || 0)}</strong></div>
          </div>
          ${p.by_courier?.length ? `
            <div class="ovw-drawer-chips">
              <button type="button" class="az-filter-pill ${!activeDrawer.courierFilter ? 'is-active' : ''}" data-cod-courier="">All couriers</button>
              ${p.by_courier.map(c => `
                <button type="button" class="az-filter-pill ${activeDrawer.courierFilter === c.courier_code ? 'is-active' : ''}" data-cod-courier="${escapeHtml(c.courier_code)}">
                  ${escapeHtml(c.courier_code.toUpperCase())} (${c.unremitted_cod_count} · ${escapeHtml(formatPkr(c.unremitted_cod_minor))})
                </button>
              `).join('')}
            </div>
          ` : ''}
          ${p.shipments?.length ? `
            <div class="ovw-drawer-list">
              ${p.shipments.map(s => `
                <div class="ovw-drawer-item">
                  <div>
                    <button type="button" class="invd-entity-link az-mono" data-drawer-order="${escapeHtml(s.order_id)}">#${escapeHtml(s.order_number)}</button>
                    <span class="ovw-badge-courier">${escapeHtml(s.courier_code.toUpperCase())}</span>
                    <div class="invd-sub-meta">${escapeHtml(s.customer_name)} · ${escapeHtml(s.city)} · Track: ${escapeHtml(s.tracking_number)}</div>
                    <div class="invd-sub-meta">${s.delivered_at ? `Delivered ${escapeHtml(fmtDateTimeText(s.delivered_at))}` : ''}</div>
                  </div>
                  <div class="ovw-drawer-item-right">
                    <strong class="az-num">${escapeHtml(formatPkr(s.outstanding_minor))}</strong>
                    <button type="button" class="btn btn-primary ovw-remit-btn" data-remit-shipment="${escapeHtml(s.shipment_id)}">Remit COD</button>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<p class="az-empty-inline">All delivered COD shipments have been remitted.</p>'}
        `;
      } else if (activeDrawer.kind === 'payables') {
        const list = p.suppliers || [];
        bodyHtml = `
          <div class="ovw-drawer-summary">
            <div><span>Total Supplier Payables</span><strong>${escapeHtml(formatPkr(p.total_minor || 0))}</strong></div>
            <div><span>Active Vendors</span><strong>${fmtCount(list.length)}</strong></div>
          </div>
          ${list.length ? `
            <div class="ovw-drawer-list">
              ${list.map(s => `
                <div class="ovw-drawer-item">
                  <div>
                    <button type="button" class="invd-entity-link" data-drawer-supplier="${escapeHtml(s.handle)}">${escapeHtml(s.name)}</button>
                    <div class="invd-sub-meta az-mono">@${escapeHtml(s.handle)} · ${s.active_skus} SKUs · ${s.physical_units} physical units</div>
                  </div>
                  <div class="ovw-drawer-item-right">
                    <strong class="az-num">${escapeHtml(formatPkr(s.payable_outstanding_minor))}</strong>
                    <button type="button" class="btn btn-secondary" data-drawer-ledger="${escapeHtml(s.handle)}">Open Ledger</button>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<p class="az-empty-inline">No external supplier payables recorded.</p>'}
        `;
      } else if (activeDrawer.kind === 'rto') {
        bodyHtml = `
          <div class="ovw-drawer-summary">
            <div><span>RTO Rate</span><strong>${Number(p.rto_rate_percent || 0).toFixed(1)}%</strong></div>
            <div><span>RTO Freight Borne</span><strong>${escapeHtml(formatPkr(p.rto_freight_minor || 0))}</strong></div>
          </div>
          <div class="ovw-drawer-section">
            <h4>By City</h4>
            ${p.by_city?.length ? p.by_city.map(c => `
              <div class="ovw-drawer-kv"><span>${escapeHtml(c.city)}</span><span class="az-num">${c.rto_count} RTO (${c.rto_rate_pct}%) · ${escapeHtml(formatPkr(c.rto_freight_minor))}</span></div>
            `).join('') : '<p class="az-empty-inline">No RTO shipments in this period.</p>'}
          </div>
          <div class="ovw-drawer-section">
            <h4>By Reason</h4>
            ${p.by_reason?.length ? p.by_reason.map(r => `
              <div class="ovw-drawer-kv"><span>${escapeHtml(r.reason)}</span><span class="az-num">${r.count}× · ${escapeHtml(formatPkr(r.freight_minor))}</span></div>
            `).join('') : '<p class="az-empty-inline">No RTO reasons logged.</p>'}
          </div>
          <div style="margin-top: 14px;">
            <button type="button" class="btn btn-primary" data-drawer-teleport="orders?status=rto">View All RTO Orders →</button>
          </div>
        `;
      } else if (activeDrawer.kind === 'funnel') {
        const k = data?.kpis || {};
        bodyHtml = `
          <div class="ovw-drawer-summary">
            <div><span>Unique Visitors</span><strong>${fmtCount(k.unique_visitors || 0)}</strong></div>
            <div><span>Conversion Rate</span><strong>${Number(k.conversion_rate_pct || 0).toFixed(2)}%</strong></div>
          </div>
          <div class="ovw-drawer-chips">
            <button type="button" class="btn btn-secondary" data-drawer-teleport="customers">All Customers (${fmtCount(k.total_customers || 0)})</button>
            <button type="button" class="btn btn-secondary" data-drawer-teleport="customers?risk=vip">VIP (${fmtCount(k.vip_customers || 0)})</button>
            <button type="button" class="btn btn-secondary" data-drawer-teleport="customers?risk=watchlist">Watchlist (${fmtCount(k.watchlist_customers || 0)})</button>
          </div>
          <h4 style="margin: 12px 0 8px; font-size: 0.85rem;">Product Funnel Performance</h4>
          ${p.products?.length ? `
            <div class="ovw-drawer-list">
              ${p.products.map(pr => `
                <div class="ovw-drawer-item">
                  <div class="inv-prod-cell">
                    <img class="inv-thumb" src="${escapeHtml(sanitizeMediaUrl(pr.image_url, '/images/storefront-empty.svg'))}" alt="" width="34" height="42" />
                    <div>
                      ${pr.primary_supplier_variant_id
                        ? `<button type="button" class="invd-entity-link" data-drawer-inv="${escapeHtml(pr.primary_supplier_variant_id)}">${escapeHtml(pr.product_title)}</button>`
                        : `<strong>${escapeHtml(pr.product_title)}</strong>`}
                      <div class="invd-sub-meta">${pr.views} views → ${pr.add_to_cart} cart (${pr.view_to_cart_pct}%) → ${pr.orders_count} orders (${pr.view_to_order_pct}%)</div>
                    </div>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<p class="az-empty-inline">Product funnel events will populate automatically as visitors browse the storefront.</p>'}
        `;
      }
    }

    return `
      <div class="ovw-drawer-backdrop" id="ovw-drawer-backdrop" role="dialog" aria-modal="true">
        <div class="ovw-drawer-panel">
          <div class="ovw-drawer-header">
            <h3>${escapeHtml(activeDrawer.title)}</h3>
            <button type="button" class="ovw-drawer-close" id="ovw-drawer-close" aria-label="Close breakdown">✕</button>
          </div>
          <div class="ovw-drawer-body">${bodyHtml}</div>
        </div>
      </div>
    `;
  }

  function render() {
    if (!current()) return;

    if (loading && !data) {
      container.innerHTML = `<div class="az-detail-loading">Loading Overview Command Center…</div>`;
      return;
    }

    if (error && !data) {
      container.innerHTML = `
        <div class="az-section-card">
          <h3>Unable to load Overview Command Center</h3>
          <p class="az-muted">${escapeHtml(error.message || 'Unknown error')}</p>
          <button type="button" class="btn btn-primary" id="ovw-retry" style="margin-top: 10px;">Retry</button>
        </div>
      `;
      container.querySelector('#ovw-retry')?.addEventListener('click', () => load());
      return;
    }

    const d = data;
    const aq = d.action_queue;
    const k = d.kpis;

    const actionPills = [
      {
        label: 'Confirm New Orders',
        count: aq.confirm_new_orders,
        tone: aq.confirm_new_orders > 0 ? 'warn' : 'ok',
        action: () => teleport('orders?status=placed'),
      },
      {
        label: 'Ready to Dispatch',
        count: aq.ready_to_dispatch,
        tone: aq.ready_to_dispatch > 0 ? 'info' : 'ok',
        action: () => teleport('orders?status=confirmed'),
      },
      {
        label: 'Hold / Payment Review',
        count: aq.payment_hold_review_due,
        tone: aq.payment_hold_review_due > 0 ? 'danger' : 'ok',
        action: () => teleport('orders?attention=review_due'),
      },
      {
        label: 'Pending EasyPaisa',
        count: aq.pending_easypaisa_count ?? 0,
        tone: (aq.pending_easypaisa_count ?? 0) > 0 ? 'warn' : 'ok',
        action: () => teleport('orders?status=pending_easypaisa'),
      },
      {
        label: `Unremitted COD (${formatPkr(aq.unremitted_cod_minor)})`,
        count: aq.unremitted_cod_shipments,
        tone: aq.unremitted_cod_shipments > 0 ? 'warn' : 'ok',
        action: () => openDrawer('cod', { title: 'Courier-Held COD Receivables' }),
      },
      {
        label: 'Open Returns & RTO',
        count: aq.open_returns + aq.uninspected_rto_shipments,
        tone: (aq.open_returns + aq.uninspected_rto_shipments) > 0 ? 'warn' : 'ok',
        action: () => teleport(aq.open_returns > 0 ? 'returns?status=open' : 'orders?status=rto'),
      },
      {
        label: 'Shortages & Reviews',
        count: aq.open_shortages + aq.ownership_reviews_required,
        tone: (aq.open_shortages + aq.ownership_reviews_required) > 0 ? 'danger' : 'ok',
        action: () => teleport('inventory?filter=alerts'),
      },
    ];

    const kpiDefs = [
      {
        id: 'booked',
        label: 'Booked Order Volume',
        badge: 'Period',
        valueHtml: fmtMoney(k.booked_gmv_minor),
        subHtml: `${fmtCount(k.booked_orders_count, 'orders')} · AOV ${formatPkr(k.booked_aov_minor)} ${deltaBadgeHtml(k.booked_delta_pct)}`,
        onClick: () => teleport(`orders${periodQuery()}`),
      },
      {
        id: 'sales',
        label: 'Delivered Net Sales',
        badge: 'Period',
        valueHtml: fmtMoney(k.delivered_net_sales_minor, { tone: 'positive' }),
        subHtml: `${fmtCount(k.delivered_orders_count, 'delivered')}${k.delivered_discounts_minor > 0 ? ` · Disc −${formatPkr(k.delivered_discounts_minor)}` : ''} ${deltaBadgeHtml(k.delivered_delta_pct)}`,
        onClick: () => teleport(`reports${periodQuery({ section: 'pnl-revenue' })}`),
      },
      {
        id: 'contribution',
        label: 'Estimated Contribution',
        badge: 'Period',
        valueHtml: fmtMoney(k.estimated_contribution_minor, { tone: k.estimated_contribution_minor >= 0 ? 'positive' : 'negative' }),
        subHtml: `${Number(k.contribution_margin_pct || 0).toFixed(1)}% margin after COGS & freight`,
        onClick: () => teleport(`reports${periodQuery({ section: 'unit-economics' })}`),
      },
      {
        id: 'cash',
        label: 'Business Cash Received',
        badge: 'Period',
        valueHtml: fmtMoney(k.cash_received_minor),
        subHtml: `Bank ${formatPkr(k.bank_receipts_minor)} · COD ${formatPkr(k.cod_remitted_minor)}`,
        onClick: () => teleport(`reports${periodQuery({ section: 'cash-reconciliation' })}`),
      },
      {
        id: 'cod_held',
        label: 'Courier-Held COD',
        badge: 'Live',
        tone: k.courier_held_cod_minor > 0 ? 'warn' : undefined,
        valueHtml: fmtMoney(k.courier_held_cod_minor),
        subHtml: `${fmtCount(k.courier_held_cod_shipments, 'shipments')} awaiting remittance →`,
        onClick: () => openDrawer('cod', { title: 'Courier-Held COD Receivables' }),
      },
      {
        id: 'expenses',
        label: 'Operating Expenses',
        badge: 'Period',
        valueHtml: fmtMoney(k.operating_expenses_minor),
        subHtml: k.top_expense_category ? `Top: ${fmtLabelText(null, k.top_expense_category)}` : 'No overhead logged in period',
        onClick: () => teleport(`expenses${periodQuery()}`),
      },
      {
        id: 'orders',
        label: 'Fulfillment & RTO Rate',
        badge: 'Period',
        tone: k.rto_rate_percent >= 15 ? 'danger' : undefined,
        valueHtml: `${Number(k.rto_rate_percent || 0).toFixed(1)}% RTO`,
        subHtml: `${k.delivered_shipments_count} delivered · ${k.rto_shipments_count} RTO (${formatPkr(k.rto_freight_minor)})`,
        onClick: () => openDrawer('rto', { title: 'Fulfillment & RTO Diagnostics' }),
      },
      {
        id: 'inventory',
        label: 'Active Inventory & Value',
        badge: 'Live',
        valueHtml: fmtMoney(k.stock_value_cost_minor),
        subHtml: `${fmtCount(k.total_skus, 'SKUs')} · ${k.total_available_units} avail / ${k.total_held_units} held`,
        onClick: () => teleport('inventory'),
      },
      {
        id: 'low_stock',
        label: 'Low, Zero & Blocked SKUs',
        badge: 'Live',
        tone: k.at_risk_skus_total > 0 ? 'danger' : 'success',
        valueHtml: fmtCount(k.at_risk_skus_total),
        subHtml: `Out ${k.out_of_stock_skus} · Low ${k.low_stock_skus} · Blocked ${k.blocked_skus}`,
        onClick: () => teleport('inventory?filter=low_or_zero'),
      },
      {
        id: 'liabilities',
        label: 'Supplier Payables Owed',
        badge: 'Live',
        tone: k.supplier_payables_outstanding_minor > 0 ? 'warn' : undefined,
        valueHtml: fmtMoney(k.supplier_payables_outstanding_minor),
        subHtml: `Across ${fmtCount(k.suppliers_with_balance_count, 'vendors')} →`,
        onClick: () => openDrawer('payables', { title: 'Supplier Payables Breakdown' }),
      },
      {
        id: 'refunds',
        label: 'Refund Due & Open Returns',
        badge: 'Live',
        tone: k.refund_outstanding_minor > 0 || k.open_returns_count > 0 ? 'warn' : undefined,
        valueHtml: fmtMoney(k.refund_outstanding_minor),
        subHtml: `${fmtCount(k.open_returns_count, 'open returns/exchanges')}`,
        onClick: () => teleport('returns?status=open'),
      },
      {
        id: 'conversion',
        label: 'Conversion & Customers',
        badge: 'Period',
        valueHtml: `${Number(k.conversion_rate_pct || 0).toFixed(2)}%`,
        subHtml: `${k.unique_visitors} visits · ${k.new_customers_period} new / ${k.repeat_customers_period} repeat`,
        onClick: () => openDrawer('funnel', { title: 'Conversion Funnel & Customer Acquisition' }),
      },
    ];

    const kpiCardsHtml = kpiDefs.map(c => `
      <button type="button" class="az-kpi-card ovw-kpi-btn ${c.tone ? `is-${c.tone}` : ''}" data-kpi-id="${escapeHtml(c.id)}">
        <div class="ovw-kpi-top">
          <span class="az-kpi-label">${escapeHtml(c.label)}</span>
          <span class="ovw-scope-pill">${escapeHtml(c.badge)}</span>
        </div>
        <div class="az-kpi-value">${c.valueHtml}</div>
        <div class="az-kpi-sub">${c.subHtml}</div>
      </button>
    `).join('');

    // Pipeline bar
    const pipelineHtml = `
      <div class="ovw-pipeline-bar" role="list">
        ${d.order_pipeline.map(seg => seg.share_pct > 0 ? `
          <button type="button" class="ovw-pipe-seg" data-pipe-status="${escapeHtml(seg.status)}" style="width: ${Math.max(3, seg.share_pct)}%; background: ${PIPELINE_COLORS[seg.status] || '#64748B'};" title="${escapeHtml(seg.label)}: ${seg.count} (${seg.share_pct}%)"></button>
        ` : '').join('')}
      </div>
      <div class="ovw-pipeline-legend">
        ${d.order_pipeline.map(seg => `
          <button type="button" class="ovw-pipe-row" data-pipe-status="${escapeHtml(seg.status)}">
            <span class="ovw-pipe-dot" style="background: ${PIPELINE_COLORS[seg.status] || '#64748B'};"></span>
            <span class="ovw-pipe-name">${escapeHtml(seg.label)}</span>
            <span class="ovw-pipe-count az-num">${seg.count} (${seg.share_pct}%)</span>
            <span class="ovw-pipe-amt az-num">${escapeHtml(formatPkr(seg.amount_minor))}</span>
          </button>
        `).join('')}
      </div>
    `;

    // Funnel & Channel Attribution
    const maxFunnel = Math.max(1, ...d.funnel_steps.map(s => s.sessions));
    const funnelHtml = `
      <div class="ovw-funnel-split">
        <div class="ovw-funnel-bars">
          ${d.funnel_steps.map(st => {
            const w = Math.max(6, Math.round((st.sessions / maxFunnel) * 100));
            return `
              <button type="button" class="ovw-funnel-step" data-open-funnel-drawer="1">
                <div class="ovw-funnel-meta">
                  <span>${escapeHtml(st.label)}</span>
                  <span class="az-num"><strong>${fmtCount(st.sessions)}</strong>${st.conversion_from_prev_pct !== null ? ` · ${st.conversion_from_prev_pct}% step` : ''}</span>
                </div>
                <div class="ovw-funnel-track"><div class="ovw-funnel-fill" style="width: ${w}%;"></div></div>
              </button>
            `;
          }).join('')}
        </div>
        <div class="ovw-channel-list">
          <div class="ovw-mini-title">Traffic & Ad Channels</div>
          ${d.channel_attribution.length ? d.channel_attribution.map(ch => `
            <button type="button" class="ovw-channel-row" data-channel-source="${escapeHtml(ch.utm_source)}">
              <span class="ovw-ch-name">${escapeHtml(ch.utm_source)}</span>
              <span class="az-num">${ch.visitors} vis · ${ch.orders_count} ord</span>
              <span class="az-num"><strong>${escapeHtml(formatPkr(ch.booked_minor))}</strong></span>
            </button>
          `).join('') : '<p class="az-empty-inline">No UTM or storefront visits recorded in this period yet.</p>'}
        </div>
      </div>
    `;

    // Top SKUs & Risk SKUs
    const renderSkuList = (rows, emptyMsg) => rows.length ? `
      <div class="ovw-entity-list">
        ${rows.map(r => `
          <button type="button" class="ovw-entity-row" data-inv-id="${escapeHtml(r.supplier_variant_id || '')}" ${!r.supplier_variant_id ? 'disabled' : ''}>
            <div class="inv-prod-cell">
              <img class="inv-thumb" src="${escapeHtml(sanitizeMediaUrl(r.image_url, '/images/storefront-empty.svg'))}" alt="" width="34" height="42" loading="lazy" />
              <div>
                <div class="ovw-row-title">${escapeHtml(r.product_title)}</div>
                <div class="invd-sub-meta az-mono">${escapeHtml(r.sku)}${r.color || r.size ? ` · ${escapeHtml([r.color, r.size].filter(Boolean).join(' / '))}` : ''}</div>
              </div>
            </div>
            <div class="ovw-row-right">
              ${r.units_sold > 0 ? `<div class="az-num"><strong>${r.units_sold} sold</strong> · ${escapeHtml(formatPkr(r.revenue_minor))}</div>` : ''}
              <div class="ovw-stock-pill ${r.has_open_shortage || r.ownership_review_required || r.available_to_sell === 0 ? 'is-bad' : r.available_to_sell < 3 ? 'is-warn' : 'is-ok'}">
                ${r.has_open_shortage ? 'Shortage' : r.ownership_review_required ? 'Ownership review' : `${r.available_to_sell} avail`}
              </div>
            </div>
          </button>
        `).join('')}
      </div>
    ` : `<p class="az-empty-inline">${escapeHtml(emptyMsg)}</p>`;

    // Recent Orders
    const recentOrdersHtml = d.recent_orders.length ? `
      <div class="ovw-entity-list">
        ${d.recent_orders.map(o => `
          <div class="ovw-entity-row is-static">
            <div class="inv-prod-cell">
              <img class="inv-thumb" src="${escapeHtml(sanitizeMediaUrl(o.image_url, '/images/storefront-empty.svg'))}" alt="" width="34" height="42" loading="lazy" />
              <div>
                <button type="button" class="invd-entity-link az-mono" data-ord-id="${escapeHtml(o.order_id)}">#${escapeHtml(o.order_number)}</button>
                <div class="invd-sub-meta">
                  ${o.customer_id
                    ? `<button type="button" class="invd-entity-link" data-cust-id="${escapeHtml(o.customer_id)}">${escapeHtml(o.customer_name)}</button>`
                    : escapeHtml(o.customer_name)} · ${escapeHtml(o.city)} · ${o.items_count} items
                </div>
              </div>
            </div>
            <div class="ovw-row-right">
              <strong class="az-num">${escapeHtml(formatPkr(o.total_minor))}</strong>
              ${azStatusBadge(o.order_status, { domain: 'order' })}
            </div>
          </div>
        `).join('')}
      </div>
    ` : '<p class="az-empty-inline">No orders placed yet.</p>';

    // Supplier & Courier Mini-Matrices
    const supplierMatrixHtml = d.supplier_summaries.length ? `
      <div class="ovw-entity-list">
        ${d.supplier_summaries.map(s => `
          <div class="ovw-entity-row is-static">
            <div>
              <button type="button" class="invd-entity-link" data-sup-handle="${escapeHtml(s.handle)}">${escapeHtml(s.name)}</button>
              <div class="invd-sub-meta">${s.active_skus} SKUs · ${s.physical_units} units${s.open_shortages ? ` · <span class="ovw-text-bad">${s.open_shortages} shortage</span>` : ''}</div>
            </div>
            <button type="button" class="btn btn-secondary ovw-mini-btn" data-sup-ledger="${escapeHtml(s.handle)}">
              ${escapeHtml(formatPkr(s.payable_outstanding_minor))} due
            </button>
          </div>
        `).join('')}
      </div>
    ` : '<p class="az-empty-inline">No external vendors linked yet.</p>';

    const courierMatrixHtml = d.courier_summaries.length ? `
      <div class="ovw-entity-list">
        ${d.courier_summaries.map(c => `
          <button type="button" class="ovw-entity-row" data-cod-courier-open="${escapeHtml(c.courier_code)}">
            <div>
              <div class="ovw-row-title">${escapeHtml(c.courier_code.toUpperCase())}</div>
              <div class="invd-sub-meta">${c.in_transit_count} in transit · ${c.delivered_count} delivered · ${c.rto_rate_pct}% RTO</div>
            </div>
            <div class="ovw-row-right">
              <strong class="az-num">${escapeHtml(formatPkr(c.unremitted_cod_minor))}</strong>
              <span class="invd-sub-meta">${c.unremitted_cod_count} unremitted</span>
            </div>
          </button>
        `).join('')}
      </div>
    ` : '<p class="az-empty-inline">No courier shipments dispatched in this period.</p>';

    container.innerHTML = `
      <div class="ovw-page">
        <!-- Zone 0: Command Bar -->
        <div class="ovw-command-bar">
          <div class="ovw-preset-rail" role="tablist" aria-label="Overview time window">
            ${PRESET_OPTIONS.map(([val, lbl]) => `
              <button type="button" class="az-filter-pill ${preset === val ? 'is-active' : ''}" data-ovw-preset="${val}">${escapeHtml(lbl)}</button>
            `).join('')}
          </div>
          <div class="ovw-command-right">
            <button type="button" class="btn btn-secondary" id="ovw-promos-btn">Promos &amp; ROI</button>
            <button type="button" class="ovw-checkout-pill ${d.checkout_enabled ? 'is-live' : 'is-closed'}" id="ovw-checkout-status" title="Configure checkout settings">
              <span class="ovw-status-dot"></span>
              <span>${d.checkout_enabled ? 'Checkout Live' : 'Checkout Closed'}</span>
            </button>
            <button type="button" class="btn btn-secondary" id="ovw-refresh-btn">Refresh</button>
          </div>
        </div>

        <!-- Zone 1: Needs Attention Now -->
        <section class="ovw-attention-strip" aria-label="Needs attention now">
          ${actionPills.map((p, idx) => `
            <button type="button" class="ovw-action-pill is-${p.tone}" data-action-idx="${idx}">
              <span class="ovw-action-count az-num">${p.count}</span>
              <span class="ovw-action-label">${escapeHtml(p.label)}</span>
            </button>
          `).join('')}
        </section>

        <!-- Zone 2: 12 Clickable Executive KPIs -->
        <section id="owner-kpi-cards" class="ovw-kpi-grid" aria-label="Overview KPIs">
          ${kpiCardsHtml}
        </section>

        <!-- Zone 3: Interactive Charts -->
        <div class="ovw-charts-grid">
          ${azSectionCard({
            title: 'Daily Revenue & Orders Trend (Click any day)',
            actionsHtml: `
              <div class="ovw-chart-toggle">
                <button type="button" class="az-filter-pill ${trendMode === 'revenue' ? 'is-active' : ''}" data-trend-mode="revenue">Revenue</button>
                <button type="button" class="az-filter-pill ${trendMode === 'orders' ? 'is-active' : ''}" data-trend-mode="orders">Orders</button>
              </div>
            `,
            bodyHtml: `${buildDailyTrendSvg(d.daily_trend, trendMode)}<div class="ovw-chart-legend"><span>Bars: Booked (${trendMode === 'revenue' ? 'PKR' : 'Orders'})</span><span class="is-emerald">Line: Delivered</span><span>Click any bar to inspect that day's orders</span></div>`,
          })}
          ${azSectionCard({
            title: 'Order Pipeline Breakdown',
            bodyHtml: pipelineHtml,
          })}
        </div>

        <div class="ovw-charts-grid">
          ${azSectionCard({
            title: 'Storefront Funnel & Ad Channels',
            bodyHtml: funnelHtml,
          })}
          ${azSectionCard({
            title: 'Period P&L Waterfall (Click any bar)',
            bodyHtml: buildWaterfallHtml(d.pnl_waterfall),
          })}
        </div>

        <!-- Zone 4: Leaderboards -->
        <div class="ovw-boards-grid">
          ${azSectionCard({ title: 'Top Selling Variants', bodyHtml: renderSkuList(d.top_skus, 'No variant sales recorded in this period.') })}
          ${azSectionCard({ title: 'Stock-Out Risk & Blocked SKUs', bodyHtml: renderSkuList(d.risk_skus, 'All active SKUs have healthy stock.') })}
          ${azSectionCard({ title: 'Latest Orders', bodyHtml: recentOrdersHtml })}
        </div>

        <!-- Zone 5: Suppliers & Couriers -->
        <div class="ovw-charts-grid">
          ${azSectionCard({ title: 'Suppliers & Outstanding Payables', bodyHtml: supplierMatrixHtml })}
          ${azSectionCard({ title: 'Courier Logistics & Held COD', bodyHtml: courierMatrixHtml })}
        </div>
      </div>
      ${renderDrawerHtml()}
    `;

    // Preserve OwnerPreference dashboard_layout visibility/ordering on #owner-kpi-cards
    const cardsHost = container.querySelector('#owner-kpi-cards');
    const prefCards = ownerPreferences?.dashboard_layout?.cards;
    if (cardsHost && Array.isArray(prefCards) && prefCards.length) {
      const byId = new Map(Array.from(cardsHost.children).map(el => [el.getAttribute('data-kpi-id'), el]));
      for (const cfg of prefCards) {
        const node = byId.get(cfg.id);
        if (node) {
          node.hidden = cfg.visible === false;
          cardsHost.append(node);
        }
      }
    }

    // Wire Zone 0 & 1
    container.querySelectorAll('[data-ovw-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-ovw-preset');
        if (next && next !== preset) {
          preset = next;
          load();
        }
      });
    });
    container.querySelector('#ovw-refresh-btn')?.addEventListener('click', () => load());
    container.querySelector('#ovw-promos-btn')?.addEventListener('click', () => teleport(`reports${periodQuery({ section: 'promo-roi' })}`));
    container.querySelector('#ovw-checkout-status')?.addEventListener('click', () => teleport('settings?section=commerce'));
    container.querySelectorAll('[data-action-idx]').forEach(btn => {
      const idx = Number(btn.getAttribute('data-action-idx'));
      btn.addEventListener('click', () => actionPills[idx]?.action?.());
    });

    // Wire Zone 2 KPIs
    container.querySelectorAll('[data-kpi-id]').forEach(btn => {
      const id = btn.getAttribute('data-kpi-id');
      const def = kpiDefs.find(c => c.id === id);
      btn.addEventListener('click', () => def?.onClick?.());
    });

    // Wire Zone 3 Charts
    container.querySelectorAll('[data-trend-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        trendMode = btn.getAttribute('data-trend-mode') || 'revenue';
        render();
      });
    });
    container.querySelectorAll('[data-trend-date]').forEach(bar => {
      const dStr = bar.getAttribute('data-trend-date');
      bar.addEventListener('click', () => teleport(`orders?date=${encodeURIComponent(dStr)}`));
    });
    container.querySelectorAll('[data-pipe-status]').forEach(btn => {
      const st = btn.getAttribute('data-pipe-status');
      btn.addEventListener('click', () => teleport(`orders${periodQuery({ status: st })}`));
    });
    container.querySelectorAll('[data-open-funnel-drawer]').forEach(btn => {
      btn.addEventListener('click', () => openDrawer('funnel', { title: 'Conversion Funnel & Product Drop-Off' }));
    });
    container.querySelectorAll('[data-channel-source]').forEach(btn => {
      const src = btn.getAttribute('data-channel-source');
      btn.addEventListener('click', () => {
        if (src === 'direct') teleport(`reports${periodQuery({ section: 'marketing-attribution' })}`);
        else teleport(`orders?q=${encodeURIComponent(src)}`);
      });
    });
    container.querySelectorAll('[data-teleport]').forEach(btn => {
      btn.addEventListener('click', () => teleport(btn.getAttribute('data-teleport')));
    });

    // Wire Zone 4 & 5
    container.querySelectorAll('[data-inv-id]').forEach(btn => {
      const id = btn.getAttribute('data-inv-id');
      if (id) btn.addEventListener('click', () => onOpenInventoryDetail?.(id));
    });
    container.querySelectorAll('[data-ord-id]').forEach(btn => {
      btn.addEventListener('click', () => onOpenOrder?.(btn.getAttribute('data-ord-id')));
    });
    container.querySelectorAll('[data-cust-id]').forEach(btn => {
      btn.addEventListener('click', () => onSelectCustomer?.(btn.getAttribute('data-cust-id')));
    });
    container.querySelectorAll('[data-sup-handle]').forEach(btn => {
      btn.addEventListener('click', () => onSelectSupplier?.(btn.getAttribute('data-sup-handle')));
    });
    container.querySelectorAll('[data-sup-ledger]').forEach(btn => {
      btn.addEventListener('click', () => onSelectSupplierLedger?.(btn.getAttribute('data-sup-ledger')));
    });
    container.querySelectorAll('[data-cod-courier-open]').forEach(btn => {
      const c = btn.getAttribute('data-cod-courier-open');
      btn.addEventListener('click', () => openDrawer('cod', { title: `${c.toUpperCase()} COD Receivables`, courier: c }));
    });

    // Wire Drawer controls
    container.querySelector('#ovw-drawer-close')?.addEventListener('click', () => { activeDrawer = null; render(); });
    container.querySelector('#ovw-drawer-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'ovw-drawer-backdrop') { activeDrawer = null; render(); }
    });
    container.querySelectorAll('[data-cod-courier]').forEach(btn => {
      btn.addEventListener('click', () => openDrawer('cod', { title: 'Courier-Held COD Receivables', courier: btn.getAttribute('data-cod-courier') || null }));
    });
    container.querySelectorAll('[data-drawer-order]').forEach(btn => {
      btn.addEventListener('click', () => onOpenOrder?.(btn.getAttribute('data-drawer-order')));
    });
    container.querySelectorAll('[data-drawer-supplier]').forEach(btn => {
      btn.addEventListener('click', () => onSelectSupplier?.(btn.getAttribute('data-drawer-supplier')));
    });
    container.querySelectorAll('[data-drawer-ledger]').forEach(btn => {
      btn.addEventListener('click', () => onSelectSupplierLedger?.(btn.getAttribute('data-drawer-ledger')));
    });
    container.querySelectorAll('[data-drawer-inv]').forEach(btn => {
      btn.addEventListener('click', () => onOpenInventoryDetail?.(btn.getAttribute('data-drawer-inv')));
    });
    container.querySelectorAll('[data-drawer-teleport]').forEach(btn => {
      btn.addEventListener('click', () => teleport(btn.getAttribute('data-drawer-teleport')));
    });
    container.querySelectorAll('[data-remit-shipment]').forEach(btn => {
      btn.addEventListener('click', () => onOpenRemit?.(btn.getAttribute('data-remit-shipment'), btn));
    });
  }

  const ready = load();

  return {
    ready,
    refresh() {
      return load();
    },
    destroy() {
      alive = false;
    },
  };
}
