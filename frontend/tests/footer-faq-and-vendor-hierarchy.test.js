import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installDom } from '../react-tests/dom.js';
import { createReassuranceAndFooter } from '../src/components/ReassuranceFooter.js';
import { createVendorStockMatrix } from '../src/components/VendorStockMatrix.js';
import { VendorCountDrafts } from '../src/utils/vendorMatrix.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 25));

test('Storefront footer omits Owner Console and Dark Mode button, and normalizes WhatsApp + Email links', async () => {
  installDom();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      support_phone: '0300-1234567',
      support_email: 'care@alphazee.tech',
      whatsapp_prefill_message: 'Hi AlphaZee, need help',
      email_subject_template: 'Order Help',
      email_body_template: 'Hello team,',
    }),
  });

  const footer = createReassuranceAndFooter();
  await tick();

  assert.equal(footer.querySelector('#footer-theme-toggle'), null);
  assert.equal(footer.querySelector('a[href="/admin"]'), null);
  assert.ok(!footer.textContent.includes('Owner Console'));

  const wa = footer.querySelector('a.btn-whatsapp-action');
  assert.ok(wa, 'WhatsApp button should render');
  assert.ok(wa.getAttribute('href').startsWith('https://wa.me/923001234567?text=Hi%20AlphaZee'));
  assert.equal(wa.getAttribute('target'), '_blank');

  const mail = footer.querySelector('a.btn-email-action');
  assert.ok(mail, 'Email button should render');
  assert.ok(mail.getAttribute('href').startsWith('mailto:care@alphazee.tech?subject=Order%20Help&body=Hello%20team%2C'));
  assert.equal(mail.getAttribute('target'), '_blank');
});

test('FAQ hover styles never use hardcoded #FAFAF7 white background in dark mode', () => {
  const gridCss = fs.readFileSync(new URL('../src/styles/grid.css', import.meta.url), 'utf8');
  const storefrontCss = fs.readFileSync(new URL('../src/styles/storefront.css', import.meta.url), 'utf8');
  assert.doesNotMatch(gridCss, /\.faq-question:hover\s*\{[^}]*#FAFAF7/i);
  assert.match(storefrontCss, /\.storefront\s+\.faq-question:hover\s*\{[^}]*background-color:\s*transparent/i);
});

test('VendorStockMatrix navigates Product -> Color -> Size -> Detail Card and preserves unsaved drafts', () => {
  installDom();
  const drafts = new VendorCountDrafts();
  const items = [
    { product_id: 'p1', product_title: 'Alpha Kurta', color: 'Black', size: 'M', variant_id: 1, variant_sku: 'AK-BLK-M', allocated_on_hand: 5, held_quantity: 1, available_quantity: 4, version: 1, supplier_cost_minor: 120000 },
    { product_id: 'p1', product_title: 'Alpha Kurta', color: 'Black', size: 'L', variant_id: 2, variant_sku: 'AK-BLK-L', allocated_on_hand: 3, held_quantity: 0, available_quantity: 3, version: 1, supplier_cost_minor: 120000 },
    { product_id: 'p1', product_title: 'Alpha Kurta', color: 'Ivory', size: 'M', variant_id: 3, variant_sku: 'AK-IVR-M', allocated_on_hand: 2, held_quantity: 0, available_quantity: 2, version: 1, supplier_cost_minor: 120000 },
    { product_id: 'p2', product_title: 'Beta Trouser', color: 'Olive', size: 'M', variant_id: 4, variant_sku: 'BT-OLV-M', allocated_on_hand: 4, held_quantity: 0, available_quantity: 4, version: 1, supplier_cost_minor: 100000 },
  ];

  const folderState = { productId: null, color: null, variantId: null };
  const matrix = createVendorStockMatrix({
    items,
    totalItems: items.length,
    limit: 50,
    drafts,
    saving: false,
    folderState,
    onSave: () => {},
    onCount: () => {},
    onShortage: () => {},
    onDiscard: () => {},
  });

  // Level 1: Product folders
  const prodFolders = matrix.querySelectorAll('[data-product-folder]');
  assert.equal(prodFolders.length, 2);
  prodFolders[0].click();

  // Level 2: Color folders inside Alpha Kurta
  const colorFolders = matrix.querySelectorAll('[data-color-folder]');
  assert.equal(colorFolders.length, 2);
  colorFolders[0].click();

  // Level 3 + 4: Size pills (M, L) and Detail card for M (variant 1)
  const sizePills = matrix.querySelectorAll('[data-size-variant]');
  assert.equal(sizePills.length, 2);
  const inputM = matrix.querySelector('#vp-matrix-count-1');
  assert.ok(inputM);
  inputM.value = '8';
  inputM.dispatchEvent(new window.Event('input'));

  // Switch to L (variant 2), then back to All Products, then back to M -> draft '8' persists
  matrix.querySelector('[data-size-variant="2"]').click();
  assert.ok(matrix.querySelector('#vp-matrix-count-2'));
  matrix.querySelector('[data-crumb="root"]').click();
  assert.ok(matrix.textContent.includes('1 unsaved'));
});

test('ReassuranceFooter renders published legal policies as clickable modal buttons', async () => {
  installDom();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      privacy_policy: 'We respect your privacy.',
      terms_policy: 'Standard terms apply.',
      return_policy: '7-day easy returns.',
    }),
  });

  const footer = createReassuranceAndFooter();
  await tick();

  const btns = footer.querySelectorAll('.footer-policy-btn');
  assert.equal(btns.length, 3);
  assert.ok(!footer.querySelector('.footer-bottom-links').textContent.includes('not yet available'));

  btns[2].click();
  const dialog = document.querySelector('[role="dialog"][aria-label="Return Policy"]');
  assert.ok(dialog, 'Return Policy modal should open');
  assert.ok(dialog.textContent.includes('7-day easy returns.'));
  dialog.querySelector('#policy-modal-close').click();
});

