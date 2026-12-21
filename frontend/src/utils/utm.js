/**
 * utm.js — Utility to extract, cache, and provide marketing attribution parameters (UTM).
 */

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
const STORAGE_KEY = 'alphazee_utm_params';
const MAX_UTM_LEN = 100;

function truncateUtm(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_UTM_LEN) : null;
}

function inferClickIdSource(params) {
  const ref = (typeof document !== 'undefined' ? document.referrer : '').toLowerCase();
  if (params.get('fbclid')) {
    return ref.includes('instagram.com') ? 'instagram' : 'facebook';
  }
  if (params.get('ttclid')) return 'tiktok';
  if (params.get('gclid')) return 'google';
  return null;
}

/**
 * Capture UTM parameters from the current URL and store in sessionStorage.
 */
export function captureLandingUtmParams() {
  if (typeof window === 'undefined') return;

  try {
    const params = new URLSearchParams(window.location.search);
    const captured = {};
    let hasUtm = false;

    for (const key of UTM_KEYS) {
      const val = truncateUtm(params.get(key));
      if (val) {
        captured[key] = val;
        hasUtm = true;
      }
    }

    if (!captured.utm_source) {
      const inferred = inferClickIdSource(params);
      if (inferred) {
        captured.utm_source = inferred;
        if (!captured.utm_medium) captured.utm_medium = 'paid_social';
        hasUtm = true;
      }
    }

    if (hasUtm) {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(captured));
    }
  } catch (err) {
    console.warn('Unable to capture or store UTM parameters:', err);
  }
}

/**
 * Retrieve cached UTM parameters for order payload.
 * @returns {{ utm_source: string|null, utm_medium: string|null, utm_campaign: string|null }}
 */
export function getStoredUtmParams() {
  if (typeof window === 'undefined') {
    return { utm_source: null, utm_medium: null, utm_campaign: null };
  }

  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { utm_source: null, utm_medium: null, utm_campaign: null };
    }
    const parsed = JSON.parse(raw);
    return {
      utm_source: truncateUtm(parsed.utm_source),
      utm_medium: truncateUtm(parsed.utm_medium),
      utm_campaign: truncateUtm(parsed.utm_campaign),
    };
  } catch {
    return { utm_source: null, utm_medium: null, utm_campaign: null };
  }
}
