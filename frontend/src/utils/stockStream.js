/**
 * Lightweight EventSource wrapper for real-time stock SSE streams.
 * Safe in Node/SSR test environments where EventSource may be absent or mocked.
 */

export function normalizeStockEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const physical = raw.physical ?? raw.physical_on_hand ?? raw.allocated_on_hand;
  const orderHeld = raw.order_held ?? raw.order_held_quantity ?? 0;
  const cartHeld = raw.cart_held ?? raw.cart_held_quantity ?? 0;
  const held = raw.held ?? raw.held_reservations ?? raw.held_quantity ?? (Number(orderHeld || 0) + Number(cartHeld || 0));
  const available = raw.available ?? raw.available_to_sell ?? raw.available_quantity;
  return {
    variant_id: raw.variant_id,
    supplier_variant_id: raw.supplier_variant_id,
    physical: physical != null ? Number(physical) : undefined,
    order_held: Number(orderHeld || 0),
    cart_held: Number(cartHeld || 0),
    held: Number(held || 0),
    available: available != null ? Number(available) : undefined,
    version: raw.version != null ? Number(raw.version) : undefined,
  };
}

export function openStockStream(url, onUpdate) {
  const ES = typeof globalThis !== 'undefined' ? globalThis.EventSource : undefined;
  if (typeof ES !== 'function') {
    return { close() {} };
  }
  let closed = false;
  let source = null;
  try {
    source = new ES(url, { withCredentials: true });
  } catch {
    return { close() {} };
  }
  const handleEvent = (event) => {
    if (closed || !event?.data) return;
    try {
      const parsed = JSON.parse(event.data);
      const events = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.items) ? parsed.items : [parsed]);
      for (const item of events) {
        const normalized = normalizeStockEvent(item);
        if (normalized) onUpdate(normalized);
      }
    } catch {
      // Ignore malformed/keepalive payloads
    }
  };
  if (typeof source.addEventListener === 'function') {
    source.addEventListener('message', handleEvent);
    source.addEventListener('stock_update', handleEvent);
  } else {
    source.onmessage = handleEvent;
  }
  return {
    close() {
      if (closed) return;
      closed = true;
      try {
        source?.close?.();
      } catch {
        // Ignore close errors
      }
    },
  };
}
