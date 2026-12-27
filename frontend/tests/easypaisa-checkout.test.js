import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCapabilitiesStore } from '../src/utils/capabilities.js';

test('capabilities store preserves easypaisa when advertised by API', async () => {
  const store = createCapabilitiesStore(async () => ({
    checkout_enabled: true,
    test_mode: false,
    payment_methods: ['cod', 'easypaisa'],
  }));
  await store.refresh();
  const state = store.getState();
  assert.equal(state.checkoutEnabled, true);
  assert.deepEqual(state.paymentMethods, ['cod', 'easypaisa']);
});

test('CheckoutView wires EasyPaisa radio option, proof inputs, and retry recovery', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/components/CheckoutView.js'), 'utf8');
  assert.ok(src.includes('value="easypaisa"'));
  assert.ok(src.includes('id="easypaisa-payment-box"'));
  assert.ok(src.includes('id="input-ep-sender-name"'));
  assert.ok(src.includes('id="input-ep-sender-account"'));
  assert.ok(src.includes('id="input-ep-tid"'));
  assert.ok(src.includes('id="input-ep-screenshot"'));
  assert.ok(src.includes('Retry Screenshot Upload'));
});

test('CustomerAccountPage, StoreSettings, and OrderDetailPage support EasyPaisa flows', () => {
  const accSrc = readFileSync(resolve(process.cwd(), 'src/components/CustomerAccountPage.js'), 'utf8');
  assert.ok(accSrc.includes('cust-easypaisa-form'));
  assert.ok(accSrc.includes('value="easypaisa"'));

  const setSrc = readFileSync(resolve(process.cwd(), 'src/components/admin/StoreSettings.js'), 'utf8');
  assert.ok(setSrc.includes('input-easypaisa-enabled'));
  assert.ok(setSrc.includes('input-easypaisa-number'));
  assert.ok(setSrc.includes('input-easypaisa-title'));

  const ordSrc = readFileSync(resolve(process.cwd(), 'src/components/admin/OrderDetailPage.js'), 'utf8');
  assert.ok(ordSrc.includes('ep-admin-verify-card'));
  assert.ok(ordSrc.includes('btn-ep-verify-confirm'));
  assert.ok(ordSrc.includes('btn-ep-request-reupload'));
  assert.ok(ordSrc.includes('btn-ep-reject-cancel'));
  assert.ok(ordSrc.includes('payment_fraud_alerts'));
});
