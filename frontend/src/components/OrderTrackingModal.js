import { createOverlay } from '../utils/overlay.js';
import { createBrandLogo } from './BrandLogo.js';
import { fetchOrderStatus, fetchExchangeOptions, uploadReceiptFile, requestOrderReturn } from '../utils/api.js';
import { escapeHtml, sanitizeMediaUrl, toVariantUrl } from '../utils/dom.js';
import { formatPkr } from '../utils/money.js';

function formatTrackDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

export function parseTrackingPaste(rawText) {
  const text = String(rawText || '');
  const orderMatch = text.match(/\b(AZ-[A-Z0-9-]{6,})\b/i);
  const labeledCodeMatch = text.match(/Access\s*Code\s*[:\-]\s*([A-Za-z0-9_-]{43})/i);
  const standaloneCodeMatch = text.match(/\b([A-Za-z0-9_-]{43})\b/);
  return {
    orderNumber: orderMatch ? orderMatch[1].toUpperCase() : '',
    accessCode: labeledCodeMatch ? labeledCodeMatch[1] : (standaloneCodeMatch ? standaloneCodeMatch[1] : ''),
  };
}

export function createOrderTrackingModal(onClose) {
  const modal = document.createElement('div');
  modal.className = 'modal-container';
  modal.id = 'tracking-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'AlphaZee Order Tracking');

  modal.innerHTML = `
    <div class="drawer-backdrop" style="z-index: 1;"></div>
    <div class="modal-content trkm-dialog" style="z-index: 2;">
      <div class="trkm-header">
        <div id="tracking-logo-slot"></div>
        <div class="trkm-header-right">
          <span class="badge badge-neutral trkm-badge-pill">Track Order</span>
          <button type="button" class="btn-icon" id="tracking-close-btn" aria-label="Close tracking">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      <div id="tracking-content-area" class="trkm-body">
        <form id="tracking-search-form" class="trkm-search-form">
          <p class="trkm-intro">
            Enter your Order Number and Private Access Code (or paste the tracking message from WhatsApp/Email). Same-device orders unlock automatically.
          </p>

          <div class="tracking-form-grid">
            <div class="trkm-field">
              <label for="tracking-order-num" class="trkm-label">Order Number *</label>
              <input type="text" id="tracking-order-num" class="trkm-input trkm-mono" required placeholder="AZ-20261221-A1B2C3" autocomplete="off" />
            </div>
            <div class="trkm-field">
              <label for="tracking-code" class="trkm-label">Private Access Code</label>
              <div class="trkm-code-wrap">
                <input type="password" id="tracking-code" class="trkm-input trkm-mono" autocomplete="off" placeholder="43-char code (optional on same device)" />
                <button type="button" id="tracking-toggle-code" class="trkm-eye-btn" aria-label="Show access code" title="Show or hide access code">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                </button>
              </div>
            </div>
          </div>

          <div id="tracking-error-banner" class="trkm-alert is-error" style="display: none;"></div>

          <div class="trkm-search-actions">
            <button type="submit" id="btn-search-order" class="btn btn-primary trkm-submit-btn">
              Lookup Order
            </button>
          </div>
        </form>

        <div id="tracking-results-area" style="display: none;"></div>
      </div>
    </div>
  `;

  const logoSlot = modal.querySelector('#tracking-logo-slot');
  if (logoSlot) {
    const wordmark = createBrandLogo({ variant: 'wordmark', surface: 'dark', width: 110, href: '/', ariaLabel: 'AlphaZee home' });
    wordmark.addEventListener('click', () => {
      overlay.close();
    });
    logoSlot.appendChild(wordmark);
  }

  const searchForm = modal.querySelector('#tracking-search-form');
  const orderNumInput = modal.querySelector('#tracking-order-num');
  const codeInput = modal.querySelector('#tracking-code');
  const toggleCodeBtn = modal.querySelector('#tracking-toggle-code');
  const errorBanner = modal.querySelector('#tracking-error-banner');
  const searchBtn = modal.querySelector('#btn-search-order');
  const resultsArea = modal.querySelector('#tracking-results-area');

  toggleCodeBtn?.addEventListener('click', () => {
    if (!codeInput) return;
    const nextType = codeInput.type === 'password' ? 'text' : 'password';
    codeInput.type = nextType;
    toggleCodeBtn.setAttribute('aria-label', nextType === 'text' ? 'Hide access code' : 'Show access code');
  });

  function handleSmartPaste(rawValue) {
    const parsed = parseTrackingPaste(rawValue);
    if (parsed.orderNumber && parsed.accessCode) {
      if (orderNumInput) orderNumInput.value = parsed.orderNumber;
      if (codeInput) codeInput.value = parsed.accessCode;
      return true;
    }
    return false;
  }

  orderNumInput?.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData?.('text');
    if (pasted && handleSmartPaste(pasted)) {
      e.preventDefault();
      searchForm.dispatchEvent(new Event('submit'));
    }
  });

  codeInput?.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData?.('text');
    if (pasted && handleSmartPaste(pasted)) {
      e.preventDefault();
      searchForm.dispatchEvent(new Event('submit'));
    }
  });

  async function performLookup(orderNum, code, { silentOnFail = false } = {}) {
    errorBanner.style.display = 'none';
    if (!silentOnFail) resultsArea.style.display = 'none';

    const cleanOrder = String(orderNum || '').trim().toUpperCase();
    const cleanCode = String(code || '').trim();
    if (!cleanOrder) return;
    if (orderNumInput) orderNumInput.value = cleanOrder;

    searchBtn.disabled = true;
    searchBtn.textContent = 'Searching...';

    try {
      const order = await fetchOrderStatus(cleanOrder, cleanCode);
      if (codeInput) codeInput.value = '';
      searchBtn.disabled = false;
      searchBtn.textContent = 'Lookup Order';
      renderOrderDetails(order);
    } catch (err) {
      searchBtn.disabled = false;
      searchBtn.textContent = 'Lookup Order';
      if (!silentOnFail) {
        errorBanner.textContent = err.message || 'Order access unavailable. Check your Access Code or contact the store.';
        errorBanner.style.display = 'block';
      } else {
        codeInput?.focus?.();
      }
    }
  }

  searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawOrder = orderNumInput?.value || '';
    const rawCode = codeInput?.value || '';
    if (!rawCode && rawOrder.includes('\n')) handleSmartPaste(rawOrder);
    await performLookup(orderNumInput?.value || '', codeInput?.value || '');
  });

  function renderOrderDetails(order) {
    resultsArea.style.display = 'block';

    const statusBadgeClass = {
      placed: 'badge-neutral',
      confirmed: 'badge-accent',
      dispatched: 'badge-accent',
      delivered: 'badge-accent',
      rto: 'badge-neutral',
      cancelled: 'badge-neutral',
    }[order.order_status] || 'badge-neutral';

    const paymentBadgeClass = {
      pending: 'badge-neutral',
      verified: 'badge-accent',
      failed: 'badge-neutral',
    }[order.payment_status] || 'badge-neutral';

    const origLines = (order.lines || []).filter(l => l.fulfillment_kind === 'original');
    const linesHtml = origLines.map(l => {
      const rawThumb = l.image_url ? sanitizeMediaUrl(toVariantUrl(l.image_url, 'thumb'), '') : '';
      const meta = [l.size ? `Size: ${escapeHtml(l.size)}` : '', l.color ? `Color: ${escapeHtml(l.color)}` : ''].filter(Boolean).join(' • ');
      return `
        <div class="trkm-line-item">
          <div class="trkm-line-left">
            ${rawThumb
              ? `<img class="trkm-line-thumb" src="${escapeHtml(rawThumb)}" alt="${escapeHtml(l.product_title)}" width="44" height="54" loading="lazy" decoding="async" />`
              : `<div class="trkm-line-thumb trkm-line-thumb-empty" aria-hidden="true">AZ</div>`}
            <div>
              <div class="trkm-line-title">${escapeHtml(l.product_title)} <span class="trkm-line-qty">× ${l.quantity}</span></div>
              ${meta ? `<div class="trkm-line-meta">${meta}</div>` : ''}
            </div>
          </div>
          <div class="trkm-line-price price-tabular">${escapeHtml(l.line_total?.formatted || '')}</div>
        </div>
      `;
    }).join('');

    const replacementHtml = (order.lines || []).filter(l => l.fulfillment_kind === 'replacement').map(l => `
      <div class="trkm-alert is-success" style="margin-top: 8px;">
        Replacement: ${escapeHtml(l.product_title)} (${escapeHtml(l.size || l.color || l.variant_sku)}) × ${l.quantity}
      </div>
    `).join('');

    const discountHtml = order.discount_amount && order.discount_amount.minor > 0 ? `
      <div class="trkm-total-row is-discount">
        <span>Promotional Discount (${escapeHtml(order.coupon_code || 'Voucher')})</span>
        <span>- ${escapeHtml(order.discount_amount.formatted)}</span>
      </div>
    ` : '';

    const isBankPending = order.payment_method === 'bank_transfer' && order.payment_status === 'pending'
      && order.order_status !== 'cancelled';
    const uploadReceiptHtml = isBankPending && !order.payment_instructions_sent_at ? `
      <div class="trkm-alert is-warn" style="margin-top: 14px;">
        Awaiting supplier confirmation and official payment instructions. Do not send funds yet.
        ${order.unconfirmed_hold_expires_at ? `<p style="margin: 6px 0 0 0;">Stock is held until ${escapeHtml(formatTrackDateTime(order.unconfirmed_hold_expires_at))} while confirmation is pending.</p>` : ''}
      </div>
    ` : isBankPending && order.bank_instructions ? `
      <div class="trkm-subcard is-success" style="margin-top: 14px;">
        <div class="trkm-subcard-title">Pending Bank Transfer Verification</div>
        <div class="trkm-bank-details">
          <div><strong>Bank:</strong> ${escapeHtml(order.bank_instructions.bank_name)}</div>
          <div><strong>Account title:</strong> ${escapeHtml(order.bank_instructions.account_title)}</div>
          <div><strong>Account number:</strong> ${escapeHtml(order.bank_instructions.account_number)}</div>
          <div><strong>IBAN:</strong> <span class="trkm-mono">${escapeHtml(order.bank_instructions.iban)}</span></div>
          ${order.payment_deadline_at ? `<div><strong>Payment deadline:</strong> ${escapeHtml(formatTrackDateTime(order.payment_deadline_at))}</div>` : ''}
        </div>
        ${order.payment_review_status === 'required' ? '<p class="trkm-muted-note">Your transfer is under review. Reserved stock remains held until the funds check completes.</p>' : ''}
        <p class="trkm-muted-note">Upload your payment transfer screenshot below:</p>
        <form id="track-receipt-form" class="trkm-stack-form">
          <label class="trkm-label">Payment proof (PNG or JPEG, up to 8 MiB)<input type="file" id="track-receipt-file" required accept="image/png,image/jpeg" class="form-input" /></label>
          <input type="text" id="track-receipt-ref" class="trkm-input" placeholder="Bank Reference (Optional)" />
          <button type="submit" id="btn-track-upload" class="btn btn-primary btn-sm" style="align-self: flex-start;">Submit Payment Proof</button>
          <div id="track-receipt-status" style="display: none; font-size: 0.78rem; font-weight: 600;"></div>
        </form>
      </div>
    ` : '';

    const returnsListHtml = order.returns && order.returns.length > 0 ? `
      <div class="trkm-subcard is-warn" style="margin-top: 14px;">
        <div class="trkm-subcard-title">Return &amp; Exchange Requests</div>
        ${order.returns.map(r => `
          <div class="trkm-return-row">
            <div class="trkm-return-head">
              <strong>${escapeHtml(r.return_type)}</strong>
              <span class="badge ${r.status === 'completed' ? 'badge-accent' : 'badge-neutral'}" style="text-transform: capitalize; font-size: 0.68rem;">
                ${escapeHtml(r.status)}
              </span>
            </div>
            <div>Reason: ${escapeHtml(r.reason)}</div>
            ${r.return_type === 'refund_bank_transfer' ? `<div>Refund paid: ${escapeHtml(r.refund_paid.formatted)} · Remaining: ${escapeHtml(r.refund_outstanding.formatted)}</div>` : ''}
            ${r.refund_executions?.map(payment => `<div>Paid ${escapeHtml(formatPkr(payment.amount_minor))} via ${escapeHtml(payment.channel)} · Ref: <code>${escapeHtml(payment.reference)}</code></div>`).join('') || ''}
          </div>
        `).join('')}
      </div>
    ` : '';

    const primaryShipment = (order.shipments || []).find(s => !s.replacement_return_id) || (order.shipments || [])[0] || null;
    const stepOrder = ['placed', 'confirmed', 'dispatched', 'delivered'];
    const currentStepIdx = stepOrder.indexOf(order.order_status);

    let progressHtml = '';
    if (order.order_status === 'cancelled') {
      progressHtml = `
        <div class="trkm-alert is-error" style="margin: 12px 0;">
          ${order.hold_released_at ? 'This order was cancelled because stock could not be confirmed in time.' : 'This order has been cancelled.'}
        </div>
      `;
    } else if (order.order_status === 'rto') {
      progressHtml = `
        <div class="trkm-alert is-warn" style="margin: 12px 0;">
          This shipment was returned to origin (RTO). Contact AlphaZee support if you need re-dispatch.
        </div>
      `;
    } else {
      const stepTimes = [
        formatTrackDateTime(order.placed_at),
        currentStepIdx >= 1 ? formatTrackDateTime(order.payment_verified_at || order.updated_at) : '',
        primaryShipment?.dispatched_at ? formatTrackDateTime(primaryShipment.dispatched_at) : '',
        primaryShipment?.delivered_at ? formatTrackDateTime(primaryShipment.delivered_at) : '',
      ];
      const labels = ['Placed', 'Confirmed', 'Dispatched', 'Delivered'];
      progressHtml = `
        <div class="tracking-stepper" aria-label="Order status progression">
          ${labels.map((label, idx) => {
            const isDone = currentStepIdx > idx || (idx === 3 && currentStepIdx >= 3);
            const isActive = currentStepIdx === idx;
            return `
              <div class="tracking-step ${isDone ? 'is-done' : ''} ${isActive ? 'is-active' : ''}">
                <div class="tracking-step-circle">${isDone ? '✓' : idx + 1}</div>
                <div class="tracking-step-label">${label}</div>
                ${stepTimes[idx] ? `<div class="trkm-step-time">${escapeHtml(stepTimes[idx])}</div>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    resultsArea.innerHTML = `
      <div class="trkm-result-card">
        <div class="trkm-result-head">
          <div>
            <div class="trkm-eyebrow">Order Number</div>
            <div class="trkm-order-num trkm-mono">${escapeHtml(order.order_number)}</div>
            ${order.placed_at ? `<div class="trkm-placed-at">Placed ${escapeHtml(formatTrackDateTime(order.placed_at))}</div>` : ''}
          </div>
          <div class="trkm-head-right">
            <div class="trkm-badges-col">
              <span class="badge ${statusBadgeClass}" style="text-transform: capitalize;">Order: ${escapeHtml(order.order_status)}</span>
              <span class="badge ${paymentBadgeClass}" style="text-transform: capitalize; font-size: 0.7rem;">Payment: ${escapeHtml(order.payment_status)}</span>
            </div>
            <button type="button" class="btn btn-secondary btn-sm trkm-refresh-btn" id="btn-refresh-order" title="Refresh live order status">
              Refresh Status
            </button>
          </div>
        </div>

        ${progressHtml}

        ${(order.shipments || []).map(shipment => `
          <div class="trkm-subcard trkm-courier-card">
            <div class="trkm-subcard-head">
              <span class="trkm-subcard-title">${shipment.replacement_return_id ? 'Replacement' : 'Courier'} Tracking</span>
              <span class="badge badge-accent" style="text-transform: capitalize; font-size: 0.7rem;">${escapeHtml(shipment.status)}</span>
            </div>
            <div class="trkm-courier-body">
              <div><strong>Courier:</strong> ${escapeHtml(shipment.courier_name || shipment.courier_code)}</div>
              <div class="trkm-tracking-num-row">
                <span><strong>Tracking #:</strong> <code class="trkm-mono trkm-tracking-code">${escapeHtml(shipment.tracking_number)}</code></span>
                <button type="button" class="btn btn-secondary btn-sm trkm-copy-tracking" data-copy-tracking="${escapeHtml(shipment.tracking_number)}">Copy</button>
              </div>
              ${shipment.dispatched_at ? `<div><strong>Dispatched:</strong> ${escapeHtml(formatTrackDateTime(shipment.dispatched_at))}</div>` : ''}
              ${shipment.delivered_at ? `<div><strong>Delivered:</strong> ${escapeHtml(formatTrackDateTime(shipment.delivered_at))}</div>` : ''}
            </div>
            ${shipment.tracking_url ? `
              <a href="${escapeHtml(sanitizeMediaUrl(shipment.tracking_url, '#'))}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="margin-top: 10px; text-decoration: none;">
                Track on Courier Site ↗
              </a>
            ` : ''}
          </div>
        `).join('')}

        <div class="trkm-customer-meta">
          <div><strong>Recipient:</strong> ${escapeHtml(order.customer_name)} (${escapeHtml(order.customer_phone)})</div>
          <div><strong>Destination:</strong> ${escapeHtml(order.shipping_address_line1)}, ${escapeHtml(order.shipping_city)}, ${escapeHtml(order.shipping_province)}</div>
          <div><strong>Payment Method:</strong> ${order.payment_method === 'cod' ? 'Cash on Delivery (COD)' : 'Bank Transfer'}</div>
        </div>

        <div class="trkm-eyebrow" style="margin-bottom: 6px;">Ordered Items (${origLines.length})</div>
        <div class="trkm-lines-list">${linesHtml}</div>
        ${replacementHtml ? `<div class="trkm-eyebrow" style="margin-top: 12px;">Exchange Replacements</div>${replacementHtml}` : ''}
        ${discountHtml}

        <div class="trkm-total-row is-grand">
          <span>Total Amount</span>
          <span class="price-tabular">${escapeHtml(order.total?.formatted || '')}</span>
        </div>

        ${uploadReceiptHtml}
        ${returnsListHtml}

        ${order.order_status === 'delivered' ? `
        <div class="trkm-return-section">
          <button type="button" id="btn-toggle-return-form" class="btn btn-secondary" style="width: 100%; font-size: 0.8125rem; padding: 8px 12px;">
            Request Return or Size Exchange
          </button>

          <div id="return-request-panel" class="trkm-subcard" style="display: none; margin-top: 12px;">
            <h4 class="trkm-subcard-title">Submit Return Request</h4>
            <form id="form-submit-return" class="trkm-stack-form">
              <div>
                <label class="trkm-label">Select Item</label>
                <select id="return-select-line" required class="trkm-input">
                  ${origLines.map(l => `<option value="${l.id}">${escapeHtml(l.product_title)} (${escapeHtml(l.size || '')})</option>`).join('')}
                </select>
              </div>
              <div class="trkm-two-col">
                <div>
                  <label class="trkm-label">Request Type</label>
                  <select id="return-select-type" class="trkm-input">
                    <option value="refund_bank_transfer">Bank Refund</option>
                    <option value="size_exchange">Size Exchange</option>
                    <option value="store_credit">Store Credit</option>
                  </select>
                </div>
                <div>
                  <label class="trkm-label">Reason</label>
                  <select id="return-select-reason" class="trkm-input">
                    <option value="size_too_small">Size Too Small</option>
                    <option value="size_too_large">Size Too Large</option>
                    <option value="damaged_defective">Damaged / Defective</option>
                    <option value="not_as_described">Not As Described</option>
                    <option value="changed_mind">Changed Mind</option>
                  </select>
                </div>
              </div>
              <div id="return-exchange-options" style="display: none;">
                <label for="return-exchange-variant" class="trkm-label">Replacement variant</label>
                <select id="return-exchange-variant" class="trkm-input"></select>
              </div>
              <div>
                <label for="return-quantity" class="trkm-label">Quantity to return</label>
                <input id="return-quantity" type="number" min="1" max="${origLines[0]?.quantity || 1}" value="1" required class="trkm-input" />
              </div>
              <div>
                <label class="trkm-label">Notes / Desired Replacement Size</label>
                <textarea id="return-notes" rows="2" placeholder="e.g. Please send Size L instead" class="trkm-input"></textarea>
              </div>
              <button type="submit" id="btn-submit-return-req" class="btn btn-primary btn-sm" style="align-self: flex-start;">
                Submit Return Request
              </button>
              <div id="return-req-msg" style="display: none; font-size: 0.78rem; font-weight: 600;"></div>
            </form>
          </div>
        </div>` : ''}
      </div>
    `;

    resultsArea.querySelector('#btn-refresh-order')?.addEventListener('click', async () => {
      await performLookup(order.order_number, '');
    });

    resultsArea.querySelectorAll('.trkm-copy-tracking').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-copy-tracking') || '';
        if (!val) return;
        globalThis.navigator?.clipboard?.writeText?.(val).catch(() => {});
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      });
    });

    const toggleReturnBtn = resultsArea.querySelector('#btn-toggle-return-form');
    const returnPanel = resultsArea.querySelector('#return-request-panel');
    toggleReturnBtn?.addEventListener('click', () => {
      returnPanel.style.display = returnPanel.style.display === 'none' ? 'block' : 'none';
    });

    const returnForm = resultsArea.querySelector('#form-submit-return');
    const returnSubmitBtn = resultsArea.querySelector('#btn-submit-return-req');
    const returnMsg = resultsArea.querySelector('#return-req-msg');

    const refreshExchangeOptions = async () => {
      const exchange = resultsArea.querySelector('#return-select-type').value === 'size_exchange';
      const panel = resultsArea.querySelector('#return-exchange-options');
      panel.style.display = exchange ? 'block' : 'none';
      if (!exchange) return;
      const selector = resultsArea.querySelector('#return-exchange-variant');
      selector.replaceChildren();
      try {
        const options = await fetchExchangeOptions(order.order_number, resultsArea.querySelector('#return-select-line').value);
        for (const option of options) {
          const item = document.createElement('option');
          item.value = String(option.id);
          item.textContent = [option.size, option.color, option.sku].filter(Boolean).join(' / ');
          selector.appendChild(item);
        }
        if (!options.length) returnMsg.textContent = 'No replacement variants are available.';
      } catch (error) {
        returnMsg.textContent = error.message;
        returnMsg.style.display = 'block';
      }
    };

    resultsArea.querySelector('#return-select-type')?.addEventListener('change', refreshExchangeOptions);
    resultsArea.querySelector('#return-select-line')?.addEventListener('change', (event) => {
      const selected = order.lines.find(line => line.id === event.target.value);
      const quantityInput = resultsArea.querySelector('#return-quantity');
      quantityInput.max = String(selected?.quantity || 1);
      if (Number(quantityInput.value) > Number(quantityInput.max)) quantityInput.value = quantityInput.max;
      refreshExchangeOptions();
    });

    returnForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const lineId = resultsArea.querySelector('#return-select-line').value;
      const quantity = Number(resultsArea.querySelector('#return-quantity').value);
      const retType = resultsArea.querySelector('#return-select-type').value;
      const reason = resultsArea.querySelector('#return-select-reason').value;
      const notes = resultsArea.querySelector('#return-notes').value.trim() || null;
      const replacementVariant = Number(resultsArea.querySelector('#return-exchange-variant')?.value || 0);
      if (retType === 'size_exchange' && !replacementVariant) {
        returnMsg.textContent = 'Select an available replacement variant.';
        returnMsg.style.display = 'block';
        return;
      }

      returnSubmitBtn.disabled = true;
      returnSubmitBtn.textContent = 'Submitting...';
      returnMsg.style.display = 'none';

      try {
        await requestOrderReturn({
          quantity,
          order_id: order.id,
          order_line_id: lineId,
          return_type: retType,
          reason,
          customer_notes: notes,
          exchange_variant_id: retType === 'size_exchange' ? replacementVariant : null,
        });
        returnMsg.style.color = '#4ADE80';
        returnMsg.textContent = 'Return request submitted! Owner will review and coordinate pickup/exchange.';
        returnMsg.style.display = 'block';
        returnSubmitBtn.textContent = 'Submitted';
      } catch (err) {
        returnSubmitBtn.disabled = false;
        returnSubmitBtn.textContent = 'Submit Return Request';
        returnMsg.style.color = '#F87171';
        returnMsg.textContent = err.message || 'Failed to submit return request.';
        returnMsg.style.display = 'block';
      }
    });

    if (isBankPending) {
      const receiptForm = resultsArea.querySelector('#track-receipt-form');
      const uploadBtn = resultsArea.querySelector('#btn-track-upload');
      const statusMsg = resultsArea.querySelector('#track-receipt-status');

      receiptForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const file = resultsArea.querySelector('#track-receipt-file').files[0];
        if (!file) return;
        const ref = resultsArea.querySelector('#track-receipt-ref').value.trim() || null;

        uploadBtn.disabled = true;
        uploadBtn.textContent = 'Uploading...';
        statusMsg.style.display = 'none';

        try {
          await uploadReceiptFile(order.order_number, file, ref);
          statusMsg.style.color = '#4ADE80';
          statusMsg.textContent = 'Receipt submitted! Owner will verify funds before dispatch.';
          statusMsg.style.display = 'block';
          uploadBtn.textContent = 'Submitted';
        } catch (uploadErr) {
          uploadBtn.disabled = false;
          uploadBtn.textContent = 'Submit Payment Proof';
          statusMsg.style.color = '#F87171';
          statusMsg.textContent = uploadErr.message || 'Failed to submit receipt.';
          statusMsg.style.display = 'block';
        }
      });
    }
  }

  function open(prefillOrderNumber = '', prefillCode = '') {
    overlay.open();
    if (prefillOrderNumber && orderNumInput) {
      orderNumInput.value = String(prefillOrderNumber).trim().toUpperCase();
    }
    if (prefillCode && codeInput) {
      codeInput.value = String(prefillCode).trim();
    }
    if (prefillOrderNumber && prefillCode) {
      performLookup(prefillOrderNumber, prefillCode);
    } else if (prefillOrderNumber) {
      performLookup(prefillOrderNumber, '', { silentOnFail: true });
    }
  }

  function close() {
    overlay.close();
  }

  const overlay = createOverlay({ element: modal, onClose: () => onClose?.() });

  modal.querySelector('.drawer-backdrop').addEventListener('click', close);
  modal.querySelector('#tracking-close-btn').addEventListener('click', close);

  return {
    element: modal,
    open,
    close,
  };
}
