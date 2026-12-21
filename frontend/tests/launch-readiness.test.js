import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { collectVariant } from '../src/components/admin/CatalogWorkspace.js';
import { captureLandingUtmParams, getStoredUtmParams } from '../src/utils/utm.js';

function makeVariantRow({ variantId = '', stock = '10', originalStock = '10', invVersion = '3', readOnly = false } = {}) {
  globalThis.document = { createElement: createMockElement, activeElement: null };
  const row = createMockElement('fieldset');
  if (variantId) row.dataset.variantId = String(variantId);
  row.innerHTML = `
    <input name="sku">
    <input name="size">
    <input name="color">
    <input name="price">
    <input name="cost_price">
    <input name="initial_stock">
    <select name="availability"><option value="available">Available</option></select>
    <input name="variant_active" type="checkbox">
  `;
  row.querySelector('[name="sku"]').value = 'AZ-TEE-BLK-M';
  row.querySelector('[name="size"]').value = 'M';
  row.querySelector('[name="color"]').value = 'Black';
  row.querySelector('[name="price"]').value = '1500';
  row.querySelector('[name="cost_price"]').value = '700';
  row.querySelector('[name="availability"]').value = 'available';
  row.querySelector('[name="variant_active"]').checked = true;
  const stockEl = row.querySelector('[name="initial_stock"]');
  stockEl.value = stock;
  stockEl.dataset.originalStock = originalStock;
  stockEl.dataset.inventoryVersion = invVersion;
  stockEl.readOnly = readOnly;
  return row;
}

test('P0-1: collectVariant omits initial_stock for unchanged existing variants and sends version when changed', () => {
  const unchanged = makeVariantRow({ variantId: 42, stock: '10', originalStock: '10', invVersion: '3' });
  const payloadUnchanged = collectVariant(unchanged);
  assert.equal('initial_stock' in payloadUnchanged, false);
  assert.equal('expected_inventory_version' in payloadUnchanged, false);

  const vendorReadonly = makeVariantRow({ variantId: 43, stock: '10', originalStock: '10', invVersion: '4', readOnly: true });
  const payloadReadonly = collectVariant(vendorReadonly);
  assert.equal('initial_stock' in payloadReadonly, false);

  const edited = makeVariantRow({ variantId: 44, stock: '18', originalStock: '10', invVersion: '5' });
  const payloadEdited = collectVariant(edited);
  assert.equal(payloadEdited.initial_stock, 18);
  assert.equal(payloadEdited.expected_inventory_version, 5);

  const draftNew = makeVariantRow({ variantId: '', stock: '12', originalStock: '', invVersion: '' });
  const payloadNew = collectVariant(draftNew);
  assert.equal(payloadNew.initial_stock, 12);
});

test('P1-2: utm.js truncates long UTMs to 100 chars and infers fbclid/ttclid/gclid fallback source', () => {
  const store = new Map();
  const prevWindow = globalThis.window;
  const prevSession = globalThis.sessionStorage;
  const prevDocument = globalThis.document;
  globalThis.sessionStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  try {
    globalThis.window = { location: { search: `?utm_source=meta&utm_campaign=${'a'.repeat(150)}` } };
    globalThis.document = { referrer: '' };
    captureLandingUtmParams();
    const utm1 = getStoredUtmParams();
    assert.equal(utm1.utm_source, 'meta');
    assert.equal(utm1.utm_campaign.length, 100);

    store.clear();
    globalThis.window = { location: { search: '?fbclid=IwAR12345' } };
    globalThis.document = { referrer: 'https://l.instagram.com/' };
    captureLandingUtmParams();
    const utm2 = getStoredUtmParams();
    assert.equal(utm2.utm_source, 'instagram');
    assert.equal(utm2.utm_medium, 'paid_social');
  } finally {
    globalThis.window = prevWindow;
    globalThis.sessionStorage = prevSession;
    globalThis.document = prevDocument;
  }
});
