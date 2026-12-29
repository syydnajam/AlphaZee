import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { initVendorPortal } from '../src/components/VendorPortal.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 25));

test('pending_profile onboarding ignores poll/focus/visibility refreshes, preserves draft across theme toggle, and submits exact backend keys', async () => {
  const { dom } = installDom();
  let pollFn = null;
  let stockReads = 0;
  let submittedProfilePayload = null;
  let onboardingStatus = 'pending_profile';

  window.setInterval = (cb) => { pollFn = cb; return 42; };
  window.clearInterval = () => {};

  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/vendor/auth/session')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          authenticated: true,
          csrf_token: 'test-csrf',
          username: 'newvendor',
          vendor_name: 'New Vendor',
          onboarding_status: onboardingStatus,
        }),
      };
    }
    if (s.includes('/vendor/profile') && init.method === 'PUT') {
      submittedProfilePayload = JSON.parse(init.body);
      onboardingStatus = 'active';
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          authenticated: true,
          csrf_token: 'test-csrf',
          username: 'newvendor',
          vendor_name: 'New Vendor',
          onboarding_status: 'active',
        }),
      };
    }
    if (s.includes('/vendor/stock')) {
      stockReads++;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ items: [], total_items: 0 }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
  };

  const app = initVendorPortal();
  try {
    await tick();
    const form = document.getElementById('vp-onboard-form');
    assert.ok(form, 'Onboarding form should render for pending_profile');
    assert.equal(stockReads, 0);

    // Type into fields
    const contactInput = document.getElementById('vp-contact-person');
    const cnicInput = document.getElementById('vp-cnic');
    const addrInput = document.getElementById('vp-warehouse-address');
    const cityInput = document.getElementById('vp-city');
    const bankInput = document.getElementById('vp-bank-name');
    const titleInput = document.getElementById('vp-bank-title');
    const ibanInput = document.getElementById('vp-bank-iban');
    const termsInput = document.getElementById('vp-terms-accept');

    contactInput.value = 'Muhammad Usman';
    contactInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    cnicInput.value = '42101-1234567-1';
    cnicInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    addrInput.value = 'Plot 12, Industrial Area';
    addrInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    cityInput.value = 'Karachi';
    cityInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    bankInput.value = 'Meezan Bank';
    bankInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    titleInput.value = 'Usman Traders';
    titleInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    ibanInput.value = 'PK36MEZN0000001234567890';
    ibanInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    termsInput.checked = true;
    termsInput.dispatchEvent(new window.Event('change', { bubbles: true }));

    // Trigger 30s poll, window focus, visibilitychange, and storage event
    pollFn?.();
    window.dispatchEvent(new window.Event('focus'));
    document.dispatchEvent(new window.Event('visibilitychange'));
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'alphazee_catalog_changed' }));
    await tick();

    assert.equal(stockReads, 0, 'Must never fetch stock while pending_profile');
    assert.equal(document.getElementById('vp-contact-person').value, 'Muhammad Usman');
    assert.equal(document.getElementById('vp-bank-iban').value, 'PK36MEZN0000001234567890');

    // Toggle theme (triggers re-render) and verify typed draft survives
    document.getElementById('vp-theme-toggle')?.click();
    await tick();
    assert.equal(document.getElementById('vp-contact-person').value, 'Muhammad Usman');
    assert.equal(document.getElementById('vp-bank-title').value, 'Usman Traders');
    assert.equal(document.getElementById('vp-terms-accept').checked, true);

    // Submit onboarding form and verify exact backend schema keys
    document.getElementById('vp-onboard-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    assert.ok(submittedProfilePayload, 'Profile PUT should be sent');
    assert.equal(submittedProfilePayload.account_title, 'Usman Traders');
    assert.equal(submittedProfilePayload.iban, 'PK36MEZN0000001234567890');
    assert.equal(submittedProfilePayload.terms_accepted, true);
    assert.equal('bank_account_title' in submittedProfilePayload, false);
    assert.equal('bank_iban' in submittedProfilePayload, false);
    assert.equal(stockReads, 1, 'Should load stock once onboarding completes');
    assert.equal(document.getElementById('vp-onboard-form'), null, 'Workspace should unlock after onboarding');
  } finally {
    app.destroy();
    dom.window.close();
  }
});
