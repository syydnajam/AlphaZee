import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import {
  clearPostCheckoutHandoff,
  consumePostCheckoutHandoff,
  peekPostCheckoutHandoff,
  setPostCheckoutHandoff,
} from '../src/utils/customerAuth.js';
import { createCustomerAuthPage } from '../src/components/CustomerAuthPage.js';
import { customerLogin, getPendingCheckoutAttempt, submitOrder } from '../src/utils/api.js';

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  const store = new Map();
  const storageMock = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
  globalThis.localStorage = storageMock;
  globalThis.sessionStorage = storageMock;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/login', search: '' },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  return storageMock;
}

test('post-checkout handoff stays strictly in memory and is consumed once', () => {
  const storageMock = installBrowserEnv();
  clearPostCheckoutHandoff();
  setPostCheckoutHandoff({
    email: 'zainab@example.com',
    password: 'SecretPass123',
    orderNumber: 'AZ-20261225-001',
  });

  // Never written to localStorage/sessionStorage
  assert.equal(storageMock.getItem('alphazee_checkout_handoff'), null);

  const peeked = peekPostCheckoutHandoff();
  assert.equal(peeked.email, 'zainab@example.com');
  assert.equal(peeked.password, 'SecretPass123');
  assert.equal(peeked.orderNumber, 'AZ-20261225-001');

  const consumed = consumePostCheckoutHandoff();
  assert.equal(consumed.email, 'zainab@example.com');
  assert.equal(peekPostCheckoutHandoff(), null);
});

test('CustomerAuthPage pre-fills email and password from post-checkout handoff', async () => {
  installBrowserEnv();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ support_phone: '', support_email: '' }),
  });

  setPostCheckoutHandoff({
    email: 'ali@example.com',
    password: 'MySecretPassword',
    orderNumber: 'AZ-20261225-009',
  });

  const page = createCustomerAuthPage({ onNavigate: () => {} });
  await page.load('login');

  assert.match(page.element.innerHTML, /AZ-20261225-009/);
  assert.match(page.element.innerHTML, /ali@example\.com/);
  assert.match(page.element.innerHTML, /MySecretPassword/);
  assert.equal(peekPostCheckoutHandoff(), null);
});

test('submitOrder strips account_password from pending checkout attempt persistence', async () => {
  installBrowserEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes('/orders/checkout-session')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ attempt_key: 'chk2_test_key' }),
      };
    }
    throw new TypeError('Network failure');
  };

  await assert.rejects(
    () =>
      submitOrder({
        customer_name: 'Hina',
        customer_phone: '03001234567',
        customer_email: 'hina@example.com',
        account_password: 'NeverPersistThisPassword',
        shipping_address_line1: 'House 1',
        shipping_city: 'Lahore',
        shipping_province: 'Punjab',
        payment_method: 'cod',
        items: [{ variant_id: 1, quantity: 1 }],
      }),
    () => true
  );

  const pending = getPendingCheckoutAttempt();
  assert.ok(pending);
  assert.equal(pending.payload.account_password, undefined);
});

test('api client formats FastAPI 422 array detail messages cleanly', async () => {
  installBrowserEnv();
  globalThis.fetch = async () => ({
    ok: false,
    status: 422,
    statusText: 'Unprocessable Entity',
    headers: { get: () => 'application/json' },
    json: async () => ({
      detail: [{ type: 'value_error', loc: ['body', 'email'], msg: 'Value error, Enter a valid email address.' }],
    }),
  });

  await assert.rejects(
    () => customerLogin('test@.com', 'Password123'),
    (err) => err.status === 422 && err.message === 'Enter a valid email address.'
  );
});

test('api client converts raw HTTP statuses and network failures into understandable messages', async () => {
  installBrowserEnv();
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    statusText: 'Bad Gateway',
    headers: { get: () => 'text/html' },
    json: async () => { throw new SyntaxError('Unexpected token'); },
  });

  await assert.rejects(
    () => customerLogin('ali@example.com', 'Password123'),
    (err) => err.status === 502 && !/502|API request failed/i.test(err.message)
  );

  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(
    () => customerLogin('ali@example.com', 'Password123'),
    (err) => err.status === 0 && !/Failed to fetch/i.test(err.message)
  );
});
