import { getStoredUtmParams } from './utm.js';

const SESSION_STORAGE_KEY = 'alphazee_funnel_sid';
const SENT_STORAGE_KEY = 'alphazee_funnel_sent';

function getSessionKey() {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    let key = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!key) {
      const rand = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      key = `azs_${rand}`.slice(0, 48);
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, key);
    }
    return key;
  } catch {
    return null;
  }
}

function alreadySent(dedupeKey) {
  if (typeof window === 'undefined' || !window.sessionStorage) return false;
  try {
    const raw = window.sessionStorage.getItem(SENT_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    if (list.includes(dedupeKey)) return true;
    list.push(dedupeKey);
    window.sessionStorage.setItem(SENT_STORAGE_KEY, JSON.stringify(list.slice(-60)));
    return false;
  } catch {
    return false;
  }
}

export function trackFunnelEvent(eventType, { productId = null, variantId = null, dedupe = true } = {}) {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  const sessionKey = getSessionKey();
  if (!sessionKey) return;
  const dedupeKey = `${eventType}:${productId || ''}:${variantId || ''}`;
  if (dedupe && alreadySent(dedupeKey)) return;

  const utm = getStoredUtmParams?.() || {};
  const body = JSON.stringify({
    session_key: sessionKey,
    event_type: eventType,
    product_id: productId || null,
    variant_id: Number.isInteger(Number(variantId)) && Number(variantId) > 0 ? Number(variantId) : null,
    utm_source: utm.utm_source || null,
    utm_medium: utm.utm_medium || null,
    utm_campaign: utm.utm_campaign || null,
  });

  try {
    fetch('/api/v1/analytics/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Non-blocking analytics beacon
  }
}
