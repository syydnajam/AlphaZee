import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { formatVariantStockStatus, formatAggregateStockStatus, formatHoldCountdown } from '../src/utils/stockStatus.js';
import { subscribeStockStream } from '../src/utils/api.js';
import { cart } from '../src/utils/cart.js';

describe('5-State Storefront Stock Status & Hold Countdown Helpers', () => {
  it('formats all 5 stock states accurately', () => {
    const inStock = formatVariantStockStatus({ stock_status: 'in_stock', low_stock_count: null, availability: 'available' });
    assert.equal(inStock.status, 'in_stock');
    assert.equal(inStock.label, 'In Stock — Ready to ship');
    assert.equal(inStock.canAdd, true);

    const lowStock = formatVariantStockStatus({ stock_status: 'low_stock', low_stock_count: 3, availability: 'available' });
    assert.equal(lowStock.status, 'low_stock');
    assert.equal(lowStock.label, 'Only 3 left in stock');
    assert.equal(lowStock.canAdd, true);

    const lastPiece = formatVariantStockStatus({ stock_status: 'last_piece', low_stock_count: 1, availability: 'available' });
    assert.equal(lastPiece.status, 'last_piece');
    assert.equal(lastPiece.label, 'Last piece remaining');
    assert.equal(lastPiece.canAdd, true);

    const held = formatVariantStockStatus({ stock_status: 'held_in_carts', cart_held_any: true, availability: 'unavailable' });
    assert.equal(held.status, 'held_in_carts');
    assert.equal(held.label, "Held in another shopper's bag — may free up within 15 min");
    assert.equal(held.ctaLabel, 'Temporarily Held');
    assert.equal(held.canAdd, false);

    const oos = formatVariantStockStatus({ stock_status: 'out_of_stock', cart_held_any: false, availability: 'unavailable' });
    assert.equal(oos.status, 'out_of_stock');
    assert.equal(oos.label, 'Out of Stock');
    assert.equal(oos.ctaLabel, 'Out of Stock');
    assert.equal(oos.canAdd, false);
  });

  it('falls back cleanly to availability when stock_status is omitted', () => {
    assert.equal(formatVariantStockStatus({ availability: 'available' }).status, 'in_stock');
    assert.equal(formatVariantStockStatus({ availability: 'unavailable' }).status, 'out_of_stock');
    assert.equal(formatVariantStockStatus({ availability: 'unavailable', cart_held_any: true }).status, 'held_in_carts');
  });

  it('picks best aggregate status across candidate variants', () => {
    const agg = formatAggregateStockStatus([
      { stock_status: 'out_of_stock', availability: 'unavailable' },
      { stock_status: 'low_stock', low_stock_count: 4, availability: 'available' },
    ]);
    assert.equal(agg.status, 'low_stock');
    assert.equal(agg.label, 'Only 4 left in stock');
  });

  it('formats hold countdown for active, warning (<2m), and expired states', () => {
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    const tenMin = new Date(now + 10 * 60 * 1000).toISOString();
    const active = formatHoldCountdown(tenMin, now);
    assert.equal(active.status, 'active');
    assert.equal(active.label, 'Reserved for 10:00');

    const ninetySec = new Date(now + 90 * 1000).toISOString();
    const warn = formatHoldCountdown(ninetySec, now);
    assert.equal(warn.status, 'warning');
    assert.equal(warn.label, 'Expires in 1:30');

    const past = new Date(now - 5000).toISOString();
    const exp = formatHoldCountdown(past, now);
    assert.equal(exp.status, 'expired');
    assert.equal(exp.label, 'Reservation expired — check availability');
  });
});

describe('subscribeStockStream & CartStore Hold Sync', () => {
  let originalFetch;
  let originalEventSource;

  beforeEach(() => {
    cart.clear();
    originalFetch = globalThis.fetch;
    originalEventSource = globalThis.EventSource;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
  });

  it('returns a safe no-op unsubscribe when EventSource is undefined', () => {
    delete globalThis.EventSource;
    const unsub = subscribeStockStream('/storefront/stock-stream?product_id=1', () => {});
    assert.equal(typeof unsub, 'function');
    unsub();
  });

  it('delivers parsed SSE events and closes cleanly on unsubscribe', () => {
    const instances = [];
    globalThis.EventSource = class MockEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.closed = false;
        this.listeners = new Map();
        instances.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, payload) {
        for (const fn of this.listeners.get(type) || []) {
          fn({ data: JSON.stringify(payload) });
        }
      }
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    };

    const received = [];
    const unsub = subscribeStockStream('/storefront/stock-stream?product_id=abc', (ev) => received.push(ev));
    assert.equal(instances.length, 1);
    assert.equal(instances[0].url, '/api/v1/storefront/stock-stream?product_id=abc');

    instances[0].emit('stock_update', { variant_id: 42, stock_status: 'last_piece', low_stock_count: 1 });
    assert.equal(received.length, 1);
    assert.equal(received[0].variant_id, 42);

    unsub();
    assert.equal(instances[0].closed, true);
  });

  it('stores hold_expires_at on addItem and reverts on 409 conflict with plain-English message', async () => {
    const futureIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/cart/holds/501') && opts?.method === 'PUT') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ variant_id: 501, quantity: 1, expires_at: futureIso }),
        };
      }
      if (String(url).includes('/cart/holds/502') && opts?.method === 'PUT') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ detail: 'Sorry, the last piece was just reserved by another shopper.' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    cart.addItem({ variant_id: 501, product_id: 'p1', title: 'Kurta', price_minor: 450000 }, {}, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cart.getState().items[0].hold_expires_at, futureIso);

    const holdErrors = [];
    const unsubErr = cart.onHoldError((e) => holdErrors.push(e));
    cart.addItem({ variant_id: 502, product_id: 'p2', title: 'Shawl', price_minor: 350000 }, {}, 1);
    await new Promise((r) => setTimeout(r, 20));
    unsubErr();

    assert.equal(cart.getState().items.some((i) => i.variant_id === 502), false);
    assert.match(cart.getState().holdError, /reserved by another shopper/i);
    assert.equal(holdErrors.length, 1);
  });

  it('calls extendCartHolds once when <5m remains and updates hold_expires_at', async () => {
    const twoMinIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    const extendedIso = new Date(Date.now() + 7 * 60 * 1000).toISOString();
    let extendCalls = 0;

    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/cart/holds/extend') && opts?.method === 'POST') {
        extendCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ holds: [{ variant_id: 601, expires_at: extendedIso }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ variant_id: 601, quantity: 1, expires_at: twoMinIso }),
      };
    };

    cart.addItem({ variant_id: 601, product_id: 'p3', title: 'Tunic', price_minor: 500000 }, {}, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cart.getState().items[0].hold_expires_at, twoMinIso);

    await cart.extendHoldsIfNeeded();
    assert.equal(extendCalls, 1);
    assert.equal(cart.getState().items[0].hold_expires_at, extendedIso);
  });
});

describe('ProductPage Live Stock SSE Updates', () => {
  it('renders 5-state stock message and updates live on SSE event', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://alphazee.tech/products/linen-shirt' });
    const oldWindow = globalThis.window;
    const oldDocument = globalThis.document;
    const oldFetch = globalThis.fetch;
    const oldES = globalThis.EventSource;

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    let esInstance = null;
    globalThis.EventSource = class MockES {
      constructor() {
        this.listeners = new Map();
        esInstance = this;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, payload) {
        for (const fn of this.listeners.get(type) || []) {
          fn({ data: JSON.stringify(payload) });
        }
      }
      close() {}
    };

    globalThis.fetch = async (url) => {
      if (String(url).includes('/products/linen-shirt')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'prod-linen-1',
            slug: 'linen-shirt',
            title: 'Linen Shirt',
            variants: [
              {
                id: 701,
                size: 'M',
                color: 'Sand',
                price_minor: 420000,
                availability: 'available',
                stock_status: 'last_piece',
                low_stock_count: 1,
                cart_held_any: false,
              },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ products: [], settings: {} }) };
    };

    let page = null;
    try {
      const { createProductPage } = await import('../src/components/ProductPage.js');
      page = createProductPage({});
      dom.window.document.body.appendChild(page.element);
      await page.load('linen-shirt');

      const badge = page.element.querySelector('#product-detail-stock');
      const btn = page.element.querySelector('#btn-add-to-cart');
      assert.equal(badge.textContent.trim(), 'Last piece remaining');
      assert.equal(btn.disabled, false);

      esInstance.emit('stock_update', {
        variant_id: 701,
        availability: 'unavailable',
        stock_status: 'held_in_carts',
        low_stock_count: null,
        cart_held_any: true,
      });

      assert.equal(badge.textContent.trim(), "Held in another shopper's bag — may free up within 15 min");
      assert.equal(btn.disabled, true);
      assert.equal(btn.textContent.trim(), 'Temporarily Held');
    } finally {
      page?.destroy();
      globalThis.window = oldWindow;
      globalThis.document = oldDocument;
      globalThis.fetch = oldFetch;
      globalThis.EventSource = oldES;
    }
  });
});
