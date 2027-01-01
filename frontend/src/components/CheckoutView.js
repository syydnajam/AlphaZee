import { createOverlay } from '../utils/overlay.js';
import { createBrandLogo } from './BrandLogo.js';
import { cart } from '../utils/cart.js';
import { capabilities, CHECKOUT_UNAVAILABLE } from '../utils/capabilities.js';
import { storeConfig } from '../data/store-config.js';
import { formatPkr } from '../utils/money.js';
import { getCachedStoreSettings, loadPublicStoreSettings } from '../utils/storeLogistics.js';
import { escapeHtml, createSafeImageElement } from '../utils/dom.js';
import { formatHoldCountdown } from '../utils/stockStatus.js';
import { abandonPendingOrder, fetchCheckoutQuote, submitOrder, uploadReceiptFile, validateCoupon, recoverPendingOrder, getPendingCheckoutAttempt, subscribeStockStream, ApiError } from '../utils/api.js';
import { getStoredUtmParams } from '../utils/utm.js';
import { trackFunnelEvent } from '../utils/funnelTracker.js';
import {
  getCustomerAuthState,
  loginCustomerAccount,
  setPostCheckoutHandoff,
  subscribeCustomerAuth,
} from '../utils/customerAuth.js';

export function createCheckoutView(onClose, { onNavigate } = {}) {
  const modal = document.createElement('div');
  modal.className = 'modal-container';
  modal.id = 'checkout-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'AlphaZee Store Checkout');

  modal.innerHTML = `
    <div class="drawer-backdrop" style="z-index: 1;"></div>
    <div class="modal-content checkout-modal-content" style="z-index: 2;">
      <!-- Checkout Header -->
      <div class="checkout-header">
        <div id="checkout-logo-slot"></div>
        <div style="display: flex; align-items: center; gap: 12px;">
          <span class="badge badge-accent" id="checkout-badge" style="font-weight: 600;">
            Secure Checkout
          </span>
          <button class="btn-icon" id="checkout-close-btn" aria-label="Return to store">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      <!-- Checkout Body Container -->
      <div id="checkout-body-content" class="checkout-body">
        <!-- Error Banner Container -->
        <div id="checkout-error-banner" role="alert" aria-live="assertive" class="checkout-error-banner" style="display: none;"></div>
        <div id="checkout-pending-actions" hidden>
          <button type="button" class="btn btn-secondary" id="checkout-retry-previous" hidden>Retry Previous Order</button>
          <button type="button" class="btn btn-secondary" id="checkout-start-over" hidden>Start Over With New Details</button>
        </div>

        <form id="checkout-form" class="checkout-layout-grid" novalidate>
          <!-- Left Column: Shipping & Payment (approx 58%) -->
          <div class="checkout-col-main">
            <section class="checkout-section">
              <h2 class="checkout-section-title">Shipping & Contact Information</h2>
              <p id="checkout-capability-message" role="status" class="checkout-capability-notice"></p>
              
              <div class="checkout-form-fields">
                <div class="form-row-2">
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-customer-name" class="form-label">Full Name <span class="required-star">*</span></label>
                    <input type="text" id="input-customer-name" name="name" autocomplete="name" required placeholder="Zainab Ahmed" class="form-input" />
                    <span id="error-customer-name" class="form-error" style="display: none;"></span>
                  </div>
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-customer-phone" class="form-label">Pakistan Mobile Number <span class="required-star">*</span></label>
                    <input type="tel" id="input-customer-phone" name="tel" autocomplete="tel" required placeholder="0300-1234567" class="form-input" />
                    <span id="error-customer-phone" class="form-error" style="display: none;"></span>
                  </div>
                </div>

                <div id="checkout-signed-in-bar" class="checkout-signed-in-bar" hidden></div>
                <div id="checkout-saved-addresses" class="checkout-saved-addresses" hidden></div>

                <div class="form-group" style="margin-bottom: 0;">
                  <label for="input-customer-email" class="form-label">Email Address <span class="required-star" id="checkout-email-star">*</span></label>
                  <input type="email" id="input-customer-email" name="email" autocomplete="email" required placeholder="zainab@example.com" class="form-input" />
                  <span id="error-customer-email" class="form-error" style="display: none;"></span>
                </div>

                <div id="checkout-account-section">
                  <div id="checkout-password-group" class="form-group" style="margin-bottom: 0;">
                    <div class="cust-auth-label-row">
                      <label for="input-customer-password" class="form-label">Create Account Password <span class="required-star">*</span></label>
                      <button type="button" id="checkout-signin-toggle" class="cust-auth-link-btn">Already have an account? Sign in</button>
                    </div>
                    <div class="cust-password-wrap">
                      <input type="password" id="input-customer-password" name="account_password" minlength="8" autocomplete="new-password" required placeholder="At least 8 characters to track your order" class="form-input" />
                      <button type="button" class="cust-password-toggle" id="checkout-toggle-pwd" aria-label="Show password" title="Show password">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                      </button>
                    </div>
                    <span class="form-hint" style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 4px;">Creates your private AlphaZee profile so you can check parcel updates anytime.</span>
                    <span id="error-customer-password" class="form-error" style="display: none;"></span>
                  </div>

                  <div id="checkout-inline-signin" class="checkout-inline-signin" hidden>
                    <div class="checkout-inline-signin-head">
                      <strong>Sign in to your existing account</strong>
                      <button type="button" id="checkout-signin-cancel" class="cust-auth-link-btn">Create new instead</button>
                    </div>
                    <div class="form-row-2" style="margin-top: 8px;">
                      <input type="email" id="checkout-signin-email" autocomplete="email" placeholder="Email address" class="form-input" />
                      <input type="password" id="checkout-signin-password" autocomplete="current-password" placeholder="Password" class="form-input" />
                    </div>
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px;">
                      <span id="checkout-signin-error" class="form-error" style="display: none; margin: 0;"></span>
                      <button type="button" id="checkout-signin-btn" class="btn btn-secondary btn-sm">Sign In &amp; Autofill</button>
                    </div>
                  </div>
                </div>

                <div class="form-group" style="margin-bottom: 0;">
                  <label for="input-shipping-address-1" class="form-label">Delivery Address <span class="required-star">*</span></label>
                  <input type="text" id="input-shipping-address-1" name="street-address" autocomplete="street-address" required placeholder="House / Apartment #, Street address" class="form-input" />
                  <span id="error-shipping-address-1" class="form-error" style="display: none;"></span>
                </div>

                <div class="form-row-3">
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-shipping-city" class="form-label">City <span class="required-star">*</span></label>
                    <input type="text" id="input-shipping-city" name="address-level2" autocomplete="address-level2" list="shipping-city-options" required placeholder="Karachi" class="form-input" />
                    <datalist id="shipping-city-options">
                      <option value="Karachi"></option>
                      <option value="Lahore"></option>
                      <option value="Islamabad"></option>
                      <option value="Rawalpindi"></option>
                      <option value="Faisalabad"></option>
                      <option value="Multan"></option>
                      <option value="Gujranwala"></option>
                      <option value="Sialkot"></option>
                      <option value="Hyderabad"></option>
                      <option value="Sukkur"></option>
                      <option value="Peshawar"></option>
                      <option value="Abbottabad"></option>
                      <option value="Quetta"></option>
                      <option value="Bahawalpur"></option>
                      <option value="Sargodha"></option>
                      <option value="Muzaffarabad"></option>
                    </datalist>
                    <div id="checkout-city-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">
                      <button type="button" class="checkout-city-chip" data-city="Karachi" style="font-size:0.7rem;padding:2px 8px;border-radius:999px;border:1px solid var(--color-border,#d1d5db);background:transparent;cursor:pointer;">Karachi</button>
                      <button type="button" class="checkout-city-chip" data-city="Lahore" style="font-size:0.7rem;padding:2px 8px;border-radius:999px;border:1px solid var(--color-border,#d1d5db);background:transparent;cursor:pointer;">Lahore</button>
                      <button type="button" class="checkout-city-chip" data-city="Islamabad" style="font-size:0.7rem;padding:2px 8px;border-radius:999px;border:1px solid var(--color-border,#d1d5db);background:transparent;cursor:pointer;">Islamabad</button>
                      <button type="button" class="checkout-city-chip" data-city="Rawalpindi" style="font-size:0.7rem;padding:2px 8px;border-radius:999px;border:1px solid var(--color-border,#d1d5db);background:transparent;cursor:pointer;">Rawalpindi</button>
                    </div>
                    <span id="error-shipping-city" class="form-error" style="display: none;"></span>
                  </div>
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-shipping-province" class="form-label">Province <span class="required-star">*</span></label>
                    <input type="text" id="input-shipping-province" name="address-level1" autocomplete="address-level1" required placeholder="Sindh" class="form-input" />
                    <span id="error-shipping-province" class="form-error" style="display: none;"></span>
                  </div>
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-shipping-postal" class="form-label">Postal Code <span class="form-label-optional">(Optional)</span></label>
                    <input type="text" id="input-shipping-postal" name="postal-code" autocomplete="postal-code" placeholder="75600" class="form-input" />
                  </div>
                </div>

                <div class="form-group" style="margin-bottom: 0;">
                  <label for="input-customer-notes" class="form-label">Special Delivery Instructions <span class="form-label-optional">(Optional)</span></label>
                  <textarea id="input-customer-notes" name="notes" rows="2" placeholder="e.g. Please deliver between 2 PM and 6 PM" class="form-textarea"></textarea>
                </div>
              </div>
            </section>

            <!-- Payment Method Selection -->
            <section class="checkout-section">
              <h2 class="checkout-section-title">Select Payment Method</h2>
              <div class="payment-methods-grid">
                <label id="label-method-cod" class="payment-method-card is-selected">
                  <input type="radio" name="payment_method" value="cod" checked class="payment-method-radio" />
                  <div class="payment-method-content">
                    <div class="payment-method-name">Cash on Delivery (COD)</div>
                    <div class="payment-method-desc">Pay with cash upon courier delivery. Please have exact cash ready.</div>
                  </div>
                </label>
                <label id="label-method-bank" class="payment-method-card">
                  <input type="radio" name="payment_method" value="bank_transfer" class="payment-method-radio" />
                  <div class="payment-method-content">
                    <div class="payment-method-name">Online Bank Transfer</div>
                    <div class="payment-method-desc">Official Meezan Bank account details sent after supplier confirmation. 4-hour window applies.</div>
                  </div>
                </label>
                <label id="label-method-easypaisa" class="payment-method-card" style="display: none;" hidden>
                  <input type="radio" name="payment_method" value="easypaisa" class="payment-method-radio" />
                  <div class="payment-method-content">
                    <div class="payment-method-name">EasyPaisa (Manual Verification)</div>
                    <div class="payment-method-desc">Send exact order total via EasyPaisa app and upload your screenshot &amp; TID. Verified within <span id="ep-desc-eta">2–3 hours</span>.</div>
                  </div>
                </label>
              </div>

              <!-- EasyPaisa Payment Details & Proof Upload Box -->
              <div id="easypaisa-payment-box" class="easypaisa-checkout-box" hidden>
                <div class="easypaisa-payto-card">
                  <div class="easypaisa-payto-head">
                    <span class="easypaisa-badge">EasyPaisa Account</span>
                    <span class="easypaisa-eta-pill" id="ep-eta-pill">Verified in 2–3 hours</span>
                  </div>
                  <div class="easypaisa-payto-grid">
                    <div>
                      <span class="easypaisa-field-lbl">Account Title</span>
                      <strong id="ep-account-title">—</strong>
                    </div>
                    <div>
                      <span class="easypaisa-field-lbl">EasyPaisa Number</span>
                      <div class="easypaisa-copy-row">
                        <strong id="ep-account-number" class="price-tabular">—</strong>
                        <button type="button" id="btn-copy-ep-number" class="btn btn-secondary btn-sm">Copy</button>
                      </div>
                    </div>
                    <div>
                      <span class="easypaisa-field-lbl">Exact Amount to Send</span>
                      <strong id="ep-exact-amount" class="price-tabular easypaisa-amount-highlight">PKR 0</strong>
                    </div>
                  </div>
                  <p id="ep-instructions-copy" class="easypaisa-instructions-copy">
                    Transfer the exact order total above in your EasyPaisa app first, then fill in your sender details, Transaction ID (TID), and upload the payment screenshot below. Screenshots are securely retained for 5 days for verification.
                  </p>
                </div>

                <div class="easypaisa-proof-fields">
                  <div class="checkout-form-grid">
                    <div class="form-group">
                      <label for="input-ep-sender-name" class="form-label">Sender Full Name <span class="form-required">*</span></label>
                      <input type="text" id="input-ep-sender-name" maxlength="120" placeholder="e.g. Ali Hassan" class="form-input" />
                      <div id="error-ep-sender-name" class="form-error" style="display: none;"></div>
                    </div>
                    <div class="form-group">
                      <label for="input-ep-sender-account" class="form-label">Sender EasyPaisa Account / Number <span class="form-required">*</span></label>
                      <input type="text" id="input-ep-sender-account" maxlength="120" placeholder="e.g. 0300-1234567 or Account Name" class="form-input" />
                      <div id="error-ep-sender-account" class="form-error" style="display: none;"></div>
                    </div>
                  </div>
                  <div class="form-group">
                    <label for="input-ep-tid" class="form-label">Transaction ID (TID) <span class="form-required">*</span></label>
                    <input type="text" id="input-ep-tid" maxlength="100" placeholder="e.g. 12345678901" class="form-input" />
                    <div id="error-ep-tid" class="form-error" style="display: none;"></div>
                  </div>
                  <div class="form-group">
                    <label for="input-ep-screenshot" class="form-label">Payment Screenshot <span class="form-required">*</span> <span class="form-label-optional">(PNG, JPEG, or WebP, max 8 MiB)</span></label>
                    <input type="file" id="input-ep-screenshot" accept="image/png,image/jpeg,image/webp" class="form-input" />
                    <div id="error-ep-screenshot" class="form-error" style="display: none;"></div>
                    <div id="ep-screenshot-preview-wrap" class="easypaisa-preview-wrap" hidden>
                      <img id="ep-screenshot-preview" alt="EasyPaisa payment screenshot preview" class="easypaisa-preview-img" />
                      <button type="button" id="btn-clear-ep-screenshot" class="btn btn-secondary btn-sm">Remove</button>
                    </div>
                  </div>
                  <div class="form-group" style="margin-bottom: 0;">
                    <label for="input-ep-note" class="form-label">Note for Verification <span class="form-label-optional">(Optional)</span></label>
                    <input type="text" id="input-ep-note" maxlength="300" placeholder="e.g. Paid from family account" class="form-input" />
                  </div>
                </div>
                <div id="ep-retry-upload-box" class="easypaisa-retry-box" hidden></div>
              </div>
            </section>
          </div>

          <!-- Right Column: Order Summary & Place Order (approx 42%) -->
          <div class="checkout-col-summary">
            <div class="checkout-summary-card">
              <h2 class="checkout-summary-title">Order Summary</h2>
              <div id="checkout-items-list" class="checkout-items-list"></div>
              <p id="checkout-catalog-status" role="status" aria-live="polite" style="font-size: 0.75rem; color: var(--color-text-muted); margin: 0;"></p>

              <!-- Promo Code Box -->
              <div class="checkout-promo-box">
                <label for="input-promo-code" class="checkout-promo-label">
                  Have a Promo / Voucher Code?
                </label>
                <div class="checkout-promo-input-row">
                  <input type="text" id="input-promo-code" placeholder="e.g. LAUNCH10" class="form-input checkout-promo-input" />
                  <button type="button" id="btn-apply-coupon" class="btn btn-secondary checkout-promo-btn">
                    Apply
                  </button>
                </div>
                <div id="coupon-feedback-msg" class="checkout-promo-feedback" style="display: none; font-size: 0.75rem; margin-top: 6px; font-weight: 600;"></div>
              </div>

              <!-- Price Breakdown -->
              <div class="checkout-totals-block">
                <div class="checkout-total-row">
                  <span>Subtotal</span>
                  <span id="checkout-subtotal" class="price-tabular font-medium">PKR 0</span>
                </div>
                <div id="checkout-discount-row" class="checkout-total-row checkout-discount-row" style="display: none;">
                  <span id="checkout-discount-label">Promotional Discount</span>
                  <span id="checkout-discount-amount" class="price-tabular font-medium">- PKR 0</span>
                </div>
                <div class="checkout-total-row">
                  <span>Estimated Delivery</span>
                  <span id="checkout-shipping-label" class="checkout-free-shipping">Calculated before confirmation</span>
                </div>
                <div class="checkout-total-row checkout-grand-total">
                  <span>Total Payable</span>
                  <span id="checkout-total" class="price-tabular">PKR 0</span>
                </div>
              </div>

              <div id="checkout-quote-banner" role="status" aria-live="polite" style="display: none; padding: 10px 12px; margin-bottom: 12px; border-radius: 6px; background: rgba(15, 23, 42, 0.06); border: 1px solid rgba(15, 23, 42, 0.14); color: var(--color-text, #111827); font-size: 0.85rem; line-height: 1.4;"></div>

              <button 
                type="submit" 
                class="btn btn-primary btn-place-order" 
                id="btn-place-order">
                Place Order
              </button>
              <div id="checkout-submit-error" role="alert" class="form-error" style="display: none; margin-top: 8px; text-align: center;"></div>

              <div class="checkout-security-notes">
                <span>🔒 Direct Owner Verified Fulfillment</span>
                <span>7-day easy size exchange &amp; return policy.</span>
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  `;

  // Mount Wordmark in Checkout Header
  const logoSlot = modal.querySelector('#checkout-logo-slot');
  if (logoSlot) {
    const wordmarkLogo = createBrandLogo({
      variant: 'wordmark',
      surface: 'light',
      width: 120,
      href: '/',
      ariaLabel: 'AlphaZee home',
    });
    wordmarkLogo.addEventListener('click', () => {
      close();
    });
    logoSlot.appendChild(wordmarkLogo);
  }

  // Active coupon state
  let appliedCoupon = null;
  let appliedCouponCartSignature = null;
  const cartSignature = state => JSON.stringify(state.items.map(item =>
    [item.id || item.variant_id, item.quantity, item.price_minor]));

  // Handle radio styling toggle
  const form = modal.querySelector('#checkout-form');
  const radCod = modal.querySelector('input[value="cod"]');
  const radBank = modal.querySelector('input[value="bank_transfer"]');
  const radEasypaisa = modal.querySelector('input[value="easypaisa"]');
  const labelCod = modal.querySelector('#label-method-cod');
  const labelBank = modal.querySelector('#label-method-bank');
  const labelEasypaisa = modal.querySelector('#label-method-easypaisa');
  const epPaymentBox = modal.querySelector('#easypaisa-payment-box');
  const epSenderNameInput = modal.querySelector('#input-ep-sender-name');
  const epSenderAccountInput = modal.querySelector('#input-ep-sender-account');
  const epTidInput = modal.querySelector('#input-ep-tid');
  const epScreenshotInput = modal.querySelector('#input-ep-screenshot');
  const epNoteInput = modal.querySelector('#input-ep-note');
  const epPreviewWrap = modal.querySelector('#ep-screenshot-preview-wrap');
  const epPreviewImg = modal.querySelector('#ep-screenshot-preview');
  const epRetryBox = modal.querySelector('#ep-retry-upload-box');
  let epPreviewObjectUrl = null;
  let pendingUploadOrder = null;

  function updateRadioStyle() {
    labelCod?.classList.toggle('is-selected', Boolean(radCod?.checked));
    labelBank?.classList.toggle('is-selected', Boolean(radBank?.checked));
    labelEasypaisa?.classList.toggle('is-selected', Boolean(radEasypaisa?.checked));
    if (epPaymentBox) {
      epPaymentBox.hidden = !(radEasypaisa?.checked && !radEasypaisa?.disabled);
    }
  }

  radCod.addEventListener('change', updateRadioStyle);
  radBank.addEventListener('change', updateRadioStyle);
  radEasypaisa?.addEventListener('change', updateRadioStyle);

  modal.querySelector('#btn-copy-ep-number')?.addEventListener('click', async () => {
    const num = modal.querySelector('#ep-account-number')?.textContent?.trim();
    if (!num || num === '—') return;
    try {
      await navigator.clipboard.writeText(num);
      const btn = modal.querySelector('#btn-copy-ep-number');
      if (btn) {
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
      }
    } catch {}
  });

  epScreenshotInput?.addEventListener('change', () => {
    clearFieldError(epScreenshotInput, '#error-ep-screenshot');
    if (epPreviewObjectUrl) {
      URL.revokeObjectURL(epPreviewObjectUrl);
      epPreviewObjectUrl = null;
    }
    const file = epScreenshotInput.files?.[0];
    if (!file) {
      if (epPreviewWrap) epPreviewWrap.hidden = true;
      return;
    }
    epPreviewObjectUrl = URL.createObjectURL(file);
    if (epPreviewImg) epPreviewImg.src = epPreviewObjectUrl;
    if (epPreviewWrap) epPreviewWrap.hidden = false;
  });

  modal.querySelector('#btn-clear-ep-screenshot')?.addEventListener('click', () => {
    if (epScreenshotInput) epScreenshotInput.value = '';
    if (epPreviewObjectUrl) {
      URL.revokeObjectURL(epPreviewObjectUrl);
      epPreviewObjectUrl = null;
    }
    if (epPreviewWrap) epPreviewWrap.hidden = true;
  });

  // Field validation helpers
  function clearFieldError(input, errorId) {
    input.removeAttribute('aria-invalid');
    input.style.borderColor = '';
    const errEl = modal.querySelector(errorId);
    if (errEl) {
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
  }

  ['#input-customer-name', '#input-customer-phone', '#input-customer-email', '#input-customer-password', '#input-shipping-address-1', '#input-shipping-city', '#input-shipping-province', '#input-ep-sender-name', '#input-ep-sender-account', '#input-ep-tid'].forEach(selector => {
    const el = modal.querySelector(selector);
    el?.addEventListener('input', () => {
      const errSelector = selector.replace('#input-', '#error-');
      clearFieldError(el, errSelector);
    });
  });

  const pwdToggleBtn = modal.querySelector('#checkout-toggle-pwd');
  const pwdInputEl = modal.querySelector('#input-customer-password');
  pwdToggleBtn?.addEventListener('click', () => {
    if (!pwdInputEl) return;
    const isPwd = pwdInputEl.type === 'password';
    pwdInputEl.type = isPwd ? 'text' : 'password';
    pwdToggleBtn.setAttribute('aria-label', isPwd ? 'Hide password' : 'Show password');
  });

  const signinToggleBtn = modal.querySelector('#checkout-signin-toggle');
  const signinCancelBtn = modal.querySelector('#checkout-signin-cancel');
  const inlineSigninBox = modal.querySelector('#checkout-inline-signin');
  const pwdGroupBox = modal.querySelector('#checkout-password-group');
  const inlineSigninBtn = modal.querySelector('#checkout-signin-btn');
  const inlineSigninErr = modal.querySelector('#checkout-signin-error');

  function toggleInlineSignin(show) {
    if (!inlineSigninBox || !pwdGroupBox) return;
    inlineSigninBox.hidden = !show;
    pwdGroupBox.hidden = show;
    if (show) {
      const emailVal = modal.querySelector('#input-customer-email')?.value?.trim() || '';
      const signinEmailEl = modal.querySelector('#checkout-signin-email');
      if (signinEmailEl && emailVal) signinEmailEl.value = emailVal;
    }
    if (inlineSigninErr) inlineSigninErr.style.display = 'none';
  }

  signinToggleBtn?.addEventListener('click', () => toggleInlineSignin(true));
  signinCancelBtn?.addEventListener('click', () => toggleInlineSignin(false));

  inlineSigninBtn?.addEventListener('click', async () => {
    const sEmail = (modal.querySelector('#checkout-signin-email')?.value || '').trim();
    const sPwd = modal.querySelector('#checkout-signin-password')?.value || '';
    if (!sEmail || !sPwd) {
      if (inlineSigninErr) {
        inlineSigninErr.textContent = 'Enter both email and password.';
        inlineSigninErr.style.display = 'block';
      }
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sEmail)) {
      if (inlineSigninErr) {
        inlineSigninErr.textContent = 'Please enter a valid email address.';
        inlineSigninErr.style.display = 'block';
      }
      return;
    }
    inlineSigninBtn.disabled = true;
    inlineSigninBtn.textContent = 'Signing in…';
    if (inlineSigninErr) inlineSigninErr.style.display = 'none';
    try {
      await loginCustomerAccount(sEmail, sPwd);
      applyCustomerAuthToForm({ autofillFields: true });
      confirmedQuote = null;
    } catch (err) {
      if (inlineSigninErr) {
        inlineSigninErr.textContent = err.message || 'Invalid email or password.';
        inlineSigninErr.style.display = 'block';
      }
    } finally {
      inlineSigninBtn.disabled = false;
      inlineSigninBtn.textContent = 'Sign In & Autofill';
    }
  });

  function applyAddressToForm(addr) {
    if (!addr) return;
    const setVal = (sel, val, errSel) => {
      const el = modal.querySelector(sel);
      if (el && val) {
        el.value = val;
        if (errSel) clearFieldError(el, errSel);
      }
    };
    setVal('#input-customer-name', addr.recipient_name, '#error-customer-name');
    setVal('#input-customer-phone', addr.phone, '#error-customer-phone');
    setVal('#input-shipping-address-1', addr.address_line1, '#error-shipping-address-1');
    setVal('#input-shipping-city', addr.city, '#error-shipping-city');
    setVal('#input-shipping-province', addr.province, '#error-shipping-province');
    setVal('#input-shipping-postal', addr.postal_code || '', null);
    confirmedQuote = null;
    updateLiveShippingPreview();
  }

  function applyCustomerAuthToForm({ autofillFields = false } = {}) {
    const auth = getCustomerAuthState();
    const signedIn = Boolean(auth.authenticated && auth.customer);
    const signedInBar = modal.querySelector('#checkout-signed-in-bar');
    const savedAddrsEl = modal.querySelector('#checkout-saved-addresses');
    const accountSection = modal.querySelector('#checkout-account-section');
    const emailInput = modal.querySelector('#input-customer-email');

    if (accountSection) accountSection.hidden = signedIn;
    if (pwdGroupBox && !signedIn) pwdGroupBox.hidden = !inlineSigninBox?.hidden ? true : false;
    if (signedIn && inlineSigninBox) inlineSigninBox.hidden = true;
    if (emailInput) {
      emailInput.readOnly = signedIn;
    }

    if (signedInBar) {
      if (signedIn) {
        signedInBar.hidden = false;
        signedInBar.innerHTML = `
          <span>Signed in as <strong>${escapeHtml(auth.customer.full_name || auth.customer.email)}</strong> (${escapeHtml(auth.customer.email)})</span>
          ${!auth.customer.cod_available ? '<span class="checkout-cod-note">COD disabled for this account — Bank Transfer required.</span>' : ''}
        `;
      } else {
        signedInBar.hidden = true;
        signedInBar.innerHTML = '';
      }
    }

    if (savedAddrsEl) {
      const addrs = auth.customer?.addresses || (auth.defaultAddress ? [auth.defaultAddress] : []);
      if (signedIn && addrs.length > 0) {
        savedAddrsEl.hidden = false;
        savedAddrsEl.innerHTML = `
          <span style="font-size: 0.75rem; color: var(--color-text-muted); margin-right: 4px;">Saved addresses:</span>
          ${addrs.map((a, idx) => `<button type="button" class="checkout-city-chip" data-addr-idx="${idx}">${escapeHtml(a.label || a.city)}</button>`).join('')}
        `;
        savedAddrsEl.querySelectorAll('[data-addr-idx]').forEach(btn => {
          btn.addEventListener('click', () => {
            const addr = addrs[Number(btn.dataset.addrIdx)];
            applyAddressToForm(addr);
          });
        });
      } else {
        savedAddrsEl.hidden = true;
        savedAddrsEl.innerHTML = '';
      }
    }

    if (signedIn && autofillFields) {
      const c = auth.customer;
      const fillIfEmpty = (sel, val) => {
        const el = modal.querySelector(sel);
        if (el && !el.value.trim() && val) el.value = val;
      };
      fillIfEmpty('#input-customer-name', c.full_name);
      fillIfEmpty('#input-customer-phone', c.phone);
      if (emailInput && c.email) emailInput.value = c.email;
      if (auth.defaultAddress) applyAddressToForm(auth.defaultAddress);
      if (c.preferred_payment_method === 'bank_transfer' && !radBank.disabled) {
        radBank.checked = true;
        updateRadioStyle();
      } else if (c.preferred_payment_method === 'easypaisa' && radEasypaisa && !radEasypaisa.disabled) {
        radEasypaisa.checked = true;
        updateRadioStyle();
      }
    }

    // Enforce COD restriction if signed in with cod_available=false
    if (signedIn && auth.customer.cod_available === false) {
      radCod.disabled = true;
      labelCod.classList.add('is-disabled');
      if (!radBank.disabled) {
        radBank.checked = true;
        updateRadioStyle();
      }
    } else {
      radCod.disabled = false;
      labelCod.classList.remove('is-disabled');
    }
  }

  subscribeCustomerAuth(() => applyCustomerAuthToForm({ autofillFields: false }));

  const CITY_PROVINCE_MAP = {
    Karachi: 'Sindh',
    Hyderabad: 'Sindh',
    Sukkur: 'Sindh',
    Lahore: 'Punjab',
    Rawalpindi: 'Punjab',
    Faisalabad: 'Punjab',
    Multan: 'Punjab',
    Gujranwala: 'Punjab',
    Sialkot: 'Punjab',
    Bahawalpur: 'Punjab',
    Sargodha: 'Punjab',
    Islamabad: 'Islamabad Capital Territory',
    Peshawar: 'Khyber Pakhtunkhwa',
    Abbottabad: 'Khyber Pakhtunkhwa',
    Quetta: 'Balochistan',
    Muzaffarabad: 'Azad Kashmir',
  };

  function isKarachiName(cityValue) {
    const cleaned = String(cityValue || '').trim().toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ');
    if (!cleaned) return false;
    return ['karachi', 'khi', 'karachi city', 'karachi sindh', 'korangi', 'malir', 'keamari'].includes(cleaned)
      || cleaned.startsWith('karachi ')
      || cleaned.endsWith(' karachi');
  }

  function estimateShippingMinor(subtotalMinor, cityValue) {
    const cityTrimmed = String(cityValue || '').trim();
    if (!cityTrimmed) return null;
    const s = getCachedStoreSettings();
    const karachiFee = typeof s?.karachi_shipping_fee_minor === 'number' ? s.karachi_shipping_fee_minor : 20000;
    const otherFee = typeof s?.standard_shipping_fee_minor === 'number' ? s.standard_shipping_fee_minor : 30000;
    const threshold = s?.free_shipping_threshold_minor;
    if (typeof threshold === 'number' && subtotalMinor >= threshold) return 0;
    return isKarachiName(cityTrimmed) ? karachiFee : otherFee;
  }

  const cityInputEl = modal.querySelector('#input-shipping-city');
  const provinceInputEl = modal.querySelector('#input-shipping-province');

  function updateLiveShippingPreview() {
    const state = cart.getState();
    const rawSubtotalMinor = state.items.reduce((acc, it) => acc + (it.price_minor * it.quantity), 0);
    const estFee = estimateShippingMinor(rawSubtotalMinor, cityInputEl?.value);
    const shippingLabel = modal.querySelector('#checkout-shipping-label');
    const totalEl = modal.querySelector('#checkout-total');
    const totals = calculateTotals(rawSubtotalMinor);
    if (shippingLabel) {
      if (estFee === null) {
        shippingLabel.textContent = 'Enter city to calculate';
      } else {
        shippingLabel.textContent = estFee === 0 ? 'Complimentary' : formatPkr(estFee);
      }
    }
    if (totalEl) {
      const payableWithShip = Math.max(0, rawSubtotalMinor - totals.discountMinor + (estFee ?? 0));
      totalEl.textContent = formatPkr(payableWithShip);
    }
  }

  function applyCitySelection(cityVal) {
    const val = String(cityVal || '').trim();
    if (!val) return;
    if (cityInputEl) cityInputEl.value = val;
    clearFieldError(cityInputEl, '#error-shipping-city');
    const matchedProvince = CITY_PROVINCE_MAP[Object.keys(CITY_PROVINCE_MAP).find(k => k.toLowerCase() === val.toLowerCase())];
    if (matchedProvince && provinceInputEl && !provinceInputEl.value.trim()) {
      provinceInputEl.value = matchedProvince;
      clearFieldError(provinceInputEl, '#error-shipping-province');
    }
    confirmedQuote = null;
    updateLiveShippingPreview();
  }

  modal.querySelectorAll('.checkout-city-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const cityVal = chip.dataset.city;
      if (provinceInputEl && cityVal && CITY_PROVINCE_MAP[cityVal]) {
        provinceInputEl.value = CITY_PROVINCE_MAP[cityVal];
        clearFieldError(provinceInputEl, '#error-shipping-province');
      }
      applyCitySelection(cityVal);
    });
  });

  cityInputEl?.addEventListener('input', () => {
    confirmedQuote = null;
    const val = cityInputEl.value.trim();
    const matchedProvince = CITY_PROVINCE_MAP[Object.keys(CITY_PROVINCE_MAP).find(k => k.toLowerCase() === val.toLowerCase())];
    if (matchedProvince && provinceInputEl && !provinceInputEl.value.trim()) {
      provinceInputEl.value = matchedProvince;
      clearFieldError(provinceInputEl, '#error-shipping-province');
    }
    updateLiveShippingPreview();
  });

  loadPublicStoreSettings().then(() => {
    updateLiveShippingPreview();
  });

  function calculateTotals(subtotalMinor) {
    let discountMinor = 0;
    if (appliedCoupon) {
      discountMinor = appliedCoupon.discount_amount?.minor || 0;
    }
    const payableMinor = Math.max(0, subtotalMinor - discountMinor);
    return {
      subtotalFormatted: formatPkr(subtotalMinor),
      discountFormatted: formatPkr(discountMinor),
      payableFormatted: formatPkr(payableMinor),
      discountMinor,
    };
  }

  function renderCartState(state) {
    if (appliedCoupon && appliedCouponCartSignature !== cartSignature(state)) {
      appliedCoupon = null;
      appliedCouponCartSignature = null;
      const feedback = modal.querySelector('#coupon-feedback-msg');
      if (feedback) {
        feedback.style.color = '#B45309';
        feedback.textContent = 'Cart changed. Apply the coupon again to verify its current discount.';
        feedback.style.display = 'block';
      }
    }
    const availability = capabilities.getState();
    const bankAvailable = availability.paymentMethods?.includes('bank_transfer') === true;
    const easypaisaAvailable = availability.paymentMethods?.includes('easypaisa') === true;
    labelBank.hidden = !bankAvailable;
    labelBank.style.display = bankAvailable ? 'flex' : 'none';
    radBank.disabled = !bankAvailable;
    if (labelEasypaisa && radEasypaisa) {
      labelEasypaisa.hidden = !easypaisaAvailable;
      labelEasypaisa.style.display = easypaisaAvailable ? 'flex' : 'none';
      radEasypaisa.disabled = !easypaisaAvailable;
    }
    if ((!bankAvailable && radBank.checked) || (!easypaisaAvailable && radEasypaisa?.checked)) {
      radCod.checked = true;
      updateRadioStyle();
    }
    const storeCfg = getCachedStoreSettings();
    if (storeCfg && easypaisaAvailable) {
      const titleEl = modal.querySelector('#ep-account-title');
      const numEl = modal.querySelector('#ep-account-number');
      const etaEl = modal.querySelector('#ep-eta-pill');
      const descEtaEl = modal.querySelector('#ep-desc-eta');
      const instrEl = modal.querySelector('#ep-instructions-copy');
      const etaText = storeCfg.easypaisa_verification_eta || '2–3 hours';
      if (titleEl) titleEl.textContent = storeCfg.easypaisa_account_title || 'AlphaZee';
      if (numEl) numEl.textContent = storeCfg.easypaisa_account_number || '—';
      if (etaEl) etaEl.textContent = `Verified in ${etaText}`;
      if (descEtaEl) descEtaEl.textContent = etaText;
      if (instrEl && storeCfg.easypaisa_instructions) instrEl.textContent = storeCfg.easypaisa_instructions;
    }
    updateRadioStyle();
    const capabilityMessage = modal.querySelector('#checkout-capability-message');
    if (capabilityMessage) capabilityMessage.textContent = availability.checkoutEnabled
      ? (availability.testMode ? 'SAMPLE / TEST checkout. No real orders.' : 'Review your delivery details and confirm the order total.') : CHECKOUT_UNAVAILABLE;
    const itemsList = modal.querySelector('#checkout-items-list');
    const subtotalEl = modal.querySelector('#checkout-subtotal');
    const totalEl = modal.querySelector('#checkout-total');
    const discountRow = modal.querySelector('#checkout-discount-row');
    const discountAmountEl = modal.querySelector('#checkout-discount-amount');
    const discountLabelEl = modal.querySelector('#checkout-discount-label');
    const placeBtn = modal.querySelector('#btn-place-order');
    const catalogStatus = modal.querySelector('#checkout-catalog-status');
    if (catalogStatus) catalogStatus.textContent = state.isReconciling ? 'Checking current catalog prices and availability…'
      : state.hasUnavailable ? 'Some items are unavailable or could not be verified. Review your cart before ordering.' : '';

    const rawSubtotalMinor = state.items.reduce((acc, it) => acc + (it.price_minor * it.quantity), 0);
    const totals = calculateTotals(rawSubtotalMinor);

    if (subtotalEl && totalEl) {
      subtotalEl.textContent = totals.subtotalFormatted;
      const estFee = estimateShippingMinor(rawSubtotalMinor, cityInputEl?.value);
      const shippingLabel = modal.querySelector('#checkout-shipping-label');
      if (shippingLabel) {
        shippingLabel.textContent = estFee === null
          ? 'Select city to calculate'
          : (estFee === 0 ? 'Complimentary' : formatPkr(estFee));
      }
      const computedTotalFormatted = formatPkr(Math.max(0, rawSubtotalMinor - totals.discountMinor + (estFee ?? 0)));
      totalEl.textContent = computedTotalFormatted;
      const epAmountEl = modal.querySelector('#ep-exact-amount');
      if (epAmountEl) epAmountEl.textContent = computedTotalFormatted;
    }

    if (discountRow && discountAmountEl) {
      if (totals.discountMinor > 0) {
        discountRow.style.display = 'flex';
        discountLabelEl.textContent = `Promo Code (${appliedCoupon.code})`;
        discountAmountEl.textContent = `- ${totals.discountFormatted}`;
      } else {
        discountRow.style.display = 'none';
      }
    }

    if (!itemsList) return;

    if (state.items.length === 0) {
      itemsList.innerHTML = '<p style="color: var(--color-text-muted); font-size: 0.875rem;">Your cart is empty.</p>';
      if (placeBtn) {
        placeBtn.disabled = true;
        placeBtn.style.opacity = '0.6';
      }
    } else {
      if (placeBtn) {
        placeBtn.disabled = !availability.checkoutEnabled || state.isReconciling || state.hasUnavailable;
        placeBtn.style.opacity = '1';
      }
      itemsList.innerHTML = state.items.map(item => {
        const itemTotal = formatPkr(item.price_minor * item.quantity);
        const metaParts = [];
        if (item.size) metaParts.push(`Size: ${escapeHtml(item.size)}`);
        if (item.color) metaParts.push(`Color: ${escapeHtml(item.color)}`);
        const holdInfo = formatHoldCountdown(item.hold_expires_at, Date.now(), item.hold_expired);
        const holdHtml = holdInfo.status === 'expired'
          ? `<div class="hold-timer-expired-row" data-hold-variant="${escapeHtml(String(item.variant_id))}">
              <span class="hold-timer-pill hold-timer-expired">${escapeHtml(holdInfo.label)}</span>
              <button type="button" class="btn-rereserve-item" data-variant-id="${escapeHtml(String(item.variant_id))}">Re-reserve</button>
            </div>`
          : (holdInfo.status !== 'none'
            ? `<span class="hold-timer-pill hold-timer-${holdInfo.status} price-tabular" data-hold-variant="${escapeHtml(String(item.variant_id))}">${escapeHtml(holdInfo.label)}</span>`
            : '');

        return `
          <div class="checkout-item-row" data-variant-id="${item.variant_id}">
            <span data-checkout-media="${item.variant_id}"></span>
            <div class="checkout-item-details">
              <div class="checkout-item-title">${escapeHtml(item.title)} <span style="font-weight: 400; color: var(--color-text-muted);">× ${item.quantity}</span></div>
              <div class="checkout-item-meta">${metaParts.join(' • ')}</div>
              ${holdHtml}
            </div>
            <div class="checkout-item-line-total price-tabular">${itemTotal}</div>
          </div>
        `;
      }).join('');
      state.items.forEach(item => {
        const slot = itemsList.querySelector(`[data-checkout-media="${item.variant_id}"]`);
        if (slot) {
          slot.appendChild(
            createSafeImageElement({
              src: item.image_url,
              alt: item.title,
              className: 'checkout-item-image checkout-item-img',
              width: 48,
              height: 64,
            })
          );
        }
      });
      itemsList.querySelectorAll('.btn-rereserve-item').forEach(btn => {
        btn.addEventListener('click', async () => {
          const vid = btn.dataset.variantId;
          btn.disabled = true;
          btn.textContent = 'Checking...';
          await cart.rereserveItem(vid);
        });
      });
    }
  }

  cart.subscribe(renderCartState);

  // Coupon apply button handler
  const btnApplyCoupon = modal.querySelector('#btn-apply-coupon');
  const promoInput = modal.querySelector('#input-promo-code');
  const couponFeedback = modal.querySelector('#coupon-feedback-msg');

  btnApplyCoupon?.addEventListener('click', async () => {
    const code = promoInput.value.trim();
    if (!code) return;

    const errorBanner = modal.querySelector('#checkout-error-banner');
    const cartState = cart.getState();
    if (cartState.isReconciling || cartState.hasUnavailable) {
      errorBanner.textContent = 'Review your cart: prices and availability must be verified before ordering.';
      errorBanner.style.display = 'block';
      return;
    }
    const rawSubtotalMinor = cartState.items.reduce((acc, it) => acc + (it.price_minor * it.quantity), 0);

    btnApplyCoupon.disabled = true;
    btnApplyCoupon.textContent = 'Checking...';
    couponFeedback.style.display = 'none';

    try {
      const res = await validateCoupon(code, rawSubtotalMinor, 0);
      appliedCoupon = res;
      appliedCouponCartSignature = cartSignature(cartState);
      couponFeedback.style.color = '#15803D';
      couponFeedback.textContent = `✓ ${res.message} (${res.discount_amount.formatted} off)`;
      couponFeedback.style.display = 'block';
      renderCartState(cart.getState());
    } catch (err) {
      appliedCoupon = null;
      appliedCouponCartSignature = null;
      couponFeedback.style.color = '#DC2626';
      couponFeedback.textContent = err.message || 'Invalid coupon code.';
      couponFeedback.style.display = 'block';
      renderCartState(cart.getState());
    } finally {
      btnApplyCoupon.disabled = false;
      btnApplyCoupon.textContent = 'Apply';
    }
  });

  let confirmedQuote = null;
  // Form submit handler with inline field-level validation
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (recovering) return;
    const errorBanner = modal.querySelector('#checkout-error-banner');
    const submitErrorEl = modal.querySelector('#checkout-submit-error');
    const placeBtn = modal.querySelector('#btn-place-order');
    errorBanner.style.display = 'none';
    if (submitErrorEl) {
      submitErrorEl.textContent = '';
      submitErrorEl.style.display = 'none';
    }

    if (!capabilities.getState().checkoutEnabled) {
      errorBanner.textContent = CHECKOUT_UNAVAILABLE;
      errorBanner.style.display = 'block';
      return;
    }

    const cartState = cart.getState();
    if (cartState.items.length === 0) {
      errorBanner.textContent = 'Your cart is empty. Please add items before placing an order.';
      errorBanner.style.display = 'block';
      return;
    }

    // Inline field validation
    const nameInput = modal.querySelector('#input-customer-name');
    const phoneInput = modal.querySelector('#input-customer-phone');
    const addressInput = modal.querySelector('#input-shipping-address-1');
    const cityInput = modal.querySelector('#input-shipping-city');
    const provinceInput = modal.querySelector('#input-shipping-province');

    const emailInput = modal.querySelector('#input-customer-email');
    const passwordInput = modal.querySelector('#input-customer-password');
    const authState = getCustomerAuthState();
    const isSignedIn = Boolean(authState.authenticated && authState.customer);

    const customerName = (nameInput.value || '').trim();
    const customerPhone = (phoneInput.value || '').trim();
    const customerEmail = (emailInput?.value || '').trim() || null;
    const accountPassword = isSignedIn ? null : (passwordInput?.value || '');
    const address1 = (addressInput.value || '').trim();
    const city = (cityInput.value || '').trim();
    const province = (provinceInput.value || '').trim();
    const postal = (modal.querySelector('#input-shipping-postal')?.value || '').trim() || null;
    const notes = (modal.querySelector('#input-customer-notes')?.value || '').trim() || null;
    const paymentMethod = modal.querySelector('input[name="payment_method"]:checked')?.value || 'cod';

    let hasValidationError = false;
    let firstInvalidField = null;

    function setFieldError(input, errorId, message) {
      input.setAttribute('aria-invalid', 'true');
      input.style.borderColor = 'var(--color-error)';
      const errEl = modal.querySelector(errorId);
      if (errEl) {
        errEl.textContent = message;
        errEl.style.display = 'block';
      }
      hasValidationError = true;
      if (!firstInvalidField) firstInvalidField = input;
    }

    // Validate name
    if (!customerName || customerName.length < 2) {
      setFieldError(nameInput, '#error-customer-name', 'Please enter your full name.');
    } else {
      clearFieldError(nameInput, '#error-customer-name');
    }

    // Validate phone: Pakistan pattern (unified with backend normalizer)
    const cleanedPhone = customerPhone.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\s\-\(\)\.]/g, '');
    const pkPhoneRegex = /^((\+92)|(0092)|(92)|(0))?3\d{9}$/;
    if (!customerPhone) {
      setFieldError(phoneInput, '#error-customer-phone', 'Please enter your mobile number.');
    } else if (!pkPhoneRegex.test(cleanedPhone)) {
      setFieldError(phoneInput, '#error-customer-phone', 'Please enter a valid Pakistan phone (e.g. 0300-1234567).');
    } else {
      clearFieldError(phoneInput, '#error-customer-phone');
    }

    // Validate email & account password when signed out
    if (!isSignedIn) {
      if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
        if (emailInput) setFieldError(emailInput, '#error-customer-email', 'Please enter a valid email address for your account.');
      } else if (emailInput) {
        clearFieldError(emailInput, '#error-customer-email');
      }

      if (inlineSigninBox && !inlineSigninBox.hidden) {
        if (inlineSigninErr) {
          inlineSigninErr.textContent = 'Sign in above or click "Create new instead" to set a password.';
          inlineSigninErr.style.display = 'block';
        }
        hasValidationError = true;
        if (!firstInvalidField) firstInvalidField = modal.querySelector('#checkout-signin-email') || inlineSigninBox;
      } else if (!accountPassword || accountPassword.length < 8) {
        if (passwordInput) setFieldError(passwordInput, '#error-customer-password', 'Please choose a password of at least 8 characters.');
      } else if (passwordInput) {
        clearFieldError(passwordInput, '#error-customer-password');
      }
    }

    // Validate delivery address
    if (!address1 || address1.length < 5) {
      setFieldError(addressInput, '#error-shipping-address-1', 'Please enter your full delivery address.');
    } else {
      clearFieldError(addressInput, '#error-shipping-address-1');
    }

    // Validate city
    if (!city) {
      setFieldError(cityInput, '#error-shipping-city', 'Please enter your city.');
    } else {
      clearFieldError(cityInput, '#error-shipping-city');
    }

    // Validate province
    if (!province) {
      setFieldError(provinceInput, '#error-shipping-province', 'Please enter your province.');
    } else {
      clearFieldError(provinceInput, '#error-shipping-province');
    }

    // Validate EasyPaisa fields if EasyPaisa is selected
    const epSenderName = (epSenderNameInput?.value || '').trim();
    const epSenderAccount = (epSenderAccountInput?.value || '').trim();
    const epTid = (epTidInput?.value || '').trim();
    const epNote = (epNoteInput?.value || '').trim() || null;
    const epFile = epScreenshotInput?.files?.[0] || null;
    if (paymentMethod === 'easypaisa') {
      if (!epSenderName || epSenderName.length < 2) {
        if (epSenderNameInput) setFieldError(epSenderNameInput, '#error-ep-sender-name', 'Enter the full name of the EasyPaisa sender.');
      } else if (epSenderNameInput) {
        clearFieldError(epSenderNameInput, '#error-ep-sender-name');
      }
      if (!epSenderAccount || epSenderAccount.length < 3) {
        if (epSenderAccountInput) setFieldError(epSenderAccountInput, '#error-ep-sender-account', 'Enter the sender EasyPaisa account name or number.');
      } else if (epSenderAccountInput) {
        clearFieldError(epSenderAccountInput, '#error-ep-sender-account');
      }
      if (!epTid || epTid.length < 4) {
        if (epTidInput) setFieldError(epTidInput, '#error-ep-tid', 'Enter your EasyPaisa Transaction ID (TID).');
      } else if (epTidInput) {
        clearFieldError(epTidInput, '#error-ep-tid');
      }
      if (!epFile) {
        if (epScreenshotInput) setFieldError(epScreenshotInput, '#error-ep-screenshot', 'Upload your EasyPaisa payment screenshot.');
      } else if (!['image/png', 'image/jpeg', 'image/webp'].includes(epFile.type)) {
        if (epScreenshotInput) setFieldError(epScreenshotInput, '#error-ep-screenshot', 'Screenshot must be a PNG, JPEG, or WebP image.');
      } else if (epFile.size > 8 * 1024 * 1024) {
        if (epScreenshotInput) setFieldError(epScreenshotInput, '#error-ep-screenshot', 'Screenshot must be 8 MiB or smaller.');
      } else if (epScreenshotInput) {
        clearFieldError(epScreenshotInput, '#error-ep-screenshot');
      }
    }

    if (hasValidationError) {
      if (submitErrorEl) {
        submitErrorEl.textContent = 'Please fix the highlighted field above.';
        submitErrorEl.style.display = 'block';
      }
      firstInvalidField?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      firstInvalidField?.focus?.();
      return;
    }

    if (!capabilities.getState().paymentMethods.includes(paymentMethod)) {
      errorBanner.textContent = 'This payment method is unavailable. Choose Cash on Delivery.';
      errorBanner.style.display = 'block';
      return;
    }

    const itemsPayload = cartState.items.map(i => ({
      variant_id: i.id || i.variant_id,
      quantity: i.quantity,
    }));

    // Capture marketing attribution
    const utm = getStoredUtmParams();

    const orderPayload = {
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      shipping_address_line1: address1,
      shipping_city: city,
      shipping_province: province,
      shipping_postal_code: postal,
      payment_method: paymentMethod,
      coupon_code: appliedCoupon ? appliedCoupon.code : null,
      utm_source: utm.utm_source,
      utm_medium: utm.utm_medium,
      utm_campaign: utm.utm_campaign,
      customer_notes: notes,
      items: itemsPayload,
      ...(accountPassword ? { account_password: accountPassword } : {}),
    };

    const quoteBanner = modal.querySelector('#checkout-quote-banner');
    if (quoteBanner) quoteBanner.style.display = 'none';
    placeBtn.disabled = true;
    placeBtn.textContent = 'Processing Order...';

    try {
      const quote = await fetchCheckoutQuote({ items: itemsPayload, shipping_city: city, shipping_province: province, coupon_code: orderPayload.coupon_code });
      const signature = JSON.stringify([orderPayload, quote]);
      modal.querySelector('#checkout-shipping-label').textContent = formatPkr(quote.shipping_fee_minor);
      modal.querySelector('#checkout-total').textContent = formatPkr(quote.total_minor);
      modal.querySelector('#checkout-subtotal').textContent = formatPkr(quote.subtotal_minor);
      const epAmountEl = modal.querySelector('#ep-exact-amount');
      if (epAmountEl) epAmountEl.textContent = formatPkr(quote.total_minor);
      if (confirmedQuote !== signature) {
        confirmedQuote = signature;
        const msg = `Order total: ${formatPkr(quote.total_minor)}, including delivery ${formatPkr(quote.shipping_fee_minor)}. Review and confirm to place your order.`;
        if (quoteBanner) {
          quoteBanner.textContent = msg;
          quoteBanner.style.display = 'block';
        }
        placeBtn.disabled = false;
        placeBtn.textContent = `Confirm order · ${formatPkr(quote.total_minor)}`;
        return;
      }
      orderPayload.expected_total_minor = quote.total_minor;
      const order = pendingUploadOrder || await submitOrder(orderPayload);
      if (paymentMethod === 'easypaisa') {
        placeBtn.textContent = 'Uploading Payment Proof...';
        try {
          await uploadReceiptFile(order.order_number, epFile, epTid, {
            senderName: epSenderName,
            senderAccount: epSenderAccount,
            senderNote: epNote,
          });
          pendingUploadOrder = null;
          if (epRetryBox) epRetryBox.hidden = true;
        } catch (uploadErr) {
          pendingUploadOrder = order;
          placeBtn.disabled = false;
          placeBtn.textContent = 'Retry Screenshot Upload';
          if (epRetryBox) {
            epRetryBox.hidden = false;
            epRetryBox.innerHTML = `<strong>Order #${escapeHtml(order.order_number)} placed!</strong> Your payment screenshot could not be uploaded (${escapeHtml(uploadErr?.message || 'network error')}). Tap "Retry Screenshot Upload" below to finish.`;
          }
          return;
        }
      }
      // Clear shopping cart on confirmed order placement
      cart.clear();
      appliedCoupon = null;
      appliedCouponCartSignature = null;
      if (!isSignedIn && onNavigate && customerEmail && accountPassword) {
        setPostCheckoutHandoff({
          email: customerEmail,
          password: accountPassword,
          orderNumber: order.order_number,
        });
        close();
        onNavigate('/login');
        return;
      }
      if (isSignedIn && onNavigate) {
        close();
        onNavigate(`/account?justOrdered=${encodeURIComponent(order.order_number)}`);
        return;
      }
      renderOrderConfirmation(order);
    } catch (err) {
      if (quoteBanner) quoteBanner.style.display = 'none';
      placeBtn.disabled = !capabilities.getState().checkoutEnabled;
      placeBtn.textContent = 'Place Order';
      errorBanner.textContent = err.message || 'Failed to place order. Please check your details and try again.';
      errorBanner.style.display = 'block';
      if (err?.status === 409 && err.data?.detail?.code === 'customer_account_exists') {
        toggleInlineSignin(true);
      }
      if (err?.status === 409 && (err.data?.detail?.code === 'insufficient_stock' || String(err.message || '').includes('Unable to place order:'))) {
        cart.reconcileWithApi().catch(() => {});
      }
      updatePendingActions();
    }
  });

  let savedCheckoutContent = null;
  function renderOrderConfirmation(order) {
    const bodyContent = modal.querySelector('#checkout-body-content');
    const cancelled = order.order_status === 'cancelled';
    savedCheckoutContent = Array.from(bodyContent.childNodes);
    const badge = modal.querySelector('#checkout-badge');
    if (badge) {
      badge.textContent = cancelled ? 'Order Cancelled' : 'Order Placed';
      badge.className = cancelled ? 'badge' : 'badge badge-accent';
    }

    const isBank = order.payment_method === 'bank_transfer';
    const bankHtml = cancelled ? '' : isBank && !order.payment_instructions_sent_at ? `
      <div style="background: #FFFBEB; border: 1px solid #FDE68A; border-radius: var(--radius-sm); padding: 16px; margin: 20px 0; font-size: 0.8125rem;">
        <strong>Awaiting supplier confirmation and payment instructions</strong>
        <p>Your order has been placed. Do not transfer funds until AlphaZee sends your official instructions. The four-hour payment window starts only after that handoff.</p>
        ${order.unconfirmed_hold_expires_at ? `<p>Stock is held until ${escapeHtml(new Date(order.unconfirmed_hold_expires_at).toLocaleString())} while supplier confirmation is pending.</p>` : ''}
        <p>Track your order for updates or contact AlphaZee using your order number.</p>
      </div>
    ` : isBank && order.bank_instructions ? `
      <div style="background: #F0FDF4; border: 1px solid #BBF7D0; border-radius: var(--radius-sm); padding: 16px; margin: 20px 0;">
        <h3 style="font-size: 0.9375rem; font-weight: 700; color: #166534; margin-bottom: 8px;">
          Bank Transfer Payment Instructions
        </h3>
        <p style="font-size: 0.8125rem; color: #15803D; margin-bottom: 12px; line-height: 1.5;">
          Please transfer <strong>${order.total.formatted}</strong> to the official AlphaZee account below. Your payment will be verified by the owner before dispatch.
        </p>
        <div style="font-size: 0.8125rem; font-family: monospace; background: #FFFFFF; border: 1px solid #DCFCE7; border-radius: var(--radius-sm); padding: 12px; line-height: 1.6; color: #14532D;">
          <div><strong>Bank:</strong> ${escapeHtml(order.bank_instructions.bank_name)}</div>
          <div><strong>Title:</strong> ${escapeHtml(order.bank_instructions.account_title)}</div>
          <div><strong>Account #:</strong> ${escapeHtml(order.bank_instructions.account_number)}</div>
          <div><strong>IBAN:</strong> ${escapeHtml(order.bank_instructions.iban)}</div>
        </div>

        ${order.payment_deadline_at ? `
          <div style="margin-top: 10px; font-size: 0.75rem; color: #15803D; font-weight: 600;">
            <strong>Payment deadline:</strong> ${escapeHtml(new Date(order.payment_deadline_at).toLocaleString())}. Expired transfers are reviewed by the owner before any stock is released.
          </div>
        ` : ''}

        <div style="margin-top: 16px;">
          <h4 style="font-size: 0.8125rem; font-weight: 700; color: #166534; margin-bottom: 6px;">
            Upload Proof of Payment (Receipt Screenshot)
          </h4>
          <form id="receipt-upload-form" style="display: flex; flex-direction: column; gap: 8px;">
            <label>Payment proof (PNG or JPEG, up to 8 MiB)<input type="file" id="receipt-file-input" required accept="image/png,image/jpeg" class="form-input" /></label>
            <input type="text" id="receipt-ref-input" placeholder="Bank Transaction Reference / ID (Optional)" class="form-input" style="font-size: 0.8125rem;" />
            <button type="submit" id="btn-upload-receipt" class="btn btn-primary" style="align-self: flex-start; padding: 8px 16px; font-size: 0.8125rem;">
              Submit Receipt Proof
            </button>
            <div id="receipt-status-msg" style="display: none; font-size: 0.75rem; font-weight: 600; margin-top: 4px;"></div>
          </form>
        </div>
      </div>
    ` : `
      <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: var(--radius-sm); padding: 16px; margin: 20px 0; font-size: 0.875rem;">
        <strong>Cash on Delivery (COD)</strong>
        <p style="color: var(--color-text-muted); font-size: 0.8125rem; margin: 4px 0 0 0;">
          Please keep exact cash ready (${order.total.formatted}) for payment upon courier delivery.
        </p>
      </div>
    `;

    const linesHtml = order.lines.map(line => `
      <div style="display: flex; justify-content: space-between; font-size: 0.875rem; padding: 6px 0;">
        <span>${escapeHtml(line.product_title)} (${escapeHtml(line.size || '')} ${escapeHtml(line.color || '')}) × ${line.quantity}</span>
        <span style="font-weight: 600;" class="price-tabular">${line.line_total.formatted}</span>
      </div>
    `).join('');

    const discountHtml = order.discount_amount && order.discount_amount.minor > 0 ? `
      <div style="display: flex; justify-content: space-between; font-size: 0.875rem; padding: 4px 0; color: var(--color-accent); font-weight: 600;">
        <span>Discount (${escapeHtml(order.coupon_code || 'Promo')})</span>
        <span class="price-tabular">- ${order.discount_amount.formatted}</span>
      </div>
    ` : '';

    bodyContent.innerHTML = `
      <div style="text-align: center; padding: 12px 0 20px 0;">
        <div style="width: 56px; height: 56px; border-radius: 50%; background: rgba(20, 92, 68, 0.1); color: var(--color-accent); display: flex; align-items: center; justify-content: center; margin: 0 auto 12px auto;">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </div>
        <h2 style="font-family: var(--font-family-serif); font-size: 1.5rem; font-weight: 500; margin-bottom: 4px;">${cancelled ? 'Order Cancelled' : 'Thank You for Your Order!'}</h2>
        <div style="font-size: 1rem; font-weight: 700; color: var(--color-accent); letter-spacing: 0.5px;">
          Order #${escapeHtml(order.order_number)}
        </div>
        <p style="font-size: 0.875rem; color: var(--color-text-muted); margin-top: 4px;">
          ${cancelled ? (order.hold_released_at ? 'Stock could not be confirmed in time.' : 'This order is closed.') : `Confirmation recorded for <strong>${escapeHtml(order.customer_phone)}</strong>.`}
        </p>

        <!-- Access Code Guidance Box -->
        <div class="checkout-access-box">
          <span class="checkout-access-badge">Private Access Code</span>
          <p class="checkout-access-instructions">
            Save this private access code to track order status, review delivery updates, and request returns across any device. It is shown only here. If misplaced, contact AlphaZee verified support.
          </p>
          <div class="checkout-access-display">
            <code id="checkout-access-code" class="access-code-val">${escapeHtml(order.access_code || '')}</code>
            <button type="button" class="btn btn-secondary btn-copy-code" id="btn-copy-access-code">
              Copy Code
            </button>
          </div>
          <div id="copy-code-feedback" style="display: none; font-size: 0.75rem; color: var(--color-accent); font-weight: 600; margin-top: 6px;">
            ✓ Access code copied to clipboard
          </div>
        </div>
      </div>

      <div style="background: var(--color-bg); border-radius: var(--radius-btn); padding: 16px;">
        <div style="font-size: 0.8125rem; font-weight: 700; text-transform: uppercase; color: var(--color-text-muted); margin-bottom: 8px;">Order Details</div>
        ${linesHtml}
        ${discountHtml}
        <div style="display: flex; justify-content: space-between; font-size: 1rem; font-weight: 700; border-top: 1px solid var(--color-border); padding-top: 10px; margin-top: 10px;">
          <span>Total Amount</span>
          <span class="price-tabular">${order.total.formatted}</span>
        </div>
      </div>

      ${bankHtml}

      <div style="text-align: center; margin-top: 24px;">
        <button type="button" class="btn btn-secondary" id="btn-finish-checkout" style="min-width: 180px;">
          Continue Shopping
        </button>
      </div>
    `;

    // Wire copy code button
    const copyBtn = modal.querySelector('#btn-copy-access-code');
    const feedback = modal.querySelector('#copy-code-feedback');
    copyBtn?.addEventListener('click', async () => {
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(order.access_code || '');
        } else {
          throw new Error('Clipboard API unavailable');
        }
      } catch {
        const codeEl = modal.querySelector('#checkout-access-code');
        if (codeEl) {
          const range = document.createRange();
          range.selectNodeContents(codeEl);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      } finally {
        if (feedback) feedback.style.display = 'block';
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy Code';
          if (feedback) feedback.style.display = 'none';
        }, 3000);
      }
    });

    modal.querySelector('#btn-finish-checkout')?.addEventListener('click', close);

    // If Bank Transfer, wire receipt upload handler
    if (isBank) {
      const receiptForm = modal.querySelector('#receipt-upload-form');
      const receiptBtn = modal.querySelector('#btn-upload-receipt');
      const statusMsg = modal.querySelector('#receipt-status-msg');

      receiptForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const file = modal.querySelector('#receipt-file-input').files[0];
        if (!file) return;
        const ref = modal.querySelector('#receipt-ref-input').value.trim() || null;

        receiptBtn.disabled = true;
        receiptBtn.textContent = 'Uploading...';
        statusMsg.style.display = 'none';

        try {
          await uploadReceiptFile(order.order_number, file, ref);
          statusMsg.style.color = '#15803D';
          statusMsg.textContent = 'Receipt uploaded successfully! Owner will verify funds before dispatch.';
          statusMsg.style.display = 'block';
          receiptBtn.textContent = 'Uploaded';
        } catch (uploadErr) {
          receiptBtn.disabled = false;
          receiptBtn.textContent = 'Submit Receipt Proof';
          statusMsg.style.color = '#DC2626';
          statusMsg.textContent = uploadErr.message || 'Failed to submit receipt.';
          statusMsg.style.display = 'block';
        }
      });
    }
  }

  let recovering = false;

  function updatePendingActions() {
    const pending = getPendingCheckoutAttempt();
    const actions = modal.querySelector('#checkout-pending-actions');
    if (!actions) return;
    const retry = actions.querySelector('#checkout-retry-previous');
    const abandon = actions.querySelector('#checkout-start-over');
    retry.hidden = !pending?.payload;
    abandon.hidden = !pending?.key?.startsWith('chk2_');
    retry.disabled = recovering;
    abandon.disabled = recovering;
    actions.hidden = retry.hidden && abandon.hidden;
  }

  async function resolvePreviousOrder(resolve, progress) {
    const pending = getPendingCheckoutAttempt();
    if (!pending || recovering || modal.hidden) return;
    recovering = true;
    const errorBanner = modal.querySelector('#checkout-error-banner');
    modal.querySelector('#btn-place-order').disabled = true;
    errorBanner.textContent = progress;
    errorBanner.style.display = 'block';
    updatePendingActions();
    try {
      const order = await resolve(pending);
      if (modal.hidden) return;
      if (order) {
        const currentItems = cart.getState().items.map(i => [i.variant_id, i.quantity]).sort();
        const originalLines = (order.lines || []).filter(i => i.fulfillment_kind !== 'replacement');
        const submittedItems = (pending.payload?.items || originalLines).map(i => [i.variant_id, i.quantity]).sort();
        if (JSON.stringify(currentItems) === JSON.stringify(submittedItems)) cart.clear();
        appliedCoupon = null;
        renderOrderConfirmation(order);
      } else {
        confirmedQuote = null;
        errorBanner.textContent = 'Your previous attempt is closed. You can now edit the details and place a new order.';
      }
    } catch (error) {
      errorBanner.textContent = error.message;
    } finally {
      recovering = false;
      if (modal.querySelector('#btn-place-order')) renderCartState(cart.getState());
      updatePendingActions();
    }
  }

  modal.querySelector('#checkout-retry-previous').addEventListener('click', () =>
    resolvePreviousOrder(pending => submitOrder(pending.payload, pending.key), 'Retrying your previous order…'));
  modal.querySelector('#checkout-start-over').addEventListener('click', () =>
    resolvePreviousOrder(pending => abandonPendingOrder(pending.key), 'Checking whether the previous attempt can be closed…'));
  let checkoutHoldTicker = null;
  let lastAutoExtendAt = 0;
  let unsubscribeCheckoutStream = null;

  function startCheckoutHoldTicker() {
    stopCheckoutHoldTicker();
    if (typeof setInterval === 'undefined') return;
    checkoutHoldTicker = setInterval(() => {
      const state = cart.getState();
      const now = Date.now();
      let needsFullRender = false;
      let shouldTryExtend = false;
      for (const item of state.items) {
        if (!item.hold_expires_at && !item.hold_expired) continue;
        const holdInfo = formatHoldCountdown(item.hold_expires_at, now, item.hold_expired);
        const pill = modal.querySelector(`#checkout-items-list .hold-timer-pill[data-hold-variant="${String(item.variant_id)}"]`);
        if (holdInfo.status === 'expired' && !item.hold_expired) {
          item.hold_expired = true;
          needsFullRender = true;
        } else {
          const remMs = item.hold_expires_at ? Date.parse(item.hold_expires_at) - now : 0;
          if (remMs > 0 && remMs < 5 * 60 * 1000 && !item.hold_expired) {
            shouldTryExtend = true;
          }
          if (pill && holdInfo.status !== 'none') {
            pill.className = `hold-timer-pill hold-timer-${holdInfo.status} price-tabular`;
            pill.textContent = holdInfo.label;
          }
        }
      }
      if (shouldTryExtend && now - lastAutoExtendAt > 30000) {
        lastAutoExtendAt = now;
        cart.extendHoldsIfNeeded();
      }
      if (needsFullRender) {
        renderCartState(cart.getState());
      }
    }, 1000);
    if (typeof checkoutHoldTicker?.unref === 'function') checkoutHoldTicker.unref();
  }

  function stopCheckoutHoldTicker() {
    if (checkoutHoldTicker) {
      clearInterval(checkoutHoldTicker);
      checkoutHoldTicker = null;
    }
  }

  function open() {
    if (savedCheckoutContent) {
      modal.querySelector('#checkout-body-content').replaceChildren(...savedCheckoutContent);
      savedCheckoutContent = null;
      form.reset();
      modal.querySelector('#btn-place-order').textContent = 'Place Order';
      modal.querySelector('#checkout-error-banner').style.display = 'none';
      modal.querySelector('#checkout-badge').textContent = 'Secure Checkout';
      updateRadioStyle();
    }
    overlay.open();
    applyCustomerAuthToForm({ autofillFields: true });
    trackFunnelEvent('checkout_start');
    cart.extendHoldsIfNeeded();
    cart.reconcileWithApi();
    renderCartState(cart.getState());
    startCheckoutHoldTicker();
    if (unsubscribeCheckoutStream) unsubscribeCheckoutStream();
    unsubscribeCheckoutStream = subscribeStockStream('/storefront/stock-stream', (ev) => {
      if (!Array.isArray(ev?.variants)) return;
      const res = cart.applyRealtimeStockUpdate(ev.variants);
      if (res?.lostBacking) {
        const errorBanner = modal.querySelector('#checkout-error-banner');
        if (errorBanner) {
          errorBanner.textContent = 'Stock just ran out for an item in your bag while you were checking out. Please review your order summary.';
          errorBanner.style.display = 'block';
        }
        renderCartState(cart.getState());
      } else if (res?.changed) {
        renderCartState(cart.getState());
      }
    });
    updatePendingActions();
    capabilities.refresh().then(() => {
      if (!capabilities.getState().checkoutEnabled) return;
      return resolvePreviousOrder(recoverPendingOrder, 'Checking your previous order submission…');
    });
  }

  function close() {
    stopCheckoutHoldTicker();
    if (unsubscribeCheckoutStream) {
      unsubscribeCheckoutStream();
      unsubscribeCheckoutStream = null;
    }
    overlay.close();
  }

  const overlay = createOverlay({ element: modal, onClose: () => onClose?.() });

  modal.querySelector('.drawer-backdrop').addEventListener('click', close);
  modal.querySelector('#checkout-close-btn').addEventListener('click', close);
  capabilities.subscribe(() => renderCartState(cart.getState()));

  return {
    element: modal,
    open,
    close
  };
}

