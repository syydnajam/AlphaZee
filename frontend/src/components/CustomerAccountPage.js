import { escapeHtml, sanitizeMediaUrl } from '../utils/dom.js';
import { formatPkr } from '../utils/money.js';
import {
  changeCustomerPassword,
  createCustomerAddress,
  deleteCustomerAddress,
  fetchCustomerAddresses,
  fetchCustomerOrderDetail,
  fetchCustomerOrders,
  updateCustomerAddress,
  updateCustomerProfile,
  uploadCustomerOrderReceipt,
  submitCustomerOrderReturn,
} from '../utils/api.js';
import {
  getCustomerAuthState,
  logoutCustomerAccount,
  refreshCustomerSession,
  updateCustomerProfileState,
} from '../utils/customerAuth.js';

const ORDER_STEPS = [
  { key: 'placed', label: 'Order Placed' },
  { key: 'confirmed', label: 'Confirmed' },
  { key: 'dispatched', label: 'Dispatched' },
  { key: 'delivered', label: 'Delivered' },
];

const STATUS_LABELS = {
  placed: 'Order Placed',
  confirmed: 'Confirmed',
  dispatched: 'Dispatched',
  delivered: 'Delivered',
  rto: 'Returned to Origin',
  cancelled: 'Cancelled',
};

const COURIER_LABELS = {
  manual: 'AlphaZee Courier',
  trax: 'Trax',
  leopards: 'Leopards Courier',
  tcs: 'TCS',
  mnp: 'M&P',
  postex: 'PostEx',
  call_courier: 'Call Courier',
};

function stepIndexFor(status) {
  const idx = ORDER_STEPS.findIndex(s => s.key === status);
  return idx >= 0 ? idx : 0;
}

function fmtDateShort(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return String(iso);
  }
}

export function createCustomerAccountPage({ onNavigate } = {}) {
  const element = document.createElement('section');
  element.className = 'section cust-account-page';

  let activeTab = 'orders'; // 'orders' | 'addresses' | 'profile'
  let orders = [];
  let ordersTotal = 0;
  let ordersPage = 1;
  let loadingOrders = false;
  let selectedOrder = null;
  let addresses = [];
  let loadingAddresses = false;
  let justOrdered = '';
  let statusBanner = '';
  let errorBanner = '';

  async function loadInitial(focusOrderNumber = null) {
    const auth = getCustomerAuthState();
    if (!auth.authenticated) {
      await refreshCustomerSession({ silent: true });
    }
    const latest = getCustomerAuthState();
    if (!latest.authenticated) {
      onNavigate?.('/login?next=/account');
      return;
    }

    if (typeof window !== 'undefined') {
      const qp = new URLSearchParams(window.location.search || '');
      justOrdered = qp.get('justOrdered') || '';
    }

    loadingOrders = true;
    render();
    try {
      const [ordRes, addrRes] = await Promise.all([
        fetchCustomerOrders({ page: 1, pageSize: 10 }),
        fetchCustomerAddresses().catch(() => []),
      ]);
      orders = ordRes?.orders || [];
      ordersTotal = Number(ordRes?.total || orders.length);
      ordersPage = 1;
      addresses = Array.isArray(addrRes) ? addrRes : [];
      if (focusOrderNumber) {
        selectedOrder = await fetchCustomerOrderDetail(focusOrderNumber).catch(() => null);
      } else if (justOrdered) {
        selectedOrder = orders.find(o => o.order_number.toLowerCase() === justOrdered.toLowerCase()) || null;
      } else {
        selectedOrder = null;
      }
    } catch (err) {
      errorBanner = err?.message || 'Unable to load your account details.';
    } finally {
      loadingOrders = false;
      render();
    }
  }

  function renderOrderProgress(order) {
    if (order.order_status === 'cancelled' || order.order_status === 'rto') {
      return `
        <div class="cust-order-alert is-${order.order_status === 'cancelled' ? 'muted' : 'warn'}">
          <strong>${escapeHtml(STATUS_LABELS[order.order_status] || order.order_status)}</strong>
          <span>${order.order_status === 'cancelled' ? 'This order has been closed.' : 'Parcel was returned to origin.'}</span>
        </div>
      `;
    }
    const activeIdx = stepIndexFor(order.order_status);
    return `
      <div class="cust-order-stepper" aria-label="Order progress">
        ${ORDER_STEPS.map((st, idx) => `
          <div class="cust-step ${idx <= activeIdx ? 'is-done' : ''} ${idx === activeIdx ? 'is-current' : ''}">
            <div class="cust-step-dot">${idx <= activeIdx ? '✓' : (idx + 1)}</div>
            <span class="cust-step-label">${escapeHtml(st.label)}</span>
          </div>
        `).join('')}
      </div>
    `;
  }

  function renderSelectedOrderPanel(order) {
    const shipment = (order.shipments || []).find(s => !s.replacement_return_id) || order.shipments?.[0] || null;
    const isBank = order.payment_method === 'bank_transfer' && order.order_status !== 'cancelled';
    const isEasypaisa = order.payment_method === 'easypaisa';
    const isDelivered = order.order_status === 'delivered';
    const latestReceipt = (order.receipts || []).slice().sort((a, b) => new Date(b.uploaded_at) - new Date(a.uploaded_at))[0] || null;

    return `
      <div class="cust-order-detail-card">
        <div class="cust-order-detail-head">
          <div>
            <button type="button" class="btn btn-secondary btn-sm" id="cust-back-to-orders">← All Orders</button>
            <h2 class="cust-detail-order-num">Order #${escapeHtml(order.order_number)}</h2>
            <p class="cust-detail-meta">Placed ${escapeHtml(fmtDateShort(order.placed_at))} · ${escapeHtml(order.shipping_city)}, ${escapeHtml(order.shipping_province)}</p>
          </div>
          <div class="cust-detail-total-box">
            <span class="cust-status-pill is-${escapeHtml(order.order_status)}">${escapeHtml(STATUS_LABELS[order.order_status] || order.order_status)}</span>
            <strong class="cust-detail-total price-tabular">${escapeHtml(order.total?.formatted || formatPkr(order.total?.minor || 0))}</strong>
          </div>
        </div>

        ${renderOrderProgress(order)}

        ${shipment ? `
          <div class="cust-parcel-box">
            <div class="cust-parcel-title">Dispatched Parcel Details</div>
            <div class="cust-parcel-grid">
              <div><span>Courier</span><strong>${escapeHtml(COURIER_LABELS[shipment.courier_code] || shipment.courier_code)}</strong></div>
              <div>
                <span>Tracking Number</span>
                <div style="display:flex;align-items:center;gap:8px;">
                  <strong class="cust-mono">${escapeHtml(shipment.tracking_number || 'Pending')}</strong>
                  ${shipment.tracking_number ? `<button type="button" class="btn btn-secondary btn-sm" data-copy-tracking="${escapeHtml(shipment.tracking_number)}">Copy</button>` : ''}
                </div>
              </div>
              <div><span>Delivery Status</span><strong>${escapeHtml(String(shipment.status || '').replace(/_/g, ' '))}</strong></div>
            </div>
          </div>
        ` : ''}

        <div class="cust-order-lines">
          ${(order.lines || []).map(line => `
            <div class="cust-order-line-row">
              <img src="${escapeHtml(sanitizeMediaUrl(line.image_url, '/images/storefront-empty.svg'))}" alt="${escapeHtml(line.product_title)}" class="cust-line-thumb" width="56" height="70" loading="lazy" />
              <div class="cust-line-info">
                <strong>${escapeHtml(line.product_title)}</strong>
                <span>${[line.size, line.color].filter(Boolean).map(escapeHtml).join(' · ') || 'Standard'} × ${line.quantity}</span>
              </div>
              <strong class="price-tabular">${escapeHtml(line.line_total?.formatted || formatPkr(line.line_total?.minor || 0))}</strong>
            </div>
          `).join('')}
        </div>

        ${isEasypaisa ? `
          <div class="cust-bank-box">
            <h4>EasyPaisa Payment Verification</h4>
            ${order.payment_account_number_snapshot ? `
              <div class="cust-bank-details">
                <div><strong>Account Title:</strong> ${escapeHtml(order.payment_account_title_snapshot || 'AlphaZee')}</div>
                <div><strong>EasyPaisa #:</strong> ${escapeHtml(order.payment_account_number_snapshot)}</div>
              </div>
            ` : ''}
            ${order.payment_status === 'verified' ? `
              <p class="cust-good-text">EasyPaisa Payment Verified ✓ — Your order is confirmed for delivery.</p>
            ` : order.order_status === 'cancelled' || order.payment_status === 'failed' ? `
              <p class="cust-error-text" style="color:#B91C1C;font-weight:600;">Payment rejected / order cancelled.${order.payment_review_note ? ` Reason: ${escapeHtml(order.payment_review_note)}` : ''}</p>
            ` : order.payment_review_status === 'required' || !latestReceipt ? `
              <p class="cust-muted" style="color:#B45309;font-weight:600;">
                ${order.payment_review_status === 'required'
                  ? `Action needed: Please re-upload a clear EasyPaisa payment screenshot.${order.payment_review_note ? ` Note: ${escapeHtml(order.payment_review_note)}` : ''}`
                  : 'No EasyPaisa proof uploaded yet. Please upload your screenshot and Transaction ID (TID) below.'}
              </p>
              <form id="cust-easypaisa-form" class="cust-inline-form" style="display:grid;gap:8px;margin-top:10px;">
                <input type="text" id="cust-ep-sender-name" placeholder="Sender Full Name" required maxlength="120" class="form-input" />
                <input type="text" id="cust-ep-sender-account" placeholder="Sender EasyPaisa Account / Mobile Number" required maxlength="120" class="form-input" />
                <input type="text" id="cust-ep-tid" placeholder="Transaction ID (TID)" required maxlength="100" class="form-input" />
                <input type="file" id="cust-ep-file" accept="image/png,image/jpeg,image/webp" required class="form-input" />
                <input type="text" id="cust-ep-note" placeholder="Optional note (e.g. paid from family account)" maxlength="300" class="form-input" />
                <button type="submit" class="btn btn-primary btn-sm">Submit EasyPaisa Proof</button>
              </form>
            ` : `
              <p class="cust-muted" style="color:#B45309;font-weight:600;">
                Payment Under Verification — TID <code>${escapeHtml(latestReceipt.bank_reference || 'Submitted')}</code> submitted on ${escapeHtml(fmtDateShort(latestReceipt.uploaded_at))}.
              </p>
              <p class="cust-muted">Our team manually verifies EasyPaisa payments within 2–3 hours. Once verified, your order will be confirmed and prepared for delivery.</p>
            `}
          </div>
        ` : ''}

        ${isBank ? `
          <div class="cust-bank-box">
            <h4>Bank Transfer &amp; Payment Proof</h4>
            ${order.bank_instructions ? `
              <div class="cust-bank-details">
                <div><strong>Bank:</strong> ${escapeHtml(order.bank_instructions.bank_name)}</div>
                <div><strong>Title:</strong> ${escapeHtml(order.bank_instructions.account_title)}</div>
                <div><strong>Account #:</strong> ${escapeHtml(order.bank_instructions.account_number)}</div>
                <div><strong>IBAN:</strong> ${escapeHtml(order.bank_instructions.iban)}</div>
              </div>
            ` : `<p class="cust-muted">Bank account details will appear here as soon as stock is confirmed.</p>`}
            ${order.receipts?.length ? `<p class="cust-muted" style="margin-top:8px;">${order.receipts.length} payment receipt(s) uploaded.</p>` : ''}
            ${order.payment_status !== 'verified' ? `
              <form id="cust-receipt-form" class="cust-inline-form">
                <input type="file" id="cust-receipt-file" accept="image/png,image/jpeg" required class="form-input" />
                <input type="text" id="cust-receipt-ref" placeholder="Bank Reference / Transaction ID (optional)" maxlength="100" class="form-input" />
                <button type="submit" class="btn btn-primary btn-sm">Upload Payment Proof</button>
              </form>
            ` : '<p class="cust-good-text">Payment verified ✓</p>'}
          </div>
        ` : ''}

        ${isDelivered ? `
          <div class="cust-return-box">
            <h4>7-Day Size Exchange or Return</h4>
            ${(order.returns || []).length ? `
              <div class="cust-returns-list">
                ${order.returns.map(r => `
                  <div class="cust-return-item">
                    <span>${escapeHtml(r.return_type.replace(/_/g, ' '))} · ${escapeHtml(r.reason.replace(/_/g, ' '))}</span>
                    <strong>${escapeHtml(r.status.replace(/_/g, ' '))}</strong>
                  </div>
                `).join('')}
              </div>
            ` : ''}
            <form id="cust-return-form" class="cust-inline-form">
              <select name="order_line_id" class="form-input" required>
                ${(order.lines || []).filter(l => l.fulfillment_kind === 'original').map(l => `
                  <option value="${escapeHtml(l.id)}">${escapeHtml(l.product_title)} (${escapeHtml(l.size || 'Std')}) × ${l.quantity}</option>
                `).join('')}
              </select>
              <select name="return_type" class="form-input" required>
                <option value="size_exchange">Size Exchange</option>
                <option value="refund_bank_transfer">Bank Refund</option>
              </select>
              <select name="reason" class="form-input" required>
                <option value="size_fit">Size / Fit issue</option>
                <option value="defective">Defective item</option>
                <option value="wrong_item">Wrong item sent</option>
                <option value="changed_mind">Changed mind</option>
              </select>
              <input type="text" name="customer_notes" placeholder="Optional note (e.g. Need size L instead)" maxlength="300" class="form-input" />
              <button type="submit" class="btn btn-secondary btn-sm">Submit Request</button>
            </form>
          </div>
        ` : ''}
      </div>
    `;
  }

  function renderOrdersTab() {
    if (loadingOrders) {
      return '<div class="cust-account-loading">Loading your orders…</div>';
    }
    if (selectedOrder) {
      return renderSelectedOrderPanel(selectedOrder);
    }
    if (!orders.length) {
      return `
        <div class="cust-account-empty">
          <h3>No orders placed yet</h3>
          <p>When you place an order, its live status and parcel tracking will appear right here.</p>
          <a href="/products" id="cust-empty-shop-btn" class="btn btn-primary">Explore Collection</a>
        </div>
      `;
    }

    const cards = orders.map(o => {
      const firstLine = o.lines?.[0];
      const thumb = sanitizeMediaUrl(firstLine?.image_url, '/images/storefront-empty.svg');
      const itemCount = (o.lines || []).reduce((acc, l) => acc + (l.quantity || 1), 0);
      const shipment = (o.shipments || []).find(s => !s.replacement_return_id) || o.shipments?.[0] || null;
      return `
        <article class="cust-order-card" data-open-order="${escapeHtml(o.order_number)}" tabindex="0" role="button">
          <div class="cust-order-card-left">
            <img src="${escapeHtml(thumb)}" alt="" class="cust-order-card-thumb" width="56" height="70" loading="lazy" />
            <div>
              <div class="cust-order-card-num">#${escapeHtml(o.order_number)}</div>
              <div class="cust-order-card-meta">${escapeHtml(fmtDateShort(o.placed_at))} · ${itemCount} item${itemCount === 1 ? '' : 's'}</div>
              ${shipment?.tracking_number ? `<div class="cust-order-card-track">Tracking: ${escapeHtml(shipment.tracking_number)}</div>` : ''}
            </div>
          </div>
          <div class="cust-order-card-right">
            <span class="cust-status-pill is-${escapeHtml(o.order_status)}">${escapeHtml(STATUS_LABELS[o.order_status] || o.order_status)}</span>
            <strong class="price-tabular">${escapeHtml(o.total?.formatted || formatPkr(o.total?.minor || 0))}</strong>
          </div>
        </article>
      `;
    }).join('');

    const remaining = Math.max(0, ordersTotal - orders.length);
    return `
      <div class="cust-orders-list">
        ${cards}
      </div>
      ${remaining > 0 ? `
        <div class="cust-load-more-wrap">
          <button type="button" id="cust-orders-load-more" class="btn btn-secondary">Load ${Math.min(10, remaining)} more orders</button>
        </div>
      ` : ''}
    `;
  }

  function renderAddressesTab() {
    if (loadingAddresses) return '<div class="cust-account-loading">Loading addresses…</div>';
    return `
      <div class="cust-addresses-grid">
        ${addresses.map(a => `
          <div class="cust-address-card ${a.is_default ? 'is-default' : ''}">
            <div class="cust-address-head">
              <strong>${escapeHtml(a.label || 'Saved Address')}</strong>
              ${a.is_default ? '<span class="cust-default-badge">Default</span>' : ''}
            </div>
            <p>${escapeHtml(a.address_line1)}${a.address_line2 ? `, ${escapeHtml(a.address_line2)}` : ''}</p>
            <p>${escapeHtml(a.city)}, ${escapeHtml(a.province)}${a.postal_code ? ` ${escapeHtml(a.postal_code)}` : ''}</p>
            <div class="cust-address-actions">
              ${!a.is_default ? `<button type="button" class="btn btn-secondary btn-sm" data-set-default-addr="${escapeHtml(a.id)}">Set Default</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-del-addr="${escapeHtml(a.id)}">Remove</button>
            </div>
          </div>
        `).join('') || '<p class="cust-muted">No saved addresses yet.</p>'}
      </div>
      <form id="cust-add-address-form" class="cust-profile-form" style="margin-top: 20px;">
        <h3>Add New Address</h3>
        <div class="form-row-2">
          <input type="text" name="label" placeholder="Label (e.g. Home, Office)" maxlength="64" class="form-input" />
          <input type="text" name="address_line1" placeholder="Street / House # *" required minlength="5" maxlength="300" class="form-input" />
        </div>
        <div class="form-row-3">
          <input type="text" name="city" placeholder="City *" required minlength="2" maxlength="100" class="form-input" />
          <input type="text" name="province" placeholder="Province *" required minlength="2" maxlength="100" class="form-input" />
          <input type="text" name="postal_code" placeholder="Postal Code" maxlength="20" class="form-input" />
        </div>
        <button type="submit" class="btn btn-primary btn-sm">Save Address</button>
      </form>
    `;
  }

  function renderProfileTab() {
    const c = getCustomerAuthState().customer;
    if (!c) return '';
    return `
      <div class="cust-profile-grid">
        <form id="cust-profile-form" class="cust-profile-form">
          <h3>Personal Details &amp; Shopping Preferences</h3>
          <div class="form-row-2">
            <div class="form-group">
              <label class="form-label">Full Name</label>
              <input type="text" name="full_name" required value="${escapeHtml(c.full_name)}" class="form-input" />
            </div>
            <div class="form-group">
              <label class="form-label">Mobile Number</label>
              <input type="tel" name="phone" required value="${escapeHtml(c.phone)}" class="form-input" />
            </div>
          </div>
          <div class="form-row-2">
            <div class="form-group">
              <label class="form-label">Preferred Size (auto-selected on product pages)</label>
              <select name="preferred_size" class="form-input">
                <option value="">No preference</option>
                ${['XS', 'S', 'M', 'L', 'XL', 'XXL'].map(sz => `<option value="${sz}" ${c.preferred_size === sz ? 'selected' : ''}>${sz}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">Preferred Payment Method</label>
              <select name="preferred_payment_method" class="form-input">
                <option value="">Select default</option>
                <option value="cod" ${c.preferred_payment_method === 'cod' ? 'selected' : ''}>Cash on Delivery (COD)</option>
                <option value="easypaisa" ${c.preferred_payment_method === 'easypaisa' ? 'selected' : ''}>EasyPaisa</option>
                <option value="bank_transfer" ${c.preferred_payment_method === 'bank_transfer' ? 'selected' : ''}>Online Bank Transfer</option>
              </select>
            </div>
          </div>
          <label class="cust-auth-checkbox">
            <input type="checkbox" name="marketing_opt_in" ${c.marketing_opt_in ? 'checked' : ''} />
            <span>Receive restock &amp; new collection alerts</span>
          </label>
          <button type="submit" class="btn btn-primary btn-sm">Save Preferences</button>
        </form>

        <form id="cust-password-form" class="cust-profile-form">
          <h3>Change Password</h3>
          <div class="form-group">
            <label class="form-label">Current Password</label>
            <input type="password" name="current_password" required class="form-input" />
          </div>
          <div class="form-group">
            <label class="form-label">New Password (min 8 characters)</label>
            <input type="password" name="new_password" required minlength="8" class="form-input" />
          </div>
          <button type="submit" class="btn btn-secondary btn-sm">Update Password</button>
        </form>
      </div>
    `;
  }

  function render() {
    const auth = getCustomerAuthState();
    const customer = auth.customer;
    if (!customer) return;

    const tabContent = activeTab === 'orders'
      ? renderOrdersTab()
      : activeTab === 'addresses'
        ? renderAddressesTab()
        : renderProfileTab();

    element.innerHTML = `
      <div class="container cust-account-container">
        <div class="cust-account-header">
          <div>
            <h1 class="cust-account-title">Welcome, ${escapeHtml(customer.full_name)}</h1>
            <p class="cust-account-subtitle">${escapeHtml(customer.email)} · ${escapeHtml(customer.phone)}</p>
          </div>
          <div class="cust-account-header-actions">
            <a href="/products" id="cust-continue-shopping-btn" class="btn btn-primary">Continue Shopping</a>
            <button type="button" id="cust-logout-btn" class="btn btn-secondary">Sign Out</button>
          </div>
        </div>

        ${justOrdered && activeTab === 'orders' ? `
          <div class="cust-auth-alert is-info" role="status">
            Order <strong>#${escapeHtml(justOrdered)}</strong> is confirmed in your account. Track every update below.
          </div>
        ` : ''}
        ${statusBanner ? `<div class="cust-auth-alert is-info" role="status">${escapeHtml(statusBanner)}</div>` : ''}
        ${errorBanner ? `<div class="cust-auth-alert is-error" role="alert">${escapeHtml(errorBanner)}</div>` : ''}

        <div class="cust-account-tabs" role="tablist">
          <button type="button" class="cust-tab-btn ${activeTab === 'orders' ? 'is-active' : ''}" data-cust-tab="orders">My Orders (${ordersTotal})</button>
          <button type="button" class="cust-tab-btn ${activeTab === 'addresses' ? 'is-active' : ''}" data-cust-tab="addresses">Saved Addresses (${addresses.length})</button>
          <button type="button" class="cust-tab-btn ${activeTab === 'profile' ? 'is-active' : ''}" data-cust-tab="profile">Profile &amp; Preferences</button>
        </div>

        <div class="cust-account-body">
          ${tabContent}
        </div>
      </div>
    `;

    element.querySelector('#cust-continue-shopping-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate?.('/products');
    });
    element.querySelector('#cust-empty-shop-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      onNavigate?.('/products');
    });
    element.querySelector('#cust-logout-btn')?.addEventListener('click', async () => {
      await logoutCustomerAccount();
      onNavigate?.('/');
    });
    element.querySelectorAll('[data-cust-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTab = btn.getAttribute('data-cust-tab') || 'orders';
        statusBanner = '';
        errorBanner = '';
        render();
      });
    });

    element.querySelectorAll('[data-open-order]').forEach(card => {
      const open = async () => {
        const orderNumber = card.getAttribute('data-open-order');
        if (!orderNumber) return;
        selectedOrder = orders.find(o => o.order_number === orderNumber) || null;
        render();
        try {
          selectedOrder = await fetchCustomerOrderDetail(orderNumber);
          render();
        } catch {}
      };
      card.addEventListener('click', open);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });

    element.querySelector('#cust-back-to-orders')?.addEventListener('click', () => {
      selectedOrder = null;
      justOrdered = '';
      render();
    });

    element.querySelector('#cust-orders-load-more')?.addEventListener('click', async () => {
      try {
        const nextPage = ordersPage + 1;
        const more = await fetchCustomerOrders({ page: nextPage, pageSize: 10 });
        ordersPage = nextPage;
        const seen = new Set(orders.map(o => o.id));
        for (const o of (more?.orders || [])) {
          if (!seen.has(o.id)) orders.push(o);
        }
        ordersTotal = Number(more?.total ?? ordersTotal);
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to load more orders.';
        render();
      }
    });

    element.querySelectorAll('[data-copy-tracking]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.getAttribute('data-copy-tracking') || '';
        try {
          await navigator.clipboard.writeText(code);
          statusBanner = `Tracking number ${code} copied.`;
          render();
        } catch {}
      });
    });

    element.querySelector('#cust-receipt-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!selectedOrder) return;
      const file = element.querySelector('#cust-receipt-file')?.files?.[0];
      if (!file) return;
      const ref = element.querySelector('#cust-receipt-ref')?.value.trim() || null;
      try {
        selectedOrder = await uploadCustomerOrderReceipt(selectedOrder.order_number, file, ref);
        statusBanner = 'Payment receipt uploaded. Our team will verify it shortly.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to upload payment receipt.';
        render();
      }
    });

    element.querySelector('#cust-easypaisa-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!selectedOrder) return;
      const file = element.querySelector('#cust-ep-file')?.files?.[0];
      const senderName = element.querySelector('#cust-ep-sender-name')?.value.trim() || '';
      const senderAccount = element.querySelector('#cust-ep-sender-account')?.value.trim() || '';
      const tid = element.querySelector('#cust-ep-tid')?.value.trim() || '';
      const note = element.querySelector('#cust-ep-note')?.value.trim() || null;
      if (!file || !senderName || !senderAccount || !tid) {
        errorBanner = 'Fill in sender name, sender account, Transaction ID (TID), and choose your screenshot.';
        render();
        return;
      }
      try {
        selectedOrder = await uploadCustomerOrderReceipt(selectedOrder.order_number, file, tid, {
          senderName,
          senderAccount,
          senderNote: note,
        });
        statusBanner = 'EasyPaisa proof submitted. Our team will verify it within 2–3 hours.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to upload EasyPaisa payment proof.';
        render();
      }
    });

    element.querySelector('#cust-return-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!selectedOrder) return;
      const fd = new FormData(e.currentTarget);
      try {
        await submitCustomerOrderReturn(selectedOrder.order_number, {
          order_id: selectedOrder.id,
          order_line_id: fd.get('order_line_id'),
          return_type: fd.get('return_type'),
          reason: fd.get('reason'),
          customer_notes: String(fd.get('customer_notes') || '').trim() || null,
          quantity: 1,
        });
        selectedOrder = await fetchCustomerOrderDetail(selectedOrder.order_number);
        statusBanner = 'Return / exchange request submitted.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to submit return request.';
        render();
      }
    });

    element.querySelectorAll('[data-set-default-addr]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await updateCustomerAddress(btn.getAttribute('data-set-default-addr'), { is_default: true });
          addresses = await fetchCustomerAddresses();
          statusBanner = 'Default delivery address updated.';
          render();
        } catch (err) {
          errorBanner = err?.message || 'Unable to update address.';
          render();
        }
      });
    });

    element.querySelectorAll('[data-del-addr]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await deleteCustomerAddress(btn.getAttribute('data-del-addr'));
          addresses = await fetchCustomerAddresses();
          statusBanner = 'Address removed.';
          render();
        } catch (err) {
          errorBanner = err?.message || 'Unable to remove address.';
          render();
        }
      });
    });

    element.querySelector('#cust-add-address-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await createCustomerAddress({
          label: String(fd.get('label') || '').trim() || null,
          address_line1: String(fd.get('address_line1') || '').trim(),
          city: String(fd.get('city') || '').trim(),
          province: String(fd.get('province') || '').trim(),
          postal_code: String(fd.get('postal_code') || '').trim() || null,
          is_default: addresses.length === 0,
        });
        addresses = await fetchCustomerAddresses();
        statusBanner = 'Address saved.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to save address.';
        render();
      }
    });

    element.querySelector('#cust-profile-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        const updated = await updateCustomerProfile({
          full_name: String(fd.get('full_name') || '').trim(),
          phone: String(fd.get('phone') || '').trim(),
          preferred_size: String(fd.get('preferred_size') || '').trim() || null,
          preferred_payment_method: String(fd.get('preferred_payment_method') || '').trim() || null,
          marketing_opt_in: Boolean(e.currentTarget.querySelector('[name="marketing_opt_in"]')?.checked),
        });
        updateCustomerProfileState(updated);
        statusBanner = 'Profile & shopping preferences saved.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to update profile.';
        render();
      }
    });

    element.querySelector('#cust-password-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await changeCustomerPassword(String(fd.get('current_password') || ''), String(fd.get('new_password') || ''));
        statusBanner = 'Password updated.';
        errorBanner = '';
        render();
      } catch (err) {
        errorBanner = err?.message || 'Unable to update password.';
        render();
      }
    });
  }

  function load(orderNumber = null) {
    activeTab = 'orders';
    statusBanner = '';
    errorBanner = '';
    loadInitial(orderNumber);
  }

  function destroy() {
    selectedOrder = null;
  }

  return { element, load, destroy };
}
