import { fetchStorefrontCapabilities } from './api.js';

export const CHECKOUT_UNAVAILABLE = 'Checkout is temporarily unavailable. You can still browse and save your cart.';

export function createCapabilitiesStore(fetchCapabilities = fetchStorefrontCapabilities) {
  let state = { checkoutEnabled: false, testMode: false, paymentMethods: ['cod'] };
  let loaded = false;
  let pending = null;
  const listeners = new Set();
  function publish(next) {
    state = Object.freeze(next);
    listeners.forEach(listener => listener(state));
  }
  function runFetch(resetOnError) {
    if (pending) return pending;
    pending = Promise.resolve().then(fetchCapabilities).then(data => {
      loaded = true;
      const enabled = data?.checkout_enabled === true && typeof data?.test_mode === 'boolean';
      const paymentMethods = Array.isArray(data?.payment_methods)
        ? data.payment_methods.filter(method => method === 'cod' || method === 'bank_transfer' || method === 'easypaisa') : ['cod'];
      publish({ checkoutEnabled: enabled, testMode: enabled && data.test_mode === true, paymentMethods });
    }).catch(() => {
      loaded = false;
      if (resetOnError) publish({ checkoutEnabled: false, testMode: false, paymentMethods: ['cod'] });
    }).finally(() => { pending = null; });
    return pending;
  }
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    refresh() {
      if (pending) return pending;
      publish({ checkoutEnabled: false, testMode: false, paymentMethods: ['cod'] });
      return runFetch(true);
    },
    ensureLoaded() {
      if (loaded) return Promise.resolve(state);
      return runFetch(false);
    },
  };
}

export const capabilities = createCapabilitiesStore();
