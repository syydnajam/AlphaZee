import { escapeHtml, sanitizeMediaUrl } from './dom.js';
import { formatPkr } from './money.js';

/**
 * Canonical Admin Portal data formatting utilities.
 * Ensures every currency figure, count, date, phone number, code, stock level,
 * and backend enum renders consistently across all admin pages.
 */

const ENUM_LABELS = {
  payment_method: {
    cod: 'Cash on delivery',
    bank_transfer: 'Bank transfer',
  },
  payment_status: {
    pending: 'Pending',
    verified: 'Verified',
    failed: 'Failed',
    refunded: 'Refunded',
  },
  order_status: {
    placed: 'Placed',
    confirmed: 'Confirmed',
    dispatched: 'Dispatched',
    delivered: 'Delivered',
    rto: 'Returned to origin',
    cancelled: 'Cancelled',
  },
  shipment_status: {
    booked: 'Booked',
    dispatched: 'Dispatched',
    in_transit: 'In transit',
    out_for_delivery: 'Out for delivery',
    delivered: 'Delivered',
    rto_initiated: 'RTO in transit',
    rto_delivered: 'RTO received',
    cancelled: 'Cancelled',
  },
  cod_remittance: {
    not_applicable: 'Not applicable',
    pending_remittance: 'Awaiting courier payout',
    partial: 'Partially settled',
    settled: 'Settled',
    remitted: 'Settled',
  },
  return_status: {
    requested: 'Requested',
    approved: 'Approved',
    item_received: 'Received',
    inspected_passed: 'Inspected & passed',
    completed: 'Completed',
    rejected: 'Rejected',
  },
  return_type: {
    refund_bank_transfer: 'Bank refund',
    size_exchange: 'Size exchange',
  },
  ownership_source: {
    alphazee_owned: 'AlphaZee owned',
    vendor_consignment: 'Vendor stock',
  },
  stock_source: {
    alphazee_managed: 'AlphaZee In-House',
    vendor_managed: 'Vendor Managed',
  },
  supplier_status: {
    active: 'Active',
    pending_profile: 'Pending profile',
    suspended: 'Suspended',
    inactive: 'Inactive',
  },
  product_status: {
    published: 'Published',
    draft: 'Draft',
    archived: 'Archived',
  },
  availability: {
    available: 'Available',
    unavailable: 'Unavailable',
    unknown: 'Not set',
  },
  reservation_stage: {
    held: 'Held',
    confirmed: 'Confirmed',
    dispatched: 'Dispatched',
    fulfilled: 'Fulfilled',
    cancelled: 'Cancelled',
    returned: 'Returned',
  },
  stock_reason: {
    manual_count: 'Manual count',
    supplier_receipt: 'Supplier receipt',
    reservation_fulfilled: 'Order fulfilled',
    reservation_cancelled: 'Hold released',
    rto_return: 'RTO restock',
    dispatch: 'Order dispatch',
    customer_return: 'Customer return',
    adjustment_correction: 'Adjustment',
  },
  payable_trigger: {
    manual: 'Manual',
    confirmed_pickup: 'Confirmed pickup',
    dispatch: 'On dispatch',
    delivery: 'On delivery',
  },
};

const STATUS_TONES = {
  // Positive / healthy
  delivered: 'success',
  verified: 'success',
  active: 'success',
  published: 'success',
  available: 'success',
  settled: 'success',
  remitted: 'success',
  completed: 'success',
  fulfilled: 'success',
  inspected_passed: 'success',
  resolved_paid: 'success',
  // Info / in progress
  confirmed: 'info',
  dispatched: 'info',
  in_transit: 'info',
  out_for_delivery: 'info',
  approved: 'info',
  item_received: 'info',
  // Warning / attention
  placed: 'warning',
  pending: 'warning',
  pending_profile: 'warning',
  pending_remittance: 'warning',
  partial: 'warning',
  held: 'warning',
  requested: 'warning',
  required: 'warning',
  rto_initiated: 'warning',
  // Danger / blocked
  cancelled: 'danger',
  rto: 'danger',
  rto_delivered: 'danger',
  failed: 'danger',
  rejected: 'danger',
  suspended: 'danger',
  unavailable: 'danger',
  // Neutral
  draft: 'neutral',
  archived: 'neutral',
  inactive: 'neutral',
  unknown: 'neutral',
  refunded: 'neutral',
  not_applicable: 'neutral',
  returned: 'neutral',
};

export function fmtEmpty(val) {
  if (val === null || val === undefined || String(val).trim() === '') {
    return '<span class="az-empty">—</span>';
  }
  return escapeHtml(String(val));
}

export function fmtMoneyText(minor, { signed = false } = {}) {
  if (minor === null || minor === undefined || Number.isNaN(Number(minor))) return 'PKR 0';
  const n = Number(minor);
  const abs = Math.abs(n);
  const formatted = formatPkr(abs);
  if (n < 0) return `-${formatted}`;
  if (signed && n > 0) return `+${formatted}`;
  return formatted;
}

export function fmtMoney(minor, { signed = false, tone = '' } = {}) {
  if (minor === null || minor === undefined || Number.isNaN(Number(minor))) {
    return '<span class="az-empty">—</span>';
  }
  const n = Number(minor);
  const abs = Math.abs(n);
  const hasFractions = abs % 100 !== 0;
  const rupees = abs / 100;
  const numStr = rupees.toLocaleString('en-PK', {
    minimumFractionDigits: hasFractions ? 2 : 0,
    maximumFractionDigits: 2,
  });
  const sign = n < 0 ? '−' : (signed && n > 0 ? '+' : '');
  const toneClass = tone ? ` is-${escapeHtml(tone)}` : (signed ? (n > 0 ? ' is-positive' : (n < 0 ? ' is-negative' : '')) : '');
  return `<span class="az-money${toneClass}">${sign ? `<span class="az-money-sign">${sign}</span>` : ''}<span class="az-money-cur">PKR</span> ${escapeHtml(numStr)}</span>`;
}

export function fmtCountText(value, unit = '') {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const n = Number(value);
  const formatted = n.toLocaleString('en-PK');
  if (!unit) return formatted;
  const label = unit.endsWith('(s)')
    ? (n === 1 ? unit.slice(0, -3) : `${unit.slice(0, -3)}s`)
    : unit;
  return `${formatted} ${label}`;
}

export function fmtCount(value, unit = '') {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return '<span class="az-empty">—</span>';
  }
  const n = Number(value);
  const formatted = n.toLocaleString('en-PK');
  if (!unit) return `<span class="az-num">${escapeHtml(formatted)}</span>`;
  const label = unit.endsWith('(s)')
    ? (n === 1 ? unit.slice(0, -3) : `${unit.slice(0, -3)}s`)
    : unit;
  return `<span class="az-num">${escapeHtml(formatted)}</span> <span class="az-unit">${escapeHtml(label)}</span>`;
}

export function fmtPercent(value, { decimals = 1 } = {}) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return '<span class="az-empty">—</span>';
  }
  return `<span class="az-num">${escapeHtml(Number(value).toFixed(decimals))}%</span>`;
}

export function fmtDateText(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function fmtDateTimeText(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const datePart = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const timePart = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  return `${datePart} · ${timePart}`;
}

export function fmtDate(iso) {
  if (!iso) return '<span class="az-empty">—</span>';
  const full = fmtDateTimeText(iso);
  return `<time class="az-date" datetime="${escapeHtml(String(iso))}" title="${escapeHtml(full)}">${escapeHtml(fmtDateText(iso))}</time>`;
}

export function fmtDateTime(iso) {
  if (!iso) return '<span class="az-empty">—</span>';
  const text = fmtDateTimeText(iso);
  return `<time class="az-date" datetime="${escapeHtml(String(iso))}" title="${escapeHtml(text)}">${escapeHtml(text)}</time>`;
}

export function fmtRelative(iso) {
  if (!iso) return '<span class="az-empty">—</span>';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return fmtEmpty(iso);
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  let rel;
  if (diffSec < 60) rel = 'Just now';
  else if (diffSec < 3600) rel = `${Math.floor(diffSec / 60)}m ago`;
  else if (diffSec < 86400) rel = `${Math.floor(diffSec / 3600)}h ago`;
  else if (diffSec < 7 * 86400) rel = `${Math.floor(diffSec / 86400)}d ago`;
  else rel = fmtDateText(iso);
  return `<time class="az-date" datetime="${escapeHtml(String(iso))}" title="${escapeHtml(fmtDateTimeText(iso))}">${escapeHtml(rel)}</time>`;
}

export function fmtPhoneText(raw) {
  if (!raw) return '—';
  const digits = String(raw).replace(/[^\d+]/g, '');
  let local = digits;
  if (local.startsWith('+92')) local = '0' + local.slice(3);
  else if (local.startsWith('0092')) local = '0' + local.slice(4);
  else if (local.startsWith('92') && local.length === 12) local = '0' + local.slice(2);
  if (/^03\d{9}$/.test(local)) {
    return `${local.slice(0, 4)}-${local.slice(4)}`;
  }
  return String(raw).trim();
}

export function fmtPhone(raw) {
  if (!raw || !String(raw).trim()) return '<span class="az-empty">—</span>';
  return `<span class="az-phone">${escapeHtml(fmtPhoneText(raw))}</span>`;
}

export function fmtCode(str, { copy = false } = {}) {
  if (!str || !String(str).trim()) return '<span class="az-empty">—</span>';
  const clean = String(str).trim();
  if (!copy) return `<code class="az-code">${escapeHtml(clean)}</code>`;
  return `<span class="az-code-wrap"><code class="az-code">${escapeHtml(clean)}</code><button type="button" class="az-copy-btn" data-az-copy="${escapeHtml(clean)}" title="Copy ${escapeHtml(clean)}" aria-label="Copy ${escapeHtml(clean)}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button></span>`;
}

export function fmtLabelText(domain, raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return '—';
  const key = String(raw).trim().toLowerCase();
  const map = domain ? ENUM_LABELS[domain] : null;
  if (map && map[key]) return map[key];
  for (const group of Object.values(ENUM_LABELS)) {
    if (group[key]) return group[key];
  }
  const spaced = String(raw).trim().replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function fmtLabel(domain, raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return '<span class="az-empty">—</span>';
  return escapeHtml(fmtLabelText(domain, raw));
}

export function statusTone(status) {
  if (!status) return 'neutral';
  return STATUS_TONES[String(status).trim().toLowerCase()] || 'neutral';
}

export function fmtStockBadge(available, held = 0, { lowThreshold = 5 } = {}) {
  const avail = Number(available ?? 0);
  const heldNum = Number(held ?? 0);
  const tone = avail <= 0 ? 'danger' : (avail <= lowThreshold ? 'warning' : 'success');
  const label = avail <= 0 ? 'Out of stock' : (avail <= lowThreshold ? `${avail.toLocaleString('en-PK')} low` : `${avail.toLocaleString('en-PK')} avail`);
  const heldHtml = heldNum > 0 ? ` <span class="az-stock-held">(${heldNum.toLocaleString('en-PK')} held)</span>` : '';
  return `<span class="az-badge is-${tone}"><span class="az-badge-dot"></span>${escapeHtml(label)}</span>${heldHtml}`;
}

export function fmtThumbnail(url, alt = '', { width = 40, height = 48 } = {}) {
  const safe = sanitizeMediaUrl(url, '/images/storefront-empty.svg');
  return `<img class="az-thumb" src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}" width="${width}" height="${height}" loading="lazy" />`;
}
