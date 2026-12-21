import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fmtMoney,
  fmtMoneyText,
  fmtCount,
  fmtDateText,
  fmtDateTimeText,
  fmtPhoneText,
  fmtCode,
  fmtEmpty,
  fmtLabelText,
  statusTone,
  fmtStockBadge,
} from '../src/utils/adminFormat.js';

test('adminFormat formats money, counts, phones, and empty values cleanly', () => {
  assert.equal(fmtMoneyText(500000), 'PKR 5,000');
  assert.equal(fmtMoneyText(-25000), '-PKR 250');
  assert.equal(fmtMoneyText(25000, { signed: true }), '+PKR 250');
  assert.ok(fmtMoney(500050).includes('5,000.50'));
  assert.ok(fmtMoney(null).includes('az-empty'));

  assert.equal(fmtPhoneText('03007654321'), '0300-7654321');
  assert.equal(fmtPhoneText('+923007654321'), '0300-7654321');
  assert.equal(fmtPhoneText(''), '—');

  assert.ok(fmtCount(1, 'order(s)').includes('1</span> <span class="az-unit">order</span>'));
  assert.ok(fmtCount(4, 'order(s)').includes('4</span> <span class="az-unit">orders</span>'));
  assert.equal(fmtEmpty(''), '<span class="az-empty">—</span>');
  assert.ok(fmtCode('AZ-123', { copy: true }).includes('data-az-copy="AZ-123"'));
});

test('adminFormat maps raw database enums to human-readable labels and semantic tones', () => {
  assert.equal(fmtLabelText('payment_method', 'cod'), 'Cash on delivery');
  assert.equal(fmtLabelText('payment_method', 'bank_transfer'), 'Bank transfer');
  assert.equal(fmtLabelText('order_status', 'rto'), 'Returned to origin');
  assert.equal(fmtLabelText('shipment_status', 'rto_initiated'), 'RTO in transit');
  assert.equal(fmtLabelText('ownership_source', 'vendor_consignment'), 'Vendor stock');
  assert.equal(fmtLabelText('stock_source', 'alphazee_managed'), 'AlphaZee In-House');
  assert.equal(statusTone('delivered'), 'success');
  assert.equal(statusTone('rto'), 'danger');
  assert.equal(statusTone('placed'), 'warning');
  assert.ok(fmtStockBadge(0, 2).includes('Out of stock'));
  assert.ok(fmtStockBadge(3, 1).includes('3 low'));
  assert.ok(fmtStockBadge(15, 0).includes('15 avail'));
});

test('adminFormat formats dates consistently in day-month-year format', () => {
  assert.equal(fmtDateText('2026-12-21T10:15:00Z').includes('2026'), true);
  assert.equal(fmtDateText('2026-12-21T10:15:00Z').includes('Dec'), true);
  assert.equal(fmtDateTimeText('2026-12-21T10:15:00Z').includes('·'), true);
  assert.equal(fmtDateText(null), '—');
});
