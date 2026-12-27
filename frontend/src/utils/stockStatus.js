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
  const lowCount = typeof variant.low_stock_count === 'number' && Number.isFinite(variant.low_stock_count)
    ? variant.low_stock_count
    : null;
  const cartHeldAny = Boolean(variant.cart_held_any);

  let status = rawStatus;
  if (!status) {
    if (variant.availability === 'available') {
      if (lowCount === 1) status = 'last_piece';
      else if (lowCount !== null && lowCount >= 2 && lowCount <= 5) status = 'low_stock';
      else status = 'in_stock';
    } else if (cartHeldAny) {
      status = 'held_in_carts';
    } else {
      status = 'out_of_stock';
    }
  }

  switch (status) {
    case 'in_stock':
      return {
        status: 'in_stock',
        tone: 'in-stock',
        label: 'In Stock — Ready to ship',
        ctaLabel: 'Add to Shopping Bag',
        canAdd: true,
      };
    case 'low_stock': {
      const count = lowCount !== null && lowCount >= 2 && lowCount <= 5 ? lowCount : null;
      return {
        status: 'low_stock',
        tone: 'low-stock',
        label: count !== null ? `Only ${count} left in stock` : 'Low stock — order soon',
        ctaLabel: 'Add to Shopping Bag',
        canAdd: true,
      };
    }
    case 'last_piece':
      return {
        status: 'last_piece',
        tone: 'last-piece',
        label: 'Last piece remaining',
        ctaLabel: 'Add to Shopping Bag',
        canAdd: true,
      };
    case 'held_in_carts':
      return {
        status: 'held_in_carts',
        tone: 'held',
        label: "Held in another shopper's bag — may free up within 15 min",
        ctaLabel: 'Temporarily Held',
        canAdd: false,
      };
    case 'out_of_stock':
    default:
      return {
        status: 'out_of_stock',
        tone: 'out-of-stock',
        label: 'Out of Stock',
        ctaLabel: 'Out of Stock',
        canAdd: false,
      };
  }
}

export function formatAggregateStockStatus(variants) {
  if (!Array.isArray(variants) || variants.length === 0) {
    return formatVariantStockStatus(null);
  }
  const priority = ['in_stock', 'low_stock', 'last_piece', 'held_in_carts', 'out_of_stock'];
  let best = null;
  let bestRank = Infinity;
  for (const v of variants) {
    const info = formatVariantStockStatus(v);
    const rank = priority.indexOf(info.status);
    if (rank !== -1 && rank < bestRank) {
      bestRank = rank;
      best = info;
    }
  }
  return best || formatVariantStockStatus(null);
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
