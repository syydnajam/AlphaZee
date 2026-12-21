import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { mountOverviewCommandCenter } from '../src/components/admin/OverviewCommandCenter.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/admin', search: '' },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
}

function sampleDashboard(preset = '30d') {
  return {
    preset,
    start_date: '2026-11-22',
    end_date: '2026-12-21',
    timezone: 'Asia/Karachi',
    checkout_enabled: true,
    action_queue: {
      confirm_new_orders: 2,
      ready_to_dispatch: 1,
      payment_hold_review_due: 1,
      unremitted_cod_shipments: 3,
      unremitted_cod_minor: 850000,
      open_returns: 1,
      uninspected_rto_shipments: 0,
      open_shortages: 1,
      ownership_reviews_required: 0,
    },
    kpis: {
      booked_orders_count: 14,
      booked_gmv_minor: 4200000,
      booked_aov_minor: 300000,
      booked_delta_pct: 12.5,
      delivered_orders_count: 10,
      delivered_net_sales_minor: 3100000,
      delivered_delta_pct: 8.0,
      estimated_contribution_minor: 1150000,
      contribution_margin_pct: 37.1,
      cash_received_minor: 2250000,
      bank_receipts_minor: 1000000,
      cod_remitted_minor: 1250000,
      courier_held_cod_minor: 850000,
      courier_held_cod_shipments: 3,
      operating_expenses_minor: 200000,
      top_expense_category: 'advertising',
      rto_rate_percent: 9.1,
      delivered_shipments_count: 10,
      rto_shipments_count: 1,
      rto_freight_minor: 25000,
      total_skus: 12,
      total_available_units: 45,
      total_held_units: 4,
      stock_value_cost_minor: 6400000,
      out_of_stock_skus: 1,
      low_stock_skus: 2,
      blocked_skus: 1,
      at_risk_skus_total: 4,
      supplier_payables_outstanding_minor: 950000,
      suppliers_with_balance_count: 2,
      refund_outstanding_minor: 150000,
      open_returns_count: 1,
      unique_visitors: 400,
      conversion_rate_pct: 3.5,
      new_customers_period: 11,
      repeat_customers_period: 3,
      total_customers: 40,
      vip_customers: 4,
      watchlist_customers: 1,
    },
    daily_trend: [
      { date: '2026-12-20', label: '20 Dec', booked_orders: 3, booked_minor: 900000, delivered_orders: 2, delivered_minor: 600000, rto_count: 0 },
      { date: '2026-12-21', label: '21 Dec', booked_orders: 2, booked_minor: 500000, delivered_orders: 1, delivered_minor: 250000, rto_count: 0 },
    ],
    order_pipeline: [
      { status: 'placed', label: 'Placed', count: 2, share_pct: 14.3, amount_minor: 600000 },
      { status: 'delivered', label: 'Delivered', count: 10, share_pct: 71.4, amount_minor: 3100000 },
    ],
    funnel_steps: [
      { step: 'store_visit', label: 'Store Visits', sessions: 400, conversion_from_prev_pct: null, conversion_from_top_pct: 100 },
      { step: 'order_placed', label: 'Orders Placed', sessions: 14, conversion_from_prev_pct: 35.0, conversion_from_top_pct: 3.5 },
    ],
    channel_attribution: [
      { utm_source: 'meta', visitors: 220, orders_count: 9, conversion_pct: 4.1, booked_minor: 2700000 },
    ],
    pnl_waterfall: [
      { key: 'net_sales', label: 'Delivered Net Sales', amount_minor: 3100000, kind: 'positive', target_section: 'reports:pnl-revenue' },
      { key: 'opex', label: 'Operating Expenses', amount_minor: -200000, kind: 'negative', target_section: 'expenses' },
    ],
    top_skus: [
      { supplier_variant_id: 'sv-1', variant_id: 10, product_title: 'Wool Coat', sku: 'WC-M', units_sold: 6, revenue_minor: 1800000, available_to_sell: 4 },
    ],
    risk_skus: [
      { supplier_variant_id: 'sv-2', variant_id: 11, product_title: 'Linen Shirt', sku: 'LS-S', units_sold: 0, revenue_minor: 0, available_to_sell: 0, has_open_shortage: true },
    ],
    recent_orders: [
      { order_id: 'ord-1', order_number: 'AZ-1001', placed_at: '2026-12-21T10:00:00Z', customer_id: 'cust-1', customer_name: 'Sana', city: 'Karachi', total_minor: 300000, order_status: 'placed', payment_method: 'cod', payment_status: 'pending', items_count: 1 },
    ],
    supplier_summaries: [
      { supplier_id: 'sup-1', handle: 'smd', name: 'smd', active_skus: 5, physical_units: 30, open_shortages: 1, payable_outstanding_minor: 950000 },
    ],
    courier_summaries: [
      { courier_code: 'postex', in_transit_count: 2, delivered_count: 8, rto_count: 1, rto_rate_pct: 11.1, unremitted_cod_count: 3, unremitted_cod_minor: 850000 },
    ],
  };
}

test('OverviewCommandCenter renders 12 KPIs, charts, teleports on card/bar clicks, and opens drawers', async () => {
  installBrowserEnv();
  const host = createMockElement('div');
  const originalFetch = globalThis.fetch;
  const teleports = [];
  const invOpens = [];
  const remits = [];

  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes('/admin/overview/dashboard')) {
      return new Response(JSON.stringify(sampleDashboard()), { status: 200 });
    }
    if (u.includes('/admin/overview/cod-receivables')) {
      return new Response(JSON.stringify({
        total_outstanding_minor: 850000,
        total_shipments: 1,
        by_courier: [{ courier_code: 'postex', unremitted_cod_count: 1, unremitted_cod_minor: 850000 }],
        shipments: [{ shipment_id: 'sh-1', order_id: 'ord-1', order_number: 'AZ-1001', courier_code: 'postex', tracking_number: 'PX-1', customer_name: 'Sana', city: 'Karachi', cod_amount_minor: 850000, cod_remitted_amount_minor: 0, settlement_deductions_minor: 0, outstanding_minor: 850000 }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    const view = mountOverviewCommandCenter(host, {
      onTeleport: target => teleports.push(target),
      onOpenInventoryDetail: id => invOpens.push(id),
      onOpenRemit: shId => remits.push(shId),
    });
    await view.ready;
    await flush();

    // 12 KPI cards rendered
    assert.equal(host.querySelectorAll('[data-kpi-id]').length, 12);

    // Click Low Stock KPI -> teleports to inventory?filter=low_or_zero
    host.querySelector('[data-kpi-id="low_stock"]')?.click();
    assert.equal(teleports.at(-1), 'inventory?filter=low_or_zero');

    // Click Delivered Sales KPI -> teleports to reports with preset & section=pnl-revenue
    host.querySelector('[data-kpi-id="sales"]')?.click();
    assert.ok(teleports.at(-1).startsWith('reports?'));
    assert.ok(teleports.at(-1).includes('section=pnl-revenue'));

    // Click Daily Trend bar -> teleports to orders?date=2026-12-20
    host.querySelector('[data-trend-date="2026-12-20"]')?.dispatchEvent({ type: 'click' });
    assert.equal(teleports.at(-1), 'orders?date=2026-12-20');

    // Click Top SKU row -> opens Inventory Detail Page
    host.querySelector('[data-inv-id="sv-1"]')?.click();
    assert.equal(invOpens[0], 'sv-1');

    // Click Courier-Held COD KPI -> opens COD Receivables Drawer & Remit button works
    host.querySelector('[data-kpi-id="cod_held"]')?.click();
    await flush();
    assert.ok(host.innerHTML.includes('Courier-Held COD Receivables'));
    host.querySelector('[data-remit-shipment="sh-1"]')?.click();
    assert.equal(remits[0], 'sh-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
