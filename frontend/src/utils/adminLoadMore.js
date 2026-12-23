import { escapeHtml } from './dom.js';

export const ADMIN_BATCH_SIZE = 10;

export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Deduplicate incoming items against existing items by key while preserving order.
 * Prevents duplicate rows when offset pagination shifts after new inserts/uploads.
 */
export function dedupeAppendById(existing = [], incoming = [], keyFn = (item) => item?.id) {
  const safeExisting = Array.isArray(existing) ? existing : [];
  const safeIncoming = Array.isArray(incoming) ? incoming : [];
  const seen = new Set();
  for (const item of safeExisting) {
    const k = keyFn(item);
    if (k !== undefined && k !== null) seen.add(String(k));
  }
  const added = [];
  for (const item of safeIncoming) {
    const k = keyFn(item);
    const keyStr = k !== undefined && k !== null ? String(k) : null;
    if (keyStr !== null && seen.has(keyStr)) continue;
    if (keyStr !== null) seen.add(keyStr);
    added.push(item);
  }
  return {
    merged: safeExisting.concat(added),
    added,
  };
}

/**
 * Client-side progressive (+10) slicer for endpoints returning a full filtered array.
 * Keeps only `shownCount` DOM nodes mounted at a time.
 */
export function createClientLoadMore(items = [], batchSize = ADMIN_BATCH_SIZE) {
  let allItems = Array.isArray(items) ? items.slice() : [];
  const step = Math.max(1, Number(batchSize) || ADMIN_BATCH_SIZE);
  let shownCount = Math.min(step, allItems.length);

  return {
    visible() {
      return allItems.slice(0, shownCount);
    },
    shown() {
      return shownCount;
    },
    total() {
      return allItems.length;
    },
    hasMore() {
      return shownCount < allItems.length;
    },
    remaining() {
      return Math.max(0, allItems.length - shownCount);
    },
    loadMore() {
      const prev = shownCount;
      shownCount = Math.min(allItems.length, shownCount + step);
      return allItems.slice(prev, shownCount);
    },
    collapse() {
      shownCount = Math.min(step, allItems.length);
      return allItems.slice(0, shownCount);
    },
    setItems(nextItems = [], { preserveCount = false } = {}) {
      allItems = Array.isArray(nextItems) ? nextItems.slice() : [];
      if (preserveCount) {
        shownCount = Math.min(allItems.length, Math.max(Math.min(step, allItems.length), shownCount));
      } else {
        shownCount = Math.min(step, allItems.length);
      }
      return allItems.slice(0, shownCount);
    },
  };
}

/**
 * IntersectionObserver memory guard for thumbnail images in long Load-More lists.
 * Unloads off-screen image bitmaps when more than `threshold` images are mounted
 * and restores them smoothly before re-entering the viewport.
 */
export function createMediaMemoryGuard(
  rootEl,
  {
    threshold = 20,
    rootMargin = '600px 0px 600px 0px',
    selector = 'img',
    ObserverClass = globalThis.IntersectionObserver,
  } = {},
) {
  if (!rootEl || typeof ObserverClass !== 'function') {
    return {
      observe() {},
      observeAll() {},
      disconnect() {},
      size: () => 0,
    };
  }

  const observed = new Set();
  const observer = new ObserverClass(
    (entries) => {
      const shouldUnload = observed.size > threshold;
      for (const entry of entries) {
        const img = entry.target;
        if (!img) continue;
        if (entry.isIntersecting) {
          const lazySrc = img.dataset?.lazySrc;
          if (lazySrc) {
            img.setAttribute('src', lazySrc);
            if (img.dataset) delete img.dataset.lazySrc;
            img.classList?.remove('is-mem-unloaded');
          }
        } else if (shouldUnload) {
          const currentSrc = img.getAttribute('src') || '';
          if (currentSrc && currentSrc !== TRANSPARENT_PIXEL) {
            if (img.dataset) img.dataset.lazySrc = currentSrc;
            img.setAttribute('src', TRANSPARENT_PIXEL);
            img.classList?.add('is-mem-unloaded');
          }
        }
      }
    },
    { root: null, rootMargin, threshold: 0 },
  );

  function observe(img) {
    if (!img || observed.has(img)) return;
    observed.add(img);
    observer.observe(img);
  }

  function observeAll(container = rootEl) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    container.querySelectorAll(selector).forEach(observe);
  }

  function disconnect() {
    observer.disconnect();
    observed.clear();
  }

  return {
    observe,
    observeAll,
    disconnect,
    size: () => observed.size,
  };
}

/**
 * Scroll smoothly back to the top of a section container or window.
 */
export function scrollToElementTop(el) {
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (typeof globalThis.window?.scrollTo === 'function') {
    globalThis.window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

/**
 * Unified Load More (+10) footer bar with progress hairline, compact collapse & top icons.
 */
export function renderLoadMoreBar({
  shown = 0,
  total = 0,
  batchSize = ADMIN_BATCH_SIZE,
  loading = false,
  noun = 'items',
  buttonId = '',
  buttonAttrs = '',
  resetId = '',
  resetAttrs = '',
  topId = '',
  topAttrs = '',
  extraClass = '',
} = {}) {
  const safeShown = Math.max(0, Number(shown) || 0);
  const safeTotal = Math.max(safeShown, Number(total) || 0);
  if (safeTotal === 0 && !loading) return '';

  const remaining = Math.max(0, safeTotal - safeShown);
  const nextCount = Math.min(batchSize, remaining);
  const pct = safeTotal > 0 ? Math.min(100, Math.round((safeShown / safeTotal) * 100)) : 0;
  const showCollapse = safeShown > batchSize * 2;
  const nounSafe = escapeHtml(noun);

  const loadBtnIdAttr = buttonId ? `id="${escapeHtml(buttonId)}"` : '';
  const resetIdAttr = resetId ? `id="${escapeHtml(resetId)}"` : '';
  const topIdAttr = topId ? `id="${escapeHtml(topId)}"` : '';

  const actionHtml = remaining > 0
    ? `
      <button type="button" class="btn btn-secondary btn-sm az-load-more-btn" ${loadBtnIdAttr} ${buttonAttrs} ${loading ? 'disabled' : ''}>
        ${loading
          ? '<span class="az-load-more-spinner" aria-hidden="true"></span><span>Loading…</span>'
          : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg><span>Load <span class="az-num">${nextCount}</span> more</span>`
        }
      </button>
    `
    : `<span class="az-load-more-done">All <span class="az-num">${safeTotal.toLocaleString('en-PK')}</span> ${nounSafe} loaded</span>`;

  const collapseBtnHtml = showCollapse
    ? `
      <button type="button" class="btn btn-secondary btn-icon-only btn-sm az-load-more-icon-btn" ${resetIdAttr} ${resetAttrs} data-tooltip="Collapse back to ${batchSize}" title="Collapse back to ${batchSize}" aria-label="Collapse back to ${batchSize}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 11 12 6 7 11"></polyline><polyline points="17 18 12 13 7 18"></polyline></svg>
      </button>
      <button type="button" class="btn btn-secondary btn-icon-only btn-sm az-load-more-icon-btn" ${topIdAttr} ${topAttrs} data-tooltip="Back to top" title="Back to top" aria-label="Back to top">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
      </button>
    `
    : '';

  return `
    <div class="az-load-more-bar ${escapeHtml(extraClass)}" data-az-load-more-bar>
      <div class="az-load-more-meta">
        <span class="az-load-more-count">Showing <strong class="az-num">${safeShown.toLocaleString('en-PK')}</strong> of <strong class="az-num">${safeTotal.toLocaleString('en-PK')}</strong> ${nounSafe}</span>
        <div class="az-load-more-track" aria-hidden="true">
          <div class="az-load-more-fill" style="width: ${pct}%;"></div>
        </div>
      </div>
      <div class="az-load-more-actions">
        ${collapseBtnHtml}
        ${actionHtml}
      </div>
    </div>
  `;
}
