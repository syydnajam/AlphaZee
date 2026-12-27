import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { normalizeStockEvent, openStockStream } from '../src/utils/stockStream.js';
import { applyLiveStockUpdate, VendorCountDrafts } from '../src/utils/vendorMatrix.js';
import { createVendorStockMatrix } from '../src/components/VendorStockMatrix.js';
import { createAdminConsoleModal } from '../src/components/AdminConsole.js';
import { createStoreSettingsComponent } from '../src/components/admin/StoreSettings.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 30));

test('openStockStream normalizes events, handles absent EventSource, and closes cleanly', () => {
  const prevES = globalThis.EventSource;
  try {
    delete globalThis.EventSource;
    const noop = openStockStream('/api/v1/admin/stock-stream', () => {});
    assert.equal(typeof noop.close, 'function');
    noop.close();

    const listeners = {};
    let closed = false;
    let openedUrl = null;
    globalThis.EventSource = class MockEventSource {
      constructor(url) { openedUrl = url; }
      addEventListener(type, fn) { listeners[type] = fn; }
      close() { closed = true; }
    };

    const received = [];
    const sub = openStockStream('/api/v1/admin/stock-stream', evt => received.push(evt));
    assert.equal(openedUrl, '/api/v1/admin/stock-stream');

    listeners.stock_update({
      data: JSON.stringify({
        supplier_variant_id: 'sv-1',
        variant_id: 101,
        physical: 10,
        order_held: 2,
        cart_held: 3,
        available: 5,
        version: 7,
      }),
    });
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      variant_id: 101,
      supplier_variant_id: 'sv-1',
      physical: 10,
      order_held: 2,
      cart_held: 3,
      held: 5,
      available: 5,
      version: 7,
    });

    sub.close();
    assert.equal(closed, true);
    listeners.message({ data: JSON.stringify({ variant_id: 102, physical: 1, order_held: 0, cart_held: 0, available: 1 }) });
    assert.equal(received.length, 1);
  } finally {
    globalThis.EventSource = prevES;
  }
});

test('applyLiveStockUpdate updates vendor stock in-place without clobbering unsaved count drafts', () => {
  const items = [
    {
      variant_id: 55,
      supplier_variant_id: 'sv-55',
      product_title: 'Kurta',
      color: 'Black',
      size: 'M',
      variant_sku: 'K-B-M',
      allocated_on_hand: 10,
      order_held_quantity: 1,
      cart_held_quantity: 0,
      held_quantity: 1,
      available_quantity: 9,
      version: 3,
    },
  ];
  const drafts = new VendorCountDrafts();
  drafts.edit(items[0], '12');

  // Customer adds 2 to cart -> physical unchanged, held increases to 3, available drops to 7
  const updated = applyLiveStockUpdate(items, drafts, normalizeStockEvent({
    variant_id: 55,
    physical: 10,
    order_held: 1,
    cart_held: 2,
    held: 3,
    available: 7,
    version: 3,
  }));
  assert.ok(updated);
  assert.equal(items[0].held_quantity, 3);
  assert.equal(items[0].cart_held_quantity, 2);
  assert.equal(items[0].available_quantity, 7);
  // Draft remains dirty with vendor's unsaved count '12' and no false conflict
  assert.equal(drafts.get(55).dirty, true);
  assert.equal(drafts.get(55).value, '12');
  assert.equal(drafts.get(55).needsReview, false);

  // If physical stock actually changed elsewhere with a new version, mark conflict without overwriting value
  applyLiveStockUpdate(items, drafts, normalizeStockEvent({
    variant_id: 55,
    physical: 8,
    order_held: 1,
    cart_held: 2,
    held: 3,
    available: 5,
    version: 4,
  }));
  assert.equal(drafts.get(55).value, '12');
  assert.equal(drafts.get(55).needsReview, true);
  assert.equal(drafts.get(55).status, 'conflict');
});

test('createVendorStockMatrix renders order vs customer cart hold breakdown', () => {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.createElement = createMockElement;
  globalThis.document = doc;

  const matrix = createVendorStockMatrix({
    items: [
      {
        variant_id: 77,
        product_id: 'p-1',
        product_title: 'Linen Shirt',
        color: 'Sand',
        size: 'L',
        variant_sku: 'LS-S-L',
        allocated_on_hand: 8,
        order_held_quantity: 1,
        cart_held_quantity: 2,
        held_quantity: 3,
        available_quantity: 5,
        version: 2,
      },
    ],
    totalItems: 1,
    limit: 50,
    drafts: new VendorCountDrafts(),
    saving: false,
    onSave: () => {},
    onCount: () => {},
    onShortage: () => {},
    onDiscard: () => {},
  });

  const heldCell = matrix.querySelector('.vp-matrix-held');
  assert.ok(heldCell);
  assert.match(heldCell.textContent, /1 order/);
  assert.match(heldCell.textContent, /2 in carts/);
  const pill = matrix.querySelector('.vp-cart-held-pill');
  assert.ok(pill);
  assert.match(pill.className, /is-live/);
});

test('AdminConsole Inventory tab renders Order/Cart holds, patches live SSE updates, and closes stream on destroy', async () => {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.createElement = createMockElement;
  doc.activeElement = doc.body;
  globalThis.document = doc;
  globalThis.window = { localStorage: { removeItem() {} }, sessionStorage: { removeItem() {} } };

  const prevES = globalThis.EventSource;
  const listeners = {};
  let esClosed = false;
  globalThis.EventSource = class MockEventSource {
    addEventListener(type, fn) { listeners[type] = fn; }
    close() { esClosed = true; }
  };

  try {
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('/auth/session')) {
        return { ok: true, status: 200, json: async () => ({ username: 'syed123', csrf_token: 'csrf-xyz' }) };
      }
      if (s.endsWith('/admin/preferences')) {
        return { ok: true, status: 200, json: async () => ({ theme: 'dark', table_density: 'comfortable' }) };
      }
      if (s.endsWith('/admin/overview')) {
        return { ok: true, status: 200, json: async () => ({ total_skus: 1, low_stock_skus: 0 }) };
      }
      if (s.endsWith('/admin/inventory/summary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                supplier_variant_id: 'sv-1',
                supplier_id: 'supp-1',
                supplier_name: 'Vendor Alpha',
                variant_id: 101,
                product_title: 'Oxford Shirt',
                sku: 'OX-B-M',
                color: 'Blue',
                size: 'M',
                physical_on_hand: 6,
                order_held_quantity: 1,
                cart_held_quantity: 1,
                held_reservations: 2,
                available_to_sell: 4,
                version: 1,
              },
            ],
            total_variants: 1,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const consoleModal = createAdminConsoleModal();
    doc.body.appendChild(consoleModal.element);
    await consoleModal.open();
    await tick();

    const invBtn = consoleModal.element.querySelectorAll('.admin-tab-btn').find(b => b.dataset.tab === 'inventory');
    invBtn.click();
    await tick();

    const body = consoleModal.element.querySelector('#admin-tab-content');
    assert.match(body.textContent, /1 order/);
    assert.match(body.textContent, /1 in cart/);
    assert.ok(typeof listeners.stock_update === 'function');

    // Simulate live SSE update: 2 more added to cart -> cart_held=3, held=4, available=2
    listeners.stock_update({
      data: JSON.stringify({
        supplier_variant_id: 'sv-1',
        variant_id: 101,
        physical: 6,
        order_held: 1,
        cart_held: 3,
        held: 4,
        available: 2,
        version: 1,
      }),
    });

    assert.equal(body.querySelector('#inv-kpi-held').textContent, '4');
    assert.equal(body.querySelector('#inv-kpi-held-sub').textContent, '1 orders · 3 in carts (temp)');
    assert.equal(body.querySelector('#inv-kpi-low').textContent, '1');
    assert.equal(body.querySelector('.inv-avail-val').textContent.trim(), '2');

    consoleModal.destroy();
    assert.equal(esClosed, true);
  } finally {
    globalThis.EventSource = prevES;
  }
});

test('StoreSettings renders Cart Reservation Window (5..30 min, default 15) in operational settings', async () => {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/api/v1/admin/store-settings')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          store_name: 'AlphaZee',
          low_stock_threshold: 3,
          stock_staleness_threshold_days: 7,
          cart_hold_ttl_minutes: 15,
          karachi_shipping_fee_minor: 20000,
          standard_shipping_fee_minor: 20000,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };

  const comp = createStoreSettingsComponent();
  await tick();

  // Switch to shipping/operational tab
  const shippingTab = comp.querySelectorAll('[data-tab]').find(el => el.dataset?.tab === 'shipping' || el.getAttribute?.('data-tab') === 'shipping');
  if (shippingTab) {
    shippingTab.click();
    await tick();
  }
  const ttlInput = comp.querySelector('#input-cart-hold-ttl-minutes');
  assert.ok(ttlInput, 'Cart reservation window input should exist');
  assert.equal(ttlInput.getAttribute('min'), '5');
  assert.equal(ttlInput.getAttribute('max'), '30');
  assert.equal(ttlInput.value, '15');
});
