const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const origin = 'http://127.0.0.1:13001';
const startOver = process.argv.includes('--start-over');

async function openCheckout(page) {
  const cart = page.locator('#cart-drawer');
  if (!(await cart.evaluate(element => element.classList.contains('is-open')))) {
    await page.locator('#btn-cart').click();
  }
  await page.locator('#btn-checkout').click();
  await page.locator('#checkout-modal').waitFor({ state: 'visible' });
}

async function confirmOrder(page, buyer, { phone = '03001234567' } = {}) {
  const emailSlug = String(buyer || 'buyer').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  for (const [field, value] of Object.entries({
    'customer-name': buyer,
    'customer-phone': phone,
    'customer-email': `${emailSlug}@example.com`,
    'customer-password': 'SamplePassword123',
    'shipping-address-1': 'SAMPLE Street',
    'shipping-city': 'Lahore',
    'shipping-province': 'Punjab',
  })) {
    await page.locator(`#input-${field}`).fill(value);
  }
  await page.locator('[name="payment_method"][value="cod"]').check();
  await page.locator('#btn-place-order').click();
  await page.getByRole('button', { name: /Confirm order/ }).click();
}

async function main() {
  const capabilities = await fetch(`${origin}/api/v1/storefront/capabilities`).then(response => response.json());
  assert.equal(capabilities.test_mode, true, 'The independent checkout lab is required');
  assert.equal(capabilities.checkout_enabled, true);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const first = await context.newPage();
    await first.goto(`${origin}/products/sample-hardening-tee`);
    await first.locator('#btn-add-to-cart').click();
    await openCheckout(first);

    let committed;
    let submissions = 0;
    let requestPaused;
    let releaseRequest;
    const paused = new Promise(resolve => { requestPaused = resolve; });
    const resume = new Promise(resolve => { releaseRequest = resolve; });
    await context.route(`${origin}/api/v1/orders`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      submissions += 1;
      if (startOver) {
        if (submissions === 1) {
          requestPaused();
          await resume;
        }
        return route.continue();
      }
      const response = await route.fetch();
      if (response.ok()) committed = await response.json();
      await route.abort('failed');
    });
    const place = confirmOrder(first, 'SAMPLE Hardening Browser');
    if (startOver) {
      await Promise.all([
        place,
        first.waitForRequest(request => request.url() === `${origin}/api/v1/orders` && request.method() === 'POST'),
      ]);
      await paused;
      try {
        const fresh = await context.newPage();
        await fresh.goto(`${origin}/products/sample-hardening-tee`);
        const [recovered] = await Promise.all([
          fresh.waitForResponse(response => response.url() === `${origin}/api/v1/orders/recover`),
          openCheckout(fresh),
        ]);
        assert.equal(recovered.status(), 404);
        const [closed] = await Promise.all([
          fresh.waitForResponse(response => response.url() === `${origin}/api/v1/orders/abandon`),
          fresh.getByRole('button', { name: 'Start Over With New Details' }).click(),
        ]);
        assert.equal(closed.status(), 204);
        const blocked = first.waitForResponse(response => response.url() === `${origin}/api/v1/orders`);
        releaseRequest();
        const rejected = await blocked;
        assert.equal(rejected.status(), 409);
        assert.equal((await rejected.json()).detail.code, 'checkout_attempt_closed');
        await confirmOrder(fresh, 'SAMPLE Browser Updated Details');
        await fresh.locator('#checkout-access-code').waitFor({ state: 'visible' });
        assert.equal(submissions, 2);
        process.stdout.write('PASS: starting over in a fresh tab closed the delayed request and placed edited details once\n');
      } finally {
        releaseRequest();
      }
      return;
    }
    await place;
    await first.locator('#checkout-error-banner').waitFor({ state: 'visible' });
    assert(committed?.id, 'The API must commit before the browser loses the response');
    await first.close();

    const fresh = await context.newPage();
    await fresh.goto(`${origin}/products/sample-hardening-tee`);
    assert.equal(await fresh.evaluate(() => sessionStorage.getItem('alphazee_pending_checkout')), null);
    const [recovered] = await Promise.all([
      fresh.waitForResponse(response => response.url() === `${origin}/api/v1/orders/recover`),
      openCheckout(fresh),
    ]);
    assert.equal(recovered.status(), 200);
    const restored = await recovered.json();
    assert.equal(restored.id, committed.id);
    assert.equal(restored.access_code === committed.access_code, true, 'Checkout must reuse the original credential');
    await fresh.locator('#checkout-access-code').waitFor({ state: 'visible' });
    assert.equal(submissions, 1);
    const tracking = await context.request.get(`${origin}/api/v1/orders/${restored.order_number}`);
    assert.equal(tracking.status(), 200, 'Recovered browser session must allow order tracking');
    process.stdout.write('PASS: lost committed response recovered in a fresh Chromium tab with one order submission\n');
  } finally {
    await browser.close();
  }
}

module.exports = { openCheckout, confirmOrder };

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
