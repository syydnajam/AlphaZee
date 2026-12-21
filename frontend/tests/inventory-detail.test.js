import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { adminSection, inventoryDetailId } from '../src/utils/adminRouting.js';
import { mountInventoryDetailPage } from '../src/components/admin/InventoryDetailPage.js';
import { createAdminConsoleModal } from '../src/components/AdminConsole.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv(initialPath = '/admin/inventory') {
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
    prompt: () => 'Count verified',
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.confirm = () => true;
  globalThis.prompt = () => 'Count verified';
  return { app, doc, location, history, pushed };
}

function sampleInventoryDetail(overrides = {}) {
  return {
    supplier_variant_id: 'sv-101',
    active: true,
    variant_id: 12,
    sku: 'COT-BLU-L',
    size: 'L',
    color: 'Blue',
    variant_is_active: true,
    owner_availability: 'available',
    public_availability: 'available',
    readiness_reasons: [],
    retail_price_minor: 500000,
    supplier_cost_minor: 320000,
    unit_margin_minor: 180000,
    margin_percent: 36.0,
    stock_value_cost_minor: 3200000,
    product_id: 'prod-cot',
    product_slug: 'cot',
    product_title: 'Coat',
    product_status: 'published',
    stock_management_source: 'vendor_managed',
    collection_id: 'col-1',
    collection_name: 'Outerwear',
    collection_is_active: true,
    image_url: '/api/v1/media/asset-1/content',
    gallery_urls: ['/api/v1/media/asset-1/content'],
    physical_on_hand: 10,
    held_reservations: 2,
    available_to_sell: 8,
    version: 4,
    last_counted_at: '2026-12-20T10:00:00Z',
    ownership_review_required: false,
    supplier: {
      id: 'sup-1',
      handle: 'smd',
      name: 'smd',
      supplier_type: 'external_vendor',
      status: 'active',
      whatsapp_number: '03001112233',
      contact_name: 'Bilal',
      city: 'Lahore',
      vendor_users: [{ id: 'vu-1', username: 'smd_user', is_active: true, last_login_at: '2026-12-20T09:00:00Z' }],
    },
    active_holds: [
      {
        reservation_id: 'res-1',
        order_line_id: 'ol-1',
        quantity: 2,
        stage: 'confirmed',
        legacy_stock_hold: false,
        created_at: '2026-12-20T11:00:00Z',
        order_id: 'ord-101',
        order_number: 'AZ-2026-0101',
        order_status: 'confirmed',
        payment_method: 'cod',
        payment_status: 'unpaid',
        customer_id: 'cust-101',
        customer_name: 'Ayesha Khan',
        customer_phone: '03001234567',
        customer_city: 'Karachi',
        owned_lot_units: 0,
      },
    ],
    recent_orders: [],
    owned_lots: [],
    owned_units_total: 0,
    open_shortages: [],
    recent_shortages: [],
    sibling_variants: [
      {
        supplier_variant_id: 'sv-101',
        variant_id: 12,
        sku: 'COT-BLU-L',
        size: 'L',
        color: 'Blue',
        physical_on_hand: 10,
        held_reservations: 2,
        available_to_sell: 8,
        is_active: true,
      },
      {
        supplier_variant_id: 'sv-102',
        variant_id: 13,
        sku: 'COT-BLU-S',
        size: 'S',
        color: 'Blue',
        physical_on_hand: 5,
        held_reservations: 0,
        available_to_sell: 5,
        is_active: true,
      },
    ],
    historical_mappings: [],
    stock_events: [
      {
        id: 'ev-1',
        previous_on_hand: 0,
        new_on_hand: 10,
        delta: 10,
        reason: 'supplier_receipt',
        notes: 'Batch #1',
        occurred_at: '2026-12-19T10:00:00Z',
        actor_name: 'syed123',
        actor_role: 'owner',
      },
    ],
    events_total: 1,
    events_page: 1,
    events_page_size: 20,
    ...overrides,
  };
}

test('inventory routing helpers parse /inventory/:id across main and admin subdomain', () => {
  assert.equal(adminSection('/admin/inventory/sv-101', 'alphazee.tech'), 'inventory');
  assert.equal(inventoryDetailId('/admin/inventory/sv-101', 'alphazee.tech'), 'sv-101');
  assert.equal(adminSection('/inventory/sv-101', 'admin.alphazee.tech'), 'inventory');
  assert.equal(inventoryDetailId('/inventory/sv-101', 'admin.alphazee.tech'), 'sv-101');
});

test('InventoryDetailPage renders photo, customer holds, supplier, sibling variants, and adjusts stock', async () => {
  installBrowserEnv('/admin/inventory/sv-101');
  const host = createMockElement('div');
  const originalFetch = globalThis.fetch;
  const requests = [];
  let currentDetail = sampleInventoryDetail();

  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET', body: init.body });
    if (String(url).includes('/admin/inventory/adjust')) {
      const payload = JSON.parse(init.body);
      assert.equal(payload.supplier_variant_id, 'sv-101');
      assert.equal(payload.quantity_delta, 4);
      assert.equal(payload.expected_version, 4);
      currentDetail = sampleInventoryDetail({ physical_on_hand: 14, available_to_sell: 12, version: 5 });
      return new Response(JSON.stringify({ ...currentDetail }), { status: 200 });
    }
    if (String(url).includes('/admin/inventory/sv-101')) {
      return new Response(JSON.stringify(currentDetail), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  let clickedCustomer = null;
  let clickedOrder = null;
  let clickedSupplier = null;
  let clickedSibling = null;

  try {
    const view = mountInventoryDetailPage(host, 'sv-101', {
      onSelectCustomer: id => { clickedCustomer = id; },
      onOpenOrder: id => { clickedOrder = id; },
      onSelectSupplier: handle => { clickedSupplier = handle; },
      onSelectVariant: id => { clickedSibling = id; },
    });
    await view.ready;
    await flush();

    assert.ok(host.innerHTML.includes('Coat'));
    assert.ok(host.innerHTML.includes('COT-BLU-L'));
    assert.ok(!host.innerHTML.includes('&lt;span'), 'KPI card must not escape <span class="az-num"> as literal text');
    assert.ok(host.innerHTML.includes('<span class="az-num">10</span>'));
    assert.ok(host.innerHTML.includes('Ayesha Khan'));
    assert.ok(host.innerHTML.includes('AZ-2026-0101'));
    assert.ok(host.innerHTML.includes('@smd'));
    assert.ok(host.innerHTML.includes('/api/v1/media/asset-1/content'));

    host.querySelector('[data-open-customer="cust-101"]')?.dispatchEvent({ type: 'click' });
    assert.equal(clickedCustomer, 'cust-101');

    host.querySelector('[data-open-order="ord-101"]')?.dispatchEvent({ type: 'click' });
    assert.equal(clickedOrder, 'ord-101');

    host.querySelector('#invd-open-supplier')?.dispatchEvent({ type: 'click' });
    assert.equal(clickedSupplier, 'smd');

    host.querySelector('[data-open-sibling="sv-102"]')?.dispatchEvent({ type: 'click' });
    assert.equal(clickedSibling, 'sv-102');

    // Submit stock adjustment (10 -> 14 => delta +4)
    const input = host.querySelector('#invd-adjust-value');
    input.value = '14';
    host.querySelector('#invd-adjust-form')?.dispatchEvent({ type: 'submit', preventDefault() {} });
    await flush();

    assert.ok(requests.some(r => r.url.includes('/admin/inventory/adjust')));
    assert.ok(host.innerHTML.includes('14'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('clicking inventory row navigates to detail while clicking stepper does not', async () => {
  const { app, pushed } = installBrowserEnv('/admin/inventory');
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes('/admin/auth/session')) {
      return new Response(JSON.stringify({ authenticated: true, username: 'syed123' }), { status: 200 });
    }
    if (u.includes('/admin/inventory/summary')) {
      return new Response(JSON.stringify({
        items: [
          {
            supplier_variant_id: 'sv-101',
            supplier_id: 'sup-1',
            supplier_name: 'smd',
            variant_id: 12,
            product_title: 'Coat',
            sku: 'COT-BLU-L',
            size: 'L',
            color: 'Blue',
            physical_on_hand: 10,
            held_reservations: 2,
            available_to_sell: 8,
            version: 4,
            image_url: '/api/v1/media/asset-1/content',
          },
        ],
        total_variants: 1,
      }), { status: 200 });
    }
    if (u.includes('/admin/inventory/sv-101')) {
      return new Response(JSON.stringify(sampleInventoryDetail()), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    const modal = createAdminConsoleModal({
      page: true,
      initialTab: 'inventory',
      onNavigatePath: path => window.history.pushState({}, '', path),
    });
    await modal.open();
    await flush();

    const plusBtn = modal.element.querySelector('.inv-stepper .btn-plus');
    assert.ok(plusBtn);
    plusBtn.dispatchEvent({ type: 'click', target: plusBtn });
    await flush();
    assert.equal(pushed.length, 0);

    const row = modal.element.querySelector('.inv-row');
    assert.ok(row);
    row.click();
    await flush();
    await flush();
    await flush();

    assert.ok(pushed.includes('/admin/inventory/sv-101'));
    assert.ok(modal.element.querySelector('.invd-page'), modal.element.querySelector('#admin-content-area')?.innerHTML?.slice(0, 600));
    modal.destroy();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
