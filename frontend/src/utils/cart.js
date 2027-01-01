import { formatPkr, extractPriceMinor } from './money.js';
import {
  fetchProductBySlug,
  fetchProductById,
  fetchCartHolds,
  putCartHold,
  deleteCartHold,
  extendCartHolds,
  ApiError,
} from './api.js';
import { variantImage } from './productMedia.js';

const STORAGE_KEY = 'alphazee_cart_v2';
const LEGACY_STORAGE_KEY = 'alphazee_cart_v1';
const MAX_QUANTITY_PER_ITEM = 99;

/**
 * Validate and sanitize a raw stored cart item object.
 * Returns null if the item cannot be safely coerced to a valid CartItem.
 */
function validateCartItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  // Strictly validate variant_id: must be a positive safe integer or string of digits
  let variantId = null;
  if (typeof raw.variant_id === 'number' && Number.isSafeInteger(raw.variant_id) && raw.variant_id > 0) {
    variantId = raw.variant_id;
  } else if (typeof raw.variant_id === 'string') {
    const trimmed = raw.variant_id.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        variantId = parsed;
      }
    }
  }
  if (variantId === null) return null;

  const quantity = Number.isSafeInteger(raw.quantity) && raw.quantity > 0
    ? Math.min(raw.quantity, MAX_QUANTITY_PER_ITEM)
    : 1;

  // Validate price: must resolve to a valid non-negative integer minor unit
  const priceMinor = extractPriceMinor(raw.price_minor ?? raw.price);
  if (priceMinor === null) {
    return null;
  }

  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'AlphaZee Essential';
  const productId = typeof raw.product_id === 'string' ? raw.product_id : (typeof raw.id === 'string' ? raw.id : '');
  const slug = typeof raw.slug === 'string' ? raw.slug : '';
  const sku = typeof raw.sku === 'string' ? raw.sku : '';
  const size = raw.size ? String(raw.size) : (raw.options?.size ? String(raw.options.size) : null);
  const color = raw.color ? String(raw.color) : (raw.options?.color ? String(raw.options.color) : null);
  const imageUrl = typeof raw.image_url === 'string' ? raw.image_url : (typeof raw.image === 'string' ? raw.image : '');
  const isAvailable = raw.is_available === false ? false : (raw.availability === 'unverified' ? false : true);
  const availability = raw.availability || (isAvailable ? 'available' : 'unavailable');
  const holdExpiresAt = typeof raw.hold_expires_at === 'string' && raw.hold_expires_at.trim()
    ? raw.hold_expires_at.trim()
    : null;
  const holdExpired = Boolean(raw.hold_expired);

  return {
    variant_id: variantId,
    product_id: productId,
    slug,
    sku,
    title,
    size,
    color,
    price_minor: priceMinor,
    image_url: imageUrl,
    quantity,
    is_available: isAvailable,
    availability,
    hold_expires_at: holdExpiresAt,
    hold_expired: holdExpired,
  };
}

class CartStore {
  constructor() {
    this.storageKey = STORAGE_KEY;
    this.memoryFallback = [];
    this.items = this.load();
    this.listeners = new Set();
    this.holdErrorListeners = new Set();
    this.holdError = null;
    this.isReconciling = false;
    this._holdSyncGen = new Map();
  }

  /**
   * Safely load cart from localStorage with v1 migration and strict validation.
   */
  load() {
    try {
      // Check for legacy v1 storage and clean up safely
      if (typeof window !== 'undefined' && window.localStorage) {
        if (localStorage.getItem(LEGACY_STORAGE_KEY)) {
          try {
            localStorage.removeItem(LEGACY_STORAGE_KEY);
          } catch {
            // Ignore storage removal errors
          }
        }
      }

      const rawJson = typeof window !== 'undefined' && window.localStorage
        ? localStorage.getItem(this.storageKey)
        : null;

      if (!rawJson) return [];

      const parsed = JSON.parse(rawJson);
      if (!Array.isArray(parsed)) return [];

      const validItems = [];
      for (const entry of parsed) {
        const item = validateCartItem(entry);
        if (item) {
          validItems.push(item);
        }
      }
      return validItems;
    } catch (err) {
      console.warn('[CartStore] Failed to parse stored cart; starting fresh.', err);
      return [];
    }
  }

  /**
   * Persist current state to localStorage with in-memory fallback.
   */
  save() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.setItem(this.storageKey, JSON.stringify(this.items));
      }
    } catch (err) {
      console.warn('[CartStore] Failed to persist cart to localStorage, using in-memory state.', err);
      this.memoryFallback = [...this.items];
    }
    this.notify();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  notify() {
    const state = this.getState();
    this.listeners.forEach((fn) => {
      try {
        fn(state);
      } catch (err) {
        console.error('[CartStore] Error in subscriber listener', err);
      }
    });
  }

  getState() {
    const count = this.items.reduce((sum, item) => {
      const q = (typeof item.quantity === 'number' && Number.isSafeInteger(item.quantity) && item.quantity > 0) ? item.quantity : 0;
      return sum + q;
    }, 0);
    const totalMinor = this.items.reduce((sum, item) => {
      const price = (typeof item.price_minor === 'number' && Number.isSafeInteger(item.price_minor) && item.price_minor >= 0) ? item.price_minor : 0;
      const q = (typeof item.quantity === 'number' && Number.isSafeInteger(item.quantity) && item.quantity > 0) ? item.quantity : 0;
      return sum + (price * q);
    }, 0);
    const hasUnavailable = this.items.some(
      item => !item.is_available || extractPriceMinor(item.price_minor) === null
    );
    const hasUnverified = this.items.some(item => item.availability === 'unverified');

    return {
      items: [...this.items],
      count,
      total_minor: Math.max(0, totalMinor),
      formattedTotal: formatPkr(Math.max(0, totalMinor)),
      hasUnavailable,
      hasUnverified,
      isReconciling: Boolean(this.isReconciling),
      holdError: this.holdError,
    };
  }

  onHoldError(listener) {
    this.holdErrorListeners.add(listener);
    return () => this.holdErrorListeners.delete(listener);
  }

  clearHoldError() {
    if (this.holdError) {
      this.holdError = null;
      this.notify();
    }
  }

  _notifyHoldError(payload) {
    this.holdErrorListeners.forEach((fn) => {
      try { fn(payload); } catch {}
    });
  }

  _extractHoldExpiry(res, variantId) {
    if (!res || typeof res !== 'object') return null;
    if (typeof res.expires_at === 'string') return res.expires_at;
    if (res.hold && typeof res.hold.expires_at === 'string') return res.hold.expires_at;
    if (Array.isArray(res.holds)) {
      const match = res.holds.find(h => String(h.variant_id) === String(variantId));
      if (match && typeof match.expires_at === 'string') return match.expires_at;
    }
    return null;
  }

  _friendlyHoldConflictMessage(err) {
    const raw = String(err?.message || '').trim();
    if (!raw || /this record changed or already exists/i.test(raw)) {
      return 'Sorry, the last piece was just reserved by another shopper.';
    }
    return raw;
  }

  async _syncPutHold(variantId, targetQty, prevItemSnapshot) {
    const key = String(variantId);
    const gen = (this._holdSyncGen.get(key) || 0) + 1;
    this._holdSyncGen.set(key, gen);
    await Promise.resolve();
    if (this._holdSyncGen.get(key) !== gen) return;

    try {
      const res = await putCartHold(variantId, targetQty);
      if (this._holdSyncGen.get(key) !== gen) return;
      const item = this.items.find(i => String(i.variant_id) === key);
      if (item) {
        const expiresAt = this._extractHoldExpiry(res, variantId);
        if (expiresAt) {
          item.hold_expires_at = expiresAt;
        }
        item.hold_expired = false;
        this.holdError = null;
        this.save();
      }
    } catch (err) {
      if (this._holdSyncGen.get(key) !== gen) return;
      if (err instanceof ApiError && (err.status === 409 || err.status === 400 || err.status === 422)) {
        const idx = this.items.findIndex(i => String(i.variant_id) === key);
        if (prevItemSnapshot) {
          if (idx > -1) this.items[idx] = prevItemSnapshot;
          else this.items.push(prevItemSnapshot);
        } else if (idx > -1) {
          this.items.splice(idx, 1);
        }
        const message = err.status === 409
          ? this._friendlyHoldConflictMessage(err)
          : (err.message || 'Unable to reserve that quantity.');
        this.holdError = message;
        this.save();
        this._notifyHoldError({ variantId, message, status: err.status });
      }
    }
  }

  async _syncDeleteHold(variantId) {
    const key = String(variantId);
    const gen = (this._holdSyncGen.get(key) || 0) + 1;
    this._holdSyncGen.set(key, gen);
    try {
      await deleteCartHold(variantId);
    } catch {
      // Non-fatal: server hold will expire naturally if offline
    }
  }

  /**
   * Add or increment an item in the cart.
   * Keyed strictly by variant_id.
   */
  addItem(itemData, options = {}, quantity = 1) {
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0) {
      console.warn('[CartStore] Refusing to add invalid cart item quantity:', quantity);
      return false;
    }
    const parsedQty = Math.min(quantity, MAX_QUANTITY_PER_ITEM);
    const raw = {
      ...itemData,
      ...options,
      quantity: parsedQty,
    };

    const valid = validateCartItem(raw);
    if (!valid) {
      console.warn('[CartStore] Refusing to add invalid cart item:', itemData);
      return false;
    }

    const existingIndex = this.items.findIndex(
      (item) => String(item.variant_id) === String(valid.variant_id)
    );
    const prevSnapshot = existingIndex > -1 ? { ...this.items[existingIndex] } : null;
    this.holdError = null;

    let targetQty = valid.quantity;
    if (existingIndex > -1) {
      targetQty = Math.min(this.items[existingIndex].quantity + valid.quantity, MAX_QUANTITY_PER_ITEM);
      // Update price/availability if newer data provided, preserving existing hold expiry until synced
      this.items[existingIndex] = {
        ...valid,
        hold_expires_at: this.items[existingIndex].hold_expires_at || valid.hold_expires_at || null,
        hold_expired: false,
        quantity: targetQty,
      };
    } else {
      this.items.push(valid);
    }

    this.save();
    this._syncPutHold(valid.variant_id, targetQty, prevSnapshot);
    return true;
  }

  updateQuantity(variantId, delta) {
    if (typeof delta !== 'number' || !Number.isInteger(delta)) {
      console.warn('[CartStore] Rejected non-integer quantity delta:', delta);
      return;
    }
    const itemIndex = this.items.findIndex(
      (item) => String(item.variant_id) === String(variantId)
    );

    if (itemIndex > -1) {
      const prevSnapshot = { ...this.items[itemIndex] };
      this.holdError = null;
      const updated = this.items[itemIndex].quantity + delta;
      if (updated <= 0) {
        this.items.splice(itemIndex, 1);
        this.save();
        this._syncDeleteHold(variantId);
      } else {
        const clamped = Math.min(updated, MAX_QUANTITY_PER_ITEM);
        this.items[itemIndex].quantity = clamped;
        this.save();
        this._syncPutHold(prevSnapshot.variant_id, clamped, prevSnapshot);
      }
    }
  }

  removeItem(variantId) {
    const hadItem = this.items.some((item) => String(item.variant_id) === String(variantId));
    this.items = this.items.filter(
      (item) => String(item.variant_id) !== String(variantId)
    );
    this.holdError = null;
    this.save();
    if (hadItem) {
      this._syncDeleteHold(variantId);
    }
  }

  async rereserveItem(variantId) {
    const item = this.items.find((i) => String(i.variant_id) === String(variantId));
    if (!item) return { ok: false, message: 'Item not found in cart.' };
    this.holdError = null;
    try {
      const res = await putCartHold(item.variant_id, item.quantity);
      const expiresAt = this._extractHoldExpiry(res, item.variant_id);
      if (expiresAt) item.hold_expires_at = expiresAt;
      item.hold_expired = false;
      item.is_available = true;
      item.availability = 'available';
      this.save();
      return { ok: true, expires_at: item.hold_expires_at };
    } catch (err) {
      const message = err instanceof ApiError && err.status === 409
        ? this._friendlyHoldConflictMessage(err)
        : (err?.message || 'Unable to re-reserve this item right now.');
      this.holdError = message;
      item.hold_expired = true;
      this.save();
      return { ok: false, message };
    }
  }

  async extendHoldsIfNeeded() {
    const now = Date.now();
    const fiveMinMs = 5 * 60 * 1000;
    const needsExtend = this.items.some((item) => {
      if (!item.hold_expires_at || item.hold_expired) return false;
      const ms = Date.parse(item.hold_expires_at) - now;
      return Number.isFinite(ms) && ms > 0 && ms < fiveMinMs;
    });
    if (!needsExtend) return null;

    try {
      const res = await extendCartHolds();
      const holdsList = Array.isArray(res?.holds) ? res.holds : (Array.isArray(res) ? res : null);
      if (holdsList) {
        const byVariant = new Map(holdsList.map(h => [String(h.variant_id), h]));
        for (const item of this.items) {
          const h = byVariant.get(String(item.variant_id));
          if (h?.expires_at) {
            item.hold_expires_at = h.expires_at;
            item.hold_expired = false;
          }
        }
      } else if (typeof res?.expires_at === 'string') {
        for (const item of this.items) {
          if (item.hold_expires_at && !item.hold_expired) {
            item.hold_expires_at = res.expires_at;
          }
        }
      }
      this.save();
      return res;
    } catch {
      return null;
    }
  }

  clear() {
    this.items = [];
    this.save();
  }

  /**
   * Apply real-time SSE public stock updates to items currently in the cart.
   * Preserves items backed by this shopper's own unexpired cart hold unless physical backing is lost.
   */
  applyRealtimeStockUpdate(variants) {
    if (!Array.isArray(variants) || variants.length === 0 || this.items.length === 0) {
      return { changed: false, lostBacking: false };
    }
    const now = Date.now();
    let changed = false;
    let lostBacking = false;
    for (const ev of variants) {
      if (!ev || ev.variant_id == null) continue;
      const item = this.items.find(i => String(i.variant_id) === String(ev.variant_id));
      if (!item) continue;
      const hasOwnHold = Boolean(
        item.hold_expires_at &&
        !item.hold_expired &&
        Date.parse(item.hold_expires_at) > now
      );
      let nextAvail = item.is_available !== false;
      if (ev.hold_backed === false) {
        nextAvail = false;
        if (item.is_available !== false) lostBacking = true;
      } else if (hasOwnHold) {
        nextAvail = true;
      } else {
        nextAvail = ev.availability === 'available' && ev.stock_status !== 'out_of_stock';
      }
      const nextAvailLabel = nextAvail ? 'available' : (ev.availability && ev.availability !== 'available' ? ev.availability : 'unavailable');
      if (item.is_available !== nextAvail || item.availability !== nextAvailLabel) {
        item.is_available = nextAvail;
        item.availability = nextAvailLabel;
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
    return { changed, lostBacking };
  }

  /**
   * Reconcile prices and availability against live API data.
   * Only called on cart drawer open or explicit check — never on every quantity click.
   */
  async reconcileWithApi() {
    if (this.items.length === 0 || this.isReconciling) return;
    this.isReconciling = true;
    this.notify();

    try {
      // Fetch active cart holds upfront so items held by THIS session stay available
      // even when global catalog available == 0 because of this shopper's own hold.
      let holdsByVariant = new Map();
      if (typeof window !== 'undefined' && /^https?:/i.test(window.location?.protocol || '')) {
        try {
          const holdsRes = await fetchCartHolds();
          const holdsList = Array.isArray(holdsRes?.holds)
            ? holdsRes.holds
            : (Array.isArray(holdsRes) ? holdsRes : null);
          if (holdsList) {
            holdsByVariant = new Map(holdsList.map(h => [String(h.variant_id), h]));
          }
        } catch {
          // Non-fatal if holds endpoint is unavailable or mocked out
        }
      }

      // Items with neither stable identity nor a legacy slug cannot be verified.
      for (const item of this.items) {
        if (!item.product_id && (!item.slug || typeof item.slug !== 'string' || !item.slug.trim())) {
          item.is_available = false;
          item.availability = 'unverified';
        }
      }

      // One fresh lookup per product; stable IDs also survive slug changes.
      const targets = new Map();
      const checked = new Set();
      for (const item of this.items) {
        const key = item.product_id ? `id:${item.product_id}` : `slug:${item.slug}`;
        if (item.product_id || item.slug?.trim()) targets.set(key, {id:item.product_id, slug:item.slug});
      }

      for (const target of targets.values()) {
        const matches = item => target.id ? item.product_id === target.id : !item.product_id && item.slug === target.slug;
        this.items.filter(matches).forEach(item => checked.add(item));
        try {
          const product = target.id ? await fetchProductById(target.id) : await fetchProductBySlug(target.slug);
          if (!product || !Array.isArray(product.variants) || (target.id && product.id && product.id !== target.id)) {
            // Malformed product payload: mark matching items unverified
            for (const item of this.items) {
              if (matches(item)) {
                item.is_available = false;
                item.availability = 'unverified';
              }
            }
            continue;
          }

          for (const item of this.items) {
            if (matches(item)) {
              const liveVariant = product.variants.find(
                (v) => String(v.id) === String(item.variant_id)
              );

              if (liveVariant) {
                item.slug = product.slug || item.slug;
                item.product_id = product.id || item.product_id;
                item.title = product.title || item.title;
                item.sku = liveVariant.sku ?? item.sku;
                item.size = liveVariant.size === undefined ? item.size : liveVariant.size;
                item.color = liveVariant.color === undefined ? item.color : liveVariant.color;
                item.image_url = variantImage(product, liveVariant.id) || '';
                const liveMinor = extractPriceMinor(liveVariant.price ?? liveVariant.price_minor);
                const hasValidPrice = liveMinor !== null;
                if (hasValidPrice) {
                  item.price_minor = liveMinor;
                }
                const holdMatch = holdsByVariant.get(String(item.variant_id));
                const hasActiveHold = Boolean(
                  holdMatch &&
                  holdMatch.backed !== false &&
                  typeof holdMatch.expires_at === 'string' &&
                  Date.parse(holdMatch.expires_at) > Date.now() &&
                  Number(holdMatch.quantity || 0) >= Number(item.quantity || 1)
                );
                const isAvailable = hasValidPrice && liveVariant.is_active !== false && (liveVariant.availability === 'available' || hasActiveHold);
                item.is_available = isAvailable;
                item.availability = isAvailable ? 'available' : (!hasValidPrice ? 'unavailable' : (liveVariant.availability || 'unavailable'));
              } else {
                // Variant no longer exists in active catalog
                item.is_available = false;
                item.availability = 'unavailable';
              }
            }
          }
        } catch (err) {
          // If product is 404 (deactivated or deleted), mark all items for this product as unavailable
          if (err && (err.status === 404 || err.message?.includes('404'))) {
            for (const item of this.items) {
              if (matches(item)) {
                item.is_available = false;
                item.availability = 'unavailable';
              }
            }
          } else {
            // Network failure or offline: preserve item in cart but mark availability as unverified
            for (const item of this.items) {
              if (matches(item)) {
                item.is_available = false;
                item.availability = 'unverified';
              }
            }
          }
        }
      }

      for (const item of this.items) {
        if (!checked.has(item)) { item.is_available = false; item.availability = 'unverified'; }
      }

      if (holdsByVariant.size > 0 || this.items.some(i => i.hold_expires_at)) {
        for (const item of this.items) {
          const match = holdsByVariant.get(String(item.variant_id));
          if (match && typeof match.expires_at === 'string') {
            item.hold_expires_at = match.expires_at;
            item.hold_expired = Date.parse(match.expires_at) <= Date.now();
          } else if (item.hold_expires_at) {
            item.hold_expired = true;
          }
        }
      }

      this.save();
    } finally {
      this.isReconciling = false;
      this.notify();
    }
  }
}

export const cart = new CartStore();
