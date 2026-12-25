const assert = require('node:assert/strict');
const { createHash, X509Certificate } = require('node:crypto');
const { readFileSync } = require('node:fs');
const tls = require('node:tls');
const { chromium } = require('playwright');
const { openCheckout, confirmOrder } = require('./checkout_recovery_smoke.cjs');

const host = 'checkout.alphazee.test';
const port = Number(process.env.CHECKOUT_HTTPS_TEST_PORT);
const origin = `https://${host}:${port}`;
const orders = '/api/v1/orders';

async function fixtureCertificatePin() {
  const ca = readFileSync(process.env.CHECKOUT_HTTPS_TEST_CA);
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, servername: host, ca }, () => {
      try {
        const certificate = new X509Certificate(socket.getPeerCertificate().raw);
        resolve(createHash('sha256').update(certificate.publicKey.export({
          type: 'spki', format: 'der',
        })).digest('base64'));
      } catch (error) {
        reject(error);
      } finally {
        socket.end();
      }
    });
    socket.once('error', reject);
    socket.setTimeout(8000, () => socket.destroy(new Error('Local TLS connection timed out')));
  });
}

function request(page, path, options = {}) {
  return page.evaluate(async ({ path, method, headers, body }) => {
    const response = await fetch(path, {
      method, headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  }, { path, ...options });
}

async function assertProtectedCookie(context, kind) {
  const name = `__Host-alphazee_${kind}`;
  const cookies = await context.cookies(origin);
  const cookie = cookies.find(item => item.name === name);
  assert(cookie, `Missing production ${kind} cookie`);
  assert(cookie.secure && cookie.httpOnly && cookie.sameSite === 'Strict' && cookie.path === '/' && cookie.domain === host,
    `Unexpected production ${kind} cookie attributes`);
}

async function buyFrom(page, slug) {
  await page.goto(`${origin}/products/${slug}`);
  await page.locator('#btn-add-to-cart').click();
  await openCheckout(page);
}

async function loseCommittedResponse(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const first = await context.newPage();
  await buyFrom(first, 'sample-hardening-tee');

  const cdp = await context.newCDPSession(first);
  let committed;
  let key;
  let submissions = 0;
  let interceptionError;
  cdp.on('Fetch.requestPaused', async event => {
    try {
      submissions += 1;
      assert.equal(event.responseStatusCode, 201, 'The real API must commit before dropping the response');
      key = Object.entries(event.request.headers).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1];
      const result = await cdp.send('Fetch.getResponseBody', { requestId: event.requestId });
      committed = JSON.parse(result.base64Encoded ? Buffer.from(result.body, 'base64').toString() : result.body);
    } catch (error) {
      interceptionError = error;
    } finally {
      await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'ConnectionClosed' }).catch(error => {
        interceptionError ||= error;
      });
    }
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}${orders}`, requestStage: 'Response' }] });
  await confirmOrder(first, 'SAMPLE HTTPS Recovery');
  await first.locator('#checkout-error-banner').waitFor({ state: 'visible' });
  if (interceptionError) throw interceptionError;
  assert(committed?.id && key);
  await assertProtectedCookie(context, 'checkout');
  await first.close();
  // A response-stage abort can occur after network headers were processed.
  // Recovery must work even if the new order cookie was never retained.
  await context.clearCookies({ name: '__Host-alphazee_order' });

  const fresh = await context.newPage();
  await fresh.goto(`${origin}/products/sample-hardening-tee`);
  assert.equal(await fresh.evaluate(() => sessionStorage.getItem('alphazee_pending_checkout')), null);
  assert(await fresh.evaluate(() => {
    const stored = Object.values(localStorage).join(' ');
    return !stored.includes('03001234567') && !stored.includes('SAMPLE Street');
  }), 'Checkout contact details must stay out of local storage');
  const [recovery] = await Promise.all([
    fresh.waitForResponse(response => response.url() === `${origin}${orders}/recover`),
    openCheckout(fresh),
  ]);
  assert.equal(recovery.status(), 200);
  assert.match((await recovery.securityDetails()).protocol, /^TLS /);
  const restored = await recovery.json();
  assert.equal(restored.id, committed.id);
  assert(restored.access_code === committed.access_code, 'Recovery must reuse the original credential');
  await fresh.locator('#checkout-access-code').waitFor({ state: 'visible' });
  await assertProtectedCookie(context, 'order');
  assert.equal(submissions, 1);
  const trackingPath = `${orders}/${restored.order_number}`;
  assert.equal((await request(fresh, trackingPath)).status, 410);

  const unrelated = await browser.newPage();
  await unrelated.goto(origin);
  assert.equal((await request(unrelated, `${orders}/checkout-session`)).status, 200);
  const recover = { method: 'POST', headers: { 'Idempotency-Key': key } };
  assert.equal((await request(unrelated, `${orders}/recover`, recover)).status, 404);
  assert.equal((await request(unrelated, trackingPath)).status, 410);
  await unrelated.close();

  const owner = await browser.newPage();
  await owner.goto(origin);
  const login = await request(owner, '/api/v1/auth/login', {
    method: 'POST', body: { username: 'sample-owner', password: process.env.CHECKOUT_FIXTURE_OWNER_PASSWORD },
  });
  assert.equal(login.status, 200);
  await assertProtectedCookie(owner.context(), 'owner');
  const revoked = await request(owner, `/api/v1/admin/orders/${restored.id}/access-revoke`, {
    method: 'POST', headers: { 'X-CSRF-Token': login.data.csrf_token },
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.revoked_grants, 1);
  assert.equal((await request(fresh, trackingPath)).status, 410);
  assert.equal((await request(fresh, `${orders}/recover`, recover)).status, 403);
  await owner.close();
  await context.close();
  console.log('PASS: HTTPS checkout recovered one committed order after a lost response and owner revocation blocked both recovery and tracking');
}

async function startOverWithDelayedRequest(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const first = await context.newPage();
  const slug = 'sample-hardening-start';
  await buyFrom(first, slug);
  let submissions = 0;
  let intercepted;
  let release;
  const paused = new Promise(resolve => { intercepted = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  await context.route(`${origin}${orders}`, async route => {
    if (route.request().method() === 'POST' && ++submissions === 1) {
      intercepted();
      await resume;
    }
    await route.continue();
  });
  try {
    await confirmOrder(first, 'SAMPLE HTTPS Delayed', { phone: '03011234567' });
    await paused;
    const fresh = await context.newPage();
    await fresh.goto(`${origin}/products/${slug}`);
    const [recovered] = await Promise.all([
      fresh.waitForResponse(response => response.url() === `${origin}${orders}/recover`),
      openCheckout(fresh),
    ]);
    assert.equal(recovered.status(), 404);
    const [closed] = await Promise.all([
      fresh.waitForResponse(response => response.url() === `${origin}${orders}/abandon`),
      fresh.getByRole('button', { name: 'Start Over With New Details' }).click(),
    ]);
    assert.equal(closed.status(), 204);
    const blocked = first.waitForResponse(response => response.url() === `${origin}${orders}`);
    release();
    const rejected = await blocked;
    assert.equal(rejected.status(), 409);
    assert.equal((await rejected.json()).detail.code, 'checkout_attempt_closed');
    await confirmOrder(fresh, 'SAMPLE HTTPS Edited', { phone: '03011234567' });
    await fresh.locator('#cust-auth-form').waitFor({ state: 'visible' });
    await fresh.locator('.cust-auth-order-banner').waitFor({ state: 'visible' });
    assert.equal(submissions, 2);
  } finally {
    release();
    await context.close();
  }
  console.log('PASS: HTTPS start-over closed the delayed attempt and accepted the edited checkout once');
}

async function main() {
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  assert(process.env.CHECKOUT_FIXTURE_OWNER_PASSWORD);
  const pin = await fixtureCertificatePin();
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: [
      `--host-resolver-rules=MAP ${host} 127.0.0.1, MAP * ~NOTFOUND`,
      '--no-proxy-server',
      `--ignore-certificate-errors-spki-list=${pin}`,
    ],
  });
  try {
    const page = await browser.newPage();
    await page.goto(origin);
    const capabilities = await request(page, '/api/v1/storefront/capabilities');
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.data.test_mode, false);
    assert.equal(capabilities.data.checkout_enabled, true);
    await page.close();
    await loseCommittedResponse(browser);
    await startOverWithDelayedRequest(browser);
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
