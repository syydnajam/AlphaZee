import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { mountCatalogSection } from '../src/components/admin/CatalogWorkspace.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 25));

test('CatalogWorkspace locks vendor reassignment with clear modal and allows saving non-vendor edits', async () => {
  const { dom } = installDom();
  let updatedPayload = null;
  const vendor1 = { id: '11111111-1111-1111-1111-111111111111', name: 'Vendor Alpha', slug: 'vendor-alpha', status: 'active', supplier_type: 'external_vendor' };
  const vendor2 = { id: '22222222-2222-2222-2222-222222222222', name: 'Vendor Beta', slug: 'vendor-beta', status: 'active', supplier_type: 'external_vendor' };
  const product = {
    id: 'prod-1',
    slug: 'locked-kurta',
    title: 'Locked Kurta',
    status: 'published',
    edit_version: 2,
    stock_management_source: 'vendor_managed',
    vendor_id: vendor1.id,
    collection_ids: [],
    variants: [
      { id: 10, sku: 'LK-BLK-M', color: 'Black', size: 'M', price_minor: 350000, is_active: true, availability: 'available' },
    ],
    media: [],
    publication_requirements: [],
  };

  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/admin/suppliers')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ suppliers: [vendor1, vendor2] }) };
    }
    if (s.includes('/admin/media')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ assets: [], total: 0 }) };
    }
    if (s.includes('/admin/collections')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ collections: [] }) };
    }
    if (s.includes('/admin/products/prod-1') && init.method === 'POST') {
      updatedPayload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ ...product, title: updatedPayload.title, edit_version: 3 }),
      };
    }
    if (s.includes('/admin/products/prod-1')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => product };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ products: [product], total: 1 }) };
  };

  const container = document.getElementById('app');
  const mount = mountCatalogSection('products', container, {
    isCurrent: () => true,
    setDirty: () => {},
    canLeave: () => true,
    initialProductId: 'prod-1',
  });

  try {
    await tick();
    await tick();

    // 1. Vendor lock badge is visible
    assert.ok(container.querySelector('.vendor-lock-badge'), 'Vendor lock badge should render');

    // 2. Attempting to switch vendor dropdown reverts and shows clear modal popup
    const select = container.querySelector('#catalog-vendor-id');
    assert.equal(select.value, vendor1.id);
    select.value = vendor2.id;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(select.value, vendor1.id, 'Vendor dropdown should revert to locked vendor');
    const modal = document.querySelector('.catalog-error-modal');
    assert.ok(modal, 'Error modal should appear when trying to change vendor');
    assert.match(modal.textContent, /Vendor Assignment Locked/);
    document.getElementById('catalog-error-modal-ok')?.click();

    // 3. Attempting to switch to AlphaZee Internal reverts and shows modal
    const radInternal = container.querySelector('#source-alphazee');
    radInternal.checked = true;
    radInternal.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(container.querySelector('#source-vendor').checked, true);
    assert.ok(document.querySelector('.catalog-error-modal'));
    document.getElementById('catalog-error-modal-ok')?.click();

    // 4. Editing product title and saving works cleanly
    const titleInput = container.querySelector('[name="title"]');
    titleInput.value = 'Locked Kurta Updated';
    const form = container.querySelector('#catalog-product-form');
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    await tick();

    assert.ok(updatedPayload, 'PATCH /admin/products/prod-1 should be sent');
    assert.equal(updatedPayload.title, 'Locked Kurta Updated');
    assert.equal(updatedPayload.vendor_id, vendor1.id);
  } finally {
    document.querySelectorAll('.catalog-error-backdrop, .catalog-save-toast').forEach(n => n.remove());
    mount?.destroy?.();
    dom.window.close();
  }
});
