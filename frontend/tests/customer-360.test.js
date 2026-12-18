import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { mountCustomersDirectory } from '../src/components/admin/CustomersDirectory.js';
import { mountCustomerDetailPage } from '../src/components/admin/CustomerDetailPage.js';
import { initAdminDashboard } from '../src/components/AdminDashboard.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv(initialPath = '/admin/customers') {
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
    get origin() {
      return `${this.protocol}//${this.hostname}${this.port ? `:${this.port}` : ''}`;
    },
    get href() {
      return `${this.origin}${this.pathname}${this.search}`;
    },
  };
  const update = path => {
    const next = new URL(path, location.href);
    location.pathname = next.pathname;
    location.search = next.search;
  };
  const pushed = [];
  const replaced = [];
  const history = {
    state: null,
    replaceState(state, _, path) { this.state = state; replaced.push(path); update(path); },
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
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        async writeText() {},
      },
    },
    configurable: true,
    writable: true,
  });
  return { app, doc, listeners, location, history, pushed, replaced };
}

function sampleCustomerRow(overrides = {}) {
  return {
    id: 'cust-101',
    full_name: 'Ayesha Khan',
    phone: '03001234567',
    email: 'ayesha@example.com',
    city: 'Karachi',
    city_zone: 'karachi',
    order_count: 4,
    delivered_count: 3,
    rto_count: 1,
    delivery_reliability_pct: 75,
    total_spent_minor: 1850000,
    risk_flag: 'vip',
    cod_blocked: false,
    marketing_opt_in: true,
    tags: ['repeat-buyer'],
    last_order_at: '2026-11-01T10:00:00Z',
    ...overrides,
  };
}

function sampleCustomerDetail(overrides = {}) {
  return {
    ...sampleCustomerRow(),
    alternate_phone: '03211234567',
    preferred_payment_method: 'cod',
    preferred_channel: 'whatsapp',
    preferred_size: 'M',
    admin_notes: 'Prefers evening delivery',
    first_order_at: '2026-08-01T10:00:00Z',
    estimated_contribution_minor: 420000,
    refunded_total_minor: 0,
    orders: [
      {
        id: 'ord-1',
        order_number: 'AZ-1001',
        placed_at: '2026-11-01T10:00:00Z',
        payment_method: 'cod',
        payment_status: 'paid',
        order_status: 'delivered',
        total_minor: 550000,
        subtotal_minor: 530000,
        shipping_minor: 20000,
        discount_minor: 0,
        shipping_address_line1: 'House 12, Clifton',
        shipping_city: 'Karachi',
        items: [
          {
            product_title: 'Linen Kurta',
            sku: 'LK-M-BLK',
            size: 'M',
            color: 'Black',
            quantity: 1,
            unit_price_minor: 530000,
            line_total_minor: 530000,
          },
        ],
      },
    ],
    items_purchased: [
      {
        product_title: 'Linen Kurta',
        sku: 'LK-M-BLK',
        size: 'M',
        color: 'Black',
        total_quantity: 1,
        total_spent_minor: 530000,
        order_count: 1,
        returned_quantity: 0,
        last_ordered_at: '2026-11-01T10:00:00Z',
      },
    ],
    returns: [
      {
        id: 'ret-1',
        order_id: 'ord-1',
        order_number: 'AZ-1001',
        return_type: 'exchange',
        reason: 'Size mismatch',
        status: 'completed',
        inspection_status: 'passed',
        sellable_qty: 1,
        damaged_qty: 0,
        refund_amount_minor: 0,
        reference: 'RET-101',
      },
    ],
    addresses: [
      {
        id: 'addr-1',
        label: 'Home',
        address_line1: 'House 12, Clifton',
        address_line2: 'Block 4',
        city: 'Karachi',
        province: 'Sindh',
        postal_code: '75600',
        delivery_instructions: 'Call on arrival',
        is_default: true,
        use_count: 4,
        delivered_count: 3,
        rto_count: 1,
      },
    ],
    events: [
      {
        id: 'evt-1',
        event_type: 'note',
        summary: 'VIP welcome call',
        body: 'Confirmed preferred size M',
        created_at: '2026-11-02T09:00:00Z',
        created_by: 'syed123',
      },
    ],
    attribution: {
      utm_sources: ['instagram'],
      coupons_used: ['WELCOME10'],
      payment_mix: { cod: 4 },
      top_sizes: ['M'],
      top_colors: ['Black'],
    },
    ...overrides,
  };
}

test('CustomersDirectory row click calls onSelectCustomer and stopPropagation works on WhatsApp and Copy Phone', async () => {
  installBrowserEnv('/admin/customers');
  const container = createMockElement('div');
  const customer = sampleCustomerRow();

  globalThis.fetch = async url => {
    if (url.includes('/admin/customers/tags')) {
      return { ok: true, status: 200, json: async () => ({ tags: ['repeat-buyer', 'karachi-vip'] }) };
    }
    if (url.includes('/admin/customers')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [customer],
          total: 1,
          kpis: {
            total_customers: 1,
            repeat_customers: 1,
            karachi_customers: 1,
            other_city_customers: 0,
            vip_customers: 1,
            watchlist_customers: 0,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const selected = [];
  const view = mountCustomersDirectory(container, {
    isCurrent: () => true,
    onSelectCustomer: id => selected.push(id),
    showAlert: () => {},
  });
  await flush();

  const row = container.querySelector('.cust-row');
  assert.ok(row, 'Customer row should render');
  assert.match(row.textContent, /75%/, 'Delivery Reliability % column should render');

  // Copy Phone button should call stopPropagation and not trigger onSelectCustomer
  const copyBtn = row.querySelector('.cust-copy-phone-btn');
  assert.ok(copyBtn, 'Copy phone button should render');
  let copyStopped = false;
  copyBtn.dispatchEvent({
    type: 'click',
    stopPropagation() { copyStopped = true; },
  });
  assert.equal(copyStopped, true);
  assert.equal(selected.length, 0);

  // WhatsApp link should call stopPropagation and not trigger onSelectCustomer
  const waLink = row.querySelector('.cust-wa-link');
  assert.ok(waLink, 'WhatsApp link should render');
  let waStopped = false;
  waLink.dispatchEvent({
    type: 'click',
    stopPropagation() { waStopped = true; },
  });
  assert.equal(waStopped, true);
  assert.equal(selected.length, 0);

  // Clicking the row itself calls onSelectCustomer
  row.click();
  assert.deepEqual(selected, ['cust-101']);

  view.destroy();
});

test('CustomersDirectory applies sort, new filters, and updates CSV export URL', async () => {
  installBrowserEnv('/admin/customers');
  const container = createMockElement('div');
  const seenUrls = [];

  globalThis.fetch = async url => {
    seenUrls.push(url);
    if (url.includes('/admin/customers/tags')) {
      return { ok: true, status: 200, json: async () => ({ tags: ['wholesale', 'vip-tier'] }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [sampleCustomerRow()],
        total: 1,
        kpis: {
          total_customers: 1,
          repeat_customers: 1,
          karachi_customers: 1,
          other_city_customers: 0,
          vip_customers: 1,
          watchlist_customers: 0,
        },
      }),
    };
  };

  const view = mountCustomersDirectory(container, {
    isCurrent: () => true,
    onSelectCustomer: () => {},
  });
  await flush();

  const sortSelect = container.querySelector('#cust-sort-select');
  assert.ok(sortSelect, 'Sort select should render');
  sortSelect.value = 'total_spent';
  sortSelect.dispatchEvent({ type: 'change', target: sortSelect });
  await flush();

  container.querySelector('#cust-filter-cod-blocked')?.click();
  await flush();

  container.querySelector('#cust-filter-has-rto')?.click();
  await flush();

  container.querySelector('#cust-filter-marketing-optin')?.click();
  await flush();

  const tagSelect = container.querySelector('#cust-tag-filter');
  assert.ok(tagSelect, 'Tag filter dropdown should render');
  tagSelect.value = 'wholesale';
  tagSelect.dispatchEvent({ type: 'change', target: tagSelect });
  await flush();

  const lastListUrl = seenUrls.filter(u => u.includes('/admin/customers?')).at(-1);
  assert.ok(lastListUrl, 'Should have fetched filtered customers');
  assert.match(lastListUrl, /sort=total_spent/);
  assert.match(lastListUrl, /cod_blocked=true/);
  assert.match(lastListUrl, /has_rto=true/);
  assert.match(lastListUrl, /marketing_opt_in=true/);
  assert.match(lastListUrl, /tag=wholesale/);

  const exportLink = container.querySelector('#cust-export-csv');
  assert.ok(exportLink, 'CSV export link should render');
  const exportHref = exportLink.getAttribute('href') || exportLink.href || '';
  assert.match(exportHref, /^\/api\/v1\/admin\/customers\/export\.csv\?/);
  assert.match(exportHref, /sort=total_spent/);
  assert.match(exportHref, /cod_blocked=true/);
  assert.match(exportHref, /has_rto=true/);
  assert.match(exportHref, /marketing_opt_in=true/);
  assert.match(exportHref, /tag=wholesale/);

  view.destroy();
});

test('CustomerDetailPage renders 6 tabs, saves CRM profile, and logs customer events', async () => {
  const { location } = installBrowserEnv('/admin/customers/cust-101');
  const container = createMockElement('div');
  const detail = sampleCustomerDetail();
  const requests = [];

  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/admin/customers/cust-101') && (!options.method || options.method === 'GET')) {
      return { ok: true, status: 200, json: async () => detail };
    }
    if (url.endsWith('/admin/customers/cust-101') && options.method === 'PUT') {
      return { ok: true, status: 200, json: async () => ({ ...detail, ...JSON.parse(options.body) }) };
    }
    if (url.includes('/admin/customers/cust-101/events') && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      return {
        ok: true,
        status: 201,
        json: async () => ({
          id: 'evt-2',
          ...payload,
          created_at: '2026-11-03T12:00:00Z',
          created_by: 'syed123',
        }),
      };
    }
    if (url.includes('/admin/customers/cust-101/events')) {
      return { ok: true, status: 200, json: async () => ({ items: detail.events, total: detail.events.length }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let dirtyState = false;
  const view = mountCustomerDetailPage(container, 'cust-101', {
    isCurrent: () => true,
    setDirty: v => { dirtyState = v; },
    canLeave: () => true,
    onBackToCustomers: () => {},
    onOpenOrder: () => {},
    onNavigatePath: () => {},
    showAlert: () => {},
  });
  await flush();

  // Verify 6 tabs exist
  const tabButtons = container.querySelectorAll('[data-tab]');
  const tabNames = tabButtons.map(b => b.getAttribute('data-tab')).filter(Boolean);
  for (const expectedTab of ['overview', 'orders', 'items', 'returns', 'addresses', 'activity']) {
    assert.ok(tabNames.includes(expectedTab), `Expected tab "${expectedTab}" to be rendered`);
  }

  // Save CRM profile on overview tab
  const profileForm = container.querySelector('form');
  assert.ok(profileForm, 'Overview CRM profile form should render');
  const notesInput = profileForm.querySelector('textarea');
  if (notesInput) {
    notesInput.value = 'Updated delivery note';
    notesInput.dispatchEvent({ type: 'input' });
  }
  profileForm.dispatchEvent({ type: 'submit', preventDefault() {} });
  await flush();

  const putReq = requests.find(r => r.method === 'PUT' && r.url.endsWith('/admin/customers/cust-101'));
  assert.ok(putReq, 'Saving CRM profile should send PUT /admin/customers/cust-101');
  assert.equal(dirtyState, false);

  // Switch through all tabs and verify URL ?tab= sync
  for (const tab of ['orders', 'items', 'returns', 'addresses', 'activity']) {
    const btn = container.querySelector(`[data-tab="${tab}"]`);
    assert.ok(btn, `Tab button for ${tab} should exist`);
    btn.click();
    await flush();
    assert.match(location.search, new RegExp(`tab=${tab}`));
  }

  // Log interaction on activity tab
  const activityForm = container.querySelector('form');
  assert.ok(activityForm, 'Activity log interaction form should render');
  const summaryInput = activityForm.querySelector('#cust-event-summary')
    || activityForm.querySelector('input[name="summary"]')
    || activityForm.querySelector('input[type="text"]');
  if (summaryInput) {
    summaryInput.value = 'Called about COD confirmation';
    summaryInput.dispatchEvent({ type: 'input', target: summaryInput });
  }
  activityForm.dispatchEvent({ type: 'submit', preventDefault() {} });
  await flush();

  const postEventReq = requests.find(r => r.method === 'POST' && r.url.includes('/admin/customers/cust-101/events'));
  assert.ok(postEventReq, 'Submitting activity form should POST /admin/customers/cust-101/events');

  view.destroy();
});

test('AdminDashboard sidebar Customers click returns to /admin/customers from customer detail sub-route', async () => {
  const { location } = installBrowserEnv('/admin/customers/cust-101');
  const detail = sampleCustomerDetail();

  globalThis.fetch = async url => {
    if (url.includes('/auth/session')) {
      return { ok: true, status: 200, json: async () => ({ authenticated: true, csrf_token: 'SAMPLE-csrf', username: 'owner' }) };
    }
    if (url.endsWith('/admin/preferences')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes('/admin/customers/tags')) {
      return { ok: true, status: 200, json: async () => ({ tags: [] }) };
    }
    if (url.endsWith('/admin/customers/cust-101')) {
      return { ok: true, status: 200, json: async () => detail };
    }
    if (url.includes('/admin/customers/cust-101/events')) {
      return { ok: true, status: 200, json: async () => ({ items: detail.events, total: 1 }) };
    }
    if (url.includes('/admin/customers')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [sampleCustomerRow()],
          total: 1,
          kpis: {
            total_customers: 1,
            repeat_customers: 1,
            karachi_customers: 1,
            other_city_customers: 0,
            vip_customers: 1,
            watchlist_customers: 0,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const dashboard = initAdminDashboard();
  await dashboard.ready;
  await flush();

  const customersTabBtn = dashboard.element.querySelector('[data-tab="customers"]');
  assert.ok(customersTabBtn, 'Customers sidebar button should exist');
  customersTabBtn.click();
  await flush();

  assert.equal(location.pathname, '/admin/customers');
  assert.ok(dashboard.element.querySelector('.cust-table') || dashboard.element.querySelector('#cust-search-input'));

  dashboard.destroy();
});
