import {
  customerLogin,
  customerLogout,
  customerSignup,
  fetchCustomerSession,
  onCustomerSessionExpired,
} from './api.js';

const CHANNEL_NAME = 'alphazee_customer_auth';
const HANDOFF_TTL_MS = 5 * 60 * 1000;

const listeners = new Set();
let state = {
  authenticated: false,
  customer: null,
  defaultAddress: null,
  loading: false,
  initialized: false,
};

let postCheckoutHandoff = null;
let handoffTimer = null;
let channel = null;

function notify() {
  const snapshot = getCustomerAuthState();
  listeners.forEach(fn => {
    try { fn(snapshot); } catch {}
  });
}

function broadcast(type) {
  try {
    if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.unref?.();
    }
    channel?.postMessage({ type });
  } catch {}
}

if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.unref?.();
    channel.addEventListener('message', (event) => {
      if (event?.data?.type === 'session-changed') {
        refreshCustomerSession({ silent: true });
      }
    });
  } catch {}
}

onCustomerSessionExpired(() => {
  state = {
    authenticated: false,
    customer: null,
    defaultAddress: null,
    loading: false,
    initialized: true,
  };
  notify();
});

export function getCustomerAuthState() {
  return { ...state };
}

export function subscribeCustomerAuth(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPostCheckoutHandoff({ email, password, orderNumber }) {
  if (handoffTimer) clearTimeout(handoffTimer);
  postCheckoutHandoff = {
    email: String(email || '').trim(),
    password: String(password || ''),
    orderNumber: String(orderNumber || '').trim(),
    createdAt: Date.now(),
  };
  handoffTimer = setTimeout(() => {
    clearPostCheckoutHandoff();
  }, HANDOFF_TTL_MS);
  handoffTimer.unref?.();
}

export function peekPostCheckoutHandoff() {
  if (!postCheckoutHandoff) return null;
  if (Date.now() - postCheckoutHandoff.createdAt > HANDOFF_TTL_MS) {
    clearPostCheckoutHandoff();
    return null;
  }
  return { ...postCheckoutHandoff };
}

export function consumePostCheckoutHandoff() {
  const item = peekPostCheckoutHandoff();
  clearPostCheckoutHandoff();
  return item;
}

export function clearPostCheckoutHandoff() {
  if (handoffTimer) {
    clearTimeout(handoffTimer);
    handoffTimer = null;
  }
  postCheckoutHandoff = null;
}

function applySessionResponse(res) {
  state = {
    authenticated: Boolean(res?.authenticated && res?.customer),
    customer: res?.customer || null,
    defaultAddress: res?.default_address || null,
    loading: false,
    initialized: true,
  };
  notify();
  return getCustomerAuthState();
}

export async function refreshCustomerSession({ silent = false } = {}) {
  if (!silent && !state.initialized) {
    state = { ...state, loading: true };
    notify();
  }
  try {
    const res = await fetchCustomerSession();
    return applySessionResponse(res);
  } catch {
    state = {
      authenticated: false,
      customer: null,
      defaultAddress: null,
      loading: false,
      initialized: true,
    };
    notify();
    return getCustomerAuthState();
  }
}

export async function loginCustomerAccount(email, password) {
  const res = await customerLogin(email, password);
  clearPostCheckoutHandoff();
  const next = applySessionResponse(res);
  broadcast('session-changed');
  return next;
}

export async function signupCustomerAccount(payload) {
  const res = await customerSignup(payload);
  clearPostCheckoutHandoff();
  const next = applySessionResponse(res);
  broadcast('session-changed');
  return next;
}

export async function logoutCustomerAccount() {
  await customerLogout();
  clearPostCheckoutHandoff();
  state = {
    authenticated: false,
    customer: null,
    defaultAddress: null,
    loading: false,
    initialized: true,
  };
  notify();
  broadcast('session-changed');
}

export function updateCustomerProfileState(customerPatch) {
  if (!state.customer) return;
  state = {
    ...state,
    customer: { ...state.customer, ...customerPatch },
  };
  notify();
}
