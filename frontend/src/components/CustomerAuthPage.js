import { escapeHtml } from '../utils/dom.js';
import { fetchPublicStoreSettings } from '../utils/api.js';
import {
  consumePostCheckoutHandoff,
  getCustomerAuthState,
  loginCustomerAccount,
  signupCustomerAccount,
} from '../utils/customerAuth.js';

export function createCustomerAuthPage({ onNavigate } = {}) {
  const element = document.createElement('section');
  element.className = 'section cust-auth-page';
  let mode = 'login'; // 'login' | 'signup'
  let nextPath = '/account';
  let supportInfo = null;
  let busy = false;

  function resolveNextPath() {
    if (typeof window === 'undefined') return '/account';
    const qp = new URLSearchParams(window.location.search || '');
    const candidate = qp.get('next') || '';
    if (candidate.startsWith('/') && !candidate.startsWith('//')) return candidate;
    return '/account';
  }

  function render({ prefill = null, errorMsg = '', infoMsg = '' } = {}) {
    const isSignup = mode === 'signup';
    const prefillEmail = prefill?.email || '';
    const prefillPassword = prefill?.password || '';
    const orderNumber = prefill?.orderNumber || '';

    const supportWhatsapp = supportInfo?.support_phone
      ? `https://wa.me/${supportInfo.support_phone.replace(/[^0-9]/g, '')}?text=${encodeURIComponent('Hi AlphaZee, I need help resetting my account password.')}`
      : null;
    const supportEmail = supportInfo?.support_email
      ? `mailto:${supportInfo.support_email.trim()}?subject=${encodeURIComponent('AlphaZee Account Password Reset')}`
      : null;

    element.innerHTML = `
      <div class="container cust-auth-container">
        <div class="cust-auth-card">
          ${orderNumber ? `
            <div class="cust-auth-order-banner" role="status">
              <div class="cust-auth-order-badge">Order #${escapeHtml(orderNumber)} Placed</div>
              <p>Your account is ready. Click <strong>Sign In</strong> below to open your profile, view live parcel updates, and continue shopping.</p>
            </div>
          ` : ''}

          <div class="cust-auth-header">
            <h1 class="cust-auth-title">${isSignup ? 'Create Your Account' : (orderNumber ? 'Sign In to Your Profile' : 'Sign In to AlphaZee')}</h1>
            <p class="cust-auth-subtitle">
              ${isSignup
                ? 'Save your delivery details and track every order in one private place.'
                : 'View your orders, live parcel tracking, saved addresses, and preferences.'}
            </p>
          </div>

          ${errorMsg ? `<div class="cust-auth-alert is-error" role="alert">${escapeHtml(errorMsg)}</div>` : ''}
          ${infoMsg ? `<div class="cust-auth-alert is-info" role="status">${escapeHtml(infoMsg)}</div>` : ''}

          <form id="cust-auth-form" class="cust-auth-form" novalidate>
            ${isSignup ? `
              <div class="form-group">
                <label for="cust-auth-name" class="form-label">Full Name <span class="required-star">*</span></label>
                <input type="text" id="cust-auth-name" name="full_name" required autocomplete="name" placeholder="Zainab Ahmed" class="form-input" />
              </div>
              <div class="form-group">
                <label for="cust-auth-phone" class="form-label">Pakistan Mobile Number <span class="required-star">*</span></label>
                <input type="tel" id="cust-auth-phone" name="phone" required autocomplete="tel" placeholder="0300-1234567" class="form-input" />
              </div>
            ` : ''}

            <div class="form-group">
              <label for="cust-auth-email" class="form-label">Email Address <span class="required-star">*</span></label>
              <input type="email" id="cust-auth-email" name="email" required autocomplete="email" placeholder="you@example.com" value="${escapeHtml(prefillEmail)}" class="form-input" />
            </div>

            <div class="form-group">
              <div class="cust-auth-label-row">
                <label for="cust-auth-password" class="form-label">Password <span class="required-star">*</span></label>
                ${!isSignup ? `<button type="button" id="cust-auth-forgot-btn" class="cust-auth-link-btn">Forgot password?</button>` : ''}
              </div>
              <div class="cust-password-wrap">
                <input type="password" id="cust-auth-password" name="password" required minlength="8" autocomplete="${isSignup ? 'new-password' : 'current-password'}" placeholder="${isSignup ? 'At least 8 characters' : 'Enter your password'}" value="${escapeHtml(prefillPassword)}" class="form-input" />
                <button type="button" class="cust-password-toggle" id="cust-auth-toggle-pwd" aria-label="Show password" title="Show password">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                </button>
              </div>
            </div>

            ${isSignup ? `
              <label class="cust-auth-checkbox">
                <input type="checkbox" name="marketing_opt_in" value="1" />
                <span>Send me restock &amp; new collection updates</span>
              </label>
            ` : ''}

            <button type="submit" id="cust-auth-submit" class="btn btn-primary cust-auth-submit" ${busy ? 'disabled' : ''}>
              ${busy ? 'Please wait…' : (isSignup ? 'Create Account' : (orderNumber ? 'Sign In & Track Order' : 'Sign In'))}
            </button>
          </form>

          <div id="cust-auth-forgot-box" class="cust-auth-forgot-box" hidden>
            <p>Need a password reset? Message AlphaZee support from your registered mobile or email and we will issue a fresh temporary password right away.</p>
            <div class="cust-auth-forgot-actions">
              ${supportWhatsapp ? `<a href="${escapeHtml(supportWhatsapp)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm">WhatsApp Support</a>` : ''}
              ${supportEmail ? `<a href="${escapeHtml(supportEmail)}" class="btn btn-secondary btn-sm">Email Support</a>` : ''}
              ${!supportWhatsapp && !supportEmail ? `<span class="cust-auth-muted">Contact AlphaZee support with your registered phone number.</span>` : ''}
            </div>
          </div>

          <div class="cust-auth-switch">
            ${isSignup
              ? `Already have an account? <a href="/login" id="cust-switch-login" class="cust-auth-inline-link">Sign in</a>`
              : `New to AlphaZee? <a href="/signup" id="cust-switch-signup" class="cust-auth-inline-link">Create an account</a>`}
            <span class="cust-auth-sep">·</span>
            <a href="/products" id="cust-continue-browsing" class="cust-auth-inline-link">Continue shopping</a>
          </div>
        </div>
      </div>
    `;

    const pwdInput = element.querySelector('#cust-auth-password');
    element.querySelector('#cust-auth-toggle-pwd')?.addEventListener('click', () => {
      if (!pwdInput) return;
      const show = pwdInput.type === 'password';
      pwdInput.type = show ? 'text' : 'password';
    });

    element.querySelector('#cust-auth-forgot-btn')?.addEventListener('click', () => {
      const box = element.querySelector('#cust-auth-forgot-box');
      if (box) box.hidden = !box.hidden;
    });

    element.querySelector('#cust-switch-signup')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate?.('/signup');
    });
    element.querySelector('#cust-switch-login')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate?.('/login');
    });
    element.querySelector('#cust-continue-browsing')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate?.('/products');
    });

    const form = element.querySelector('#cust-auth-form');
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const email = form.querySelector('[name="email"]')?.value.trim() || '';
      const password = form.querySelector('[name="password"]')?.value || '';
      if (!email || !password) {
        render({ prefill: { email, password, orderNumber }, errorMsg: 'Enter your email and password.' });
        return;
      }

      busy = true;
      const submitBtn = element.querySelector('#cust-auth-submit');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Signing in…';
      }

      try {
        if (isSignup) {
          const fullName = form.querySelector('[name="full_name"]')?.value.trim() || '';
          const phone = form.querySelector('[name="phone"]')?.value.trim() || '';
          const marketingOptIn = Boolean(form.querySelector('[name="marketing_opt_in"]')?.checked);
          await signupCustomerAccount({ full_name: fullName, phone, email, password, marketing_opt_in: marketingOptIn });
        } else {
          await loginCustomerAccount(email, password);
        }
        busy = false;
        const target = orderNumber ? `/account?justOrdered=${encodeURIComponent(orderNumber)}` : nextPath;
        onNavigate?.(target);
      } catch (err) {
        busy = false;
        render({
          prefill: { email, password: '', orderNumber },
          errorMsg: err?.message || 'Unable to sign in. Please check your details.',
        });
      }
    });

    if (orderNumber) {
      element.querySelector('#cust-auth-submit')?.focus?.();
    }
  }

  function load(targetMode = 'login') {
    mode = targetMode === 'signup' ? 'signup' : 'login';
    nextPath = resolveNextPath();
    if (getCustomerAuthState().authenticated) {
      onNavigate?.(nextPath);
      return;
    }
    const prefill = mode === 'login' ? consumePostCheckoutHandoff() : null;
    render({ prefill });
    if (!supportInfo) {
      fetchPublicStoreSettings().then(s => {
        if (s) {
          supportInfo = s;
          if (!busy && element.isConnected) {
            const curEmail = element.querySelector('#cust-auth-email')?.value || prefill?.email || '';
            const curPwd = element.querySelector('#cust-auth-password')?.value || prefill?.password || '';
            render({ prefill: { email: curEmail, password: curPwd, orderNumber: prefill?.orderNumber || '' } });
          }
        }
      }).catch(() => {});
    }
  }

  function destroy() {
    busy = false;
  }

  return { element, load, destroy };
}
