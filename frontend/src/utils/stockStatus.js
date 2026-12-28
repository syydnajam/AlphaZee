/**
 * Helpers for 5-state storefront stock messaging and cart-hold countdown formatting.
 */

export function formatVariantStockStatus(variant) {
  if (!variant) {
    return {
      status: 'out_of_stock',
      tone: 'out-of-stock',
      label: 'Out of Stock',
      ctaLabel: 'Out of Stock',
      canAdd: false,
    };
  }

  const rawStatus = variant.stock_status || variant.stock_tier || null;
  const isAvailable =
    variant.availability === 'available' ||
    rawStatus === 'in_stock' ||
    rawStatus === 'low_stock' ||
    rawStatus === 'last_piece';

  if (isAvailable && variant.availability !== 'unavailable') {
    return {
      status: 'in_stock',
      tone: 'in-stock',
      label: 'In Stock',
      ctaLabel: 'Add to Shopping Bag',
      canAdd: true,
    };
  }

  return {
    status: 'out_of_stock',
    tone: 'out-of-stock',
    label: 'Out of Stock',
    ctaLabel: 'Out of Stock',
    canAdd: false,
  };
}

export function formatAggregateStockStatus(variants) {
  if (!Array.isArray(variants) || variants.length === 0) {
    return formatVariantStockStatus(null);
  }
  for (const v of variants) {
    const info = formatVariantStockStatus(v);
    if (info.canAdd) return info;
  }
  return formatVariantStockStatus(null);
}

export function formatHoldCountdown(expiresAt, nowMs = Date.now(), isExplicitlyExpired = false) {
  if (isExplicitlyExpired) {
    return {
      status: 'expired',
      remainingMs: 0,
      formattedMMSS: '0:00',
      label: 'Reservation expired — check availability',
    };
  }
  if (!expiresAt) {
    return {
      status: 'none',
      remainingMs: 0,
      formattedMMSS: '',
      label: '',
    };
  }
  const targetMs = Date.parse(expiresAt);
  if (!Number.isFinite(targetMs)) {
    return {
      status: 'none',
      remainingMs: 0,
      formattedMMSS: '',
      label: '',
    };
  }
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    return {
      status: 'expired',
      remainingMs: 0,
      formattedMMSS: '0:00',
      label: 'Reservation expired — check availability',
    };
  }
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = String(totalSeconds % 60).padStart(2, '0');
  const formattedMMSS = `${mins}:${secs}`;
  if (remainingMs < 2 * 60 * 1000) {
    return {
      status: 'warning',
      remainingMs,
      formattedMMSS,
      label: `Expires in ${formattedMMSS}`,
    };
  }
  return {
    status: 'active',
    remainingMs,
    formattedMMSS,
    label: `Reserved for ${formattedMMSS}`,
  };
}
