import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAdminSubdomain,
  adminBasePath,
  adminPath,
  adminSection,
  customerDetailId,
  orderDetailId,
  normalizeAdminSubdomainPath,
  supplierDetailHandle,
  supplierLedgerHandle,
  storefrontHomeUrl,
} from '../src/utils/adminRouting.js';

test('isAdminSubdomain detects admin.* hosts only', () => {
  assert.equal(isAdminSubdomain('admin.alphazee.tech'), true);
  assert.equal(isAdminSubdomain('ADMIN.AlphaZee.tech'), true);
  assert.equal(isAdminSubdomain('admin.localhost'), true);
  assert.equal(isAdminSubdomain('alphazee.tech'), false);
  assert.equal(isAdminSubdomain('localhost'), false);
  assert.equal(isAdminSubdomain('127.0.0.1'), false);
  assert.equal(isAdminSubdomain('admin'), false);
  assert.equal(isAdminSubdomain('admin.'), false);
});

test('adminPath and adminBasePath switch cleanly between subdomain and /admin path modes', () => {
  assert.equal(adminBasePath('admin.alphazee.tech'), '');
  assert.equal(adminPath('', 'admin.alphazee.tech'), '/');
  assert.equal(adminPath('overview', 'admin.alphazee.tech'), '/');
  assert.equal(adminPath('orders', 'admin.alphazee.tech'), '/orders');
  assert.equal(adminPath('orders?order_id=42', 'admin.alphazee.tech'), '/orders?order_id=42');
  assert.equal(adminPath('suppliers/acme/ledger', 'admin.alphazee.tech'), '/suppliers/acme/ledger');

  assert.equal(adminBasePath('alphazee.tech'), '/admin');
  assert.equal(adminPath('', 'alphazee.tech'), '/admin');
  assert.equal(adminPath('overview', 'alphazee.tech'), '/admin');
  assert.equal(adminPath('orders', 'alphazee.tech'), '/admin/orders');
  assert.equal(adminPath('orders?order_id=42', 'alphazee.tech'), '/admin/orders?order_id=42');
  assert.equal(adminPath('suppliers/acme/ledger', 'alphazee.tech'), '/admin/suppliers/acme/ledger');
});

test('adminSection resolves root-level and legacy /admin paths on admin subdomain', () => {
  assert.equal(adminSection('/', 'admin.alphazee.tech'), 'overview');
  assert.equal(adminSection('', 'admin.alphazee.tech'), 'overview');
  assert.equal(adminSection('/orders', 'admin.alphazee.tech'), 'orders');
  assert.equal(adminSection('/reports/', 'admin.alphazee.tech'), 'reports');
  assert.equal(adminSection('/suppliers/vendor-1/ledger', 'admin.alphazee.tech'), 'suppliers');
  assert.equal(adminSection('/suppliers/vendor-1', 'admin.alphazee.tech'), 'suppliers');
  assert.equal(adminSection('/admin/suppliers/vendor-1', 'admin.alphazee.tech'), 'suppliers');
  assert.equal(adminSection('/customers/cust-42', 'admin.alphazee.tech'), 'customers');
  assert.equal(adminSection('/admin/customers/cust-42', 'admin.alphazee.tech'), 'customers');
  assert.equal(adminSection('/orders/ord-42', 'admin.alphazee.tech'), 'orders');
  assert.equal(adminSection('/admin/orders/ord-42', 'admin.alphazee.tech'), 'orders');
  assert.equal(adminSection('/admin', 'admin.alphazee.tech'), 'overview');
  assert.equal(adminSection('/admin/orders', 'admin.alphazee.tech'), 'orders');
  assert.equal(adminSection('/unknown-page', 'admin.alphazee.tech'), 'not-found');
  assert.equal(adminSection('/orders/extra/more', 'admin.alphazee.tech'), 'not-found');

  assert.equal(adminSection('/admin', 'localhost'), 'overview');
  assert.equal(adminSection('/admin/orders', 'localhost'), 'orders');
  assert.equal(adminSection('/admin/orders/ord-42', 'localhost'), 'orders');
  assert.equal(adminSection('/orders/ord-42', 'localhost'), 'not-found');
  assert.equal(adminSection('/admin/suppliers/vendor-1', 'localhost'), 'suppliers');
  assert.equal(adminSection('/admin/customers/cust-42', 'localhost'), 'customers');
  assert.equal(adminSection('/customers/cust-42', 'localhost'), 'not-found');
  assert.equal(adminSection('/orders', 'localhost'), 'not-found');
});

test('normalizeAdminSubdomainPath strips redundant /admin prefix on admin subdomain', () => {
  assert.equal(normalizeAdminSubdomainPath('/admin', '', 'admin.alphazee.tech'), '/');
  assert.equal(normalizeAdminSubdomainPath('/admin/', '?tab=1', 'admin.alphazee.tech'), '/?tab=1');
  assert.equal(normalizeAdminSubdomainPath('/admin/orders', '?order_id=9', 'admin.alphazee.tech'), '/orders?order_id=9');
  assert.equal(normalizeAdminSubdomainPath('/orders', '', 'admin.alphazee.tech'), null);
  assert.equal(normalizeAdminSubdomainPath('/admin/orders', '', 'alphazee.tech'), null);
});

test('supplierDetailHandle extracts decoded handle in both routing modes and excludes ledger', () => {
  assert.equal(supplierDetailHandle('/suppliers/silk%20mill', 'admin.alphazee.tech'), 'silk mill');
  assert.equal(supplierDetailHandle('/admin/suppliers/silk%20mill', 'admin.alphazee.tech'), 'silk mill');
  assert.equal(supplierDetailHandle('/admin/suppliers/silk%20mill', 'localhost'), 'silk mill');
  assert.equal(supplierDetailHandle('/suppliers/silk%20mill', 'localhost'), null);
  assert.equal(supplierDetailHandle('/suppliers/silk%20mill/ledger', 'admin.alphazee.tech'), null);
  assert.equal(supplierDetailHandle('/admin/suppliers/silk%20mill/ledger', 'localhost'), null);
});

test('supplierLedgerHandle extracts decoded handle in both routing modes', () => {
  assert.equal(supplierLedgerHandle('/suppliers/silk%20mill/ledger', 'admin.alphazee.tech'), 'silk mill');
  assert.equal(supplierLedgerHandle('/admin/suppliers/silk%20mill/ledger', 'admin.alphazee.tech'), 'silk mill');
  assert.equal(supplierLedgerHandle('/admin/suppliers/silk%20mill/ledger', 'localhost'), 'silk mill');
  assert.equal(supplierLedgerHandle('/suppliers/silk%20mill/ledger', 'localhost'), null);
});

test('customerDetailId extracts decoded ID in both routing modes', () => {
  assert.equal(customerDetailId('/customers/cust%2042', 'admin.alphazee.tech'), 'cust 42');
  assert.equal(customerDetailId('/admin/customers/cust%2042', 'admin.alphazee.tech'), 'cust 42');
  assert.equal(customerDetailId('/admin/customers/cust%2042', 'localhost'), 'cust 42');
  assert.equal(customerDetailId('/customers/cust%2042', 'localhost'), null);
  assert.equal(customerDetailId('/customers', 'admin.alphazee.tech'), null);
  assert.equal(customerDetailId('/admin/customers', 'localhost'), null);
});

test('orderDetailId extracts decoded ID in both routing modes', () => {
  assert.equal(orderDetailId('/orders/ord%2042', 'admin.alphazee.tech'), 'ord 42');
  assert.equal(orderDetailId('/admin/orders/ord%2042', 'admin.alphazee.tech'), 'ord 42');
  assert.equal(orderDetailId('/admin/orders/ord%2042', 'localhost'), 'ord 42');
  assert.equal(orderDetailId('/orders/ord%2042', 'localhost'), null);
  assert.equal(orderDetailId('/orders', 'admin.alphazee.tech'), null);
  assert.equal(orderDetailId('/admin/orders', 'localhost'), null);
});

test('storefrontHomeUrl links back to root storefront from admin subdomain', () => {
  assert.equal(storefrontHomeUrl({ protocol: 'https:', hostname: 'admin.alphazee.tech', port: '' }), 'https://alphazee.tech/');
  assert.equal(storefrontHomeUrl({ protocol: 'http:', hostname: 'admin.localhost', port: '13000' }), 'http://localhost:13000/');
  assert.equal(storefrontHomeUrl({ protocol: 'https:', hostname: 'alphazee.tech', port: '' }), '/');
});
