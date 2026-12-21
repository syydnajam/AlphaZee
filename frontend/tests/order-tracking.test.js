import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { parseTrackingPaste, createOrderTrackingModal } from '../src/components/OrderTrackingModal.js';
import { mountOrderDetailPage } from '../src/components/admin/OrderDetailPage.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
    history: { pushState() {}, replaceState() {} },
    confirm: () => true,
    prompt: () => '',
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.confirm = () => true;
}

test('parseTrackingPaste extracts Order Number and 43-char Access Code from WhatsApp message', () => {
  const code = 'A'.repeat(43);
  const msg = [
    'Assalam-o-Alaikum Sara,',
    'Order Number: az-20261221-trk001',
    `Access Code: ${code}`,
    'Track your order here: https://alphazee.tech/track?order=AZ-20261221-TRK001',
  ].join('\n');
  const parsed = parseTrackingPaste(msg);
  assert.equal(parsed.orderNumber, 'AZ-20261221-TRK001');
  assert.equal(parsed.accessCode, code);
});

test('OrderTrackingModal.open prefills order & code without #tracking-phone error and renders thumbnails + courier', async () => {
  installBrowserEnv();
  const originalFetch = globalThis.fetch;
  const code = 'B'.repeat(43);

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/orders/access')) {
      const body = JSON.parse(init.body);
      assert.equal(body.order_number, 'AZ-20261221-TRK001');
      assert.equal(body.access_code, code);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.includes('/orders/AZ-20261221-TRK001')) {
      return new Response(JSON.stringify({
        id: 'ord-1',
        order_number: 'AZ-20261221-TRK001',
        order_status: 'dispatched',
        payment_status: 'pending',
        payment_method: 'cod',
        customer_name: 'Sara Tariq',
        customer_phone: '03001119988',
        shipping_address_line1: 'House 10',
        shipping_city: 'Lahore',
        shipping_province: 'Punjab',
        placed_at: '2026-12-21T10:00:00Z',
        total: { minor: 470000, formatted: 'PKR 4,700' },
        lines: [
          {
            id: 'line-1',
            fulfillment_kind: 'original',
            product_title: 'Track Jacket',
            size: 'M',
            color: 'Black',
            quantity: 1,
            image_url: '/api/v1/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/content',
            line_total: { minor: 450000, formatted: 'PKR 4,500' },
          },
        ],
        shipments: [
          {
            courier_code: 'leopards',
            courier_name: 'Leopards Courier',
            tracking_number: 'LEP-998877',
            status: 'dispatched',
            dispatched_at: '2026-12-21T12:00:00Z',
          },
        ],
        returns: [],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    const tracker = createOrderTrackingModal();
    tracker.open('az-20261221-trk001', code);
    await flush();
    const resultsHtml = tracker.element.querySelector('#tracking-results-area')?.innerHTML || '';
    assert.ok(resultsHtml.includes('Track Jacket'));
    assert.ok(resultsHtml.includes('LEP-998877'));
    assert.ok(resultsHtml.includes('variant=thumb'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Admin OrderDetailPage generates access code and builds WhatsApp & Email share links', async () => {
  installBrowserEnv();
  const host = createMockElement('div');
  const originalFetch = globalThis.fetch;
  const code = 'C'.repeat(43);

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/access-recovery')) {
      return new Response(JSON.stringify({ order_number: 'AZ-20261221-TRK001', access_code: code }), { status: 200 });
    }
    if (u.includes('/admin/orders/ord-1')) {
      return new Response(JSON.stringify({
        id: 'ord-1',
        order_number: 'AZ-20261221-TRK001',
        order_status: 'placed',
        payment_status: 'pending',
        payment_method: 'cod',
        customer_name: 'Sara Tariq',
        customer_phone: '03001119988',
        customer_email: 'sara@example.com',
        shipping_address_line1: 'House 10',
        shipping_city: 'Lahore',
        shipping_province: 'Punjab',
        placed_at: '2026-12-21T10:00:00Z',
        subtotal: { minor: 450000, formatted: 'PKR 4,500' },
        shipping: { minor: 20000, formatted: 'PKR 200' },
        discount_amount: { minor: 0, formatted: 'PKR 0' },
        total: { minor: 470000, formatted: 'PKR 4,700' },
        lines: [],
        shipments: [],
        receipts: [],
        returns: [],
        access_summary: { active_grant_count: 1, revoked_grant_count: 0, recent_grants: [] },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    const view = mountOrderDetailPage(host, 'ord-1');
    await view.ready;
    await flush();

    assert.ok(host.innerHTML.includes('Customer Tracking &amp; Access Code'));
    host.querySelector('#ord-access-generate-btn')?.click();
    await flush();

    assert.ok(host.innerHTML.includes(code));
    const waHref = host.querySelector('#ord-access-send-wa')?.getAttribute('href') || '';
    const mailHref = host.querySelector('#ord-access-send-email')?.getAttribute('href') || '';
    assert.ok(waHref.startsWith('https://wa.me/923001119988?text='));
    assert.ok(mailHref.startsWith('mailto:sara%40example.com?'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
