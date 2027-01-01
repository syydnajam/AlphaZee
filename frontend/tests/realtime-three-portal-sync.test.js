import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { cart } from '../src/utils/cart.js';

test('cart.applyRealtimeStockUpdate keeps own active hold available while backed, and drops availability when hold_backed=false', () => {
  installDom();
  cart.clear();

  const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  cart.items = [{
    product_id: 'prod-sync-1',
    slug: 'sync-kurta',
    title: 'Sync Kurta',
    image_url: '',
    price_minor: 250000,
    variant_id: 101,
    sku: 'SYNC-101',
    size: 'M',
    color: 'Ivory',
    quantity: 1,
    is_available: true,
    availability: 'available',
    hold_expires_at: futureExpiry,
    hold_expired: false,
  }];
  cart.save();

  // Another shopper/vendor event leaves global stock_status=out_of_stock, but hold_backed=true for this shopper's hold
  const keepRes = cart.applyRealtimeStockUpdate([{
    variant_id: 101,
    product_id: 'prod-sync-1',
    availability: 'unavailable',
    stock_status: 'out_of_stock',
    hold_backed: true,
  }]);
  assert.equal(keepRes.lostBacking, false);
  assert.equal(cart.getState().items[0].is_available, true);

  // Vendor reports shortage or reduces physical below holds -> hold_backed=false
  const dropRes = cart.applyRealtimeStockUpdate([{
    variant_id: 101,
    product_id: 'prod-sync-1',
    availability: 'unavailable',
    stock_status: 'out_of_stock',
    hold_backed: false,
  }]);
  assert.equal(dropRes.changed, true);
  assert.equal(dropRes.lostBacking, true);
  assert.equal(cart.getState().items[0].is_available, false);
  assert.equal(cart.getState().items[0].availability, 'unavailable');

  cart.clear();
});
