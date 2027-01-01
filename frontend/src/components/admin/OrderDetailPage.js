import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { formatPkr, parseCatalogPkr } from '../../utils/money.js';
import { fmtDateTimeText, fmtPhoneText, fmtLabelText } from '../../utils/adminFormat.js';
import { adminPath, storefrontHomeUrl } from '../../utils/adminRouting.js';
import {
  fetchAdminOrderDetail,
  confirmSupplierAcceptance,
  confirmSupplierPickup,
  fetchPaymentInstructionsPreview,
  markPaymentInstructionsSent,
  resolvePaymentReview,
  verifyOrderPayment,
  rejectOrderPayment,
  updateAdminShipmentStatus,
  initiateOrderRto,
  receiveOrderRto,
  inspectAndRestockRtoOrder,
  previewLegacyShipmentStock,
  reconcileLegacyShipmentStock,
  cancelOrder,
  recoverAdminOrderAccess,
  revokeAdminOrderAccess,
} from '../../utils/api.js';
import { mountFundsReview, mountAccessRecovery } from './OrderEvidence.js';

function formatDateTime(val) {
  return fmtDateTimeText(val);
}

function formatWhatsAppUrl(phone, text = '') {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return '#';
  const intl = digits.startsWith('0') ? `92${digits.slice(1)}` : digits;
  return text ? `https://wa.me/${intl}?text=${encodeURIComponent(text)}` : `https://wa.me/${intl}`;
}

function buildCustomerTrackingMessage(order, accessCode, trackingLink, shipment = null) {
  const lines = [
    `Assalam-o-Alaikum ${order.customer_name || 'Customer'},`,
    `Here are your private AlphaZee order details:`,
    `Order Number: ${order.order_number}`,
    `Sign in with your email and password to view live updates: ${trackingLink}`,
  ];
  if (shipment?.tracking_number) {
    lines.push(`Courier: ${shipment.courier_name || shipment.courier_code} (${shipment.tracking_number})`);
  }
  if (accessCode) {
    lines.push(`Legacy Access Code: ${accessCode}`);
  }
  lines.push('Thank you for shopping with AlphaZee!');
  return lines.join('\n');
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

function receiptLink(receipt) {
  if (/^\/api\/v1\/orders\/[^/]+\/payment-evidence\/[a-f0-9]{64}$/.test(receipt?.receipt_image_url || '')) {
    return `/api/v1/admin/orders/payment-evidence/${encodeURIComponent(receipt.id)}`;
  }
  return sanitizeMediaUrl(receipt?.receipt_image_url, '');
}

function buildStepperSteps(order) {
  const status = String(order.order_status || '').toLowerCase();
  const primaryShipment = (order.shipments || []).find(s => !s.replacement_return_id) || order.shipments?.[0] || null;
  const terminalStatus = status === 'cancelled'
    ? { key: 'cancelled', label: 'Cancelled', time: order.hold_released_at || null, state: 'is-danger' }
    : status === 'rto'
      ? { key: 'rto', label: 'RTO', time: primaryShipment?.rto_restocked_at || null, state: 'is-amber' }
      : { key: 'delivered', label: 'Delivered', time: primaryShipment?.delivered_at || null, state: status === 'delivered' ? 'is-done' : 'is-pending' };

  const orderRank = { placed: 1, confirmed: 2, dispatched: 3, delivered: 4, rto: 4, cancelled: 4 };
  const rank = orderRank[status] || 1;

  const steps = [
    {
      key: 'placed',
      label: 'Placed',
      time: order.placed_at,
      state: rank > 1 ? 'is-done' : 'is-active',
    },
    {
      key: 'confirmed',
      label: 'Confirmed',
      time: order.supplier_confirmed_at,
      state: status === 'cancelled' && !order.supplier_confirmed_at
        ? 'is-skipped'
        : rank > 2 ? 'is-done' : (rank === 2 ? 'is-active' : 'is-pending'),
    },
    {
      key: 'dispatched',
      label: 'Dispatched',
      time: primaryShipment?.dispatched_at || null,
      state: (status === 'cancelled' && !primaryShipment?.dispatched_at)
        ? 'is-skipped'
        : rank > 3 ? 'is-done' : (rank === 3 ? 'is-active' : 'is-pending'),
    },
    terminalStatus,
  ];
  return steps;
}

function buildTimelineEvents(order) {
  const events = [];
  if (order.placed_at) {
    events.push({ at: order.placed_at, label: 'Order Placed', detail: `Order ${order.order_number} placed via ${order.payment_method}` });
  }
  if (order.supplier_confirmed_at) {
    events.push({ at: order.supplier_confirmed_at, label: 'Supplier Confirmed', detail: order.supplier_notes || 'Supplier fulfillment accepted' });
  }
  if (order.supplier_picked_up_at) {
    events.push({ at: order.supplier_picked_up_at, label: 'Stock Picked Up', detail: 'Physical goods collected from supplier' });
  }
  if (order.payment_instructions_sent_at) {
    events.push({
      at: order.payment_instructions_sent_at,
      label: 'Bank Instructions Sent',
      detail: [order.payment_instructions_channel ? `via ${order.payment_instructions_channel}` : '', order.payment_instructions_reference || ''].filter(Boolean).join(' · ') || 'Payment instructions handed off',
    });
  }
  for (const r of order.receipts || []) {
    if (r.uploaded_at) {
      events.push({ at: r.uploaded_at, label: 'Payment Proof Uploaded', detail: r.bank_reference ? `Ref: ${r.bank_reference}` : 'Receipt uploaded' });
    }
    if (r.verified_at) {
      events.push({ at: r.verified_at, label: 'Receipt Verified', detail: r.bank_reference ? `Ref: ${r.bank_reference}` : 'Receipt marked verified' });
    }
  }
  if (order.payment_verified_at) {
    events.push({ at: order.payment_verified_at, label: 'Payment Verified', detail: 'Cleared funds confirmed by owner' });
  }
  if (order.payment_review_started_at) {
    events.push({ at: order.payment_review_started_at, label: 'Payment Review Started', detail: order.payment_review_note || 'Bank transfer hold review triggered' });
  }
  if (order.payment_reviewed_at) {
    events.push({ at: order.payment_reviewed_at, label: 'Payment Review Resolved', detail: order.payment_review_note || `Review status: ${order.payment_review_status}` });
  }
  if (order.hold_released_at) {
    events.push({ at: order.hold_released_at, label: 'Stock Hold Released', detail: 'Inventory hold released' });
  }
  for (const s of order.shipments || []) {
    if (s.dispatched_at) {
      events.push({ at: s.dispatched_at, label: `Dispatched (${s.courier_name || s.courier_code})`, detail: `Tracking: ${s.tracking_number}` });
    }
    if (s.delivered_at) {
      events.push({ at: s.delivered_at, label: 'Delivered', detail: `Shipment ${s.tracking_number} delivered` });
    }
    if (s.rto_restocked_at) {
      events.push({ at: s.rto_restocked_at, label: 'RTO Restocked', detail: `Shipment ${s.tracking_number} inspected & restocked` });
    }
  }
  for (const ret of order.returns || []) {
    if (ret.created_at) {
      events.push({ at: ret.created_at, label: `Return (${ret.status})`, detail: ret.reason || `Return #${ret.id}` });
    }
  }
  return events.sort((a, b) => new Date(b.at) - new Date(a.at));
}

function getPrimaryAction(order) {
  const isBank = order.payment_method === 'bank_transfer';
  const isEasypaisa = order.payment_method === 'easypaisa';
  const isPrepaid = isBank || isEasypaisa;
  const isPaid = order.payment_status === 'verified';
  const isCancelled = order.order_status === 'cancelled';
  const shipment = (order.shipments || []).find(s => !s.replacement_return_id) || null;

  if (isEasypaisa && !isPaid && !isCancelled) {
    return { cls: 'btn-verify-easypaisa-scroll', label: 'Verify EasyPaisa', attrs: '' };
  }
  if (order.order_status === 'placed' && !isCancelled) {
    return { cls: 'btn-confirm-supplier', label: 'Confirm Supplier', attrs: `data-order-id="${escapeHtml(order.id)}"` };
  }
  if (isBank && !isPaid && !isCancelled && order.payment_review_status === 'required') {
    return { cls: 'btn-resolve-payment', label: 'Resolve Payment Review', attrs: `data-order-id="${escapeHtml(order.id)}"` };
  }
  if (isBank && !isPaid && !isCancelled && order.order_status === 'confirmed' && !order.payment_instructions_sent_at) {
    return { cls: 'btn-prepare-instructions', label: 'Prepare Bank Instructions', attrs: `data-order-id="${escapeHtml(order.id)}"` };
  }
  if (isBank && !isPaid && !isCancelled) {
    return { cls: 'btn-verify-payment', label: 'Verify Payment', attrs: `data-order-id="${escapeHtml(order.id)}"` };
  }
  if (order.order_status === 'confirmed' && !shipment && !isCancelled && (!isPrepaid || isPaid)) {
    return { cls: 'btn-dispatch-order', label: 'Dispatch Courier', attrs: `data-order-id="${escapeHtml(order.id)}"` };
  }
  if (order.order_status === 'dispatched' && shipment && shipment.stock_reconciliation_status !== 'legacy_review') {
    return { cls: 'btn-mark-delivered', label: 'Mark Delivered', attrs: `data-shipment-id="${escapeHtml(shipment.id)}"` };
  }
  return null;
}

export function mountOrderDetailPage(container, orderId, context = {}) {
  const {
    isCurrent = () => true,
    onBackToOrders = () => {},
    onOpenCustomer = () => {},
    onOpenProduct = () => {},
    onOpenSupplier = () => {},
    onOpenDispatch = () => {},
    onOpenSettlement = () => {},
    showAlert = () => {},
  } = context;

  let destroyed = false;
  let currentOrder = null;
  let lightboxUrl = null;
  let actionFeedback = '';
  let issuedAccessCode = '';
  let issuingAccessCode = false;

  const isAlive = () => !destroyed && isCurrent();

  function renderLoading() {
    container.innerHTML = '<div class="ord-detail-loading">Loading order details…</div>';
  }

  function renderError(message) {
    container.innerHTML = `
      <div class="ord-detail-workspace">
        <div class="ord-detail-error-card">
          <p>${escapeHtml(message || 'Unable to load order details.')}</p>
          <div class="ord-detail-error-actions">
            <button type="button" class="btn btn-secondary" id="ord-detail-back-btn">Back to Orders</button>
            <button type="button" class="btn btn-primary" id="ord-detail-retry-btn">Retry</button>
          </div>
        </div>
      </div>
    `;
    container.querySelector('#ord-detail-back-btn')?.addEventListener('click', () => onBackToOrders());
    container.querySelector('#ord-detail-retry-btn')?.addEventListener('click', () => load());
  }

  function renderOrder(order) {
    if (!isAlive()) return;
    currentOrder = order;

    const isBank = order.payment_method === 'bank_transfer';
    const isEasypaisa = order.payment_method === 'easypaisa';
    const isPaid = order.payment_status === 'verified';
    const latestEpReceipt = isEasypaisa && (order.receipts || []).length
      ? [...order.receipts].sort((a, b) => new Date(b.uploaded_at) - new Date(a.uploaded_at))[0]
      : null;
    const latestEpUrl = latestEpReceipt && !latestEpReceipt.evidence_purged_at ? receiptLink(latestEpReceipt) : null;
    const epFraudAlerts = Array.isArray(order.payment_fraud_alerts) ? order.payment_fraud_alerts : [];
    const isDelivered = order.order_status === 'delivered';
    const isCancelled = order.order_status === 'cancelled';
    const shipment = (order.shipments || []).find(s => !s.replacement_return_id) || null;
    const hasShipment = Boolean(shipment);

    const primaryAction = getPrimaryAction(order);
    const steps = buildStepperSteps(order);
    const timeline = buildTimelineEvents(order);
    const custSummary = order.customer_summary || null;
    const fullAddress = [
      order.shipping_address_line1,
      order.shipping_address_line2,
      order.shipping_city,
      order.shipping_province,
      order.shipping_postal_code,
    ].filter(Boolean).join(', ');
    const shippingRule = order.shipping_rule_snapshot || null;
    const storeBase = storefrontHomeUrl();
    const pdpBase = storeBase.endsWith('/') ? storeBase : `${storeBase}/`;
    const trackingBase = storeBase.replace(/\/+$/, '');
    const trackingLink = `${trackingBase}/account/orders/${encodeURIComponent(order.order_number || '')}`;
    const accessSummary = order.access_summary || null;
    const activeGrantCount = accessSummary?.active_grant_count ?? 0;
    const shareMessage = issuedAccessCode
      ? buildCustomerTrackingMessage(order, issuedAccessCode, trackingLink, shipment)
      : '';
    const waShareUrl = issuedAccessCode
      ? formatWhatsAppUrl(order.customer_phone, shareMessage)
      : formatWhatsAppUrl(order.customer_phone);
    const emailSubject = `AlphaZee Order Tracking — ${order.order_number || ''}`;
    const emailShareUrl = order.customer_email
      ? `mailto:${encodeURIComponent(order.customer_email)}?subject=${encodeURIComponent(emailSubject)}&body=${encodeURIComponent(shareMessage)}`
      : `mailto:?subject=${encodeURIComponent(emailSubject)}&body=${encodeURIComponent(shareMessage)}`;

    const totalMinor = order.total?.minor ?? 0;
    const acqCostMinor = order.total_acquisition_cost_minor;
    const estContribMinor = order.estimated_contribution_minor;

    container.innerHTML = `
      <div class="ord-detail-workspace">
        ${actionFeedback ? `<div class="ord-detail-toast" role="status">${escapeHtml(actionFeedback)}</div>` : ''}

        <header class="ord-detail-header">
          <div class="ord-detail-header-left">
            <button type="button" class="btn btn-secondary btn-sm ord-detail-back-btn" id="ord-detail-back-btn" data-tooltip="Back to Orders list" title="Back to Orders" aria-label="Back to Orders">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
              <span>Orders</span>
            </button>
            <div class="ord-detail-title-group">
              <div class="ord-detail-title-row">
                <h2 class="ord-detail-title">${escapeHtml(order.order_number || order.id)}</h2>
                <button type="button" class="ord-action-btn" id="ord-detail-copy-number" data-tooltip="Copy order number" title="Copy order number" aria-label="Copy order number">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                </button>
                <span class="ord-status-badge is-${escapeHtml(order.order_status)}">
                  <span class="ord-pill-dot ord-dot-${escapeHtml(order.order_status)}"></span>
                  ${escapeHtml(order.order_status)}
                </span>
                <span class="ord-pay-badge is-${isPaid ? 'verified' : 'pending'}">
                  ${escapeHtml(order.payment_method)} · ${escapeHtml(order.payment_status)}
                </span>
              </div>
              <div class="ord-detail-submeta">
                Placed ${escapeHtml(formatDateTime(order.placed_at))}
                ${order.idempotency_key ? ` · Key ${escapeHtml(order.idempotency_key.slice(0, 12))}` : ''}
              </div>
            </div>
          </div>

          <div class="ord-detail-header-actions">
            ${primaryAction ? `<button type="button" class="btn btn-primary btn-sm ${primaryAction.cls}" ${primaryAction.attrs}>${escapeHtml(primaryAction.label)}</button>` : ''}
            <div class="ord-action-group">
              <button type="button" class="ord-action-btn" id="ord-detail-refresh-btn" data-tooltip="Refresh order" title="Refresh order" aria-label="Refresh order">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
              </button>
              <button type="button" class="ord-action-btn is-sky btn-recover-order-access" data-order-id="${escapeHtml(order.id)}" data-tooltip="Recover customer access code" title="Recover customer access code" aria-label="Recover customer access code">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></svg>
              </button>
              <button type="button" class="ord-action-btn btn-revoke-order-access" data-order-id="${escapeHtml(order.id)}" data-tooltip="Revoke customer access session" title="Revoke customer access session" aria-label="Revoke customer access session">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m4.93 4.93 14.14 14.14"/></svg>
              </button>
              ${order.order_status === 'confirmed' && !order.supplier_picked_up_at ? `
                <button type="button" class="ord-action-btn is-sky btn-confirm-pickup" data-order-id="${escapeHtml(order.id)}" data-tooltip="Record physical stock pickup" title="Record physical stock pickup" aria-label="Record physical stock pickup">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 16h6"/><path d="M19 13v6"/><path d="M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/></svg>
                </button>
              ` : ''}
              ${isBank && !isPaid && !isCancelled && order.payment_review_status !== 'required' ? `
                <button type="button" class="ord-action-btn is-green btn-verify-payment" data-order-id="${escapeHtml(order.id)}" data-tooltip="Verify bank transfer funds" title="Verify bank transfer funds" aria-label="Verify bank transfer funds">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/></svg>
                </button>
              ` : ''}
              ${isBank && order.order_status === 'confirmed' && !isPaid && !order.payment_instructions_sent_at && order.payment_review_status !== 'required' ? `
                <button type="button" class="ord-action-btn is-amber btn-prepare-instructions" data-order-id="${escapeHtml(order.id)}" data-tooltip="Prepare bank payment instructions" title="Prepare bank payment instructions" aria-label="Prepare bank payment instructions">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
                </button>
              ` : ''}
              ${isBank && order.order_status === 'confirmed' && order.payment_status === 'pending' ? `
                <button type="button" class="ord-action-btn is-amber btn-resolve-payment" data-order-id="${escapeHtml(order.id)}" data-tooltip="Review funds before releasing stock" title="Review funds before releasing stock" aria-label="Review funds before releasing stock">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
                </button>
              ` : ''}
              ${shipment?.stock_reconciliation_status === 'legacy_review' ? `
                <button type="button" class="ord-action-btn is-amber btn-reconcile-stock" data-shipment-id="${escapeHtml(shipment.id)}" data-tooltip="Review legacy stock allocations" title="Review legacy stock allocations" aria-label="Review legacy stock allocations">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>
                </button>
              ` : ''}
              ${order.order_status === 'dispatched' && shipment?.stock_reconciliation_status !== 'legacy_review' ? `
                ${shipment?.status === 'dispatched' ? `
                  <button type="button" class="ord-action-btn is-indigo btn-update-shipment" data-shipment-id="${escapeHtml(shipment.id)}" data-next="in_transit" data-tooltip="Mark in transit" title="Mark in transit" aria-label="Mark in transit">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 16 16 12 12 8"/><line x1="8" x2="16" y1="12" y2="12"/></svg>
                  </button>
                ` : ''}
                ${['dispatched', 'in_transit'].includes(shipment?.status) ? `
                  <button type="button" class="ord-action-btn is-indigo btn-update-shipment" data-shipment-id="${escapeHtml(shipment.id)}" data-next="out_for_delivery" data-tooltip="Mark out for delivery" title="Mark out for delivery" aria-label="Mark out for delivery">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>
                  </button>
                ` : ''}
                <button type="button" class="ord-action-btn is-amber btn-rto-order" data-order-id="${escapeHtml(order.id)}" data-tooltip="Initiate RTO (Return to Origin)" title="Initiate RTO" aria-label="Initiate RTO">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
                </button>
              ` : ''}
              ${shipment?.cod_amount_minor > 0 && (shipment.status === 'delivered' || shipment.delivered_at) ? `
                <button type="button" class="ord-action-btn is-green btn-remit-order" data-shipment-id="${escapeHtml(shipment.id)}" data-tooltip="COD Settlement (${escapeHtml(formatPkr(shipment.settlement_outstanding_minor))})" title="COD Settlement" aria-label="COD Settlement">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/></svg>
                </button>
              ` : ''}
              ${order.order_status === 'rto' && shipment?.status === 'rto_initiated' && shipment.stock_reconciliation_status !== 'legacy_review' ? `
                <button type="button" class="ord-action-btn is-rose btn-rto-receive" data-order-id="${escapeHtml(order.id)}" data-tooltip="Confirm RTO parcel in quarantine" title="Confirm RTO receipt" aria-label="Confirm RTO receipt">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
                </button>
              ` : ''}
              ${order.order_status === 'rto' && shipment && shipment.status === 'rto_delivered' && shipment.stock_reconciliation_status !== 'legacy_review' && !shipment.rto_restocked_at ? `
                <button type="button" class="ord-action-btn is-cyan btn-rto-inspect" data-order-id="${escapeHtml(order.id)}" data-tooltip="Inspect & restock RTO units" title="Inspect & restock RTO units" aria-label="Inspect & restock RTO units">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/></svg>
                </button>
              ` : ''}
              ${!isCancelled && !isDelivered && order.order_status !== 'dispatched' && order.order_status !== 'rto' && !(isBank && (isPaid || order.order_status === 'confirmed' || order.payment_instructions_sent_at || order.payment_deadline_at || order.receipts?.length || order.payment_review_status === 'required')) ? `
                <button type="button" class="ord-action-btn is-rose btn-cancel-order" data-order-id="${escapeHtml(order.id)}" data-tooltip="Cancel order & release stock" title="Cancel order" aria-label="Cancel order">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>
                </button>
              ` : ''}
            </div>
          </div>
        </header>

        <div id="ord-detail-workflow-panel" class="ord-detail-workflow-panel" role="region" aria-live="polite"></div>

        <section class="ord-detail-stepper" aria-label="Fulfillment progress">
          ${steps.map((s, idx) => `
            <div class="ord-detail-step ${s.state}">
              <div class="ord-detail-step-dot">${idx + 1}</div>
              <div class="ord-detail-step-meta">
                <span class="ord-detail-step-label">${escapeHtml(s.label)}</span>
                <span class="ord-detail-step-time">${s.time ? escapeHtml(formatDateTime(s.time)) : 'Pending'}</span>
              </div>
            </div>
          `).join('')}
        </section>

        <div class="ord-detail-grid">
          <div class="ord-detail-main-col">
            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Ordered Products</h3>
                <span class="ord-detail-count-pill">${(order.lines || []).length} ${(order.lines || []).length === 1 ? 'item' : 'items'}</span>
              </div>
              <div class="ord-detail-lines">
                ${(order.lines || []).map(line => {
                  const thumbUrl = sanitizeMediaUrl(line.image_url, '');
                  const pdpHref = line.product_slug ? `${pdpBase}product/${encodeURIComponent(line.product_slug)}` : '';
                  const supHref = line.supplier_handle ? adminPath(`suppliers/${encodeURIComponent(line.supplier_handle)}`) : '';
                  return `
                    <article class="ord-detail-line-item">
                      <div class="ord-detail-line-thumb-wrap">
                        ${thumbUrl
                          ? `<img class="ord-detail-line-thumb" src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(line.product_title)}" width="64" height="80" loading="lazy">`
                          : '<div class="ord-detail-line-thumb ord-detail-line-thumb-empty" aria-hidden="true">No photo</div>'}
                      </div>
                      <div class="ord-detail-line-body">
                        <div class="ord-detail-line-title-row">
                          ${line.product_id
                            ? `<button type="button" class="ord-detail-link-btn ord-detail-product-btn" data-product-id="${escapeHtml(line.product_id)}">${escapeHtml(line.product_title)}</button>`
                            : `<strong class="ord-detail-product-name">${escapeHtml(line.product_title)}</strong>`}
                          ${pdpHref ? `<a class="ord-detail-ext-link" href="${escapeHtml(pdpHref)}" target="_blank" rel="noopener noreferrer" data-tooltip="View on storefront" title="View on storefront" aria-label="View on storefront">↗</a>` : ''}
                        </div>
                        <div class="ord-detail-line-specs">
                          <span>SKU: <code>${escapeHtml(line.variant_sku || '—')}</code></span>
                          ${line.size ? `<span>Size: ${escapeHtml(line.size)}</span>` : ''}
                          ${line.color ? `<span>Color: ${escapeHtml(line.color)}</span>` : ''}
                          ${line.fulfillment_kind && line.fulfillment_kind !== 'original' ? `<span class="ord-detail-mini-badge">${escapeHtml(line.fulfillment_kind)}</span>` : ''}
                        </div>
                        <div class="ord-detail-line-ops">
                          ${line.supplier_handle
                            ? `<a class="ord-detail-supplier-link" href="${escapeHtml(supHref)}" data-supplier-handle="${escapeHtml(line.supplier_handle)}">Supplier: ${escapeHtml(line.supplier_name || line.supplier_handle)}</a>`
                            : (line.supplier_name ? `<span>Supplier: ${escapeHtml(line.supplier_name)}</span>` : '<span>Supplier: AlphaZee / Unlinked</span>')}
                          ${line.reservation_stage ? `<span class="ord-detail-mini-badge">Stage: ${escapeHtml(line.reservation_stage)}${line.reservation_quantity != null ? ` (${line.reservation_quantity})` : ''}</span>` : ''}
                          ${line.legacy_stock_hold ? '<span class="ord-detail-mini-badge is-amber">Legacy hold</span>' : ''}
                          ${line.ownership_source ? `<span class="ord-detail-mini-badge">${escapeHtml(line.ownership_source)}</span>` : ''}
                        </div>
                      </div>
                      <div class="ord-detail-line-pricing">
                        <div class="ord-detail-line-qty">${line.quantity} × ${escapeHtml(line.unit_price?.formatted || '')}</div>
                        <div class="ord-detail-line-total">${escapeHtml(line.line_total?.formatted || '')}</div>
                        ${line.unit_cost_minor != null ? `<div class="ord-detail-line-cost">Cost: ${escapeHtml(formatPkr(line.unit_cost_minor))} / unit${line.acquisition_cost_minor != null ? ` (${escapeHtml(formatPkr(line.acquisition_cost_minor))} total)` : ''}</div>` : ''}
                      </div>
                    </article>
                  `;
                }).join('') || '<p class="ord-detail-muted">No line items recorded.</p>'}
              </div>
            </section>

            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Financials &amp; Estimated Contribution</h3>
              </div>
              <dl class="ord-detail-dl">
                <div><dt>Subtotal</dt><dd>${escapeHtml(order.subtotal?.formatted || formatPkr(0))}</dd></div>
                ${(order.discount_amount?.minor || 0) > 0 ? `<div><dt>Discount ${order.coupon_code ? `(${escapeHtml(order.coupon_code)})` : ''}</dt><dd class="is-amber">−${escapeHtml(order.discount_amount.formatted)}</dd></div>` : ''}
                <div><dt>Shipping Fee</dt><dd>${escapeHtml(order.shipping_fee?.formatted || formatPkr(0))}</dd></div>
                <div class="is-total"><dt>Order Total</dt><dd>${escapeHtml(order.total?.formatted || formatPkr(totalMinor))}</dd></div>
                <div><dt>Acquisition Cost (COGS)</dt><dd>${acqCostMinor != null ? escapeHtml(formatPkr(acqCostMinor)) : '—'}</dd></div>
                ${(order.outbound_shipping_cost_minor || 0) > 0 ? `<div><dt>Outbound Courier Cost</dt><dd>−${escapeHtml(formatPkr(order.outbound_shipping_cost_minor))}</dd></div>` : ''}
                ${(order.rto_courier_cost_minor || 0) > 0 ? `<div><dt>RTO Courier Cost</dt><dd>−${escapeHtml(formatPkr(order.rto_courier_cost_minor))}</dd></div>` : ''}
                ${(order.extra_return_freight_minor || 0) > 0 ? `<div><dt>Return Transport Freight</dt><dd>−${escapeHtml(formatPkr(order.extra_return_freight_minor))}</dd></div>` : ''}
                ${(order.damaged_writeoff_minor || 0) > 0 ? `<div><dt>Damaged Stock Write-Off</dt><dd>−${escapeHtml(formatPkr(order.damaged_writeoff_minor))}</dd></div>` : ''}
                ${(order.refunded_sales_minor || 0) > 0 ? `<div><dt>Completed Return Refund</dt><dd>−${escapeHtml(formatPkr(order.refunded_sales_minor))}</dd></div>` : ''}
                ${(order.returned_cogs_minor || 0) > 0 ? `<div><dt>Restocked COGS Reversal</dt><dd>+${escapeHtml(formatPkr(order.returned_cogs_minor))}</dd></div>` : ''}
                ${(order.attributed_overhead_minor || 0) > 0 ? `<div><dt>Attributed Overhead</dt><dd>−${escapeHtml(formatPkr(order.attributed_overhead_minor))}</dd></div>` : ''}
                <div class="is-contrib"><dt>Estimated Contribution</dt><dd>${estContribMinor != null ? escapeHtml(formatPkr(estContribMinor)) : '—'}</dd></div>
              </dl>
              <p class="ord-detail-disclaimer">Estimated contribution before overhead — matches Reports &amp; Analytics order economics; not final audited net profit.</p>
            </section>

            ${isEasypaisa ? `
              <section class="ord-detail-card" id="ep-admin-verify-card" style="border: 1px solid ${epFraudAlerts.length ? 'rgba(239, 68, 68, 0.5)' : isPaid ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.45)'};">
                <div class="ord-detail-card-head">
                  <h3>EasyPaisa Manual Verification</h3>
                  <span class="ord-pay-badge is-${isPaid ? 'verified' : 'pending'}">${escapeHtml(order.payment_status)}</span>
                </div>
                ${epFraudAlerts.length ? `
                  <div style="background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.4); border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; color: #FCA5A5; font-size: 0.8125rem;">
                    <strong>Anti-Fraud Alert</strong>
                    ${epFraudAlerts.map(a => `<div style="margin-top: 4px;">${escapeHtml(a.message)}</div>`).join('')}
                  </div>
                ` : ''}
                ${order.payment_account_number_snapshot ? `
                  <div style="font-size: 0.8125rem; color: var(--admin-text-secondary); margin-bottom: 12px;">
                    Customer instructed to pay: <strong>${escapeHtml(order.payment_account_title_snapshot || 'AlphaZee')}</strong> (${escapeHtml(order.payment_account_number_snapshot)}) · Amount: <strong class="price-tabular">${escapeHtml(order.total?.formatted || formatPkr(totalMinor))}</strong>
                  </div>
                ` : ''}
                ${latestEpReceipt ? `
                  <div class="ord-detail-receipt-card" style="margin-bottom: 12px;">
                    ${latestEpUrl
                      ? `<button type="button" class="ord-detail-receipt-thumb-btn" data-lightbox-url="${escapeHtml(latestEpUrl)}" data-tooltip="Zoom EasyPaisa screenshot" aria-label="Zoom EasyPaisa screenshot"><img src="${escapeHtml(latestEpUrl)}" alt="EasyPaisa screenshot" loading="lazy"></button>`
                      : `<div class="ord-detail-receipt-missing">${latestEpReceipt.evidence_purged_at ? 'Purged after 5-day retention' : 'No preview'}</div>`}
                    <div class="ord-detail-receipt-meta">
                      <div>
                        <strong>TID:</strong> <code>${escapeHtml(latestEpReceipt.bank_reference || '—')}</code>
                        ${latestEpReceipt.bank_reference ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-copy-ep-tid" data-tid="${escapeHtml(latestEpReceipt.bank_reference)}" style="margin-left: 6px; padding: 2px 8px; font-size: 0.7rem;">Copy</button>` : ''}
                      </div>
                      <div><strong>Sender Name:</strong> ${escapeHtml(latestEpReceipt.sender_name || (latestEpReceipt.evidence_purged_at ? 'Purged (5-day retention)' : '—'))}</div>
                      <div><strong>Sender Account:</strong> ${escapeHtml(latestEpReceipt.sender_account || (latestEpReceipt.evidence_purged_at ? 'Purged (5-day retention)' : '—'))}</div>
                      ${latestEpReceipt.sender_note ? `<div><strong>Note:</strong> ${escapeHtml(latestEpReceipt.sender_note)}</div>` : ''}
                      <div class="ord-detail-muted">Uploaded ${escapeHtml(formatDateTime(latestEpReceipt.uploaded_at))}${latestEpReceipt.evidence_expires_at && !latestEpReceipt.evidence_purged_at ? ` · Retained until ${escapeHtml(formatDateTime(latestEpReceipt.evidence_expires_at))}` : ''}</div>
                    </div>
                  </div>
                ` : '<p class="ord-detail-muted" style="margin-bottom: 12px;">No EasyPaisa screenshot uploaded yet.</p>'}
                ${!isPaid && !isCancelled && order.payment_status === 'pending' ? `
                  <div style="display: flex; flex-direction: column; gap: 10px; padding-top: 10px; border-top: 1px solid var(--admin-border);">
                    <label style="display: flex; align-items: center; gap: 8px; font-size: 0.8125rem; cursor: pointer;">
                      <input type="checkbox" id="ep-admin-funds-checked">
                      <span>I verified this exact amount (${escapeHtml(order.total?.formatted || formatPkr(totalMinor))}) &amp; TID in my EasyPaisa app.</span>
                    </label>
                    ${order.order_status === 'placed' ? `
                      <label style="display: flex; align-items: center; gap: 8px; font-size: 0.8125rem; cursor: pointer;">
                        <input type="checkbox" id="ep-admin-confirm-order" checked>
                        <span>Also confirm order &amp; move stock to Confirmed (ready for dispatch).</span>
                      </label>
                    ` : ''}
                    <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center;">
                      <button type="button" class="btn btn-primary btn-sm" id="btn-ep-verify-confirm">Verify Payment &amp; Confirm Order</button>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-ep-toggle-reject">Reject Proof…</button>
                    </div>
                    <div id="ep-reject-panel" hidden>
                      <div style="padding: 12px; border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 6px; display: flex; flex-direction: column; gap: 8px;">
                      <label style="font-size: 0.75rem; color: var(--admin-text-secondary);">Reason for customer / audit log
                        <input type="text" id="ep-reject-reason" class="admin-input" maxlength="300" placeholder="e.g. Screenshot blurry / TID not found in EasyPaisa app" style="width: 100%; margin-top: 4px;">
                      </label>
                      <div style="display: flex; flex-wrap: wrap; gap: 8px;">
                        <button type="button" class="btn btn-secondary btn-sm" id="btn-ep-request-reupload">Request New Screenshot</button>
                        <button type="button" class="btn btn-danger btn-sm" id="btn-ep-reject-cancel">Reject &amp; Cancel Order (Release Stock)</button>
                      </div>
                      </div>
                    </div>
                  </div>
                ` : ''}
              </section>
            ` : ''}

            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Payment &amp; Receipts</h3>
              </div>
              <dl class="ord-detail-dl">
                <div><dt>Method</dt><dd>${escapeHtml(order.payment_method)}</dd></div>
                <div><dt>Status</dt><dd>${escapeHtml(order.payment_status)}</dd></div>
                ${order.payment_deadline_at ? `<div><dt>Transfer Deadline</dt><dd class="is-amber">${escapeHtml(formatDateTime(order.payment_deadline_at))}</dd></div>` : ''}
                ${order.payment_instructions_sent_at ? `<div><dt>Instructions Sent</dt><dd>${escapeHtml(formatDateTime(order.payment_instructions_sent_at))}${order.payment_instructions_channel ? ` via ${escapeHtml(order.payment_instructions_channel)}` : ''}${order.payment_instructions_reference ? ` (${escapeHtml(order.payment_instructions_reference)})` : ''}</dd></div>` : ''}
                ${order.payment_review_status && order.payment_review_status !== 'none' ? `<div><dt>Payment Review</dt><dd class="is-amber">${escapeHtml(order.payment_review_status)}${order.payment_review_note ? ` — ${escapeHtml(order.payment_review_note)}` : ''}</dd></div>` : ''}
              </dl>
              ${order.bank_instructions ? `
                <div class="ord-detail-bank-box">
                  <strong>${escapeHtml(order.bank_instructions.bank_name)}</strong> · ${escapeHtml(order.bank_instructions.account_title)}<br>
                  Account: <code>${escapeHtml(order.bank_instructions.account_number)}</code> · IBAN: <code>${escapeHtml(order.bank_instructions.iban)}</code>
                </div>
              ` : ''}
              <div class="ord-detail-receipts">
                ${(order.receipts || []).map(r => {
                  const url = receiptLink(r);
                  return `
                    <div class="ord-detail-receipt-card">
                      ${url ? `<button type="button" class="ord-detail-receipt-thumb-btn" data-lightbox-url="${escapeHtml(url)}" data-tooltip="Zoom receipt" aria-label="Zoom receipt"><img src="${escapeHtml(url)}" alt="Payment receipt ${escapeHtml(r.bank_reference || r.id)}" loading="lazy"></button>` : '<div class="ord-detail-receipt-missing">No preview</div>'}
                      <div class="ord-detail-receipt-meta">
                        <div><strong>${escapeHtml(r.bank_reference || 'No bank reference')}</strong></div>
                        <div class="ord-detail-muted">Uploaded ${escapeHtml(formatDateTime(r.uploaded_at))}</div>
                        <div>${r.verified_at ? `<span class="ord-detail-mini-badge is-green">Verified ${escapeHtml(formatDateTime(r.verified_at))}</span>` : '<span class="ord-detail-mini-badge is-amber">Pending verification</span>'}</div>
                      </div>
                    </div>
                  `;
                }).join('') || '<p class="ord-detail-muted">No customer payment proof uploaded.</p>'}
              </div>
            </section>

            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Shipments, COD Settlement &amp; Returns</h3>
              </div>
              ${(order.shipments || []).length ? (order.shipments || []).map(s => `
                <div class="ord-detail-shipment-box">
                  <div class="ord-detail-shipment-top">
                    <strong>${escapeHtml(s.courier_name || s.courier_code)}</strong>
                    <code>${escapeHtml(s.tracking_number)}</code>
                    <span class="ord-detail-mini-badge">${escapeHtml(s.status)}</span>
                    ${s.replacement_return_id ? '<span class="ord-detail-mini-badge is-sky">Replacement</span>' : ''}
                  </div>
                  <div class="ord-detail-shipment-meta">
                    ${s.cod_amount_minor > 0 ? `<span>COD: ${escapeHtml(formatPkr(s.cod_amount_minor))}</span><span>Outstanding: ${escapeHtml(formatPkr(s.settlement_outstanding_minor))}</span><span>Remittance: ${escapeHtml(s.cod_remittance_status)}</span>` : '<span>Prepaid / Non-COD</span>'}
                    <span>Stock recon: ${escapeHtml(s.stock_reconciliation_status)}</span>
                  </div>
                  ${s.tracking_url ? `<a class="ord-detail-ext-link" href="${escapeHtml(sanitizeMediaUrl(s.tracking_url, '#'))}" target="_blank" rel="noopener noreferrer">Track parcel ↗</a>` : ''}
                </div>
              `).join('') : '<p class="ord-detail-muted">No shipments dispatched yet.</p>'}

              ${(order.returns || []).length ? `
                <div class="ord-detail-returns-list">
                  <h4>Returns / Exchanges</h4>
                  ${(order.returns || []).map(ret => `
                    <div class="ord-detail-return-row">
                      <span>${escapeHtml(ret.resolution_type || 'return')} · <strong>${escapeHtml(ret.status)}</strong></span>
                      ${ret.reason ? `<span class="ord-detail-muted">${escapeHtml(ret.reason)}</span>` : ''}
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            </section>
          </div>

          <aside class="ord-detail-side-col">
            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Customer &amp; COD Risk</h3>
                <div class="ord-detail-inline-actions">
                  <a class="ord-action-btn is-green" href="${escapeHtml(formatWhatsAppUrl(order.customer_phone))}" target="_blank" rel="noopener noreferrer" data-tooltip="WhatsApp customer" title="WhatsApp customer" aria-label="WhatsApp customer">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
                  </a>
                  <button type="button" class="ord-action-btn" id="ord-detail-copy-phone" data-tooltip="Copy phone number" title="Copy phone number" aria-label="Copy phone number">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                  </button>
                </div>
              </div>
              <div class="ord-detail-customer-head">
                ${custSummary?.customer_id
                  ? `<a class="ord-detail-customer-link" href="${escapeHtml(adminPath(`customers/${encodeURIComponent(custSummary.customer_id)}`))}" data-customer-id="${escapeHtml(custSummary.customer_id)}">${escapeHtml(order.customer_name)}</a>`
                  : `<strong>${escapeHtml(order.customer_name)}</strong>`}
                <div class="ord-detail-risk-badges">
                  ${custSummary?.is_vip ? '<span class="cust-badge is-vip">VIP</span>' : ''}
                  ${custSummary?.is_blacklisted ? '<span class="cust-badge is-watchlist">Blacklisted</span>' : ''}
                  ${custSummary?.reliability_pct != null ? `<span class="ord-detail-mini-badge">${escapeHtml(String(Math.round(Number(custSummary.reliability_pct))))}% reliable</span>` : ''}
                </div>
              </div>
              <div class="ord-detail-muted">${escapeHtml(order.customer_phone)}${order.customer_email ? ` · ${escapeHtml(order.customer_email)}` : ''}</div>
              ${custSummary ? `
                <div class="ord-detail-cust-stats">
                  <div><span>Total</span><strong>${custSummary.total_orders ?? 0}</strong></div>
                  <div><span>Delivered</span><strong>${custSummary.delivered_orders ?? 0}</strong></div>
                  <div><span>RTO</span><strong>${custSummary.rto_orders ?? 0}</strong></div>
                </div>
              ` : ''}
              ${order.customer_notes ? `<div class="ord-detail-note-quote">Delivery note: ${escapeHtml(order.customer_notes)}</div>` : ''}
            </section>

            <section class="ord-detail-card" id="ord-detail-tracking-card">
              <div class="ord-detail-card-head">
                <h3>Customer Tracking &amp; Access Code</h3>
                <span class="ord-detail-mini-badge ${activeGrantCount > 0 ? 'is-good' : ''}">
                  ${activeGrantCount > 0 ? `${activeGrantCount} active` : 'No active code'}
                </span>
              </div>
              <p class="ord-detail-muted" style="margin-bottom: 10px;">
                Customers view live order status by signing into their AlphaZee account. Share the direct order link below, or generate a legacy access code if needed.
              </p>
              <div class="ord-access-meta-row">
                <span class="ord-detail-muted">Customer Order Link</span>
                <div class="ord-access-link-wrap">
                  <code class="ord-access-link-code">${escapeHtml(trackingLink)}</code>
                  <button type="button" class="ord-action-btn" id="ord-access-copy-link" data-tooltip="Copy tracking link" title="Copy tracking link" aria-label="Copy tracking link">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                  </button>
                </div>
              </div>
              ${accessSummary?.latest_expires_at ? `
                <div class="ord-detail-muted" style="margin-bottom: 10px;">
                  Latest active code expires ${escapeHtml(formatDateTime(accessSummary.latest_expires_at))}
                </div>
              ` : ''}
              <div class="ord-access-gen-row">
                <input type="text" id="ord-access-note-input" class="ord-access-note-input" value="Verified customer tracking share" minlength="10" maxlength="500" aria-label="Verification note for issuing access code" placeholder="Verification reason (min 10 chars)" />
                <button type="button" class="btn btn-primary btn-sm" id="ord-access-generate-btn" ${issuingAccessCode ? 'disabled' : ''}>
                  ${issuingAccessCode ? 'Generating…' : (issuedAccessCode ? 'Regenerate Code' : 'Generate Access Code')}
                </button>
              </div>
              ${issuedAccessCode ? `
                <div class="ord-access-secret-box" role="region" aria-label="Generated private access code">
                  <div class="ord-access-secret-head">
                    <strong>Private Access Code (shown once)</strong>
                    <button type="button" class="invd-copy-btn" id="ord-access-clear-btn">Clear</button>
                  </div>
                  <div class="ord-access-code-row">
                    <code id="ord-access-code-value">${escapeHtml(issuedAccessCode)}</code>
                    <button type="button" class="btn btn-secondary btn-sm" id="ord-access-copy-code">Copy Code</button>
                  </div>
                  <div class="ord-access-share-actions">
                    <a class="btn btn-primary btn-sm" id="ord-access-send-wa" href="${escapeHtml(waShareUrl)}" target="_blank" rel="noopener noreferrer">WhatsApp Customer</a>
                    <a class="btn btn-secondary btn-sm" id="ord-access-send-email" href="${escapeHtml(emailShareUrl)}">Email Customer</a>
                    <button type="button" class="btn btn-secondary btn-sm" id="ord-access-copy-msg">Copy Message</button>
                  </div>
                </div>
              ` : ''}
              ${activeGrantCount > 0 ? `
                <div style="margin-top: 10px; display: flex; justify-content: flex-end;">
                  <button type="button" class="btn btn-secondary btn-sm btn-revoke-order-access" data-order-id="${escapeHtml(order.id)}">Revoke Active Codes</button>
                </div>
              ` : ''}
            </section>

            <section class="ord-detail-card">
              <div class="ord-detail-card-head">
                <h3>Shipping Address</h3>
                <button type="button" class="ord-action-btn" id="ord-detail-copy-address" data-tooltip="Copy full address" title="Copy full address" aria-label="Copy full address">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                </button>
              </div>
              <p class="ord-detail-address-text">${escapeHtml(fullAddress || '—')}</p>
              ${shippingRule ? `<div class="ord-detail-muted">Shipping rule: ${escapeHtml(typeof shippingRule === 'string' ? shippingRule : JSON.stringify(shippingRule))}</div>` : ''}
            </section>

            ${(order.utm_source || order.utm_medium || order.utm_campaign) ? `
              <section class="ord-detail-card">
                <div class="ord-detail-card-head"><h3>Ad Attribution</h3></div>
                <dl class="ord-detail-dl">
                  ${order.utm_source ? `<div><dt>Source</dt><dd>${escapeHtml(order.utm_source)}</dd></div>` : ''}
                  ${order.utm_medium ? `<div><dt>Medium</dt><dd>${escapeHtml(order.utm_medium)}</dd></div>` : ''}
                  ${order.utm_campaign ? `<div><dt>Campaign</dt><dd>${escapeHtml(order.utm_campaign)}</dd></div>` : ''}
                </dl>
              </section>
            ` : ''}

            <section class="ord-detail-card">
              <div class="ord-detail-card-head"><h3>Chronological Timeline</h3></div>
              <ul class="ord-detail-timeline">
                ${timeline.map(ev => `
                  <li class="ord-detail-timeline-item">
                    <div class="ord-detail-timeline-head">
                      <strong>${escapeHtml(ev.label)}</strong>
                      <span>${escapeHtml(formatDateTime(ev.at))}</span>
                    </div>
                    <div class="ord-detail-muted">${escapeHtml(ev.detail)}</div>
                  </li>
                `).join('') || '<li class="ord-detail-muted">No timeline events recorded.</li>'}
              </ul>
            </section>
          </aside>
        </div>

        ${lightboxUrl ? `
          <div id="ord-receipt-lightbox" class="ord-detail-lightbox" role="dialog" aria-modal="true" aria-label="Receipt preview">
            <button type="button" class="ord-detail-lightbox-close" id="ord-lightbox-close" aria-label="Close receipt preview">✕</button>
            <img src="${escapeHtml(lightboxUrl)}" alt="Zoomed payment receipt">
          </div>
        ` : ''}
      </div>
    `;

    bindEvents(order, fullAddress);
  }

  function bindEvents(order, fullAddress) {
    container.querySelector('#ord-detail-back-btn')?.addEventListener('click', () => onBackToOrders());
    container.querySelector('#ord-detail-refresh-btn')?.addEventListener('click', () => load());

    container.querySelector('#ord-detail-copy-number')?.addEventListener('click', async () => {
      await copyText(order.order_number || order.id).catch(() => {});
      actionFeedback = `Copied ${order.order_number || order.id}`;
      renderOrder(order);
    });
    container.querySelector('#ord-detail-copy-phone')?.addEventListener('click', async () => {
      await copyText(order.customer_phone || '').catch(() => {});
      actionFeedback = 'Copied customer phone';
      renderOrder(order);
    });
    container.querySelector('#ord-detail-copy-address')?.addEventListener('click', async () => {
      await copyText(fullAddress || '').catch(() => {});
      actionFeedback = 'Copied shipping address';
      renderOrder(order);
    });

    container.querySelectorAll('.ord-detail-product-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const productId = btn.getAttribute('data-product-id');
        if (productId) onOpenProduct(productId, order);
      });
    });

    container.querySelectorAll('.ord-detail-supplier-link').forEach(link => {
      link.addEventListener('click', event => {
        event.preventDefault();
        const handle = link.getAttribute('data-supplier-handle');
        if (handle) onOpenSupplier(handle);
      });
    });

    container.querySelectorAll('.ord-detail-customer-link').forEach(link => {
      link.addEventListener('click', event => {
        event.preventDefault();
        const customerId = link.getAttribute('data-customer-id');
        if (customerId) onOpenCustomer(customerId);
      });
    });

    container.querySelectorAll('.ord-detail-receipt-thumb-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        lightboxUrl = btn.getAttribute('data-lightbox-url') || null;
        renderOrder(order);
      });
    });

    const lightbox = container.querySelector('#ord-receipt-lightbox');
    if (lightbox) {
      lightbox.addEventListener('click', event => {
        if (event.target === lightbox || event.target?.id === 'ord-lightbox-close') {
          lightboxUrl = null;
          renderOrder(order);
        }
      });
      container.querySelector('#ord-lightbox-close')?.addEventListener('click', event => {
        event.stopPropagation?.();
        lightboxUrl = null;
        renderOrder(order);
      });
    }

    const workflowPanel = container.querySelector('#ord-detail-workflow-panel');

    container.querySelector('#ord-access-copy-link')?.addEventListener('click', () => {
      globalThis.navigator?.clipboard?.writeText?.(trackingLink).catch(() => {});
      actionFeedback = 'Tracking link copied.';
      renderOrder(order);
    });

    container.querySelector('#ord-access-generate-btn')?.addEventListener('click', async () => {
      const noteInput = container.querySelector('#ord-access-note-input');
      const note = (noteInput?.value || '').trim() || 'Verified customer tracking share';
      if (note.length < 10) {
        showAlert('Enter a verification note of at least 10 characters.');
        return;
      }
      issuingAccessCode = true;
      renderOrder(order);
      try {
        const res = await recoverAdminOrderAccess(order.id, note);
        issuedAccessCode = res.access_code || '';
        actionFeedback = 'Private access code generated. Share it directly via WhatsApp or Email.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Could not generate access code.');
      } finally {
        issuingAccessCode = false;
        if (currentOrder && isAlive()) renderOrder(currentOrder);
      }
    });

    container.querySelector('#ord-access-clear-btn')?.addEventListener('click', () => {
      issuedAccessCode = '';
      renderOrder(order);
    });

    container.querySelector('#ord-access-copy-code')?.addEventListener('click', () => {
      if (!issuedAccessCode) return;
      globalThis.navigator?.clipboard?.writeText?.(issuedAccessCode).catch(() => {});
      actionFeedback = 'Private access code copied.';
      renderOrder(order);
    });

    container.querySelector('#ord-access-copy-msg')?.addEventListener('click', () => {
      if (!shareMessage) return;
      globalThis.navigator?.clipboard?.writeText?.(shareMessage).catch(() => {});
      actionFeedback = 'Customer tracking message copied.';
      renderOrder(order);
    });

    container.querySelectorAll('.btn-recover-order-access').forEach(b => b.addEventListener('click', () => {
      if (!isAlive() || !workflowPanel) return;
      mountAccessRecovery(workflowPanel, order, { isCurrent: isAlive, onIssued: () => {} });
    }));

    container.querySelectorAll('.btn-revoke-order-access').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Revoke all customer codes and sessions for this order?')) return;
      b.disabled = true;
      try {
        await revokeAdminOrderAccess(order.id);
        actionFeedback = 'Order access revoked. Issue a new code after verifying the customer.';
        await load();
      } catch (error) {
        showAlert(error.message || 'Access revocation failed');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-confirm-supplier').forEach(b => b.addEventListener('click', async () => {
      const notes = prompt('Enter supplier / warehouse fulfillment notes (optional):');
      if (notes === null) return;
      b.disabled = true;
      try {
        await confirmSupplierAcceptance(order.id, notes);
        actionFeedback = 'Supplier acceptance confirmed.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to confirm supplier acceptance');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-confirm-pickup').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Confirm the goods have physically been collected? This may record a vendor payable under the snapshotted agreement.')) return;
      b.disabled = true;
      try {
        await confirmSupplierPickup(order.id);
        actionFeedback = 'Physical stock pickup recorded.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to confirm pickup');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-prepare-instructions').forEach(button => button.addEventListener('click', async () => {
      if (!workflowPanel) return;
      button.disabled = true;
      workflowPanel.textContent = 'Loading payment instructions...';
      try {
        const preview = await fetchPaymentInstructionsPreview(order.id);
        if (!isAlive()) return;
        workflowPanel.innerHTML = `
          <form id="instructions-sent-form" style="margin-top: 12px; padding: 16px; border: 1px solid rgba(255,255,255,.2); border-radius: 8px;">
            <h3>Bank instructions for ${escapeHtml(preview.order_number)}</h3>
            <p>Amount: ${escapeHtml(formatPkr(preview.total_minor))}</p>
            <p>Bank: ${escapeHtml(preview.bank_name)}<br>Account title: ${escapeHtml(preview.account_title)}<br>Account number: ${escapeHtml(preview.account_number)}<br>IBAN: ${escapeHtml(preview.iban)}</p>
            <label>Channel <select name="channel" required><option value="whatsapp">WhatsApp</option><option value="sms">SMS</option><option value="email">Email</option><option value="phone">Phone</option><option value="other">Other</option></select></label>
            <label>Delivery reference <input name="reference" required minlength="3" maxlength="200" placeholder="Message ID or call reference"></label>
            <label><input type="checkbox" name="confirmed_sent" required> I have sent these instructions successfully</label>
            <button type="submit" class="btn btn-primary">Record successful handoff</button>
            <p class="payment-workflow-feedback" role="status"></p>
          </form>`;
        workflowPanel.querySelector('form').addEventListener('submit', async event => {
          event.preventDefault();
          const form = event.currentTarget;
          const submit = form.querySelector('button[type="submit"]');
          if (submit.disabled || !isAlive()) return;
          if (!form.elements.confirmed_sent.checked || form.elements.reference.value.trim().length < 3) {
            form.querySelector('.payment-workflow-feedback').textContent = 'Confirm successful handoff and enter its reference.';
            return;
          }
          submit.disabled = true;
          try {
            await markPaymentInstructionsSent(order.id, {
              channel: form.elements.channel.value,
              reference: form.elements.reference.value.trim(),
            });
            actionFeedback = 'Bank instructions handoff recorded.';
            await load();
          } catch (error) {
            form.querySelector('.payment-workflow-feedback').textContent = error.message || 'Unable to record handoff';
            submit.disabled = false;
          }
        });
      } catch (error) {
        workflowPanel.textContent = error.message || 'Unable to load payment instructions';
        button.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-verify-payment').forEach(b => b.addEventListener('click', () => {
      if (!isAlive() || !workflowPanel) return;
      mountFundsReview(workflowPanel, order, { isCurrent: isAlive, onSaved: async () => { actionFeedback = 'Payment verified.'; await load(); } });
    }));

    container.querySelectorAll('.btn-resolve-payment').forEach(button => button.addEventListener('click', () => {
      if (!workflowPanel) return;
      const expired = order.payment_review_status === 'required';
      workflowPanel.innerHTML = `
        <form id="payment-review-form" style="margin-top: 12px; padding: 16px; border: 1px solid rgba(255,255,255,.2); border-radius: 8px;">
          <h3>Review bank funds</h3>
          <p>Check the bank account for received or pending funds before choosing a resolution.</p>
          <label><input type="checkbox" name="funds_checked" required> I checked received and pending funds</label>
          <label>Resolution <select name="resolution" required>${expired ? '<option value="payment_received">Payment received — verify and retain order</option>' : ''}<option value="release_unpaid">No payment — cancel and release stock</option></select></label>
          <label>Review note <textarea name="note" required minlength="5" maxlength="500"></textarea></label>
          <button type="submit" class="btn btn-primary">Save review decision</button>
          <p class="payment-workflow-feedback" role="status"></p>
        </form>`;
      workflowPanel.querySelector('form').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const submit = form.querySelector('button[type="submit"]');
        if (submit.disabled || !isAlive()) return;
        if (!form.elements.funds_checked.checked || form.elements.note.value.trim().length < 5) {
          form.querySelector('.payment-workflow-feedback').textContent = 'Confirm you checked funds and enter a review note.';
          return;
        }
        submit.disabled = true;
        try {
          await resolvePaymentReview(order.id, {
            resolution: form.elements.resolution.value,
            note: form.elements.note.value.trim(),
          });
          actionFeedback = 'Payment review resolved.';
          await load();
        } catch (error) {
          form.querySelector('.payment-workflow-feedback').textContent = error.message || 'Unable to resolve payment review';
          submit.disabled = false;
        }
      });
    }));

    container.querySelectorAll('.btn-verify-easypaisa-scroll').forEach(b => b.addEventListener('click', () => {
      container.querySelector('#ep-admin-verify-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));

    container.querySelector('#btn-copy-ep-tid')?.addEventListener('click', async (e) => {
      const tid = e.currentTarget.getAttribute('data-tid') || '';
      if (!tid) return;
      try {
        await navigator.clipboard.writeText(tid);
        actionFeedback = `Copied TID ${tid}.`;
      } catch {}
    });

    container.querySelector('#btn-ep-toggle-reject')?.addEventListener('click', () => {
      const panel = container.querySelector('#ep-reject-panel');
      if (panel) panel.hidden = !panel.hidden;
    });

    container.querySelector('#btn-ep-verify-confirm')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const checked = container.querySelector('#ep-admin-funds-checked')?.checked;
      if (!checked) {
        showAlert('Confirm you verified the exact amount and TID in your EasyPaisa app first.', 'error');
        return;
      }
      const confirmOrder = Boolean(container.querySelector('#ep-admin-confirm-order')?.checked);
      btn.disabled = true;
      try {
        await verifyOrderPayment(order.id, latestEpReceipt?.id || null, { confirmOrder });
        actionFeedback = confirmOrder
          ? 'EasyPaisa payment verified and order confirmed for dispatch.'
          : 'EasyPaisa payment verified.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to verify EasyPaisa payment', 'error');
        btn.disabled = false;
      }
    });

    const handleEpReject = async (action, btn) => {
      const reason = container.querySelector('#ep-reject-reason')?.value.trim() || '';
      if (reason.length < 3) {
        showAlert('Enter a short reason (at least 3 characters) before rejecting.', 'error');
        return;
      }
      if (action === 'cancel_order' && !confirm('Reject this EasyPaisa payment, cancel the order, and release reserved stock?')) {
        return;
      }
      btn.disabled = true;
      try {
        await rejectOrderPayment(order.id, { action, reason, receiptId: latestEpReceipt?.id || null });
        actionFeedback = action === 'cancel_order'
          ? 'EasyPaisa order cancelled and stock released.'
          : 'Requested a new EasyPaisa screenshot from the customer.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to reject EasyPaisa proof', 'error');
        btn.disabled = false;
      }
    };

    container.querySelector('#btn-ep-request-reupload')?.addEventListener('click', (e) => handleEpReject('request_reupload', e.currentTarget));
    container.querySelector('#btn-ep-reject-cancel')?.addEventListener('click', (e) => handleEpReject('cancel_order', e.currentTarget));

    container.querySelectorAll('.btn-dispatch-order').forEach(b => b.addEventListener('click', () => {
      onOpenDispatch(order.id, b, () => load());
    }));

    container.querySelectorAll('.btn-remit-order').forEach(b => b.addEventListener('click', () => {
      const shipmentId = b.getAttribute('data-shipment-id');
      if (shipmentId) onOpenSettlement(shipmentId, b, () => load());
    }));

    container.querySelectorAll('.btn-mark-delivered').forEach(b => b.addEventListener('click', async () => {
      const shipmentId = b.getAttribute('data-shipment-id');
      if (!shipmentId || !confirm('Confirm the courier delivered this parcel and collected COD, if applicable?')) return;
      b.disabled = true;
      try {
        await updateAdminShipmentStatus(shipmentId, { status: 'delivered' });
        actionFeedback = 'Marked delivered.';
        await load();
      } catch (error) {
        showAlert(error.message || 'Unable to mark delivery');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-update-shipment').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await updateAdminShipmentStatus(b.getAttribute('data-shipment-id'), { status: b.getAttribute('data-next') });
        actionFeedback = 'Shipment status updated.';
        await load();
      } catch (error) {
        showAlert(error.message || 'Unable to update courier status');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-reconcile-stock').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const shipmentId = b.getAttribute('data-shipment-id');
        const preview = await previewLegacyShipmentStock(shipmentId);
        if (preview.shipment_count !== 1 || !preview.lines?.length) {
          throw new Error('Historical allocations are ambiguous. Review the data before reconciliation.');
        }
        const lines = [];
        for (const line of preview.lines) {
          const answer = prompt(`Reservation ${line.reservation_id}: ${line.quantity} units at supplier variant ${line.supplier_variant_id}. Was physical stock already deducted? Enter YES or NO:`, '');
          if (answer === null) return;
          const decision = answer.trim().toUpperCase();
          if (!['YES', 'NO'].includes(decision)) throw new Error('Enter YES or NO for each historical reservation.');
          const received = preview.status === 'rto_delivered'
            ? prompt(`Actual RTO units received for this reservation (0-${line.quantity}):`, '0') : null;
          if (preview.status === 'rto_delivered' && received === null) return;
          const receivedQuantity = received === null ? undefined : Number(received);
          if (received !== null && (!Number.isInteger(receivedQuantity) || receivedQuantity < 0 || receivedQuantity > line.quantity)) {
            throw new Error('Received quantity must be a whole number within the dispatched quantity.');
          }
          lines.push({
            reservation_id: line.reservation_id,
            physical_deducted: decision === 'YES',
            ...(receivedQuantity === undefined ? {} : { received_quantity: receivedQuantity }),
          });
        }
        const note = prompt('Record how you verified these historical physical stock decisions (at least 5 characters):', '');
        if (note === null) return;
        if (note.trim().length < 5) throw new Error('A verification note of at least 5 characters is required.');
        await reconcileLegacyShipmentStock(shipmentId, { lines, note: note.trim() });
        actionFeedback = 'Legacy stock reconciled.';
        await load();
      } catch (error) {
        showAlert(error.message || 'Stock reconciliation failed');
      } finally {
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-rto-order').forEach(b => b.addEventListener('click', async () => {
      const reason = prompt('Enter RTO reason (e.g. customer refused, unreachable, bad address):');
      if (reason === null) return;
      const costInput = prompt('Enter courier return shipping cost in PKR (optional, default 0):', '0');
      if (costInput === null) return;
      const costMinor = parseCatalogPkr(costInput || '0');
      if (costMinor === null) {
        showAlert('Enter a nonnegative PKR courier cost with up to two decimals.');
        return;
      }
      b.disabled = true;
      try {
        await initiateOrderRto(order.id, { reason, rto_courier_cost_minor: costMinor });
        actionFeedback = 'RTO initiated.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to initiate RTO');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-rto-receive').forEach(b => b.addEventListener('click', async () => {
      const lines = [];
      for (const allocation of order.shipments?.[0]?.allocations || []) {
        const line = (order.lines || []).find(item => item.id === allocation.order_line_id);
        const value = prompt(`Received quantity for ${line?.product_title || 'item'} (dispatched ${allocation.quantity}; 0 if missing):`, String(allocation.quantity));
        if (value === null) return;
        const quantity = Number(value);
        if (!Number.isInteger(quantity) || quantity < 0 || quantity > allocation.quantity) {
          showAlert('Enter a whole number within the dispatched quantity.');
          return;
        }
        lines.push({ order_line_id: allocation.order_line_id, received_quantity: quantity });
      }
      if (lines.length && confirm('Record these received units in quarantine for inspection?')) {
        b.disabled = true;
        try {
          await receiveOrderRto(order.id, lines);
          actionFeedback = 'RTO parcel received in quarantine.';
          await load();
        } catch (err) {
          showAlert(err.message || 'Failed to confirm RTO receipt');
          b.disabled = false;
        }
      }
    }));

    container.querySelectorAll('.btn-rto-inspect').forEach(b => b.addEventListener('click', async () => {
      const lines = [];
      for (const allocation of order.shipments?.[0]?.allocations || []) {
        const line = (order.lines || []).find(item => item.id === allocation.order_line_id);
        const sellableInput = prompt(`Cumulative sellable quantity for ${line?.product_title || 'item'} (received ${allocation.received_quantity}):`, String(allocation.sellable_quantity));
        if (sellableInput === null) return;
        const damagedInput = prompt(`Cumulative damaged quantity for ${line?.product_title || 'item'}:`, String(allocation.damaged_quantity));
        if (damagedInput === null) return;
        const sellable = Number(sellableInput);
        const damaged = Number(damagedInput);
        if (![sellable, damaged].every(Number.isInteger) || sellable < allocation.sellable_quantity || damaged < allocation.damaged_quantity || sellable + damaged > allocation.received_quantity) {
          showAlert('Enter nondecreasing whole quantities within the received quantity.');
          return;
        }
        lines.push({ order_line_id: allocation.order_line_id, sellable_quantity: sellable, damaged_quantity: damaged });
      }
      const notes = prompt('Inspection notes (required for damaged units):', '');
      if (notes === null) return;
      b.disabled = true;
      try {
        await inspectAndRestockRtoOrder(order.id, { lines, notes });
        actionFeedback = 'RTO inspection completed.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to complete RTO inspection');
        b.disabled = false;
      }
    }));

    container.querySelectorAll('.btn-cancel-order').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Are you sure you want to cancel this order and release held stock?')) return;
      b.disabled = true;
      try {
        await cancelOrder(order.id);
        actionFeedback = 'Order cancelled and stock released.';
        await load();
      } catch (err) {
        showAlert(err.message || 'Failed to cancel order');
        b.disabled = false;
      }
    }));
  }

  async function load() {
    if (!isAlive()) return;
    if (!currentOrder) renderLoading();
    try {
      const data = await fetchAdminOrderDetail(orderId);
      if (!isAlive()) return;
      renderOrder(data);
    } catch (error) {
      if (!isAlive()) return;
      renderError(error?.message || 'Failed to load order.');
    }
  }

  const ready = load();

  return {
    ready,
    reload: load,
    destroy() {
      destroyed = true;
    },
  };
}
