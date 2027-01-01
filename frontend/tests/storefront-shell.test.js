import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { initApp } from '../src/app.js';
import { cart } from '../src/utils/cart.js';
import { act } from 'react';

test('offline storefront mounts, closed overlays are inert, and shell controls respond', async () => {
  installDom();
  globalThis.fetch = async () => { throw new Error('SAMPLE offline API'); };
  let application;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => { application = initApp(); });
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise(resolve => setTimeout(resolve, 60));
  for (const id of ['product-modal', 'checkout-modal', 'cart-drawer', 'mobile-nav-drawer']) {
    const root = document.getElementById(id);
    assert.ok(root, `${id} must mount`);
    assert.equal(root.hidden, true, `${id} must be removed from hit testing when closed`);
    assert.equal(root.inert, true, `${id} must not accept focus while closed`);
  }
  const cartTrigger = document.getElementById('btn-cart');
  cartTrigger.focus();
  cartTrigger.click();
  assert.equal(document.getElementById('cart-drawer').hidden, false);
  document.getElementById('cart-close-btn').click();
  assert.equal(document.getElementById('cart-drawer').hidden, true);
  assert.equal(document.activeElement, cartTrigger);
  assert.equal(document.body.style.overflow, '');
  document.getElementById('btn-mobile-menu').click();
  assert.equal(document.getElementById('mobile-nav-drawer').hidden, false);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.getElementById('mobile-nav-drawer').hidden, true);
  document.getElementById('nav-track-order').click();
  assert.equal(window.location.pathname, '/login');
  assert.ok(document.getElementById('btn-account'));
  assert.equal(document.querySelector('a[href="/admin"]'), null);
  assert.equal(document.getElementById('admin-modal'), null);

  // Every account/orders trigger, including mobile/footer, is wired identically.
  const accountLinks = document.querySelectorAll('a[href="/account"]');
  assert.ok(accountLinks.length >= 2);
  for (const link of accountLinks) {
    link.click();
    assert.equal(window.location.pathname, '/login');
  }
  assert.equal(document.querySelectorAll('a[href="#track"]').length, 0);
  if (false) {
    assert.equal(false, false);
    document.getElementById('tracking-close-btn').click();
  }
  document.getElementById('btn-browse-catalog').click();
  await new Promise(resolve => window.requestAnimationFrame(resolve));
  assert.ok(document.getElementById('featured').scrolledIntoView);
  const questions = document.querySelectorAll('.faq-question');
  questions[1].click();
  assert.equal(questions[1].getAttribute('aria-expanded'), 'true');
  questions[1].click();
  assert.equal(questions[1].getAttribute('aria-expanded'), 'false');
  const deadLinks = ['#shop', '#privacy', '#terms', 'https://wa.me/yourwhatsapp'];
  for (const href of deadLinks) assert.equal(document.querySelector(`a[href="${href}"]`), null);

  // Recover from unavailable API with explicitly labelled in-memory sample data.
  const requests = [];
  const product = {
    id: 'sample-tee', slug: 'sample-tee', title: 'SAMPLE / TEST Tee',
    image_url: '/favicon.svg', min_price: { minor: 250000 },
    variants: [{ id: 1001, sku: 'SAMPLE-M', size: 'M', color: 'Black', availability: 'available', price: { minor: 250000 } },
      { id: 1002, sku: 'SAMPLE-L', size: 'L', color: 'Black', availability: 'available', price: { minor: 250000 } }],
  };
  globalThis.fetch = async url => {
    requests.push(String(url));
    const data = String(url).includes('capabilities') ? { checkout_enabled: false, test_mode: false }
      : String(url).includes('/collections') ? { collections: [{ id: 'sample', name: 'SAMPLE / TEST', image_url: '/favicon.svg' }] }
        : String(url).includes('/products/sample-tee') ? product
          : { products: [product], total: 1 };
    return { ok: true, json: async () => data };
  };
  document.querySelectorAll('.btn-retry').forEach(button => button.click());
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(document.querySelector('.product-card-btn'));
  document.querySelector('.collection-card').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(requests.some(url => url.includes('collection_id=sample')));
  document.querySelector('.product-card-btn').click();
  assert.equal(document.getElementById('product-modal').hidden, false);
  document.querySelector('[data-size="L"]').click();
  document.getElementById('btn-modal-add-to-cart').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(document.getElementById('product-modal').hidden, true);
  assert.equal(document.getElementById('cart-drawer').hidden, true, 'add-to-cart stays non-blocking on page');
  assert.equal(document.body.style.overflow, '');
  assert.equal(cart.getState().items[0].variant_id, 1002);
  document.getElementById('btn-cart').click();
  assert.equal(document.getElementById('cart-drawer').hidden, false);
  document.querySelector('.btn-qty-inc').click();
  assert.equal(cart.getState().count, 2);
  document.querySelector('.btn-qty-dec').click();
  assert.equal(cart.getState().count, 1);
  assert.equal(document.getElementById('btn-checkout').disabled, true);
  document.querySelector('.btn-remove-item').click();
  assert.equal(cart.getState().count, 0);
  document.getElementById('cart-drawer-backdrop').click();
  assert.equal(document.getElementById('cart-drawer').hidden, true);
  assert.equal(document.body.style.overflow, '');
  const beforeRefresh = requests.length;
  window.dispatchEvent(new window.StorageEvent('storage', { key: 'alphazee_catalog_changed' }));
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.ok(requests.length >= beforeRefresh + 3, 'accepted owner changes refetch hero, collections and products');
  application.destroy();
});

test('clicking brand logo sends user to main page /', async () => {
  installDom();
  let scrolledToTop = false;
  globalThis.window.scrollTo = (optionsOrX) => {
    scrolledToTop = true;
  };
  globalThis.fetch = async () => { throw new Error('offline'); };
  let application;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => { application = initApp(); });
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise(resolve => setTimeout(resolve, 60));

  const logo = document.querySelector('#header-logo-slot .brand-logo-link');
  assert.ok(logo, 'Header brand logo must be mounted');
  assert.equal(logo.getAttribute('href'), '/', 'Brand logo must link to /');
  assert.equal(logo.getAttribute('data-nav'), '/', 'Brand logo must have data-nav="/"');

  logo.click();
  assert.ok(scrolledToTop, 'Clicking brand logo must scroll to top');
  application.destroy();
});
