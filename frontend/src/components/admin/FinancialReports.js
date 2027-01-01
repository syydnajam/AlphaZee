import { escapeHtml } from '../../utils/dom.js';
import { fmtDateTimeText } from '../../utils/adminFormat.js';
import { formatPkr } from '../../utils/money.js';
import {
  fetchPeriodFinancialReport,
  fetchOrderEconomics,
  getOrderEconomicsCsvUrl,
  fetchOrderReportExports,
  getOrderReportExportDownloadUrl,
  queueOrderReportExport,
  getPeriodReportCsvUrl,
  fetchAdminMarketingAnalytics,
} from '../../utils/api.js';

function buildDailyTrendChartSvg(series = [], mode = 'realized') {
  if (!Array.isArray(series) || series.length === 0) {
    return '<div class="rep-chart-empty">No daily order or delivery activity recorded in this window.</div>';
  }
  const W = 720;
  const H = 220;
  const padL = 14;
  const padR = 14;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const primaryVals = series.map(p => (mode === 'realized' ? (p.delivered_net_minor || 0) : (p.booked_minor || 0)));
  const secondaryVals = series.map(p => (mode === 'realized' ? (p.cogs_and_freight_minor || 0) : (p.discounts_minor || 0)));
  const tertiaryVals = series.map(p => (mode === 'realized' ? Math.max(0, (p.delivered_net_minor || 0) - (p.cogs_and_freight_minor || 0)) : (p.rto_loss_minor || 0)));
  const maxVal = Math.max(100, ...primaryVals, ...secondaryVals, ...tertiaryVals);

  const stepW = plotW / series.length;
  const pairW = Math.max(6, Math.min(28, stepW * 0.72));
  const barW = Math.max(3, (pairW - 2) / 2);

  const gridLines = [0.25, 0.5, 0.75, 1].map(frac => {
    const y = padT + plotH * (1 - frac);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="rep-svg-grid" />`;
  }).join('');

  const bars = series.map((p, idx) => {
    const v1 = primaryVals[idx];
    const v2 = secondaryVals[idx];
    const h1 = v1 > 0 ? Math.max(3, Math.round((v1 / maxVal) * plotH)) : 0;
    const h2 = v2 > 0 ? Math.max(3, Math.round((v2 / maxVal) * plotH)) : 0;
    const x0 = padL + idx * stepW + (stepW - pairW) / 2;
    const y1 = padT + plotH - h1;
    const y2 = padT + plotH - h2;
    const tip = mode === 'realized'
      ? `${p.label}: Delivered ${formatPkr(p.delivered_net_minor || 0)} (${p.delivered_count || 0}) · COGS+Freight ${formatPkr(p.cogs_and_freight_minor || 0)}`
      : `${p.label}: Booked ${formatPkr(p.booked_minor || 0)} (${p.orders_count || 0}) · Discounts ${formatPkr(p.discounts_minor || 0)} · RTO Loss ${formatPkr(p.rto_loss_minor || 0)}`;
    return `
      <g class="rep-svg-bar-group" data-day="${escapeHtml(p.date)}" data-tooltip="${escapeHtml(tip)}" tabindex="0" role="button" aria-label="${escapeHtml(tip)}">
        <rect x="${x0.toFixed(1)}" y="${padT}" width="${pairW.toFixed(1)}" height="${plotH}" fill="transparent"></rect>
        ${h1 > 0 ? `<rect x="${x0.toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${h1}" rx="2" fill="${mode === 'realized' ? '#10B981' : '#38BDF8'}"></rect>` : ''}
        ${h2 > 0 ? `<rect x="${(x0 + barW + 2).toFixed(1)}" y="${y2.toFixed(1)}" width="${barW.toFixed(1)}" height="${h2}" rx="2" fill="${mode === 'realized' ? '#F59E0B' : '#A78BFA'}"></rect>` : ''}
      </g>
    `;
  }).join('');

  const linePts = series.map((p, idx) => {
    const v = tertiaryVals[idx];
    const x = padL + idx * stepW + stepW / 2;
    const y = padT + plotH - Math.round((v / maxVal) * plotH);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const tickEvery = Math.max(1, Math.ceil(series.length / 6));
  const xLabels = series.map((p, idx) => {
    if (idx % tickEvery !== 0 && idx !== series.length - 1) return '';
    const x = padL + idx * stepW + stepW / 2;
    return `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" class="rep-svg-label">${escapeHtml(p.label)}</text>`;
  }).join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" class="rep-svg-chart" role="img" aria-label="Daily financial trend chart">
      ${gridLines}
      ${bars}
      <polyline points="${linePts}" fill="none" stroke="${mode === 'realized' ? '#34D399' : '#F87171'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" pointer-events="none" />
      ${xLabels}
    </svg>
  `;
}

function buildWaterfallBridgeHtml(rev, cogs, freight, overhead, opRes) {
  const rows = [
    { label: 'Gross Delivered Sales', val: rev.gross_sales_minor || 0, kind: 'pos', target: '' },
    { label: '+ Customer Shipping', val: rev.shipping_revenue_minor || 0, kind: 'pos', target: '' },
    { label: '− Coupon Discounts', val: -(rev.discounts_minor || 0), kind: 'warn', target: 'coupons' },
    { label: '− Return Refunds', val: -(rev.sales_reversals_minor || 0), kind: 'neg', target: 'returns' },
    { label: '= Net Revenue', val: rev.net_revenue_minor || 0, kind: 'sub', target: '' },
    { label: '− Net COGS (incl. Write-offs)', val: -(cogs.net_cogs_minor || 0), kind: 'warn', target: 'inventory' },
    { label: '− Outbound & RTO Freight', val: -(freight.total_freight_minor || 0), kind: 'neg', target: 'orders?status=rto' },
    { label: '− Packaging Materials', val: -(overhead.packaging_minor || 0), kind: 'neg', target: 'expenses?category=packaging' },
    { label: '= Unit Contribution', val: opRes.contribution_before_overhead_minor || 0, kind: 'sub', target: '' },
    { label: '− Operating Overhead', val: -Math.max(0, (overhead.total_overhead_minor || 0) - (overhead.packaging_minor || 0)), kind: 'neg', target: 'expenses' },
    { label: '= Net Operating Result', val: opRes.net_operating_result_minor || 0, kind: (opRes.net_operating_result_minor || 0) >= 0 ? 'total-pos' : 'total-neg', target: '' },
  ];
  const maxAbs = Math.max(100, ...rows.map(r => Math.abs(r.val)));
  return `
    <div class="rep-waterfall">
      ${rows.map(r => {
        const pct = Math.max(2, Math.round((Math.abs(r.val) / maxAbs) * 100));
        const tag = r.target ? 'button' : 'div';
        const attrs = r.target ? `type="button" data-rep-nav="${escapeHtml(r.target)}"` : '';
        return `
          <${tag} class="rep-wf-row ${r.target ? 'is-clickable' : ''} is-${r.kind}" ${attrs}>
            <span class="rep-wf-label">${escapeHtml(r.label)}</span>
            <span class="rep-wf-track"><span class="rep-wf-fill is-${r.kind}" style="width: ${pct}%;"></span></span>
            <span class="rep-wf-val az-num">${escapeHtml(formatPkr(r.val))}</span>
          </${tag}>
        `;
      }).join('')}
    </div>
  `;
}

function buildAllocationDonutHtml(rev, cogs, freight, overhead, opRes, loss) {
  const cogsVal = Math.max(0, cogs.net_cogs_minor || 0);
  const rtoLossVal = Math.max(0, (loss?.rto_outbound_freight_lost_minor || 0) + (loss?.rto_return_freight_minor || 0) + (loss?.customer_return_freight_minor || 0));
  const outboundDeliveredFreight = Math.max(0, (freight.outbound_freight_minor || 0) - (loss?.rto_outbound_freight_lost_minor || 0));
  const discVal = Math.max(0, rev.discounts_minor || 0);
  const adsVal = Math.max(0, overhead.advertising_minor || 0);
  const packVal = Math.max(0, overhead.packaging_minor || 0);
  const otherOpex = Math.max(0, (overhead.total_overhead_minor || 0) - adsVal - packVal);
  const retainedVal = Math.max(0, opRes.net_operating_result_minor || 0);

  const slices = [
    { key: 'cogs', label: 'Wholesale COGS', val: cogsVal, color: '#F59E0B', target: 'inventory' },
    { key: 'outbound', label: 'Outbound Courier', val: outboundDeliveredFreight, color: '#38BDF8', target: 'orders' },
    { key: 'rto', label: 'RTO & Return Freight', val: rtoLossVal, color: '#F87171', target: 'orders?status=rto' },
    { key: 'discounts', label: 'Promo Discounts', val: discVal, color: '#A78BFA', target: 'coupons' },
    { key: 'ads', label: 'Advertising', val: adsVal, color: '#EC4899', target: 'expenses?category=advertising' },
    { key: 'overhead', label: 'Packaging & Overhead', val: packVal + otherOpex, color: '#94A3B8', target: 'expenses' },
    { key: 'retained', label: 'Retained Result', val: retainedVal, color: '#10B981', target: '' },
  ].filter(s => s.val > 0);

  const total = slices.reduce((sum, s) => sum + s.val, 0);
  if (total <= 0) {
    return '<div class="rep-chart-empty">Revenue allocation chart will appear once delivered orders or expenses are recorded.</div>';
  }

  const r = 54;
  const cx = 70;
  const cy = 70;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const circles = slices.map(s => {
    const frac = s.val / total;
    const dash = frac * circ;
    const curOffset = offset;
    offset += dash;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="${s.color}" stroke-width="18" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" stroke-dashoffset="${(-curOffset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"><title>${escapeHtml(s.label)}: ${escapeHtml(formatPkr(s.val))} (${(frac * 100).toFixed(1)}%)</title></circle>`;
  }).join('');

  return `
    <div class="rep-donut-layout">
      <svg viewBox="0 0 140 140" class="rep-donut-svg" role="img" aria-label="Revenue allocation donut chart">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="rgba(255,255,255,0.06)" stroke-width="18"></circle>
        ${circles}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" class="rep-donut-center-lbl">Margin</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle" class="rep-donut-center-val">${Number(opRes.contribution_margin_percent || 0).toFixed(1)}%</text>
      </svg>
      <div class="rep-donut-legend">
        ${slices.map(s => {
          const pct = ((s.val / total) * 100).toFixed(1);
          const tag = s.target ? 'button' : 'div';
          const attrs = s.target ? `type="button" data-rep-nav="${escapeHtml(s.target)}"` : '';
          return `
            <${tag} class="rep-legend-row ${s.target ? 'is-clickable' : ''}" ${attrs}>
              <span class="rep-legend-dot" style="background: ${s.color};"></span>
              <span class="rep-legend-name">${escapeHtml(s.label)}</span>
              <span class="rep-legend-pct az-num">${pct}%</span>
              <span class="rep-legend-val az-num">${escapeHtml(formatPkr(s.val))}</span>
            </${tag}>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export async function renderFinancialReports(container, viewGenerationRef, preferences = null, callbacks = {}) {
  const {
    onNavigate = null,
    onOpenOrder = null,
    onSelectCustomer = null,
  } = callbacks;

  let periodReport = null;
  let orderEconomics = { orders: [], total_orders: 0, page: 1, limit: 50 };
  let marketingAnalytics = null;
  const expandedOrderIds = new Set();

  const urlParams = typeof window !== 'undefined' && window.location?.search
    ? new URLSearchParams(window.location.search)
    : new URLSearchParams();
  const hasUrlDateOverride = urlParams.has('start_date') || urlParams.has('end_date') || urlParams.has('preset');

  let startDate = urlParams.get('start_date') || '';
  let endDate = urlParams.get('end_date') || '';
  let selectedPreset = urlParams.get('preset') || (startDate || endDate ? 'custom' : (preferences?.default_date_range || 'all_time'));
  const targetSection = urlParams.get('section') || '';
  let orderStatusFilter = urlParams.get('status') || '';
  let orderSearchQuery = urlParams.get('search') || '';
  let orderCouponFilter = urlParams.get('coupon') || '';
  let trendMode = 'realized'; // 'realized' | 'demand'
  const orderLimit = 50;
  let orderOffset = 0;

  function setDatePreset(preset) {
    selectedPreset = preset;
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Karachi' }));
    const pad = n => String(n).padStart(2, '0');
    const toIso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    if (preset === 'all_time') {
      startDate = '';
      endDate = '';
    } else if (preset === 'today') {
      const todayStr = toIso(now);
      startDate = todayStr;
      endDate = todayStr;
    } else if (preset === '7d') {
      startDate = toIso(new Date(now.getTime() - 6 * 86400000));
      endDate = toIso(now);
    } else if (preset === '30d') {
      startDate = toIso(new Date(now.getTime() - 29 * 86400000));
      endDate = toIso(now);
    } else if (preset === 'this_month') {
      startDate = toIso(new Date(now.getFullYear(), now.getMonth(), 1));
      endDate = toIso(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    } else if (preset === 'last_month') {
      startDate = toIso(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      endDate = toIso(new Date(now.getFullYear(), now.getMonth(), 0));
    }
  }

  if (!startDate && !endDate && selectedPreset && selectedPreset !== 'all_time' && selectedPreset !== 'custom') {
    setDatePreset(selectedPreset);
  } else if (!hasUrlDateOverride && !startDate && !endDate && preferences?.default_date_range) {
    setDatePreset(preferences.default_date_range);
  }

  async function loadData() {
    try {
      container.innerHTML = `
        <div style="padding: 48px 16px; text-align: center; color: rgba(255, 255, 255, 0.45); font-size: 0.8125rem;">
          <div class="spinner" style="margin: 0 auto 14px; width: 28px; height: 28px; border: 2px solid rgba(255,255,255,0.15); border-top-color: #10B981; border-radius: 50%; animation: spin 1s linear infinite;"></div>
          Calculating period financials, promo ROI, RTO losses, and unit economics...
        </div>
      `;

      const periodParams = { timezone: 'Asia/Karachi' };
      if (startDate) periodParams.start_date = startDate;
      if (endDate) periodParams.end_date = endDate;

      const orderParams = { limit: orderLimit, offset: orderOffset };
      if (startDate) orderParams.start_date = startDate;
      if (endDate) orderParams.end_date = endDate;
      if (orderStatusFilter) orderParams.status = orderStatusFilter;
      if (orderSearchQuery) orderParams.search = orderSearchQuery;
      if (orderCouponFilter) orderParams.coupon_code = orderCouponFilter;

      const mktParams = {};
      if (startDate) mktParams.start_date = startDate;
      if (endDate) mktParams.end_date = endDate;

      const [pReport, oEcon, mkt] = await Promise.all([
        fetchPeriodFinancialReport(periodParams),
        fetchOrderEconomics(orderParams),
        fetchAdminMarketingAnalytics(mktParams).catch(() => ({ channels: [] })),
      ]);

      periodReport = pReport;
      orderEconomics = oEcon;
      marketingAnalytics = mkt;
      render();

      if (targetSection) {
        const sectionMap = {
          'pnl-revenue': '#kpi-net-revenue',
          'pnl-cogs': '#kpi-net-cogs',
          'pnl-freight': '#kpi-total-overhead',
          'pnl-result': '#kpi-operating-result',
          'unit-economics': '#kpi-contribution',
          'cash-reconciliation': '#rep-cash-card',
          'marketing-attribution': '#rep-marketing-card',
          'promo-roi': '#rep-promo-roi-card',
          'loss-breakdown': '#rep-rto-loss-card',
        };
        const sel = sectionMap[targetSection];
        const targetEl = sel ? container.querySelector(sel) : null;
        if (targetEl) {
          targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          targetEl.classList?.add('az-teleport-highlight');
        }
      }
    } catch (err) {
      container.innerHTML = `
        <div style="padding: 16px; background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 8px; color: #F87171; font-size: 0.8125rem; margin-bottom: 16px;">
          <strong>Error loading financial reports:</strong> ${escapeHtml(err.message || 'Unknown error')}
        </div>
        <button type="button" id="btn-retry-reports" class="btn btn-secondary" style="padding: 8px 16px; font-size: 0.8125rem;">Retry Loading</button>
      `;
      container.querySelector('#btn-retry-reports')?.addEventListener('click', () => loadData());
    }
  }

  function render() {
    const r = periodReport || {};
    const rev = r.revenue || {};
    const cogs = r.cogs || {};
    const freight = r.freight || {};
    const overhead = r.overhead || {};
    const opRes = r.operating_result || {};
    const cash = r.cash_reconciliation || {};
    const booked = r.booked_summary || {};
    const loss = r.loss_breakdown || {};
    const dailySeries = Array.isArray(r.daily_series) ? r.daily_series : [];
    const couponBreakdown = Array.isArray(r.coupon_breakdown) ? r.coupon_breakdown : [];

    const netRevMinor = rev.net_revenue_minor || 0;
    const opResultMinor = opRes.net_operating_result_minor || 0;
    const opMarginPct = netRevMinor > 0 ? (opResultMinor / netRevMinor) * 100 : 0;
    const isOpResultPos = opResultMinor >= 0;

    const orderExportFilters = {
      status: orderStatusFilter || undefined,
      search: orderSearchQuery || undefined,
      start_date: startDate || undefined,
      end_date: endDate || undefined,
    };

    const csvPeriodUrl = getPeriodReportCsvUrl({
      start_date: startDate || undefined,
      end_date: endDate || undefined,
    });

    const cashInflowBarMax = Math.max(100, (cash.total_cash_inflow_minor || 0) + (cash.courier_held_cod_outstanding_minor || 0), (cash.total_cash_outflow_minor || 0) + (cash.supplier_liabilities_outstanding_minor || 0) + (cash.refund_liabilities_outstanding_minor || 0));

    // Coupon ROI rows
    const couponRowsHtml = couponBreakdown.map(cp => {
      const rtoRate = cp.booked_orders > 0 ? ((cp.rto_orders / cp.booked_orders) * 100).toFixed(1) : '0.0';
      return `
        <tr style="border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 0.8125rem;">
          <td style="padding: 9px 10px;">
            <button type="button" class="invd-entity-link az-mono" data-filter-coupon="${escapeHtml(cp.code)}">${escapeHtml(cp.code)}</button>
            <div style="font-size: 0.6875rem; color: rgba(255,255,255,0.45);">${escapeHtml(String(cp.discount_type || '').replace('_', ' '))}</div>
          </td>
          <td style="padding: 9px 10px; text-align: center; font-variant-numeric: tabular-nums;">
            <strong>${cp.booked_orders}</strong> / ${cp.delivered_orders} deliv
            ${cp.rto_orders > 0 ? `<div style="font-size: 0.6875rem; color: #F87171;">${cp.rto_orders} RTO (${rtoRate}%)</div>` : ''}
          </td>
          <td style="padding: 9px 10px; text-align: right; font-family: monospace; color: #A78BFA;">
            −${formatPkr(cp.booked_discount_minor || 0)}
            <div style="font-size: 0.6875rem; color: rgba(255,255,255,0.45);">Realized: −${formatPkr(cp.delivered_discount_minor || 0)}</div>
          </td>
          <td style="padding: 9px 10px; text-align: right; font-family: monospace; font-weight: 600; color: #34D399;">
            ${formatPkr(cp.delivered_net_sales_minor || 0)}
          </td>
        </tr>
      `;
    }).join('');

    // Desktop Order rows
    const ordersRowsHtml = (orderEconomics.orders || []).map(order => {
      const isExpanded = expandedOrderIds.has(order.order_id);
      const isPositiveMargin = (order.estimated_contribution_minor || 0) >= 0;
      const statusColorMap = {
        delivered: '#34D399',
        dispatched: '#38BDF8',
        confirmed: '#818CF8',
        placed: '#FBBF24',
        rto: '#F87171',
        cancelled: '#9CA3AF',
      };
      const statusColor = statusColorMap[order.order_status] || '#FFFFFF';

      let linesTableHtml = '';
      if (isExpanded && order.lines && order.lines.length > 0) {
        const lineRows = order.lines.map(line => {
          const isAlphazee = line.ownership_source === 'alphazee_owned';
          return `
            <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.05); font-size: 0.75rem;">
              <td style="padding: 8px 10px; color: #FFFFFF;">
                <strong>${escapeHtml(line.title || 'Item')}</strong>
                ${line.sku ? `<span style="color: rgba(255, 255, 255, 0.4); margin-left: 6px; font-family: monospace;">[${escapeHtml(line.sku)}]</span>` : ''}
                ${(line.color || line.size) ? `<div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.5);">${escapeHtml([line.color, line.size].filter(Boolean).join(' / '))}</div>` : ''}
              </td>
              <td style="padding: 8px 10px; text-align: center;">
                <span style="display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 0.6875rem; font-weight: 500; ${isAlphazee ? 'background: rgba(16, 185, 129, 0.15); color: #34D399;' : 'background: rgba(255, 255, 255, 0.08); color: #F4F4F5;'}">
                  ${isAlphazee ? 'AlphaZee Owned' : escapeHtml(line.supplier_name || 'Vendor Consigned')}
                </span>
              </td>
              <td style="padding: 8px 10px; text-align: center; font-variant-numeric: tabular-nums;">${line.quantity}</td>
              <td style="padding: 8px 10px; text-align: right; font-family: monospace;">${formatPkr(line.unit_cost_minor || 0)}</td>
              <td style="padding: 8px 10px; text-align: right; font-family: monospace;">${formatPkr(line.unit_price_minor || 0)}</td>
              <td style="padding: 8px 10px; text-align: right; font-family: monospace; font-weight: 600; color: ${(line.line_contribution_minor || 0) >= 0 ? '#34D399' : '#F87171'};">
                ${formatPkr(line.line_contribution_minor || 0)}
              </td>
            </tr>
          `;
        }).join('');

        linesTableHtml = `
          <tr class="order-detail-row" style="background: rgba(0, 0, 0, 0.4);">
            <td colspan="9" style="padding: 12px 16px;">
              <div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.5); text-transform: uppercase; font-weight: 600; margin-bottom: 8px; letter-spacing: 0.04em;">
                Line-Item Economics &amp; Cost Attribution (Order #${escapeHtml(order.order_number)})
                ${(order.discount_minor || 0) > 0 ? ` · Discount: −${formatPkr(order.discount_minor)} ${order.coupon_code ? `(${escapeHtml(order.coupon_code)})` : ''}` : ''}
                ${(order.damaged_writeoff_minor || 0) > 0 ? ` · Damaged Write-Off: −${formatPkr(order.damaged_writeoff_minor)}` : ''}
                ${(order.refunded_sales_minor || 0) > 0 ? ` · Refunded: −${formatPkr(order.refunded_sales_minor)}` : ''}
              </div>
              <table style="width: 100%; border-collapse: collapse; text-align: left;">
                <thead>
                  <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-size: 0.6875rem; color: rgba(255, 255, 255, 0.4); text-transform: uppercase;">
                    <th style="padding: 6px 10px;">Item &amp; Variant</th>
                    <th style="padding: 6px 10px; text-align: center;">Ownership</th>
                    <th style="padding: 6px 10px; text-align: center;">Qty</th>
                    <th style="padding: 6px 10px; text-align: right;">Unit Cost</th>
                    <th style="padding: 6px 10px; text-align: right;">Unit Price</th>
                    <th style="padding: 6px 10px; text-align: right;">Line Margin</th>
                  </tr>
                </thead>
                <tbody>${lineRows}</tbody>
              </table>
            </td>
          </tr>
        `;
      }

      return `
        <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.06); font-size: 0.8125rem;">
          <td style="padding: 10px 12px; font-family: monospace; color: #FFFFFF;">
            <button type="button" class="invd-entity-link az-mono" data-open-order="${escapeHtml(order.order_id)}"><strong>#${escapeHtml(order.order_number)}</strong></button>
            <div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.4); font-family: sans-serif;">${escapeHtml(order.placed_at ? String(order.placed_at).slice(0, 10) : '')}</div>
          </td>
          <td style="padding: 10px 12px; color: rgba(255, 255, 255, 0.85);">
            ${order.customer_id
              ? `<button type="button" class="invd-entity-link" data-open-customer="${escapeHtml(order.customer_id)}">${escapeHtml(order.customer_name || 'Customer')}</button>`
              : escapeHtml(order.customer_name || 'Customer')}
            <div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.45); text-transform: uppercase;">
              ${escapeHtml(order.payment_method)}
              ${order.coupon_code ? ` · <button type="button" class="invd-entity-link az-mono" data-filter-coupon="${escapeHtml(order.coupon_code)}" style="font-size: 0.6875rem; color: #A78BFA;">${escapeHtml(order.coupon_code)}</button>` : ''}
            </div>
          </td>
          <td style="padding: 10px 12px;">
            <span style="font-size: 0.75rem; font-weight: 600; color: ${statusColor};">${escapeHtml(String(order.order_status || '').toUpperCase())}</span>
          </td>
          <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-weight: 600;">
            ${formatPkr(order.customer_total_minor || 0)}
            ${(order.discount_minor || 0) > 0 ? `<div style="font-size: 0.625rem; color: #A78BFA;">Disc: −${formatPkr(order.discount_minor)}</div>` : ''}
          </td>
          <td style="padding: 10px 12px; text-align: right; font-family: monospace; color: #F59E0B;">
            ${formatPkr(order.cogs_minor || 0)}
          </td>
          <td style="padding: 10px 12px; text-align: right; font-family: monospace; color: #F87171;">
            ${formatPkr(order.total_logistics_cost_minor || 0)}
            ${(order.rto_courier_cost_minor || 0) > 0 ? `<div style="font-size: 0.625rem; color: #F87171;">RTO: ${formatPkr(order.rto_courier_cost_minor)}</div>` : ''}
          </td>
          <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-size: 0.75rem;">
            <div>Paid: ${formatPkr(order.supplier_payments_minor || 0)}</div>
            ${(order.supplier_outstanding_minor || 0) > 0 ? `<div style="color: #FBBF24;">Due: ${formatPkr(order.supplier_outstanding_minor)}</div>` : '<div style="color: rgba(255, 255, 255, 0.35);">Settled</div>'}
          </td>
          <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-weight: 700; color: ${isPositiveMargin ? '#34D399' : '#F87171'};">
            ${formatPkr(order.estimated_contribution_minor || 0)}
          </td>
          <td style="padding: 10px 12px; text-align: center;">
            <button type="button" class="btn-toggle-order-lines rep-icon-btn is-inspect" data-order-id="${escapeHtml(order.order_id)}" data-tooltip="${isExpanded ? 'Hide line details' : 'Inspect line-item economics'}" aria-label="Toggle details for order ${escapeHtml(order.order_number)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="${isExpanded ? 'M18 15l-6-6-6 6' : 'M6 9l6 6 6-6'}"/></svg>
            </button>
          </td>
        </tr>
        ${linesTableHtml}
      `;
    }).join('');

    // Mobile Order Cards
    const ordersCardsHtml = (orderEconomics.orders || []).map(order => {
      const isExpanded = expandedOrderIds.has(order.order_id);
      const isPositiveMargin = (order.estimated_contribution_minor || 0) >= 0;
      return `
        <div class="rep-order-card">
          <div class="rep-order-card-top">
            <div>
              <button type="button" class="invd-entity-link az-mono" data-open-order="${escapeHtml(order.order_id)}"><strong>#${escapeHtml(order.order_number)}</strong></button>
              <span style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.4); margin-left: 6px;">${escapeHtml(order.placed_at ? String(order.placed_at).slice(0, 10) : '')}</span>
            </div>
            <span style="font-size: 0.75rem; font-weight: 600; text-transform: uppercase; color: ${order.order_status === 'rto' ? '#F87171' : '#34D399'};">${escapeHtml(order.order_status)}</span>
          </div>
          <div class="rep-order-card-meta">
            <span>${escapeHtml(order.customer_name || 'Customer')}${order.coupon_code ? ` · ${escapeHtml(order.coupon_code)}` : ''}</span>
            <span style="color: #FFFFFF; font-weight: 600;">${formatPkr(order.customer_total_minor || 0)}</span>
          </div>
          <div style="display: flex; justify-content: space-between; font-size: 0.6875rem; color: rgba(255, 255, 255, 0.5); font-variant-numeric: tabular-nums;">
            <span>COGS: ${formatPkr(order.cogs_minor || 0)}</span>
            <span>Freight: ${formatPkr(order.total_logistics_cost_minor || 0)}</span>
            <span style="font-weight: 600; color: ${isPositiveMargin ? '#34D399' : '#F87171'};">Contrib: ${formatPkr(order.estimated_contribution_minor || 0)}</span>
          </div>
          <div style="display: flex; justify-content: flex-end; padding-top: 4px;">
            <button type="button" class="btn-toggle-order-lines rep-icon-btn is-inspect" data-order-id="${escapeHtml(order.order_id)}" data-tooltip="${isExpanded ? 'Hide lines' : 'Inspect lines'}" style="width: auto; padding: 4px 10px; font-size: 0.75rem; gap: 4px;">
              <span>${isExpanded ? 'Hide Lines' : 'Inspect Lines'}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="${isExpanded ? 'M18 15l-6-6-6 6' : 'M6 9l6 6 6-6'}"/></svg>
            </button>
          </div>
          ${isExpanded && order.lines ? `
            <div style="background: rgba(0, 0, 0, 0.3); border-radius: 6px; padding: 10px; margin-top: 6px; display: flex; flex-direction: column; gap: 6px; font-size: 0.75rem;">
              ${order.lines.map(l => `
                <div style="display: flex; justify-content: space-between; border-bottom: 1px solid rgba(255, 255, 255, 0.05); padding-bottom: 4px;">
                  <div>
                    <div style="color: #FFFFFF; font-weight: 500;">${escapeHtml(l.title || 'Item')}</div>
                    <div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.4);">${l.quantity}x @ ${formatPkr(l.unit_price_minor || 0)}</div>
                  </div>
                  <div style="text-align: right; font-family: monospace; font-weight: 600; color: ${(l.line_contribution_minor || 0) >= 0 ? '#34D399' : '#F87171'};">
                    ${formatPkr(l.line_contribution_minor || 0)}
                  </div>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');

    // Marketing Rows
    const marketingRowsHtml = ((marketingAnalytics && marketingAnalytics.channels) || []).map(c => `
      <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.06); font-size: 0.8125rem;">
        <td style="padding: 10px 12px; font-weight: 600; color: #F4F4F5;">${escapeHtml(c.utm_source)}</td>
        <td style="padding: 10px 12px; color: rgba(255, 255, 255, 0.7);">${escapeHtml(c.utm_medium)}</td>
        <td style="padding: 10px 12px; color: rgba(255, 255, 255, 0.7);">${escapeHtml(c.utm_campaign)}</td>
        <td style="padding: 10px 12px; font-weight: 600; text-align: center; font-variant-numeric: tabular-nums;">
          ${c.orders_count} <span style="font-size: 0.6875rem; color: rgba(255,255,255,0.45);">(${c.delivered_orders_count ?? 0} deliv${(c.rto_orders_count || 0) > 0 ? ` · ${c.rto_orders_count} RTO` : ''})</span>
        </td>
        <td style="padding: 10px 12px; font-weight: 600; color: #34D399; text-align: right; font-family: monospace;">
          ${escapeHtml(c.formatted_delivered_revenue || c.formatted_revenue)}
          <div style="font-size: 0.6875rem; color: rgba(255,255,255,0.45);">Booked: ${escapeHtml(c.formatted_revenue)}</div>
        </td>
        <td style="padding: 10px 12px; color: #A78BFA; text-align: right; font-family: monospace;">−${escapeHtml(c.formatted_discount)}</td>
      </tr>
    `).join('');

    const marketingCardsHtml = ((marketingAnalytics && marketingAnalytics.channels) || []).map(c => `
      <div style="background: #101318; border: 1px solid rgba(255, 255, 255, 0.06); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 6px;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <span style="font-weight: 600; color: #F4F4F5; font-size: 0.8125rem;">${escapeHtml(c.utm_source)}</span>
          <span style="font-size: 0.75rem; color: rgba(255, 255, 255, 0.5);">${escapeHtml(c.utm_medium)} / ${escapeHtml(c.utm_campaign)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 0.75rem; border-top: 1px solid rgba(255, 255, 255, 0.05); padding-top: 6px;">
          <span>Orders: ${c.orders_count} (${c.delivered_orders_count ?? 0} deliv)</span>
          <span style="font-family: monospace; font-weight: 600; color: #34D399;">${escapeHtml(c.formatted_delivered_revenue || c.formatted_revenue)}</span>
        </div>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="financial-reports-view">
        <div class="rep-toolbar">
          <div class="rep-toolbar-top">
            <div>
              <h2 class="rep-title">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color: #10B981;"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
                Reports, Analytics &amp; Unit Economics
              </h2>
              <p class="rep-subtitle">
                Authoritative P&amp;L, promo &amp; coupon ROI, RTO &amp; return losses, realized cash flow, and per-order contribution.
              </p>
            </div>
            <div class="rep-actions-group">
              <a id="btn-export-pnl-csv" href="${escapeHtml(csvPeriodUrl)}" download class="rep-icon-btn is-export" data-tooltip="Export P&L statement (CSV)" aria-label="Export P&L statement CSV" title="Export P&L statement (CSV)">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h2"/><path d="M8 17h2"/><path d="M14 13h2"/><path d="M14 17h2"/></svg>
              </a>
              <button type="button" id="btn-export-orders-csv" class="rep-icon-btn is-export" data-tooltip="Prepare per-order unit economics CSV" aria-label="Prepare orders CSV" title="Prepare orders CSV">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </button>
            </div>
          </div>
          <div id="order-export-status" aria-live="polite"></div>

          <div class="rep-toolbar-filters">
            <div class="rep-date-rail">
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === 'today' ? 'active' : ''}" data-preset="today">Today</button>
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === '7d' ? 'active' : ''}" data-preset="7d">7D</button>
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === '30d' ? 'active' : ''}" data-preset="30d">30D</button>
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === 'this_month' ? 'active' : ''}" data-preset="this_month">This Month</button>
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === 'last_month' ? 'active' : ''}" data-preset="last_month">Last Month</button>
              <button type="button" class="btn-preset-date rep-preset-pill ${selectedPreset === 'all_time' ? 'active' : ''}" data-preset="all_time">All Time</button>
            </div>

            <div class="rep-custom-date">
              <input type="date" id="report-start-date" value="${escapeHtml(startDate)}" class="rep-date-input" aria-label="Report start date" />
              <span style="color: rgba(255, 255, 255, 0.4); font-size: 0.75rem;">to</span>
              <input type="date" id="report-end-date" value="${escapeHtml(endDate)}" class="rep-date-input" aria-label="Report end date" />
              <button type="button" id="btn-apply-period" class="rep-icon-btn is-apply" data-tooltip="Apply custom date range" aria-label="Apply custom date range" title="Apply date range">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>
              </button>
            </div>

            <div class="rep-tz-badge">
              <span class="rep-tz-dot"></span>
              <span>Asia/Karachi (UTC+5)</span>
            </div>
          </div>
        </div>

        <!-- 5-Card Executive KPI Grid -->
        <div class="rep-kpis-grid">
          <div class="rep-kpi-card">
            <div class="rep-kpi-label">Delivered Net Revenue</div>
            <div id="kpi-net-revenue" class="rep-kpi-val">${escapeHtml(rev.formatted_net_revenue || formatPkr(netRevMinor))}</div>
            <div class="rep-kpi-sub">
              Gross: ${formatPkr(rev.gross_sales_minor || 0)} · Disc: −${formatPkr(rev.discounts_minor || 0)}
            </div>
          </div>

          <div class="rep-kpi-card">
            <div class="rep-kpi-label">Net Wholesale COGS</div>
            <div id="kpi-net-cogs" class="rep-kpi-val" style="color: #F59E0B;">${escapeHtml(cogs.formatted_net_cogs || formatPkr(cogs.net_cogs_minor || 0))}</div>
            <div class="rep-kpi-sub">
              Write-offs: ${formatPkr(cogs.inventory_writeoffs_minor || 0)} · Restocks: −${formatPkr(cogs.cogs_reversals_minor || 0)}
            </div>
          </div>

          <div class="rep-kpi-card">
            <div class="rep-kpi-label">Estimated Contribution</div>
            <div id="kpi-contribution" class="rep-kpi-val" style="color: #F4F4F5;">${escapeHtml(opRes.formatted_contribution_before_overhead || formatPkr(opRes.contribution_before_overhead_minor || 0))}</div>
            <div class="rep-kpi-sub" style="color: #F4F4F5;">
              ${Number(opRes.contribution_margin_percent ?? 0).toFixed(1)}% margin before overhead
            </div>
          </div>

          <div class="rep-kpi-card">
            <div class="rep-kpi-label">Freight &amp; Overhead</div>
            <div id="kpi-total-overhead" class="rep-kpi-val" style="color: #F87171;">${formatPkr((freight.total_freight_minor || 0) + (overhead.total_overhead_minor || 0))}</div>
            <div class="rep-kpi-sub">
              Freight: ${formatPkr(freight.total_freight_minor || 0)} · OpEx: ${formatPkr(overhead.total_overhead_minor || 0)}
            </div>
          </div>

          <div class="rep-kpi-card">
            <div class="rep-kpi-label">Estimated Operating Result</div>
            <div id="kpi-operating-result" class="rep-kpi-val ${isOpResultPos ? 'is-result-pos' : 'is-result-neg'}">${escapeHtml(opRes.formatted_net_operating_result || formatPkr(opResultMinor))}</div>
            <div class="rep-kpi-sub" style="color: ${isOpResultPos ? '#34D399' : '#F87171'}; font-weight: 600;">
              ${opMarginPct.toFixed(1)}% operating margin (pre-tax)
            </div>
          </div>
        </div>

        <!-- Visual Charts Row 1: Daily Trend + Waterfall Bridge -->
        <div class="rep-charts-split">
          <div class="rep-card">
            <div class="rep-card-header">
              <div>
                <h3 class="rep-card-title">Daily Financial Performance</h3>
                <p class="rep-subtitle" style="margin-top: 2px;">Click any day bar to inspect that day's orders.</p>
              </div>
              <div class="rep-chart-toggle">
                <button type="button" class="rep-preset-pill ${trendMode === 'realized' ? 'active' : ''}" data-trend-mode="realized">Realized P&amp;L</button>
                <button type="button" class="rep-preset-pill ${trendMode === 'demand' ? 'active' : ''}" data-trend-mode="demand">Booked, Promos &amp; RTO</button>
              </div>
            </div>
            ${buildDailyTrendChartSvg(dailySeries, trendMode)}
            <div class="rep-chart-legend">
              ${trendMode === 'realized'
                ? '<span><i class="rep-dot" style="background:#10B981;"></i>Delivered Sales</span><span><i class="rep-dot" style="background:#F59E0B;"></i>COGS + Freight</span><span><i class="rep-dot" style="background:#34D399;"></i>Est. Margin Line</span>'
                : '<span><i class="rep-dot" style="background:#38BDF8;"></i>Booked Orders</span><span><i class="rep-dot" style="background:#A78BFA;"></i>Coupon Discounts</span><span><i class="rep-dot" style="background:#F87171;"></i>RTO Loss Line</span>'}
            </div>
          </div>

          <div class="rep-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Gross-to-Operating-Result Waterfall</h3>
              <span class="rep-card-tag">Click row to drill down</span>
            </div>
            ${buildWaterfallBridgeHtml(rev, cogs, freight, overhead, opRes)}
          </div>
        </div>

        <!-- Visual Charts Row 2: Revenue Allocation Donut + Cash & Liabilities Meter -->
        <div class="rep-charts-split">
          <div class="rep-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Where Revenue Goes (Cost &amp; Discount Breakdown)</h3>
              <span class="rep-card-tag">Period Share</span>
            </div>
            ${buildAllocationDonutHtml(rev, cogs, freight, overhead, opRes, loss)}
          </div>

          <div class="rep-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Cash Flow vs Unsettled Balances</h3>
              <span class="rep-card-tag">Settlement Reality</span>
            </div>
            <div class="rep-cash-bars">
              <div class="rep-meter-group">
                <div class="rep-meter-head"><span>Cash Inflow vs Courier-Held COD</span><span class="az-num">${formatPkr(cash.total_cash_inflow_minor || 0)} cash / ${formatPkr(cash.courier_held_cod_outstanding_minor || 0)} held</span></div>
                <div class="rep-meter-track">
                  <div class="rep-meter-seg" style="width:${Math.round(((cash.total_cash_inflow_minor || 0) / cashInflowBarMax) * 100)}%; background:#10B981;" title="Cleared Cash Inflow"></div>
                  <div class="rep-meter-seg" style="width:${Math.round(((cash.courier_held_cod_outstanding_minor || 0) / cashInflowBarMax) * 100)}%; background:#FBBF24;" title="Courier-Held COD"></div>
                </div>
              </div>
              <div class="rep-meter-group">
                <div class="rep-meter-head"><span>Cash Outflow vs Unpaid Liabilities</span><span class="az-num">${formatPkr(cash.total_cash_outflow_minor || 0)} paid / ${formatPkr((cash.supplier_liabilities_outstanding_minor || 0) + (cash.refund_liabilities_outstanding_minor || 0))} due</span></div>
                <div class="rep-meter-track">
                  <div class="rep-meter-seg" style="width:${Math.round(((cash.total_cash_outflow_minor || 0) / cashInflowBarMax) * 100)}%; background:#38BDF8;" title="Disbursed Outflows"></div>
                  <div class="rep-meter-seg" style="width:${Math.round(((cash.supplier_liabilities_outstanding_minor || 0) / cashInflowBarMax) * 100)}%; background:#F87171;" title="Supplier Payables Owed"></div>
                  <div class="rep-meter-seg" style="width:${Math.round(((cash.refund_liabilities_outstanding_minor || 0) / cashInflowBarMax) * 100)}%; background:#EC4899;" title="Customer Refund Liabilities"></div>
                </div>
              </div>
              <div class="rep-meter-kpis">
                <div><span>Booked Demand (Placed)</span><strong class="az-num">${formatPkr(booked.booked_total_minor || 0)}</strong><small>${booked.booked_orders_count || 0} orders · ${booked.cancelled_orders_count || 0} cancelled</small></div>
                <div><span>Booked Promo Discounts</span><strong class="az-num" style="color:#A78BFA;">−${formatPkr(booked.booked_discounts_minor || 0)}</strong><small>Delivered: −${formatPkr(rev.discounts_minor || 0)}</small></div>
                <div><span>RTO &amp; Return Losses</span><strong class="az-num" style="color:#F87171;">−${formatPkr(loss.total_rto_and_return_loss_minor || 0)}</strong><small>${Number(r.rto_rate_percent || 0).toFixed(1)}% RTO rate</small></div>
              </div>
            </div>
          </div>
        </div>

        <!-- Promo ROI & RTO/Return Loss Cards -->
        <div class="rep-pnl-split">
          <div class="rep-card" id="rep-promo-roi-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Coupons &amp; Promotional ROI</h3>
              <button type="button" class="btn btn-secondary btn-sm" data-rep-nav="coupons">Manage Coupons →</button>
            </div>
            ${couponBreakdown.length ? `
              <div class="rep-table-wrap">
                <table class="admin-table">
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th style="text-align:center;">Orders</th>
                      <th style="text-align:right;">Discount</th>
                      <th style="text-align:right;">Delivered Sales</th>
                    </tr>
                  </thead>
                  <tbody>${couponRowsHtml}</tbody>
                </table>
              </div>
            ` : '<div class="rep-chart-empty">No coupon redemptions recorded in this period.</div>'}
          </div>

          <div class="rep-card" id="rep-rto-loss-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">RTO &amp; Return Loss Breakdown</h3>
              <div style="display:flex; gap:6px;">
                <button type="button" class="btn btn-secondary btn-sm" data-rep-nav="orders?status=rto">RTO Orders →</button>
                <button type="button" class="btn btn-secondary btn-sm" data-rep-nav="returns">Returns →</button>
              </div>
            </div>
            <div class="rep-line-row"><span class="rep-line-label">RTO Shipments</span><span class="rep-line-val">${loss.rto_shipments_count || 0} / ${r.total_shipments_count || 0} (${Number(r.rto_rate_percent || 0).toFixed(1)}%)</span></div>
            <div class="rep-line-row"><span class="rep-line-label">Outbound Freight Lost on RTO</span><span class="rep-line-val" style="color:#F87171;">−${formatPkr(loss.rto_outbound_freight_lost_minor || 0)}</span></div>
            <div class="rep-line-row"><span class="rep-line-label">RTO Return Courier Charges (100% AlphaZee)</span><span class="rep-line-val" style="color:#F87171;">−${formatPkr(loss.rto_return_freight_minor || 0)}</span></div>
            <div class="rep-line-row"><span class="rep-line-label">Damaged RTO Stock Write-Offs</span><span class="rep-line-val" style="color:#F59E0B;">−${formatPkr(loss.damaged_inventory_writeoffs_minor || 0)}</span></div>
            <div class="rep-line-row"><span class="rep-line-label">Completed Return Refunds (Bank)</span><span class="rep-line-val" style="color:#F87171;">−${formatPkr(loss.completed_refund_reversals_minor || 0)}</span></div>
            <div class="rep-line-row"><span class="rep-line-label">Customer Return Freight (100% AlphaZee)</span><span class="rep-line-val" style="color:#F87171;">−${formatPkr(loss.customer_return_freight_minor || 0)}</span></div>
            <div class="rep-line-row is-total"><span style="color:#F87171;">Total RTO &amp; Return Impact</span><span class="rep-line-val" style="color:#F87171;">−${formatPkr(loss.total_rto_and_return_loss_minor || 0)}</span></div>
          </div>
        </div>

        <!-- P&L Statement & Cash Reconciliation -->
        <div class="rep-pnl-split">
          <div class="rep-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Period Income Statement (P&amp;L)</h3>
              <span class="rep-card-tag">Delivered Basis</span>
            </div>
            <div>
              <div class="rep-sec-title">Revenue</div>
              <div class="rep-line-row"><span class="rep-line-label">Gross Delivered Sales</span><span class="rep-line-val">${formatPkr(rev.gross_sales_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Customer Discounts (Coupons)</span><span class="rep-line-val" style="color: #A78BFA;">−${formatPkr(rev.discounts_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Customer Shipping Fee</span><span class="rep-line-val">+${formatPkr(rev.shipping_revenue_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Completed Sales Reversals (Returns)</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr(rev.sales_reversals_minor || 0)}</span></div>
              <div class="rep-line-row is-total"><span style="color: #34D399;">Net Revenue</span><span class="rep-line-val" style="color: #34D399;">${formatPkr(netRevMinor)}</span></div>
            </div>

            <div style="border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 10px;">
              <div class="rep-sec-title">Cost of Goods Sold (COGS)</div>
              <div class="rep-line-row"><span class="rep-line-label">Gross Wholesale COGS (incl. Write-offs)</span><span class="rep-line-val">${formatPkr(cogs.gross_cogs_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Sellable Return Restocks (COGS Reversals)</span><span class="rep-line-val" style="color: #34D399;">−${formatPkr(cogs.cogs_reversals_minor || 0)}</span></div>
              <div class="rep-line-row is-total"><span style="color: #F59E0B;">Net Wholesale COGS</span><span class="rep-line-val" style="color: #F59E0B;">${formatPkr(cogs.net_cogs_minor || 0)}</span></div>
            </div>

            <div class="rep-callout-box is-blue">
              <div>
                <div class="rep-callout-title">Contribution Before Overhead</div>
                <div class="rep-callout-sub">Net Revenue − Net COGS − Freight − Packaging</div>
              </div>
              <div style="text-align: right;">
                <div class="rep-callout-val" style="color: #F4F4F5;">${formatPkr(opRes.contribution_before_overhead_minor || 0)}</div>
                <div style="font-size: 0.6875rem; color: #F4F4F5; font-weight: 600;">${Number(opRes.contribution_margin_percent ?? 0).toFixed(1)}% Margin</div>
              </div>
            </div>

            <div style="border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 10px;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                <span class="rep-sec-title" style="margin: 0;">Evidenced Logistics &amp; Overhead</span>
                <button type="button" class="btn btn-secondary btn-sm" data-rep-nav="expenses">Open Expenses →</button>
              </div>
              <div class="rep-line-row"><span class="rep-line-label">Outbound Courier Freight</span><span class="rep-line-val">${formatPkr(freight.outbound_freight_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">RTO Transport Freight (100% AlphaZee)</span><span class="rep-line-val" style="color: #F87171;">${formatPkr(freight.rto_freight_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Customer Return Freight (100% AlphaZee)</span><span class="rep-line-val" style="color: #F87171;">${formatPkr(freight.customer_return_freight_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Packaging &amp; Boxes</span><span class="rep-line-val">${formatPkr(overhead.packaging_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Advertising &amp; Marketing</span><span class="rep-line-val">${formatPkr(overhead.advertising_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Platform &amp; Hosting</span><span class="rep-line-val">${formatPkr(overhead.platform_hosting_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Salaries &amp; Wages</span><span class="rep-line-val">${formatPkr(overhead.salaries_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Office &amp; General Overhead</span><span class="rep-line-val">${formatPkr((overhead.office_supplies_minor || 0) + (overhead.other_overhead_minor || 0))}</span></div>
              <div class="rep-line-row is-total"><span style="color: #F87171;">Total Evidenced Logistics &amp; Overhead</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr((freight.total_freight_minor || 0) + (overhead.total_overhead_minor || 0))}</span></div>
            </div>

            <div class="rep-callout-box" style="background: rgba(0, 0, 0, 0.4); border-color: rgba(255, 255, 255, 0.1);">
              <div>
                <div class="rep-callout-title" style="font-size: 0.9375rem;">Estimated Operating Result</div>
                <div class="rep-callout-sub">Net Revenue less Net COGS, Freight &amp; Overhead</div>
              </div>
              <div style="text-align: right;">
                <div class="rep-callout-val" style="color: ${isOpResultPos ? '#34D399' : '#F87171'}; font-size: 1.25rem;">${formatPkr(opResultMinor)}</div>
                <div style="font-size: 0.6875rem; color: ${isOpResultPos ? '#34D399' : '#F87171'}; font-weight: 600;">${opMarginPct.toFixed(1)}% Operating Margin</div>
              </div>
            </div>
            <div style="font-size: 0.6875rem; color: rgba(255, 255, 255, 0.35); line-height: 1.4;">
              <strong>Disclosure:</strong> ${escapeHtml(opRes.disclaimer || 'Estimated operational snapshot based on recorded transactions; not final audited net profit.')}
            </div>
          </div>

          <div class="rep-card" id="rep-cash-card">
            <div class="rep-card-header">
              <h3 class="rep-card-title">Cash Movement &amp; Account Reconciliation</h3>
              <span class="rep-card-tag">Realized Cash Flow</span>
            </div>
            <div>
              <div class="rep-sec-title">Cash Inflows (Actual Receipts)</div>
              <div class="rep-line-row"><span class="rep-line-label">Bank &amp; EasyPaisa Prepayments Cleared</span><span class="rep-line-val">+${formatPkr(cash.bank_customer_receipts_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Courier COD Cash Remitted into Bank</span><span class="rep-line-val">+${formatPkr(cash.courier_cod_remitted_minor || 0)}</span></div>
              <div class="rep-line-row is-total"><span style="color: #34D399;">Total Cash Inflows</span><span class="rep-line-val" style="color: #34D399;">${formatPkr(cash.total_cash_inflow_minor || 0)}</span></div>
            </div>

            <div style="border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 10px;">
              <div class="rep-sec-title">Cash Outflows (Disbursements)</div>
              <div class="rep-line-row"><span class="rep-line-label">Supplier Payments Disbursed</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr(cash.supplier_payments_paid_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Customer Refunds Paid</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr(cash.refunds_paid_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Direct Cash &amp; Bank Expenses Paid</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr(cash.business_expenses_paid_cash_or_bank_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Courier Freight Deductions Settled (Non-Cash)</span><span class="rep-line-val" style="color: rgba(255,255,255,0.55);">${formatPkr(cash.courier_deductions_settled_minor || 0)}</span></div>
              <div class="rep-line-row is-total"><span style="color: #F87171;">Total Cash Outflows</span><span class="rep-line-val" style="color: #F87171;">−${formatPkr(cash.total_cash_outflow_minor || 0)}</span></div>
            </div>

            <div class="rep-callout-box" style="background: rgba(0, 0, 0, 0.4); border-color: rgba(255, 255, 255, 0.1);">
              <div>
                <div class="rep-callout-title" style="font-size: 0.9375rem;">Net Cash Movement</div>
                <div class="rep-callout-sub">Realized cash inflow less disbursed outflow</div>
              </div>
              <div style="text-align: right;">
                <div class="rep-callout-val" style="color: ${(cash.net_cash_movement_minor || 0) >= 0 ? '#34D399' : '#F87171'}; font-size: 1.25rem;">${formatPkr(cash.net_cash_movement_minor || 0)}</div>
              </div>
            </div>

            <div style="border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 10px;">
              <div class="rep-sec-title">Outstanding Receivables &amp; Liabilities (Current)</div>
              <div class="rep-line-row"><span class="rep-line-label">Courier-Held COD (Pending Remittance)</span><span class="rep-line-val" style="color: #FBBF24; font-weight: 600;">${formatPkr(cash.courier_held_cod_outstanding_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Outstanding Supplier Liabilities</span><span class="rep-line-val" style="color: #F87171; font-weight: 600;">${formatPkr(cash.supplier_liabilities_outstanding_minor || 0)}</span></div>
              <div class="rep-line-row"><span class="rep-line-label">Customer Refund Liabilities Payable</span><span class="rep-line-val" style="color: #F87171; font-weight: 600;">${formatPkr(cash.refund_liabilities_outstanding_minor || 0)}</span></div>
            </div>
          </div>
        </div>

        <!-- Per-Order Economics -->
        <div class="rep-card">
          <div class="rep-orders-toolbar">
            <div>
              <h3 class="rep-card-title">Per-Order Economics &amp; Unit Margins</h3>
              <p class="rep-subtitle" style="margin-top: 2px;">Wholesale cost, coupon discounts, outbound freight, RTO losses, and net contribution per order.</p>
            </div>
            <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
              ${orderCouponFilter ? `<button type="button" id="btn-clear-order-coupon" class="rep-preset-pill active" title="Clear coupon filter">Coupon: ${escapeHtml(orderCouponFilter)} ✕</button>` : ''}
              <select id="report-order-status-filter" class="rep-status-select" aria-label="Filter by order status">
                <option value="" ${orderStatusFilter === '' ? 'selected' : ''}>All Order Statuses</option>
                <option value="delivered" ${orderStatusFilter === 'delivered' ? 'selected' : ''}>Delivered</option>
                <option value="dispatched" ${orderStatusFilter === 'dispatched' ? 'selected' : ''}>Dispatched</option>
                <option value="confirmed" ${orderStatusFilter === 'confirmed' ? 'selected' : ''}>Confirmed</option>
                <option value="placed" ${orderStatusFilter === 'placed' ? 'selected' : ''}>Placed</option>
                <option value="rto" ${orderStatusFilter === 'rto' ? 'selected' : ''}>RTO</option>
                <option value="cancelled" ${orderStatusFilter === 'cancelled' ? 'selected' : ''}>Cancelled</option>
              </select>
              <input type="text" id="report-order-search" class="rep-search-input" placeholder="Order #, customer, coupon..." value="${escapeHtml(orderSearchQuery)}" aria-label="Search orders" />
              <button type="button" id="btn-filter-orders" class="rep-icon-btn is-apply" data-tooltip="Filter orders" aria-label="Filter orders" title="Filter orders">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              </button>
            </div>
          </div>

          <div class="rep-table-wrap rep-table-desktop">
            <table class="admin-table">
              <thead>
                <tr>
                  <th style="width: 135px;">Order #</th>
                  <th>Customer / Promo</th>
                  <th style="width: 95px;">Status</th>
                  <th style="text-align: right; width: 115px;">Total</th>
                  <th style="text-align: right; width: 100px;">COGS</th>
                  <th style="text-align: right; width: 105px;">Logistics</th>
                  <th style="text-align: right; width: 110px;">Payables</th>
                  <th style="text-align: right; width: 115px;">Contribution</th>
                  <th style="text-align: center; width: 55px;">Lines</th>
                </tr>
              </thead>
              <tbody>
                ${ordersRowsHtml.length ? ordersRowsHtml : '<tr><td colspan="9" style="padding: 36px 12px; text-align: center; color: rgba(255,255,255,0.4);">No orders recorded for this period matching the selected criteria.</td></tr>'}
              </tbody>
            </table>
          </div>

          <div class="rep-order-cards">
            ${ordersCardsHtml.length ? ordersCardsHtml : '<div style="padding: 24px 12px; text-align: center; color: rgba(255,255,255,0.4);">No orders recorded matching criteria.</div>'}
          </div>

          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.75rem; color: rgba(255, 255, 255, 0.5); padding-top: 10px; border-top: 1px solid rgba(255, 255, 255, 0.06);">
            <div>Showing ${(orderEconomics.orders || []).length} of ${orderEconomics.total_orders || 0} orders</div>
            ${orderEconomics.total_orders > orderLimit ? `
              <div style="display: flex; gap: 6px;">
                <button type="button" id="btn-orders-prev" ${orderOffset === 0 ? 'disabled' : ''} class="rep-icon-btn" data-tooltip="Previous page" style="width: auto; padding: 4px 10px; font-size: 0.75rem;">Prev</button>
                <button type="button" id="btn-orders-next" ${orderOffset + orderLimit >= orderEconomics.total_orders ? 'disabled' : ''} class="rep-icon-btn" data-tooltip="Next page" style="width: auto; padding: 4px 10px; font-size: 0.75rem;">Next</button>
              </div>
            ` : ''}
          </div>
        </div>

        <!-- Marketing Attribution (Period-Scoped) -->
        <div class="rep-card" id="rep-marketing-card">
          <div class="rep-card-header">
            <h3 class="rep-card-title">Marketing Attribution &amp; Campaign Conversion (UTM)</h3>
            <span class="rep-card-tag">${((marketingAnalytics && marketingAnalytics.channels) || []).length} Channels</span>
          </div>
          <div class="rep-table-wrap rep-table-desktop">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>UTM Source</th>
                  <th>Medium</th>
                  <th>Campaign</th>
                  <th style="text-align: center; width: 150px;">Orders</th>
                  <th style="text-align: right; width: 140px;">Delivered / Booked</th>
                  <th style="text-align: right; width: 120px;">Discounts</th>
                </tr>
              </thead>
              <tbody>
                ${marketingRowsHtml.length ? marketingRowsHtml : '<tr><td colspan="6" style="padding: 24px 12px; text-align: center; color: rgba(255,255,255,0.4);">No UTM attribution data recorded for this period.</td></tr>'}
              </tbody>
            </table>
          </div>
          <div class="rep-order-cards">
            ${marketingCardsHtml.length ? marketingCardsHtml : '<div style="padding: 16px; text-align: center; color: rgba(255,255,255,0.4);">No UTM attribution data recorded.</div>'}
          </div>
        </div>
      </div>
    `;

    // Wire Async CSV Export
    const exportPanel = container.querySelector('#order-export-status');
    const exportButton = container.querySelector('#btn-export-orders-csv');
    let refreshId = 0;
    let pollTimer;
    let renderedJobs;
    let retryDelay = 3000;
    const exportViewIsCurrent = () => exportPanel?.isConnected && container.contains(exportPanel);
    const refreshExports = async () => {
      clearTimeout(pollTimer);
      if (!exportViewIsCurrent()) return;
      const requestId = ++refreshId;
      try {
        const jobs = await fetchOrderReportExports();
        if (requestId !== refreshId || !exportViewIsCurrent()) return;
        retryDelay = 3000;
        const markup = jobs.map(job => {
          const stamp = escapeHtml(fmtDateTimeText(job.snapshot_at ?? job.created_at));
          const states = {
            queued: 'Order CSV queued',
            running: 'Preparing order CSV',
            failed: job.failure === 'narrow_filters'
              ? 'Export too large. Narrow the filters and try again.'
              : 'Export interrupted. Request another export.',
          };
          const message = job.state === 'ready'
            ? `<a href="${escapeHtml(getOrderReportExportDownloadUrl(job.id))}" download>Download orders CSV</a>`
            : escapeHtml(states[job.state]);
          return `<p class="rep-kpi-sub">${message} · ${stamp}</p>`;
        }).join('');
        if (markup !== renderedJobs) {
          exportPanel.innerHTML = markup;
          renderedJobs = markup;
        }
        if (jobs.some(job => job.state === 'queued' || job.state === 'running')) {
          pollTimer = setTimeout(refreshExports, 3000);
        }
      } catch (error) {
        if (requestId !== refreshId || !exportViewIsCurrent()) return;
        renderedJobs = undefined;
        exportPanel.textContent = error.message;
        if (error.status === 0 || error.status >= 500) {
          pollTimer = setTimeout(refreshExports, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 30000);
        }
      }
    };
    exportButton?.addEventListener('click', async () => {
      exportButton.disabled = true;
      clearTimeout(pollTimer);
      ++refreshId;
      try {
        await queueOrderReportExport(orderExportFilters);
        await refreshExports();
      } catch (error) {
        if (!exportViewIsCurrent()) return;
        if (error.data?.detail?.code === 'export_worker_disabled' || error.status === 404) {
          const download = document.createElement('a');
          download.href = getOrderEconomicsCsvUrl(orderExportFilters);
          download.download = '';
          download.click();
        } else {
          renderedJobs = undefined;
          exportPanel.textContent = error.message;
        }
      } finally {
        exportButton.disabled = false;
      }
    });
    void refreshExports();

    // Wire Date Presets & Custom Apply
    container.querySelectorAll('.btn-preset-date').forEach(btn => {
      btn.addEventListener('click', () => {
        setDatePreset(btn.getAttribute('data-preset'));
        orderOffset = 0;
        loadData();
      });
    });
    container.querySelector('#btn-apply-period')?.addEventListener('click', () => {
      startDate = container.querySelector('#report-start-date')?.value || '';
      endDate = container.querySelector('#report-end-date')?.value || '';
      selectedPreset = 'custom';
      orderOffset = 0;
      loadData();
    });

    // Wire Trend Mode & Day Click
    container.querySelectorAll('[data-trend-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        trendMode = btn.getAttribute('data-trend-mode') || 'realized';
        render();
      });
    });
    container.querySelectorAll('[data-day]').forEach(el => {
      const dStr = el.getAttribute('data-day');
      if (dStr && onNavigate) {
        el.addEventListener('click', () => onNavigate(`orders?date=${encodeURIComponent(dStr)}`));
      }
    });

    // Wire Cross-Page Navigation
    container.querySelectorAll('[data-rep-nav]').forEach(btn => {
      const tgt = btn.getAttribute('data-rep-nav');
      if (tgt && onNavigate) {
        btn.addEventListener('click', () => onNavigate(tgt));
      }
    });
    container.querySelectorAll('[data-open-order]').forEach(btn => {
      const id = btn.getAttribute('data-open-order');
      if (id && onOpenOrder) btn.addEventListener('click', () => onOpenOrder(id));
    });
    container.querySelectorAll('[data-open-customer]').forEach(btn => {
      const id = btn.getAttribute('data-open-customer');
      if (id && onSelectCustomer) btn.addEventListener('click', () => onSelectCustomer(id));
    });
    container.querySelectorAll('[data-filter-coupon]').forEach(btn => {
      btn.addEventListener('click', () => {
        orderCouponFilter = btn.getAttribute('data-filter-coupon') || '';
        orderOffset = 0;
        loadData();
      });
    });
    container.querySelector('#btn-clear-order-coupon')?.addEventListener('click', () => {
      orderCouponFilter = '';
      orderOffset = 0;
      loadData();
    });

    // Order Filters & Pagination
    container.querySelector('#report-order-status-filter')?.addEventListener('change', e => {
      orderStatusFilter = e.target.value || '';
      orderOffset = 0;
      loadData();
    });
    let searchTimer = null;
    const orderSearchInput = container.querySelector('#report-order-search');
    orderSearchInput?.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        orderSearchQuery = orderSearchInput.value.trim();
        orderOffset = 0;
        loadData();
      }, 300);
    });
    orderSearchInput?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        clearTimeout(searchTimer);
        orderSearchQuery = orderSearchInput.value.trim();
        orderOffset = 0;
        loadData();
      }
    });
    container.querySelector('#btn-filter-orders')?.addEventListener('click', () => {
      orderStatusFilter = container.querySelector('#report-order-status-filter')?.value || '';
      orderSearchQuery = container.querySelector('#report-order-search')?.value.trim() || '';
      orderOffset = 0;
      loadData();
    });
    container.querySelector('#btn-orders-prev')?.addEventListener('click', () => {
      if (orderOffset >= orderLimit) {
        orderOffset -= orderLimit;
        loadData();
      }
    });
    container.querySelector('#btn-orders-next')?.addEventListener('click', () => {
      if (orderOffset + orderLimit < orderEconomics.total_orders) {
        orderOffset += orderLimit;
        loadData();
      }
    });
    container.querySelectorAll('.btn-toggle-order-lines').forEach(btn => {
      btn.addEventListener('click', () => {
        const orderId = btn.getAttribute('data-order-id');
        if (expandedOrderIds.has(orderId)) expandedOrderIds.delete(orderId);
        else expandedOrderIds.add(orderId);
        render();
      });
    });
  }

  await loadData();
}
