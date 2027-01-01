/**
 * Central API client for AlphaZee frontend storefront.
 *
 * Uses same-origin /api/v1 requests proxied through Vite in development,
 * or configurable VITE_API_BASE.
 */

const API_BASE = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE) || '/api/v1';
let ownerCsrfToken = null;
const ownerExpiryListeners = new Set();
let vendorCsrfToken = null;
const vendorExpiryListeners = new Set();
let customerCsrfToken = null;
const customerExpiryListeners = new Set();

export function removeLegacyAdminCredentials() {
  if (typeof window === 'undefined') return;
  for (const name of ['sessionStorage', 'localStorage']) {
    try { window[name]?.removeItem('alphazee_admin_key'); } catch {}
  }
}
removeLegacyAdminCredentials();

export function onOwnerSessionExpired(listener) {
  ownerExpiryListeners.add(listener);
  return () => ownerExpiryListeners.delete(listener);
}

function forgetOwnerSession() {
  const hadSession = ownerCsrfToken !== null;
  ownerCsrfToken = null;
  if (hadSession) ownerExpiryListeners.forEach(listener => listener());
}

export function onVendorSessionExpired(listener) {
  vendorExpiryListeners.add(listener);
  return () => vendorExpiryListeners.delete(listener);
}

function forgetVendorSession() {
  const hadSession = vendorCsrfToken !== null;
  vendorCsrfToken = null;
  if (hadSession) vendorExpiryListeners.forEach(listener => listener());
}

export function onCustomerSessionExpired(listener) {
  customerExpiryListeners.add(listener);
  return () => customerExpiryListeners.delete(listener);
}

function forgetCustomerSession() {
  const hadSession = customerCsrfToken !== null;
  customerCsrfToken = null;
  if (hadSession) customerExpiryListeners.forEach(listener => listener());
}

export async function loginOwner(username, password) {
  const session = await request('/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  ownerCsrfToken = session.csrf_token;
  return session;
}

export async function fetchOwnerSession() {
  const session = await request('/auth/session', { cache: 'no-store' });
  ownerCsrfToken = session.csrf_token;
  return session;
}

export async function logoutOwner() {
  await request('/auth/logout', { method: 'POST' });
  forgetOwnerSession();
}

export async function loginVendor(username, password) {
  const session = await request('/vendor/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  vendorCsrfToken = session.csrf_token;
  return session;
}

export async function fetchVendorSession() {
  const session = await request('/vendor/auth/session', { cache: 'no-store' });
  vendorCsrfToken = session.csrf_token;
  return session;
}

export async function logoutVendor() {
  try {
    await request('/vendor/auth/logout', { method: 'POST' });
  } finally {
    forgetVendorSession();
  }
}

export class ApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

function friendlyHttpStatusMessage(status) {
  switch (status) {
    case 400:
      return 'Please check the entered details and try again.';
    case 401:
      return 'Your session has expired or your credentials are incorrect. Please sign in again.';
    case 403:
      return 'You do not have permission for this action, or your session needs a refresh.';
    case 404:
      return 'The requested item or record could not be found.';
    case 408:
      return 'The request timed out. Please try again.';
    case 409:
      return 'This record changed or already exists. Please refresh and try again.';
    case 410:
      return 'This link or feature is no longer available.';
    case 413:
      return 'The uploaded file is too large. Please choose a smaller file.';
    case 422:
      return 'Some of the details entered are invalid. Please review and try again.';
    case 429:
      return 'Too many attempts. Please wait a moment and try again.';
    default:
      if (status >= 500) {
        return 'The server is temporarily busy or unavailable. Please try again in a moment.';
      }
      return 'Something went wrong while processing your request. Please try again.';
  }
}

function humanizeValidationDetail(item) {
  if (!item || typeof item !== 'object') return null;
  const rawMsg = String(item.msg || '').replace(/^Value error,\s*/i, '').trim();
  if (!rawMsg) return null;
  const loc = Array.isArray(item.loc) ? item.loc.filter((part) => part !== 'body' && part !== 'query') : [];
  const fieldRaw = loc.length ? String(loc[loc.length - 1]) : '';
  const fieldLabel = fieldRaw ? fieldRaw.replace(/_/g, ' ') : 'This field';
  if (/^field required$/i.test(rawMsg)) {
    return `Please enter ${fieldLabel}.`;
  }
  const minMatch = rawMsg.match(/at least (\d+) characters?/i);
  if (minMatch) {
    return `${fieldLabel.charAt(0).toUpperCase() + fieldLabel.slice(1)} must be at least ${minMatch[1]} characters.`;
  }
  const maxMatch = rawMsg.match(/at most (\d+) characters?/i);
  if (maxMatch) {
    return `${fieldLabel.charAt(0).toUpperCase() + fieldLabel.slice(1)} must be at most ${maxMatch[1]} characters.`;
  }
  if (/extra inputs are not permitted/i.test(rawMsg)) {
    return 'One of the submitted fields is not supported.';
  }
  return rawMsg;
}

function uploadTimeoutMessage(status) {
  if (status === 408 || status === 504) {
    return 'Upload timed out. Check whether the file was saved before retrying.';
  }
}

async function request(endpoint, options = {}) {
  const url = `${API_BASE}${endpoint}`;
  const headers = {
    'Accept': 'application/json',
    ...(typeof options.body === 'string' ? {'Content-Type':'application/json'} : {}),
    ...options.headers,
  };

  const method = (options.method || 'GET').toUpperCase();
  if ((endpoint.startsWith('/admin') || endpoint === '/auth/logout')
      && !['GET', 'HEAD', 'OPTIONS'].includes(method) && ownerCsrfToken) {
    headers['X-CSRF-Token'] = ownerCsrfToken;
  }
  if ((endpoint.startsWith('/vendor') && endpoint !== '/vendor/auth/login')
      && !['GET', 'HEAD', 'OPTIONS'].includes(method) && vendorCsrfToken) {
    headers['X-CSRF-Token'] = vendorCsrfToken;
  }
  if ((endpoint.startsWith('/customer') && !['/customer/auth/login', '/customer/auth/signup'].includes(endpoint))
      && !['GET', 'HEAD', 'OPTIONS'].includes(method) && customerCsrfToken) {
    headers['X-Customer-CSRF-Token'] = customerCsrfToken;
  }

  try {
    const res = await fetch(url, {
      ...options,
      credentials: 'same-origin',
      headers,
    });

    if (!res.ok) {
      if (res.status === 401) {
        if (endpoint.startsWith('/admin') || endpoint === '/auth/session' || endpoint === '/auth/logout') {
          forgetOwnerSession();
        } else if (endpoint.startsWith('/vendor')) {
          forgetVendorSession();
        } else if (endpoint.startsWith('/customer') && !['/customer/auth/login', '/customer/auth/signup'].includes(endpoint)) {
          forgetCustomerSession();
        }
      }
      let errorData = null;
      try {
        errorData = await res.json();
      } catch {
        // Response was not JSON
      }
      const detail = errorData?.detail;
      const uploadMessage = options.body instanceof FormData ? uploadTimeoutMessage(res.status) : undefined;
      let detailMessage = null;
      if (typeof detail === 'string') {
        detailMessage = detail;
      } else if (Array.isArray(detail) && detail.length > 0) {
        detailMessage = detail.map(humanizeValidationDetail).find(Boolean) || null;
      } else if (detail?.message) {
        detailMessage = detail.message;
      }
      const message = detailMessage || uploadMessage || friendlyHttpStatusMessage(res.status);
      throw new ApiError(message, res.status, errorData);
    }

    const data = res.status === 204 ? null : await res.json();
    if (!['GET','HEAD','OPTIONS'].includes(method) && !endpoint.startsWith('/admin/media/uploads') && (/^\/admin\/(products|collections|media|suppliers|inventory)(\/|$)/.test(endpoint)
      || /^\/vendor\/stock\/\d+\/(count|shortage)$/.test(endpoint))) {
      try { window.localStorage?.setItem('alphazee_catalog_changed', `${Date.now()}-${Math.random()}`); } catch {}
      if (typeof window !== 'undefined') window.dispatchEvent?.(new Event('alphazee:catalog-change'));
    }
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const rawMsg = String(err?.message || '');
    const isBrowserNetworkNoise = !rawMsg || /failed to fetch|load failed|networkerror|fetch failed/i.test(rawMsg);
    const friendlyNetwork = isBrowserNetworkNoise
      ? 'Unable to reach AlphaZee. Please check your internet connection and try again.'
      : rawMsg;
    throw new ApiError(friendlyNetwork, 0);
  }
}

// Owner catalog contracts used by the M4 authoring screens. All writes inherit
// same-origin cookies/CSRF from the central request client.
export function fetchOwnerProducts(params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== null && value !== ''));
  return request(`/admin/products?${query}`);
}
export function fetchOwnerProduct(id) { return request(`/admin/products/${encodeURIComponent(id)}`); }
export function createOwnerProduct(payload = {}) { return ownerCatalogWrite('/admin/products', payload); }
export function updateOwnerProduct(id, payload) { return ownerCatalogWrite(`/admin/products/${encodeURIComponent(id)}`, payload); }
export function deleteOwnerProduct(id) { return request(`/admin/products/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
export function transitionOwnerProduct(id, action, version) {
  if (!['publish', 'unpublish', 'archive', 'restore'].includes(action)) throw new Error('Unknown product action');
  return ownerCatalogWrite(`/admin/products/${encodeURIComponent(id)}/${action}`, { expected_version: version });
}
export function fetchOwnerCollections() { return request('/admin/collections'); }
export function fetchVariantStock(id) { return request(`/admin/catalog/variants/${encodeURIComponent(id)}/stock`); }
export function fetchStockHolds(id, params = {}) { return request(`/admin/inventory/${encodeURIComponent(id)}/holds?${new URLSearchParams(params)}`); }
export function createOwnerCollection(payload) { return ownerCatalogWrite('/admin/collections', payload); }
export function updateOwnerCollection(id, payload) { return ownerCatalogWrite(`/admin/collections/${encodeURIComponent(id)}`, payload); }
export function deleteOwnerCollection(id) { return request(`/admin/collections/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
export function reorderOwnerCollections(items) { return ownerCatalogWrite('/admin/collections/reorder', { items }); }
function ownerCatalogWrite(path, payload) {
  return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
}

export function fetchOwnerMedia(params = {}) {
  return request(`/admin/media?${new URLSearchParams(params)}`);
}
export function fetchOwnerMediaAsset(id) { return request(`/admin/media/${encodeURIComponent(id)}`); }
export function fetchOwnerMediaDetail(id) { return request(`/admin/media/${encodeURIComponent(id)}/detail`); }
export function fetchMediaStorageSummary() { return request('/admin/media/storage-summary'); }
export function rebuildMediaVariants(id) { return ownerCatalogWrite(`/admin/media/${encodeURIComponent(id)}/rebuild-variants`, {}); }

export function fetchServerMonitoringDashboard(nodeId = null) {
  const qs = nodeId ? `?node_id=${encodeURIComponent(nodeId)}` : '';
  return request(`/admin/server/dashboard${qs}`);
}
export function fetchServerMediaTrash({ page = 1, pageSize = 20 } = {}) {
  return request(`/admin/server/trash?page=${page}&page_size=${pageSize}`);
}
export function restoreServerTrashedMedia(assetId) {
  return ownerCatalogWrite(`/admin/server/trash/${encodeURIComponent(assetId)}/restore`, {});
}
export function purgeServerTrashedMedia(assetId) {
  return ownerCatalogWrite(`/admin/server/trash/${encodeURIComponent(assetId)}/purge`, {});
}
export function purgeServerTrashBulk(forceAll = false, backupsOnly = false) {
  return ownerCatalogWrite('/admin/server/trash/purge', {
    force_all: Boolean(forceAll),
    backups_only: Boolean(backupsOnly),
  });
}
export function runServerProbe() {
  return ownerCatalogWrite('/admin/server/probe', {});
}
export function flushServerCaches() {
  return ownerCatalogWrite('/admin/server/cache/flush', {});
}
export function saveProductMedia(id, payload) { return ownerCatalogWrite(`/admin/media/products/${encodeURIComponent(id)}`, payload); }
export function attachProductMedia(id, payload) { return ownerCatalogWrite(`/admin/media/products/${encodeURIComponent(id)}/attach`, payload); }
export function detachProductMedia(id, payload) { return ownerCatalogWrite(`/admin/media/products/${encodeURIComponent(id)}/detach`, payload); }
export function reorderProductMedia(id, payload) { return ownerCatalogWrite(`/admin/media/products/${encodeURIComponent(id)}/reorder`, payload); }
export function setProductRoles(id, payload) { return ownerCatalogWrite(`/admin/media/products/${encodeURIComponent(id)}/roles`, payload); }
export function saveCollectionMedia(id, payload) { return ownerCatalogWrite(`/admin/media/collections/${encodeURIComponent(id)}`, payload); }
export function saveMediaPoster(id, payload) { return ownerCatalogWrite(`/admin/media/${encodeURIComponent(id)}/poster`, payload); }
export function renameOwnerMedia(id, payload) { return ownerCatalogWrite(`/admin/media/${encodeURIComponent(id)}/rename`, payload); }
export function updateOwnerMediaFraming(id, payload) { return ownerCatalogWrite(`/admin/media/${encodeURIComponent(id)}/framing`, payload); }
export function deleteOwnerMedia(id, expectedVersion) { return ownerCatalogWrite(`/admin/media/${encodeURIComponent(id)}/delete`, { expected_version: expectedVersion }); }

export function fetchHeroSlides({ signal = null } = {}) {
  return request('/hero/slides', signal ? { signal } : {});
}
export function fetchAdminHeroSlides() { return request('/admin/media/hero/slides'); }
export function createAdminHeroSlide(payload) { return ownerCatalogWrite('/admin/media/hero/slides', payload); }
export function updateAdminHeroSlide(id, payload) { return ownerCatalogWrite(`/admin/media/hero/slides/${encodeURIComponent(id)}`, payload); }
export function reorderAdminHeroSlides(payload) { return ownerCatalogWrite('/admin/media/hero/slides/reorder', payload); }
export function deleteAdminHeroSlide(id, expectedVersion) { return ownerCatalogWrite(`/admin/media/hero/slides/${encodeURIComponent(id)}/delete`, { expected_version: expectedVersion }); }

// Let the browser set multipart boundaries; transport completion still awaits server acceptance.
export async function uploadCatalogMedia(file, { signal, onProgress, onProcessing, onQueued, waitForReady = true } = {}) {
  if (!globalThis.crypto?.randomUUID) return uploadOwnerMedia(file, { signal, onProgress, onProcessing, onQueued, waitForReady });
  const storageKey = `alphazee.media-upload:${JSON.stringify([file.name, file.size, file.lastModified])}`;
  const newId = () => crypto.randomUUID().replaceAll('-', '');
  let uploadId;
  try { uploadId = window.localStorage.getItem(storageKey); } catch {}
  if (!/^[a-f0-9]{32}$/.test(uploadId ?? '')) uploadId = newId();
  const save = id => {
    try {
      if (id) window.localStorage.setItem(storageKey, id);
      else window.localStorage.removeItem(storageKey);
    } catch {}
  };
  const begin = () => request('/admin/media/uploads', {
    method: 'POST', signal, body: JSON.stringify({ upload_id: uploadId, filename: file.name, size: file.size }),
  });
  const wait = async milliseconds => {
    await new Promise(resolve => setTimeout(resolve, milliseconds));
    signal?.throwIfAborted();
  };
  save(uploadId);
  let session;
  try {
    session = await begin();
  } catch (error) {
    signal?.throwIfAborted();
    if (error.status === 404) {
      save(null);
      return uploadOwnerMedia(file, { signal, onProgress, onProcessing, onQueued, waitForReady });
    }
    if (error.status !== 410 && error.status !== 409) throw error;
    uploadId = newId();
    save(uploadId);
    session = await begin();
  }
  const endpoint = `/admin/media/uploads/${uploadId}`;
  if (session.state === 'uploading') {
    const staged = new Set(session.staged_blocks);
    for (let offset = 0, index = 0; offset < file.size; offset += session.block_size, index++) {
      signal?.throwIfAborted();
      const blockId = index.toString(16).padStart(8, '0');
      const end = Math.min(offset + session.block_size, file.size);
      if (!staged.has(blockId)) {
        const block = file.slice(offset, end);
        for (let attempt = 0; ; attempt++) {
          try {
            const url = new URL(session.url);
            url.searchParams.set('comp', 'block');
            url.searchParams.set('blockid', btoa(blockId));
            const result = await fetch(url, { method: 'PUT', body: block, signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
            if (!result.ok) throw new ApiError('Azure rejected this upload block', result.status);
            break;
          } catch (error) {
            signal?.throwIfAborted();
            if (attempt === 2) throw new ApiError('Upload interrupted. Retry to resume from the saved blocks.');
            if (error.status === 403) session = await begin();
            await wait(500 * 2 ** attempt);
          }
        }
      }
      onProgress?.(Math.round(end / file.size * 100));
    }
    session = await request(`${endpoint}/complete`, { method: 'POST', signal });
  }
  if (!waitForReady && (session.state === 'queued' || session.state === 'processing')) {
    save(null);
    return { ...session, _queuedEndpoint: endpoint };
  }
  while (session.state === 'queued' || session.state === 'processing') {
    if (session.state === 'queued') onQueued?.(session);
    else onProcessing?.(session);
    await wait(2000);
    session = await request(endpoint, { signal, cache: 'no-store' });
  }
  save(null);
  if (session.state !== 'ready' || !session.asset?.id) throw new ApiError(session.failure_reason || 'Media processing failed');
  return session.asset;
}

export async function uploadOwnerMedia(file, { signal, onProgress, onProcessing, onQueued, waitForReady = true } = {}) {
  const body = new FormData();
  body.append('file', file);
  let initial;
  if (onProgress) {
    initial = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      const finish = () => signal?.removeEventListener('abort', abort);
      xhr.open('POST', `${API_BASE}/admin/media/queue`);
      xhr.setRequestHeader('Accept', 'application/json');
      if (ownerCsrfToken) xhr.setRequestHeader('X-CSRF-Token', ownerCsrfToken);
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
      };
      xhr.onload = () => {
        finish();
        let data;
        try { data = JSON.parse(xhr.responseText); } catch { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data?.id) resolve(data);
        else {
          if (xhr.status === 401) forgetOwnerSession();
          const detail = data?.detail;
          const message = typeof detail === 'string' ? detail
            : detail?.message || uploadTimeoutMessage(xhr.status) || 'Upload could not be accepted';
          reject(new ApiError(message, xhr.status, data));
        }
      };
      xhr.onerror = () => { finish(); reject(new ApiError('Upload connection failed. Check the library before retrying.', 0)); };
      xhr.onabort = () => { finish(); const error = new Error('Upload canceled. Check the library before retrying.'); error.name = 'AbortError'; reject(error); };
      if (signal?.aborted) { const error = new Error('Upload canceled'); error.name = 'AbortError'; reject(error); return; }
      signal?.addEventListener('abort', abort, { once: true });
      xhr.send(body);
    });
  } else {
    initial = await request('/admin/media/queue', { method: 'POST', body, signal });
  }

  // Legacy synchronous 201 response (no queue state, or direct ready asset)
  if (!initial?.state || (initial.state === 'ready' && !initial.asset)) return initial;
  if (initial.state === 'ready' && initial.asset?.id) return initial.asset;

  const jobId = initial?.id;
  if (!jobId) throw new ApiError('Media upload could not be queued');
  const queueEndpoint = `/admin/media/queue/${encodeURIComponent(jobId)}`;
  if (!waitForReady && (initial.state === 'queued' || initial.state === 'processing')) {
    return { ...initial, _queuedEndpoint: queueEndpoint };
  }
  let status = initial;
  while (status.state === 'queued' || status.state === 'processing') {
    if (status.state === 'queued') onQueued?.(status);
    else onProcessing?.(status);
    await new Promise(resolve => setTimeout(resolve, 1500));
    signal?.throwIfAborted();
    status = await request(queueEndpoint, { signal, cache: 'no-store' });
  }
  if (status.state !== 'ready' || !status.asset?.id) {
    throw new ApiError(status.failure_reason || 'Media optimization failed');
  }
  return status.asset;
}

export async function fetchOwnerMediaUploadStatus(endpoint) {
  return request(endpoint, { cache: 'no-store' });
}

let pendingCollectionsRequest = null;

/**
 * Fetch all active collections ordered by display_order.
 * Coalesces simultaneous initial boot callers into a single request while letting browser HTTP cache handle freshness.
 * @returns {Promise<{ collections: Array, total: number }>}
 */
let pendingFeaturedCollectionsRequest = null;

export async function fetchCollections({ featuredOnly = false } = {}) {
  if (featuredOnly) {
    if (pendingFeaturedCollectionsRequest) return pendingFeaturedCollectionsRequest;
    pendingFeaturedCollectionsRequest = request('/collections?featured_only=true').finally(() => {
      pendingFeaturedCollectionsRequest = null;
    });
    return pendingFeaturedCollectionsRequest;
  }
  if (pendingCollectionsRequest) return pendingCollectionsRequest;
  pendingCollectionsRequest = request('/collections').finally(() => {
    pendingCollectionsRequest = null;
  });
  return pendingCollectionsRequest;
}

export async function fetchStorefrontCapabilities() {
  return request('/storefront/capabilities', { cache: 'no-store' });
}

/**
 * Fetch paginated active products, optionally filtered by collection.
 * @param {Object} params
 * @param {string|null} [params.collectionId]
 * @param {number} [params.page=1]
 * @param {number} [params.pageSize=20]
 * @param {AbortSignal|null} [params.signal]
 * @returns {Promise<{ products: Array, total: number, page: number, page_size: number, collection_id: string|null }>}
 */
export async function fetchProducts({ collectionId = null, featuredOnly = false, page = 1, pageSize = 20, signal = null } = {}) {
  const query = new URLSearchParams();
  if (collectionId && collectionId !== 'all') {
    query.set('collection_id', collectionId);
  }
  if (featuredOnly) {
    query.set('featured_only', 'true');
  }
  query.set('page', String(page));
  query.set('page_size', String(pageSize));
  return request(`/products?${query.toString()}`, signal ? { signal } : {});
}

/**
 * Fetch active products featured in the hero carousel.
 * @returns {Promise<Array>}
 */
export async function fetchHeroProducts({ signal = null } = {}) {
  return request('/products/hero', signal ? { signal } : {});
}

/**
 * Fetch product detail by slug with variants.
 * @param {string} slug
 * @param {Object} [options]
 * @param {AbortSignal|null} [options.signal]
 * @returns {Promise<Object>}
 */
export async function fetchProductBySlug(slug, { signal = null } = {}) {
  return request(`/products/${encodeURIComponent(slug)}`, signal ? { signal } : {});
}

export function fetchProductById(id, { signal = null } = {}) {
  return request(`/catalog/products/${encodeURIComponent(id)}`, { cache: 'no-store', signal: signal || undefined });
}

/**
 * Submit customer checkout order to backend.
 * Automatically attaches an Idempotency-Key to prevent duplicate order placement.
 * @param {Object} orderData
 * @param {string|null} [idempotencyKey=null]
 * @returns {Promise<Object>} Created order details
 */
export async function submitOrder(orderData, idempotencyKey = null) {
  const body = JSON.stringify(orderData);
  const { account_password: _omittedPassword, ...persistablePayload } = orderData || {};
  const persistableBody = JSON.stringify(persistablePayload);
  const reserveAttempt = async () => {
    const pending = getPendingCheckoutAttempt();
    if (pending?.payload && JSON.stringify(pending.payload) !== persistableBody) {
      throw new ApiError('A previous checkout may have succeeded. Retry that submission before changing the order.', 409);
    }
    // Keep both cookie creation and reservation under the browser-wide lock.
    const session = await request('/orders/checkout-session', { cache: 'no-store' });
    const key = pending?.key || idempotencyKey || orderData.idempotency_key || session?.attempt_key || newCheckoutKey();
    const signature = await hashCommand(`${key}:${persistableBody}`);
    if (pending?.signature && signature && pending.signature !== signature) {
      throw new ApiError('A previous checkout may have succeeded. Recover that submission before changing the order.', 409);
    }
    savePendingCheckoutAttempt({ key, signature, payload: persistablePayload });
    return key;
  };
  const locks = globalThis.navigator?.locks;
  const effectiveIdemp = locks
    ? await locks.request(PENDING_CHECKOUT_KEY, reserveAttempt)
    : await reserveAttempt();
  try {
    const order = await request('/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': effectiveIdemp,
    },
    body,
    });
    clearPendingCheckoutAttempt(effectiveIdemp);
    return order;
  } catch (error) {
    if (error instanceof ApiError && ([400, 422].includes(error.status) ||
        (error.status === 409 && (['checkout_attempt_closed', 'insufficient_stock', 'customer_account_exists'].includes(error.data?.detail?.code) ||
          error.message.startsWith('Unable to place order: Insufficient stock'))))) {
      clearPendingCheckoutAttempt(effectiveIdemp);
    }
    throw error;
  }
}

const PENDING_CHECKOUT_KEY = 'alphazee_pending_checkout';
const SHARED_CHECKOUT_KEY = 'alphazee_pending_checkout_id';
let memoryPendingCheckout = null;

async function hashCommand(value) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function newCheckoutKey() {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return `chk_${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function getPendingCheckoutAttempt() {
  let shared;
  try { shared = JSON.parse(globalThis.window?.localStorage?.getItem(SHARED_CHECKOUT_KEY) || 'null'); } catch {}
  const sharedKey = shared?.key;
  try {
    const stored = globalThis.window?.sessionStorage?.getItem(PENDING_CHECKOUT_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (typeof parsed.key === 'string' && parsed.payload && typeof parsed.payload === 'object'
          && (!sharedKey || sharedKey === parsed.key)) return parsed;
    }
  } catch {}
  if (memoryPendingCheckout && (!sharedKey || memoryPendingCheckout.key === sharedKey)) return memoryPendingCheckout;
  return sharedKey ? shared : null;
}

function savePendingCheckoutAttempt(attempt) {
  memoryPendingCheckout = attempt;
  try { globalThis.window?.sessionStorage?.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(attempt)); } catch {}
  try {
    globalThis.window?.localStorage?.setItem(SHARED_CHECKOUT_KEY, JSON.stringify({ key: attempt.key, signature: attempt.signature }));
  } catch {}
}

function clearPendingCheckoutAttempt(key) {
  if (memoryPendingCheckout?.key === key) memoryPendingCheckout = null;
  try {
    const storage = globalThis.window?.sessionStorage;
    if (JSON.parse(storage?.getItem(PENDING_CHECKOUT_KEY) || 'null')?.key === key) storage.removeItem(PENDING_CHECKOUT_KEY);
  } catch {}
  try {
    const storage = globalThis.window?.localStorage;
    if (JSON.parse(storage?.getItem(SHARED_CHECKOUT_KEY) || 'null')?.key === key) storage.removeItem(SHARED_CHECKOUT_KEY);
  } catch {}
}

export async function recoverPendingOrder() {
  const attempt = getPendingCheckoutAttempt();
  if (!attempt) return null;
  const order = await request('/orders/recover', {
    method: 'POST', headers: { 'Idempotency-Key': attempt.key },
  });
  clearPendingCheckoutAttempt(attempt.key);
  return order;
}

export async function abandonPendingOrder(attemptKey) {
  const abandon = async () => {
    if (getPendingCheckoutAttempt()?.key !== attemptKey) {
      throw new ApiError('The previous checkout changed. Check its status before placing another order.');
    }
    const order = await request('/orders/abandon', {
      method: 'POST', headers: { 'Idempotency-Key': attemptKey },
    });
    clearPendingCheckoutAttempt(attemptKey);
    return order;
  };
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(PENDING_CHECKOUT_KEY, abandon) : abandon();
}

/**
 * Upload bank transfer receipt proof.
 * @param {string} orderNumber
 * @param {Object} receiptData
 * @returns {Promise<Object>} Updated order details
 */
export async function uploadReceipt(orderNumber, receiptData) {
  return request(`/orders/${encodeURIComponent(orderNumber)}/receipt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(receiptData),
  });
}

export function uploadReceiptFile(orderNumber, file, bankReference, { senderName = null, senderAccount = null, senderNote = null } = {}) {
  const body = new FormData();
  body.append('file', file);
  if (bankReference) body.append('bank_reference', bankReference);
  if (senderName) body.append('sender_name', senderName);
  if (senderAccount) body.append('sender_account', senderAccount);
  if (senderNote) body.append('sender_note', senderNote);
  return request(`/orders/${encodeURIComponent(orderNumber)}/receipt-file`, { method: 'POST', body });
}

/**
 * Track order status with a private access code or existing scoped session.
 * @param {string} orderNumber
 * @param {string} accessCode
 * @returns {Promise<Object>} Order details
 */
export async function fetchOrderStatus(orderNumber, accessCode) {
  if (accessCode) {
    await request('/orders/access', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_number: orderNumber, access_code: accessCode }),
    });
  }
  return request(`/orders/${encodeURIComponent(orderNumber)}`);
}

export async function fetchExchangeOptions(orderNumber, lineId) {
  return request(`/orders/${encodeURIComponent(orderNumber)}/exchange-options/${encodeURIComponent(lineId)}`);
}

export async function recoverAdminOrderAccess(orderId, verificationNote) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/access-recovery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verification_note: verificationNote }),
  });
}

export async function revokeAdminOrderAccess(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/access-revoke`, {
    method: 'POST',
  });
}

/**
 * Fetch high-level admin dashboard overview metrics.
 * @returns {Promise<Object>}
 */
export async function fetchAdminOverview() {
  return request('/admin/overview');
}

export async function fetchAdminOverviewDashboard({ preset = '30d', startDate = null, endDate = null } = {}) {
  const query = new URLSearchParams();
  if (preset) query.set('preset', preset);
  if (startDate) query.set('start_date', startDate);
  if (endDate) query.set('end_date', endDate);
  return request(`/admin/overview/dashboard?${query.toString()}`);
}

export async function fetchOverviewCodReceivables({ courier = null } = {}) {
  const query = new URLSearchParams();
  if (courier) query.set('courier', courier);
  const qs = query.toString();
  return request(`/admin/overview/cod-receivables${qs ? `?${qs}` : ''}`);
}

export async function fetchOverviewFunnelProducts({ preset = '30d', startDate = null, endDate = null } = {}) {
  const query = new URLSearchParams();
  if (preset) query.set('preset', preset);
  if (startDate) query.set('start_date', startDate);
  if (endDate) query.set('end_date', endDate);
  return request(`/admin/overview/funnel-products?${query.toString()}`);
}

export async function fetchOverviewRtoDiagnostics({ preset = '30d', startDate = null, endDate = null } = {}) {
  const query = new URLSearchParams();
  if (preset) query.set('preset', preset);
  if (startDate) query.set('start_date', startDate);
  if (endDate) query.set('end_date', endDate);
  return request(`/admin/overview/rto-diagnostics?${query.toString()}`);
}

/**
 * Fetch real-time inventory metrics across all active supplier variants.
 * @returns {Promise<{ items: Array, total_variants: number }>}
 */
export async function fetchAdminInventory() {
  return request('/admin/inventory/summary');
}

export async function fetchAdminInventoryDetail(supplierVariantId, { eventsPage = 1, eventsPageSize = 25, eventsReason = '' } = {}) {
  const query = new URLSearchParams();
  query.set('events_page', String(eventsPage));
  query.set('events_page_size', String(eventsPageSize));
  if (eventsReason && eventsReason !== 'all') query.set('events_reason', eventsReason);
  return request(`/admin/inventory/${encodeURIComponent(supplierVariantId)}?${query.toString()}`);
}

/**
 * Adjust physical stock with optimistic concurrency guard.
 * @param {Object} payload { supplier_variant_id, quantity_delta, expected_version, reason, reference_id }
 * @returns {Promise<Object>}
 */
export async function adjustAdminInventory(payload) {
  return request('/admin/inventory/adjust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch paginated admin orders with optional status filter.
 * @param {Object} [params]
 * @param {string|null} [params.status]
 * @param {number} [params.page=1]
 * @param {number} [params.pageSize=20]
 * @returns {Promise<{ orders: Array, total: number, page: number, page_size: number }>}
 */
export async function fetchAdminOrders({ status = null, paymentMethod = null, page = 1, pageSize = 20, orderId = null, search = '', couponCode = null, startDate = null, endDate = null, attention = null } = {}) {
  const query = new URLSearchParams();
  if (orderId) query.set('order_id', orderId);
  if (search.trim()) query.set('q', search.trim());
  if (couponCode && couponCode.trim()) query.set('coupon_code', couponCode.trim().toUpperCase());
  if (status && status !== 'all') query.set('order_status', status);
  if (paymentMethod && paymentMethod !== 'all') query.set('payment_method', paymentMethod);
  if (startDate) query.set('start_date', startDate);
  if (endDate) query.set('end_date', endDate);
  if (attention) query.set('attention', attention);
  query.set('page', String(page));
  query.set('page_size', String(pageSize));
  return request(`/admin/orders?${query.toString()}`);
}

export async function fetchAdminOrderDetail(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}`);
}

export async function fetchAdminCustomers({
  search = '',
  cityZone = null,
  riskFlag = null,
  repeatOnly = false,
  sort = null,
  codBlocked = null,
  hasRto = null,
  marketingOptIn = null,
  tag = null,
  page = 1,
  pageSize = 25,
} = {}) {
  const query = new URLSearchParams();
  if (search && search.trim()) query.set('search', search.trim());
  if (cityZone && cityZone !== 'all') query.set('city_zone', cityZone);
  if (riskFlag && riskFlag !== 'all') query.set('risk_flag', riskFlag);
  if (repeatOnly) query.set('repeat_only', 'true');
  if (sort && String(sort).trim()) query.set('sort', String(sort).trim());
  if (codBlocked === true || codBlocked === 'true') query.set('cod_blocked', 'true');
  else if (codBlocked === false || codBlocked === 'false') query.set('cod_blocked', 'false');
  if (hasRto === true || hasRto === 'true') query.set('has_rto', 'true');
  else if (hasRto === false || hasRto === 'false') query.set('has_rto', 'false');
  if (marketingOptIn === true || marketingOptIn === 'true') query.set('marketing_opt_in', 'true');
  else if (marketingOptIn === false || marketingOptIn === 'false') query.set('marketing_opt_in', 'false');
  if (tag && String(tag).trim() && tag !== 'all') query.set('tag', String(tag).trim());
  query.set('page', String(page));
  query.set('page_size', String(pageSize));
  return request(`/admin/customers?${query.toString()}`);
}

export async function fetchAdminCustomerTags() {
  return request('/admin/customers/tags');
}

export async function fetchAdminCustomerDetail(customerId) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}`);
}

export async function updateAdminCustomer(customerId, payload) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchAdminCustomerEvents(customerId, { page = 1, pageSize = 50 } = {}) {
  const query = new URLSearchParams();
  query.set('page', String(page));
  query.set('page_size', String(pageSize));
  return request(`/admin/customers/${encodeURIComponent(customerId)}/events?${query.toString()}`);
}

export async function createAdminCustomerEvent(customerId, payload) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}/events`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateAdminCustomerAddress(customerId, addressId, payload) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}/addresses/${encodeURIComponent(addressId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

/**
 * Owner verifies received bank transfer funds.
 * @param {string} orderId
 * @param {string|null} [receiptId]
 * @returns {Promise<Object>} Updated order details
 */
export async function verifyOrderPayment(orderId, receiptId = null, { confirmOrder = false } = {}) {
  const params = new URLSearchParams();
  if (receiptId) params.set('receipt_id', receiptId);
  if (confirmOrder) params.set('confirm_order', 'true');
  const query = params.toString() ? `?${params.toString()}` : '';
  return request(`/admin/orders/${encodeURIComponent(orderId)}/verify-payment${query}`, {
    method: 'POST',
  });
}

export async function rejectOrderPayment(orderId, { action, reason, receiptId = null }) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/reject-payment`, {
    method: 'POST',
    body: JSON.stringify({ action, reason, receipt_id: receiptId }),
  });
}

/**
 * Record operational supplier acceptance and allocate inventory for fulfillment.
 * @param {string} orderId
 * @param {string|null} [notes]
 * @returns {Promise<Object>} Updated order details
 */
export async function confirmSupplierAcceptance(orderId, notes = null) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/confirm-supplier`, {
    method: 'POST',
    body: JSON.stringify({ notes }),
  });
}

/**
 * Flag expired unpaid bank transfers for owner review without releasing stock.
 * @returns {Promise<{ review_count: number, review_order_ids: string[] }>}
 */
export async function reviewExpiredOrders() {
  return request('/admin/orders/review-expired', {
    method: 'POST',
  });
}

export async function fetchPaymentInstructionsPreview(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/payment-instructions-preview`);
}

export async function markPaymentInstructionsSent(orderId, { channel, reference }) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/instructions-sent`, {
    method: 'POST',
    body: JSON.stringify({ confirmed_sent: true, channel, reference }),
  });
}

export async function resolvePaymentReview(orderId, { resolution, note }) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/payment-review`, {
    method: 'POST',
    body: JSON.stringify({ funds_checked: true, resolution, note }),
  });
}

/**
 * Mark order as delivered.
 * @param {string} orderId
 * @returns {Promise<Object>} Updated order details
 */
export async function deliverOrder(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/deliver`, {
    method: 'POST',
  });
}

/**
 * Cancel order and release held reservations.
 * @param {string} orderId
 * @returns {Promise<Object>} Updated order details
 */
export async function cancelOrder(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/cancel`, {
    method: 'POST',
  });
}

/**
 * Initiate RTO return for a dispatched order in transit with courier.
 * @param {string} orderId
 * @param {Object} [payload] { reason, rto_courier_cost_minor }
 * @returns {Promise<Object>} Updated order details
 */
export async function initiateOrderRto(orderId, payload = {}) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/rto`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Record per-line physical receipt of an RTO parcel in quarantine.
 * @param {string} orderId
 * @returns {Promise<Object>} Updated order details
 */
export async function receiveOrderRto(orderId, lines) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/rto-received`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines }),
  });
}

/**
 * Record physical condition inspection and restock an RTO parcel.
 * @param {string} orderId
 * @param {Object} payload { lines: [{order_line_id, sellable_quantity, damaged_quantity}], notes }
 * @returns {Promise<Object>} Updated order details
 */
export async function inspectAndRestockRtoOrder(orderId, { lines, notes = '' }) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/rto-inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines, notes: notes || undefined }),
  });
}

export async function previewLegacyShipmentStock(shipmentId) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/stock-reconciliation`);
}

export async function reconcileLegacyShipmentStock(shipmentId, payload) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/stock-reconciliation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}



/**
 * Fetch all registered suppliers.
 * @returns {Promise<{ suppliers: Array, total: number }>}
 */
export async function fetchAdminSuppliers() {
  return request('/admin/suppliers');
}

export async function fetchAdminCatalogVariants() {
  return request('/admin/catalog/variants');
}

/**
 * Register a new supplier.
 * @param {Object} supplierData { name, slug, status, notes }
 * @returns {Promise<Object>}
 */
export async function createAdminSupplier(supplierData) {
  return request('/admin/suppliers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(supplierData),
  });
}

/**
 * Quick-provision an approved supplier and initial vendor portal login.
 * @param {Object} payload { name, whatsapp_number, username, password, notes }
 * @returns {Promise<Object>}
 */
export async function quickProvisionAdminSupplier(payload) {
  return request('/admin/suppliers/quick-provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch dedicated supplier details by username or slug.
 * @param {string} handle
 * @returns {Promise<Object>}
 */
export async function fetchAdminSupplierByHandle(handle) {
  return request(`/admin/suppliers/by-handle/${encodeURIComponent(handle)}`);
}

/**
 * Update supplier profile and business info.
 * @param {string} supplierId
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
export async function updateAdminSupplier(supplierId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch dedicated supplier statement and ledger by username or slug.
 * @param {string} handle
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
export async function fetchAdminSupplierLedgerByHandle(handle, { page = 1, pageSize = 50 } = {}) {
  return request(`/admin/suppliers/by-handle/${encodeURIComponent(handle)}/ledger?page=${page}&page_size=${pageSize}`);
}

/**
 * Fetch authenticated vendor profile and onboarding status.
 * @returns {Promise<Object>}
 */
export async function fetchVendorProfile() {
  return request('/vendor/profile');
}

/**
 * Submit vendor onboarding and profile details.
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
export async function updateVendorProfile(payload) {
  return request('/vendor/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Assign a catalog variant to a supplier.
 * @param {string} supplierId
 * @param {Object} payload { variant_id, supplier_cost_minor, active }
 * @returns {Promise<Object>}
 */
export async function assignSupplierVariant(supplierId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/variants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch supplier agreement terms.
 * @param {string} supplierId
 */
export async function fetchSupplierAgreement(supplierId) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/agreement`);
}

/**
 * Update supplier agreement terms.
 * @param {string} supplierId
 * @param {Object} payload { payable_trigger, payment_terms_days, notes }
 */
export async function updateSupplierAgreement(supplierId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/agreement`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch supplier ledger entries and summary.
 * @param {string} supplierId
 * @param {number} page
 * @param {number} pageSize
 */
export async function fetchSupplierLedger(supplierId, page = 1, pageSize = 50) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger?page=${page}&page_size=${pageSize}`);
}

/**
 * Fetch real-time supplier liability and ledger summary.
 * @param {string} supplierId
 */
export async function fetchSupplierLedgerSummary(supplierId) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/summary`);
}

/**
 * Manually post an approved supplier charge.
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, reference, effective_date, notes }
 */
export async function postSupplierManualCharge(supplierId, payload) {
  return postFinanceCommand(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/charge`, payload);
}

/**
 * Manually post an acknowledged vendor credit note.
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, reference, effective_date, notes }
 */
export async function postSupplierCreditNote(supplierId, payload) {
  return postFinanceCommand(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/credit-note`, payload);
}

/**
 * Immutably reverse a posted ledger entry.
 * @param {string} supplierId
 * @param {string} entryId
 * @param {string} reason
 */
export async function reverseSupplierLedgerEntry(arg1, arg2, arg3) {
  let supplierId = null;
  let entryId = null;
  let reason = '';
  if (arg3 !== undefined && arg3 !== null) {
    if (typeof arg2 === 'string' && typeof arg3 === 'string') {
      supplierId = arg1;
      entryId = arg2;
      reason = arg3;
    } else {
      entryId = arg1;
      reason = arg2;
      supplierId = arg3;
    }
  } else {
    entryId = arg1;
    reason = arg2;
  }
  const url = supplierId
    ? `/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/${encodeURIComponent(entryId)}/reverse`
    : `/admin/suppliers/ledger/${encodeURIComponent(entryId)}/reverse`;
  return request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
}

/**
 * Preview opening balance calculation.
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, direction, as_of_date, reference, notes }
 */
export async function previewSupplierOpeningBalance(supplierId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/opening-balance/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Commit opening balance entry.
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, direction, as_of_date, reference, notes }
 */
export async function applySupplierOpeningBalance(supplierId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/opening-balance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

const pendingFinanceCommands = new Map();

async function postFinanceCommand(endpoint, payload) {
  if (payload.idempotency_key) return ownerCatalogWrite(endpoint, payload);

  const identity = JSON.stringify([endpoint, payload]);
  const digest = await hashCommand(identity);
  const storageKey = digest && `alphazee_finance_command_${digest}`;
  const reserveKey = () => {
    let key = pendingFinanceCommands.get(identity);
    if (storageKey) {
      try { key = globalThis.localStorage.getItem(storageKey) || key; } catch {}
    }
    key ||= newCheckoutKey();
    pendingFinanceCommands.set(identity, key);
    if (storageKey) {
      try { globalThis.localStorage.setItem(storageKey, key); } catch {}
    }
    return key;
  };
  const locks = globalThis.navigator?.locks;
  const key = storageKey && locks ? await locks.request(storageKey, reserveKey) : reserveKey();
  const result = await ownerCatalogWrite(endpoint, { ...payload, idempotency_key: key });
  pendingFinanceCommands.delete(identity);
  if (storageKey) {
    try {
      if (globalThis.localStorage.getItem(storageKey) === key) globalThis.localStorage.removeItem(storageKey);
    } catch {}
  }
  return result;
}

/**
 * Record a supplier payment and allocate against charges (VF2).
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, payment_method, reference, effective_date, notes, auto_allocate_fifo, allocations }
 */
export async function postSupplierPayment(supplierId, payload) {
  return postFinanceCommand(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/payment`, payload);
}

/**
 * Disburse an unallocated advance payment to a supplier (VF2).
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, payment_method, reference, effective_date, notes }
 */
export async function postSupplierAdvance(supplierId, payload) {
  return postFinanceCommand(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/advance`, payload);
}

/**
 * Allocate unallocated payment/advance funds against a charge (VF2).
 * @param {string} supplierId
 * @param {string} paymentId
 * @param {Object} payload { charge_entry_id, amount_minor }
 */
export async function allocateSupplierPayment(supplierId, paymentId, payload) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/payments/${encodeURIComponent(paymentId)}/allocate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Record cash refund received from a supplier (VF2).
 * @param {string} supplierId
 * @param {Object} payload { amount_minor, refund_method, reference, effective_date, notes }
 */
export async function postSupplierRefund(supplierId, payload) {
  return postFinanceCommand(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/refund`, payload);
}

/**
 * Get unpaid charges and unallocated advances for allocation (VF2).
 * @param {string} supplierId
 */
export async function fetchSupplierUnpaidAndAdvances(supplierId) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/ledger/unpaid-and-advances`);
}

/**
 * Get supplier period statement with opening, movement, and closing reconciliation (VF2).
 * @param {string} supplierId
 * @param {string} startDate
 * @param {string} endDate
 */
export async function fetchSupplierStatement(supplierId, startDate, endDate) {
  return request(`/admin/suppliers/${encodeURIComponent(supplierId)}/statement?start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`);
}


/**
 * Dispatch an order with courier tracking information.
 * @param {string} orderId
 * @param {Object} payload { courier_code, tracking_number, shipping_cost_minor, tracking_url }
 * @returns {Promise<Object>} Created shipment
 */
export async function dispatchAdminOrder(orderId, payload) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Update delivery status for a courier shipment.
 * @param {string} shipmentId
 * @param {Object} payload { status, rto_reason, rto_courier_cost_minor }
 * @returns {Promise<Object>} Updated shipment
 */
export async function updateAdminShipmentStatus(shipmentId, payload) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Record courier COD cash remittance into bank account.
 * @param {string} shipmentId
 * @param {Object} payload { remitted_amount_minor, reference }
 * @returns {Promise<Object>} Updated shipment
 */
export async function recordAdminCodRemittance(shipmentId, payload) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/remittance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function fetchAdminShipmentSettlement(shipmentId) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/settlement`);
}

export async function recordAdminRefundExecution(returnId, payload) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/refund-executions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

/**
 * Fetch owner gross profit, COGS, courier expenses, and unit economics report.
 * @returns {Promise<Object>}
 */
export async function fetchAdminProfitLoss() {
  return request('/admin/analytics/profit-loss');
}

/**
 * Validate coupon code against subtotal in storefront checkout.
 * @param {string} code
 * @param {number} subtotalMinor
 * @param {number} [shippingFeeMinor=0]
 * @returns {Promise<Object>}
 */
export async function validateCoupon(code, subtotalMinor, shippingFeeMinor = 0) {
  return request('/coupons/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      subtotal_minor: subtotalMinor,
      shipping_fee_minor: shippingFeeMinor,
    }),
  });
}

/**
 * Submit customer return or size exchange request.
 * @param {Object} payload { order_id, order_line_id, return_type, reason, customer_notes, exchange_variant_id }
 * @returns {Promise<Object>}
 */
export async function requestOrderReturn(payload) {
  return request('/returns/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch all promotional coupons for admin management.
 * @param {boolean} [activeOnly=false]
 * @returns {Promise<Array>}
 */
export async function fetchAdminCoupons(activeOnly = false) {
  const query = activeOnly ? '?active_only=true' : '';
  return request(`/admin/coupons${query}`);
}

/**
 * Create a new promotional discount coupon.
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
export async function createAdminCoupon(payload) {
  return request('/admin/coupons', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Update an existing promotional coupon.
 * @param {string} couponId
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
export async function updateAdminCoupon(couponId, payload) {
  return request(`/admin/coupons/${encodeURIComponent(couponId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Delete a coupon by ID.
 * @param {string} couponId
 * @returns {Promise<void>}
 */
export async function deleteAdminCoupon(couponId) {
  return request(`/admin/coupons/${encodeURIComponent(couponId)}`, {
    method: 'DELETE',
  });
}

/**
 * List customer return requests.
 * @param {Object} [filters] { orderId, status }
 * @returns {Promise<Array>}
 */
export async function fetchAdminReturns(filters = {}) {
  const params = new URLSearchParams();
  if (filters.orderId) params.set('order_id', filters.orderId);
  if (filters.status) params.set('status', filters.status);
  const qs = params.toString() ? `?${params.toString()}` : '';
  return request(`/admin/returns${qs}`);
}

/**
 * Approve a return request.
 * @param {string} returnId
 * @param {Object} [payload] { refund_amount_minor }
 * @returns {Promise<Object>}
 */
export async function approveAdminReturn(returnId, payload = {}) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function dispatchAdminReplacement(returnId, payload) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/dispatch-replacement`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

export async function inspectAdminShipmentRto(shipmentId, payload) {
  return request(`/admin/shipments/${encodeURIComponent(shipmentId)}/inspect-rto`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

export async function receiveAdminReturn(returnId, receivedQuantity) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ received_quantity: receivedQuantity }),
  });
}

export async function inspectAdminReturn(returnId, payload) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Complete a return request, record bank refund ref, and restock inventory.
 * @param {string} returnId
 * @param {Object} payload { refund_reference, should_restock }
 * @returns {Promise<Object>}
 */
export async function completeAdminReturn(returnId, payload = {}) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Reject a customer return request.
 * @param {string} returnId
 * @returns {Promise<Object>}
 */
export async function rejectAdminReturn(returnId) {
  return request(`/admin/returns/${encodeURIComponent(returnId)}/reject`, {
    method: 'POST',
  });
}

/**
 * Fetch marketing UTM campaign performance attribution summary.
 * @returns {Promise<Object>}
 */
export async function fetchAdminMarketingAnalytics(params = {}) {
  const query = new URLSearchParams();
  if (params.start_date) query.set('start_date', params.start_date);
  if (params.end_date) query.set('end_date', params.end_date);
  const qStr = query.toString();
  return request(`/admin/analytics/marketing${qStr ? `?${qStr}` : ''}`);
}

/**
 * Record a new business expense.
 * @param {Object} payload { category, amount_minor, incurred_date, paid_date, payee, reference, payment_method, linked_shipment_id, linked_return_id, linked_courier_settlement_id, notes }
 */
export async function createBusinessExpense(payload) {
  return postFinanceCommand('/admin/expenses', payload);
}

/**
 * Update or mark a business expense as paid.
 * @param {string} expenseId
 * @param {Object} payload
 */
export async function updateBusinessExpense(expenseId, payload) {
  return request(`/admin/expenses/${encodeURIComponent(expenseId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Fetch list of business expenses with filters.
 * @param {Object} params { start_date, end_date, category, payment_method, is_paid, limit, offset }
 */
export async function fetchBusinessExpenses(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return request(`/admin/expenses${qStr ? `?${qStr}` : ''}`);
}

/**
 * Fetch business expense summary aggregates and category breakdown.
 * @param {Object} params { start_date, end_date }
 */
export async function fetchBusinessExpenseSummary(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return request(`/admin/expenses/summary${qStr ? `?${qStr}` : ''}`);
}

/**
 * Fetch period financial statement, P&L, operating results, and cash reconciliation.
 * @param {Object} params { start_date, end_date, timezone }
 */
export async function fetchPeriodFinancialReport(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return request(`/admin/reports/period${qStr ? `?${qStr}` : ''}`);
}

/**
 * Fetch per-order economics list with line-item margins and supplier costs.
 * @param {Object} params { start_date, end_date, order_id, status, search, limit, offset }
 */
export async function fetchOrderEconomics(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return request(`/admin/reports/orders${qStr ? `?${qStr}` : ''}`);
}

/**
 * Get CSV export URL for order economics.
 * @param {Object} params { start_date, end_date }
 */
export function getOrderEconomicsCsvUrl(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return `${API_BASE}/admin/reports/orders/export${qStr ? `?${qStr}` : ''}`;
}

export function queueOrderReportExport(filters = {}) {
  return request('/admin/reports/orders/exports', { method: 'POST', body: JSON.stringify(filters) });
}

export function fetchOrderReportExports() {
  return request('/admin/reports/orders/exports', { cache: 'no-store' });
}

export function getOrderReportExportDownloadUrl(jobId) {
  return `${API_BASE}/admin/reports/orders/exports/${encodeURIComponent(jobId)}/download`;
}

/**
 * Get CSV export URL for period financial statement.
 * @param {Object} params { start_date, end_date }
 */
export function getPeriodReportCsvUrl(params = {}) {
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return `${API_BASE}/admin/reports/period/export${qStr ? `?${qStr}` : ''}`;
}

// ── Vendor Stock Portal APIs (VS2-VS3) ─────────────────────────────────────────

/**
 * Fetch assigned stock variants for the logged-in vendor.
 * @param {Object} params { page, limit, search }
 */
export async function fetchVendorStock(params = {}) {
  const { page = 1, limit = 50, ...filters } = params;
  const query = new URLSearchParams();
  for (const [key, val] of Object.entries({ ...filters, limit, offset: (page - 1) * limit })) {
    if (val !== undefined && val !== null && val !== '') {
      query.append(key, val);
    }
  }
  const qStr = query.toString();
  return request(`/vendor/stock${qStr ? `?${qStr}` : ''}`);
}

/**
 * Update physical count for a variant assigned to this vendor.
 * @param {number} variantId
 * @param {Object} body { counted_quantity, expected_version, reason, note, request_ref }
 */
export async function updateVendorStockCount(variantId, body) {
  return request(`/vendor/stock/${variantId}/count`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Explicitly report a stock shortage for a variant.
 * @param {number} variantId
 * @param {Object} body { reported_count, note }
 */
export async function reportVendorShortage(variantId, body) {
  return request(`/vendor/stock/${variantId}/shortage`, {
    method: 'POST',
    body: JSON.stringify({ ...body, variant_id: variantId }),
  });
}

/**
 * Fetch recent audit update history for variants assigned to this vendor.
 * @param {number} limit
 */
export async function fetchVendorStockHistory(limit = 30) {
  return request(`/vendor/stock/history?limit=${encodeURIComponent(limit)}`);
}

// ── Owner Administration of Vendor Users & Shortages ──────────────────────────

/**
 * Fetch provisioned vendor user accounts for a supplier.
 * @param {string} supplierId UUID
 */
export async function fetchSupplierVendorUsers(supplierId) {
  return request(`/admin/suppliers/${supplierId}/users`);
}

/**
 * Provision a new stock login for a supplier.
 * @param {string} supplierId UUID
 * @param {Object} body { username, password, allow_short_local }
 */
export async function provisionVendorUser(supplierId, body) {
  return request(`/admin/suppliers/${supplierId}/users`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Reset password for a vendor user account.
 * @param {string} vendorUserId UUID
 * @param {Object} body { password, allow_short_local }
 */
export async function resetVendorPassword(vendorUserId, body) {
  return request(`/admin/vendor-users/${vendorUserId}/reset-password`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Toggle active status of a vendor user account.
 * @param {string} vendorUserId UUID
 * @param {boolean} isActive
 */
export async function toggleVendorUserStatus(vendorUserId, isActive) {
  return request(`/admin/vendor-users/${vendorUserId}/toggle-status`, {
    method: 'POST',
    body: JSON.stringify({ is_active: isActive }),
  });
}

/**
 * Revoke all active sessions for a vendor user account.
 * @param {string} vendorUserId UUID
 */
export async function revokeVendorUserSessions(vendorUserId) {
  return request(`/admin/vendor-users/${encodeURIComponent(vendorUserId)}/revoke-sessions`, {
    method: 'POST',
  });
}

/**
 * Fetch open or all shortages for owner review.
 * @param {string|null} vendorId Optional filter
 */
export async function fetchShortages(vendorId = null) {
  const q = vendorId ? `?vendor_id=${encodeURIComponent(vendorId)}` : '';
  return request(`/admin/shortages${q}`);
}

/**
 * Resolve or cancel a reported stock shortage.
 * @param {string} shortageId UUID
 * @param {Object} body { resolution_action, resolution_note }
 */
export async function resolveShortage(shortageId, body) {
  return request(`/admin/shortages/${shortageId}/resolve`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ── VF6: Store Settings & Owner Preferences ──────────────────────────────────

let pendingPublicSettingsRequest = null;

/**
 * Fetch public store settings (branding, announcement bar, published policies, theme tokens).
 * Coalesces simultaneous boot callers into a single request while HTTP cache governs freshness.
 */
export async function fetchPublicStoreSettings() {
  if (pendingPublicSettingsRequest) return pendingPublicSettingsRequest;
  pendingPublicSettingsRequest = request('/store/settings').finally(() => {
    pendingPublicSettingsRequest = null;
  });
  return pendingPublicSettingsRequest;
}

/**
 * Fetch admin store settings (full configuration, draft policies, thresholds, version).
 */
export async function fetchAdminStoreSettings() {
  return request('/admin/settings');
}

/**
 * Update store settings with validation and audit log generation.
 * @param {Object} payload
 */
export async function updateAdminStoreSettings(payload) {
  return request('/admin/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Publish or unpublish a legal policy (delivery, return, terms, privacy).
 * @param {string} policyType 'delivery' | 'return' | 'terms' | 'privacy'
 * @param {boolean} publish
 */
export async function publishStorePolicy(policyType, publish) {
  return request(`/admin/settings/policies/${encodeURIComponent(policyType)}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publish }),
  });
}

/**
 * Fetch chronological audit logs of store settings changes.
 * @param {number} [limit=50]
 */
export async function fetchSettingsAuditLogs(limit = 50) {
  return request(`/admin/settings/audit-logs?limit=${encodeURIComponent(limit)}`);
}

/**
 * Fetch personal interface preferences for the authenticated owner.
 */
export async function fetchAdminPreferences() {
  return request('/admin/preferences');
}

/**
 * Update personal interface preferences.
 * @param {Object} payload { theme, table_density, default_date_range, nav_order, dashboard_layout }
 */
export async function updateAdminPreferences(payload) {
  return request('/admin/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Reset interface preferences to factory defaults.
 */
export async function resetAdminPreferences() {
  return request('/admin/preferences/reset', {
    method: 'POST',
  });
}









export async function confirmSupplierPickup(orderId) {
  return request(`/admin/orders/${encodeURIComponent(orderId)}/confirm-pickup`, { method: 'POST' });
}

export async function fetchCheckoutQuote(payload) {
  return request('/orders/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
}

export async function reviewStockOwnership(mappingId, payload) {
  return request(`/admin/inventory/${encodeURIComponent(mappingId)}/ownership-review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
}

// ── Customer Account & Isolated Tracking APIs ─────────────────────────────────

export async function fetchCustomerSession() {
  const res = await request('/customer/auth/session', { cache: 'no-store' });
  customerCsrfToken = res?.authenticated ? (res.csrf_token || null) : null;
  return res;
}

export async function customerSignup(payload) {
  const res = await request('/customer/auth/signup', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  customerCsrfToken = res?.csrf_token || null;
  return res;
}

export async function customerLogin(email, password) {
  const res = await request('/customer/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  customerCsrfToken = res?.csrf_token || null;
  return res;
}

export async function customerLogout() {
  try {
    await request('/customer/auth/logout', { method: 'POST' });
  } finally {
    forgetCustomerSession();
  }
}

export async function updateCustomerProfile(payload) {
  return request('/customer/profile', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function changeCustomerPassword(currentPassword, newPassword) {
  return request('/customer/auth/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
}

export async function fetchCustomerAddresses() {
  return request('/customer/addresses', { cache: 'no-store' });
}

export async function createCustomerAddress(payload) {
  return request('/customer/addresses', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateCustomerAddress(addressId, payload) {
  return request(`/customer/addresses/${encodeURIComponent(addressId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function deleteCustomerAddress(addressId) {
  return request(`/customer/addresses/${encodeURIComponent(addressId)}`, {
    method: 'DELETE',
  });
}

export async function fetchCustomerOrders({ page = 1, pageSize = 10 } = {}) {
  return request(`/customer/orders?page=${page}&page_size=${pageSize}`, { cache: 'no-store' });
}

export async function fetchCustomerOrderDetail(orderNumber) {
  return request(`/customer/orders/${encodeURIComponent(orderNumber)}`, { cache: 'no-store' });
}

export async function uploadCustomerOrderReceipt(orderNumber, file, bankReference = null, { senderName = null, senderAccount = null, senderNote = null } = {}) {
  const formData = new FormData();
  formData.append('file', file);
  if (bankReference) formData.append('bank_reference', bankReference);
  if (senderName) formData.append('sender_name', senderName);
  if (senderAccount) formData.append('sender_account', senderAccount);
  if (senderNote) formData.append('sender_note', senderNote);
  return request(`/customer/orders/${encodeURIComponent(orderNumber)}/receipts`, {
    method: 'POST',
    body: formData,
  });
}

export async function submitCustomerOrderReturn(orderNumber, payload) {
  return request(`/customer/orders/${encodeURIComponent(orderNumber)}/returns`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function adminResetCustomerPassword(customerId, newPassword) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}/reset-password`, {
    method: 'POST',
    body: JSON.stringify({ new_password: newPassword }),
  });
}

export async function adminToggleCustomerAccount(customerId, isActive) {
  return request(`/admin/customers/${encodeURIComponent(customerId)}/account-status`, {
    method: 'PATCH',
    body: JSON.stringify({ is_active: Boolean(isActive) }),
  });
}

// ============================================================================
// Cart Holds & Real-Time Stock Sync (SSE)
// ============================================================================

export async function fetchCartHolds() {
  return request('/cart/holds', { cache: 'no-store' });
}

export async function putCartHold(variantId, quantity) {
  return request(`/cart/holds/${encodeURIComponent(variantId)}`, {
    method: 'PUT',
    body: JSON.stringify({ quantity }),
  });
}

export async function deleteCartHold(variantId) {
  return request(`/cart/holds/${encodeURIComponent(variantId)}`, {
    method: 'DELETE',
  });
}

export async function extendCartHolds() {
  return request('/cart/holds/extend', {
    method: 'POST',
  });
}

/**
 * Subscribe to a Server-Sent Events (SSE) stock stream.
 * Safe no-op in Node/test environments where EventSource is unavailable.
 */
export function subscribeStockStream(url, onEvent) {
  if (typeof EventSource === 'undefined' || !url || typeof onEvent !== 'function') {
    return () => {};
  }

  let streamUrl = String(url);
  if (!/^https?:\/\//i.test(streamUrl) && !streamUrl.startsWith(API_BASE)) {
    streamUrl = streamUrl.startsWith('/') ? `${API_BASE}${streamUrl}` : `${API_BASE}/${streamUrl}`;
  }

  let closed = false;
  let es = null;
  let reconnectTimer = null;
  let attempt = 0;

  const handleMessage = (event) => {
    if (closed || !event?.data) return;
    try {
      const data = JSON.parse(event.data);
      onEvent(data);
    } catch {
      // Ignore malformed or keepalive payloads
    }
  };

  const connect = () => {
    if (closed) return;
    try {
      es = new EventSource(streamUrl, { withCredentials: true });
    } catch {
      return;
    }

    es.onopen = () => {
      attempt = 0;
    };

    es.addEventListener('message', handleMessage);
    es.addEventListener('stock_update', handleMessage);

    es.onerror = () => {
      if (closed) return;
      const closedState = typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
        ? EventSource.CLOSED
        : 2;
      if (es && es.readyState === closedState) {
        try { es.close(); } catch {}
        es = null;
        const delay = Math.min(30000, 1500 * Math.pow(2, attempt++));
        reconnectTimer = setTimeout(connect, delay);
      }
    };
  };

  connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      try { es.close(); } catch {}
      es = null;
    }
  };
}
