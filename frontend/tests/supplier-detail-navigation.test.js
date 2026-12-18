import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { mountCatalogSection } from '../src/components/admin/CatalogWorkspace.js';
import { createAdminConsoleModal } from '../src/components/AdminConsole.js';
import { initAdminDashboard } from '../src/components/AdminDashboard.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv(initialPath = '/admin/suppliers') {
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

  const listeners = new Map();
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
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  return { app, doc, listeners, location, history, pushed };
}

test('CatalogWorkspace pre-links vendor and renders Back to <returnLabel> when createForVendor and onReturn are passed', async () => {
  installBrowserEnv('/admin/products');
  const container = createMockElement('div');
  let returned = false;
  const vendor = { id: 77, name: 'Silk Mill', slug: 'silk-mill', status: 'active' };
  const draftProduct = {
    id: 'prod-draft-1',
    title: 'Untitled draft',
    slug: 'untitled-draft',
    status: 'draft',
    edit_version: 1,
    variants: [],
    media: [],
    publication_requirements: [],
    collection_id: null,
    stock_management_source: 'alphazee_managed',
    vendor_id: null,
  };

  globalThis.fetch = async (url, options = {}) => {
    if (url.endsWith('/admin/products') && options.method === 'POST') {
      return { ok: true, status: 200, json: async () => draftProduct };
    }
    if (url.includes('/admin/suppliers')) {
      return { ok: true, status: 200, json: async () => ({ suppliers: [vendor] }) };
    }
    if (url.includes('/admin/media')) {
      return { ok: true, status: 200, json: async () => ({ assets: [], total: 0 }) };
    }
    if (url.includes('/admin/collections')) {
      return { ok: true, status: 200, json: async () => ({ collections: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const view = mountCatalogSection('products', container, {
    isCurrent: () => true,
    setDirty: () => {},
    canLeave: () => true,
    createForVendor: vendor,
    returnLabel: 'Silk Mill',
    onReturn: () => { returned = true; },
  });
  await view.ready;

  const vendorRadio = container.querySelector('#source-vendor');
  assert.ok(vendorRadio, 'vendor_managed radio should be rendered');
  assert.ok(vendorRadio.checked === true || vendorRadio.checked === '', 'vendor_managed radio should be checked');

  const vendorSelect = container.querySelector('#catalog-vendor-id');
  assert.ok(vendorSelect, 'vendor select should be rendered');
  const selectedOpt = vendorSelect.querySelectorAll('option').find(o => o.value === '77' && (o.selected === true || o.selected === ''));
  assert.ok(selectedOpt, 'vendor option 77 should be selected');

  const returnBtn = container.querySelector('#catalog-return-caller');
  assert.ok(returnBtn, 'Back to caller button should be rendered');
  assert.ok(returnBtn.textContent.includes('Back to Silk Mill'));
  returnBtn.click();
  assert.equal(returned, true);
  view.destroy();
});

test('CatalogWorkspace opens initialProductId directly when provided', async () => {
  installBrowserEnv('/admin/products');
  const container = createMockElement('div');
  const existingProduct = {
    id: 'prod-42',
    title: 'Linen Kurta',
    slug: 'linen-kurta',
    status: 'draft',
    edit_version: 3,
    variants: [],
    media: [],
    publication_requirements: [],
    collection_id: null,
    stock_management_source: 'vendor_managed',
    vendor_id: 77,
  };

  globalThis.fetch = async url => {
    if (url.endsWith('/admin/products/prod-42')) {
      return { ok: true, status: 200, json: async () => existingProduct };
    }
    if (url.includes('/admin/suppliers')) {
      return { ok: true, status: 200, json: async () => ({ suppliers: [{ id: 77, name: 'Silk Mill', slug: 'silk-mill', status: 'active' }] }) };
    }
    if (url.includes('/admin/media')) {
      return { ok: true, status: 200, json: async () => ({ assets: [], total: 0 }) };
    }
    if (url.includes('/admin/collections')) {
      return { ok: true, status: 200, json: async () => ({ collections: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const view = mountCatalogSection('products', container, {
    isCurrent: () => true,
    setDirty: () => {},
    canLeave: () => true,
    initialProductId: 'prod-42',
    returnLabel: 'Silk Mill',
    onReturn: () => {},
  });
  await view.ready;

  assert.equal(container.querySelector('.draft-page-title')?.textContent, 'Linen Kurta');
  assert.ok(container.querySelector('#catalog-return-caller'));
  view.destroy();
});

test('AdminConsole supplier rows/cards are clickable, stopPropagation on action buttons, and ledger has Supplier Detail button', async () => {
  const { location, pushed } = installBrowserEnv('/admin/suppliers');
  const sampleSupplier = {
    id: 12,
    name: 'Silk Mill',
    slug: 'silk-mill',
    portal_username: 'silk-mill',
    whatsapp_number: '+923001234567',
    status: 'active',
    onboarding_status: 'active',
    main_products_count: 4,
    total_stock_count: 25,
  };

  globalThis.fetch = async url => {
    if (url.includes('/auth/session')) {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, csrf_token: 'SAMPLE-csrf', username: 'owner' }) };
    }
    if (url.endsWith('/admin/preferences')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.endsWith('/admin/suppliers')) {
      return { ok: true, status: 200, json: async () => ({ suppliers: [sampleSupplier] }) };
    }
    if (url.includes('/admin/catalog/variants')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (url.includes('/admin/suppliers/by-handle/silk-mill/ledger')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          supplier: sampleSupplier,
          summary: { total_goods_supplied_minor: 0, total_payments_minor: 0, total_returns_minor: 0, outstanding_payable_minor: 0 },
          entries: [],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const navigatedPaths = [];
  const modal = createAdminConsoleModal({
    page: true,
    initialTab: 'suppliers',
    onNavigatePath(path) {
      navigatedPaths.push(path);
      globalThis.window.history.pushState({ adminIndex: navigatedPaths.length }, '', path);
    },
  });
  await modal.open();
  await flush();

  const row = modal.element.querySelector('.sup-row-clickable');
  const card = modal.element.querySelector('.sup-card-mobile');
  assert.ok(row, 'Desktop supplier row should have sup-row-clickable');
  assert.ok(card && card.className.includes('is-clickable'), 'Mobile supplier card should have is-clickable');
  assert.equal(row.getAttribute('role'), 'button');
  assert.equal(row.getAttribute('tabindex'), '0');
  assert.equal(row.getAttribute('data-handle'), 'silk-mill');

  // Clicking Ledger button should stopPropagation and navigate to /ledger, not detail
  const ledgerBtn = row.querySelector('.sup-btn-ledger');
  assert.ok(ledgerBtn);
  let stopped = false;
  ledgerBtn.dispatchEvent({
    type: 'click',
    stopPropagation() { stopped = true; },
  });
  await flush();
  assert.equal(stopped, true, 'Ledger button should call stopPropagation()');
  assert.equal(location.pathname, '/admin/suppliers/silk-mill/ledger');
  assert.equal(navigatedPaths.at(-1), '/admin/suppliers/silk-mill/ledger');

  // Ledger page should have #btn-back-to-supplier-detail
  const detailBtn = modal.element.querySelector('#btn-back-to-supplier-detail');
  assert.ok(detailBtn, 'Ledger view should include Supplier Detail button');
  detailBtn.click();
  assert.equal(location.pathname, '/admin/suppliers/silk-mill');
  assert.equal(navigatedPaths.at(-1), '/admin/suppliers/silk-mill');
  assert.ok(pushed.includes('/admin/suppliers/silk-mill'));

  modal.destroy();
});

test('AdminDashboard sidebar Suppliers click returns to /admin/suppliers from ledger sub-route and popstate restores', async () => {
  const { listeners, location } = installBrowserEnv('/admin/suppliers/silk-mill/ledger');
  const sampleSupplier = {
    id: 12,
    name: 'Silk Mill',
    slug: 'silk-mill',
    portal_username: 'silk-mill',
    status: 'active',
    onboarding_status: 'active',
  };

  globalThis.fetch = async url => {
    if (url.includes('/auth/session')) {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, csrf_token: 'SAMPLE-csrf', username: 'owner' }) };
    }
    if (url.endsWith('/admin/preferences')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.endsWith('/admin/suppliers')) {
      return { ok: true, status: 200, json: async () => ({ suppliers: [sampleSupplier] }) };
    }
    if (url.includes('/admin/catalog/variants')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (url.includes('/admin/suppliers/by-handle/silk-mill/ledger')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          supplier: sampleSupplier,
          summary: { total_goods_supplied_minor: 0, total_payments_minor: 0, total_returns_minor: 0, outstanding_payable_minor: 0 },
          entries: [],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const dashboard = initAdminDashboard();
  await dashboard.ready;
  await flush();

  // Clicking Suppliers in sidebar while on /admin/suppliers/silk-mill/ledger should navigate back to /admin/suppliers
  const suppliersTabBtn = dashboard.element.querySelector('[data-tab="suppliers"]');
  assert.ok(suppliersTabBtn);
  suppliersTabBtn.click();
  await flush();
  assert.equal(location.pathname, '/admin/suppliers');

  // Popstate back to ledger
  globalThis.window.history.replaceState({ adminIndex: 0 }, '', '/admin/suppliers/silk-mill/ledger');
  listeners.get('popstate')({ state: { adminIndex: 0 } });
  await flush();
  assert.ok(dashboard.element.querySelector('#btn-back-to-supplier-detail'));

  dashboard.destroy();
});
