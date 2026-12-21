import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { fetchAdminOrderDetail } from '../src/utils/api.js';
import { mountOrderDetailPage } from '../src/components/admin/OrderDetailPage.js';
import { createAdminConsoleModal } from '../src/components/AdminConsole.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv(initialPath = '/admin/orders') {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  const app = createMockElement('div');
  app.id = 'app';
  doc.body.appendChild(app);
  doc.getElementById = id => doc.body.querySelector(`#${id}`);
  doc.activeElement = doc.body;
  globalThis.document = doc;

  const initial = new URL(initialPath, 'http://localhost');
  const location = {
    protocol: 'http:',
    hostname: 'localhost',
    port: '',
    pathname: initial.pathname,
    search: initial.search,
  };
  const update = path => {
    const next = new URL(path, 'http://localhost');
    location.pathname = next.pathname;
    location.search = next.search;
  };
  const pushed = [];
  const history = {
    state: null,
    replaceState(state, _, path) { this.state = state; update(path); },
    pushState(state, _, path) { this.state = state; pushed.push(path); update(path); },
    go() {},
  };
  globalThis.window = {
    location,
    history,
    confirm: () => true,
    prompt: () => 'Warehouse confirmed',
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.confirm = () => true;
  globalThis.prompt = () => 'Warehouse confirmed';
  return { app, doc, location, history, pushed };
}

function sampleOrderDetail(overrides = {}) {
  return {
    id: 'ord-101',
    order_number: 'AZ-2026-0101',
    customer_name: 'Ayesha Khan',
    customer_phone: '03001234567',
    customer_email: 'ayesha@example.com',
    shipping_address_line1: 'House 12, Street 4',
    shipping_address_line2: 'DHA Phase 6',
    shipping_city: 'Karachi',
    shipping_province: 'Sindh',
    shipping_postal_code: '75500',
    payment_method: 'bank_transfer',
    payment_status: 'pending',
    order_status: 'placed',
    subtotal: { minor: 450000, formatted: 'PKR 4,500' },
    discount_amount: { minor: 50000, formatted: 'PKR 500' },
    coupon_code: 'EID500',
    shipping_fee: { minor: 20000, formatted: 'PKR 200' },
    total: { minor: 420000, formatted: 'PKR 4,200' },
    total_acquisition_cost_minor: 250000,
    estimated_contribution_minor: 150000,
    shipping_rule_snapshot: 'All Pakistan flat PKR 200',
    utm_source: 'instagram',
    utm_medium: 'paid_social',
    utm_campaign: 'eid_drop',
    customer_notes: 'Call before delivery',
    placed_at: '2026-12-20T10:00:00Z',
    customer_summary: {
      customer_id: 'cust-77',
      total_orders: 4,
      delivered_orders: 3,
      rto_orders: 1,
      reliability_pct: 75,
      is_vip: true,
      is_blacklisted: false,
    },
    lines: [
      {
        id: 'line-1',
        variant_id: 11,
        product_id: 'prod-9',
        product_slug: 'linen-kurta',
        product_title: 'Linen Kurta',
        variant_sku: 'LK-BLK-M',
        size: 'M',
        color: 'Black',
        image_url: '/media/kurta.jpg',
        unit_price: { minor: 450000, formatted: 'PKR 4,500' },
        quantity: 1,
        line_total: { minor: 450000, formatted: 'PKR 4,500' },
        unit_cost_minor: 250000,
        acquisition_cost_minor: 250000,
        ownership_source: 'vendor_managed',
        supplier_id: 5,
        supplier_name: 'Silk Mill',
        supplier_handle: 'silk-mill',
        reservation_stage: 'held',
        reservation_quantity: 1,
        legacy_stock_hold: false,
      },
    ],
    receipts: [
      {
        id: 'rec-1',
        receipt_image_url: '/api/v1/orders/AZ-2026-0101/payment-evidence/' + 'a'.repeat(64),
        bank_reference: 'HBL-998811',
        uploaded_at: '2026-12-20T10:15:00Z',
        verified_at: null,
      },
    ],
    shipments: [],
    returns: [],
    ...overrides,
  };
}

test('fetchAdminOrderDetail requests GET /api/v1/admin/orders/:id', async () => {
  installBrowserEnv('/admin/orders/ord-101');
  let requestedUrl = null;
  globalThis.fetch = async url => {
    requestedUrl = url;
    return { ok: true, status: 200, json: async () => sampleOrderDetail() };
  };
  const data = await fetchAdminOrderDetail('ord-101');
  assert.equal(requestedUrl, '/api/v1/admin/orders/ord-101');
  assert.equal(data.order_number, 'AZ-2026-0101');
});

test('OrderDetailPage renders full order sections, lightbox, navigation callbacks, and actions', async () => {
  installBrowserEnv('/admin/orders/ord-101');
  const container = createMockElement('div');
  let detailCalls = 0;
  let confirmCalled = false;
  let openedProduct = null;
  let openedSupplier = null;
  let openedCustomer = null;
  let backedOut = false;

  globalThis.fetch = async (url, opts = {}) => {
    if (url === '/api/v1/admin/orders/ord-101') {
      detailCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => sampleOrderDetail(confirmCalled ? { order_status: 'confirmed', supplier_confirmed_at: '2026-12-20T11:00:00Z' } : {}),
      };
    }
    if (url === '/api/v1/admin/orders/ord-101/confirm-supplier' && opts.method === 'POST') {
      confirmCalled = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const view = mountOrderDetailPage(container, 'ord-101', {
    onBackToOrders: () => { backedOut = true; },
    onOpenProduct: pid => { openedProduct = pid; },
    onOpenSupplier: handle => { openedSupplier = handle; },
    onOpenCustomer: cid => { openedCustomer = cid; },
  });
  await view.ready;

  assert.equal(container.querySelector('.ord-detail-title')?.textContent, 'AZ-2026-0101');
  assert.ok(container.innerHTML.includes('Estimated contribution before overhead'));
  assert.ok(container.innerHTML.includes('75% reliable'));
  assert.ok(container.innerHTML.includes('All Pakistan flat PKR 200'));
  assert.ok(container.innerHTML.includes('instagram'));

  const thumb = container.querySelector('.ord-detail-line-thumb');
  assert.equal(thumb?.src, '/media/kurta.jpg');

  container.querySelector('.ord-detail-product-btn')?.click();
  assert.equal(openedProduct, 'prod-9');

  container.querySelector('.ord-detail-supplier-link')?.click();
  assert.equal(openedSupplier, 'silk-mill');

  container.querySelector('.ord-detail-customer-link')?.click();
  assert.equal(openedCustomer, 'cust-77');

  // Receipt lightbox open and close
  const receiptBtn = container.querySelector('.ord-detail-receipt-thumb-btn');
  assert.ok(receiptBtn);
  receiptBtn.click();
  assert.ok(container.querySelector('#ord-receipt-lightbox'));
  container.querySelector('#ord-lightbox-close')?.click();
  assert.equal(container.querySelector('#ord-receipt-lightbox'), null);

  // Confirm supplier action triggers POST and reloads order detail
  const confirmBtn = container.querySelector('.btn-confirm-supplier');
  assert.ok(confirmBtn);
  confirmBtn.click();
  await flush();
  assert.equal(confirmCalled, true);
  assert.equal(detailCalls, 2);

  container.querySelector('#ord-detail-back-btn')?.click();
  assert.equal(backedOut, true);
  view.destroy();
});

test('AdminConsole order rows/cards are clickable with stopPropagation on action group and route to OrderDetailPage', async () => {
  const { location } = installBrowserEnv('/admin/orders');
  const orderRow = sampleOrderDetail();

  globalThis.fetch = async url => {
    if (url.includes('/auth/session')) {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, csrf_token: 'SAMPLE-csrf', username: 'owner' }) };
    }
    if (url.endsWith('/admin/preferences')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.startsWith('/api/v1/admin/orders?')) {
      return { ok: true, status: 200, json: async () => ({ orders: [orderRow], total: 1, page: 1, page_size: 20 }) };
    }
    if (url === '/api/v1/admin/orders/ord-101') {
      return { ok: true, status: 200, json: async () => orderRow };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const modal = createAdminConsoleModal({
    page: true,
    initialTab: 'orders',
    onNavigatePath(path) {
      globalThis.window.history.pushState({}, '', path);
    },
  });
  await modal.open();
  await flush();

  const row = modal.element.querySelector('.ord-row-clickable');
  const card = modal.element.querySelector('.ord-card');
  assert.ok(row, 'Desktop order row should have ord-row-clickable');
  assert.ok(card && card.className.includes('is-clickable'), 'Mobile order card should have is-clickable');
  assert.equal(row.getAttribute('data-order-id'), 'ord-101');

  // Action group stops propagation so clicking actions does not navigate to detail
  const actionGroup = row.querySelector('.ord-action-group');
  assert.ok(actionGroup);
  let stopped = false;
  actionGroup.dispatchEvent({ type: 'click', stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(location.pathname, '/admin/orders');

  // Clicking the row itself navigates to /admin/orders/ord-101 and mounts OrderDetailPage
  row.click();
  await flush();
  assert.equal(location.pathname, '/admin/orders/ord-101');
  assert.equal(modal.element.querySelector('.ord-detail-title')?.textContent, 'AZ-2026-0101');

  modal.destroy();
});
