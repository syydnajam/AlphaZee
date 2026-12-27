import { fetchStockHolds } from '../../utils/api.js';
import { escapeHtml as esc } from '../../utils/dom.js';
import { adminPath } from '../../utils/adminRouting.js';
import {
  ADMIN_BATCH_SIZE,
  dedupeAppendById,
  renderLoadMoreBar,
} from '../../utils/adminLoadMore.js';

export function mountStockHolds(host, id, initial, isCurrent = () => true) {
  let alive = true, busy = false, data = initial;
  const current = () => alive && isCurrent();
  async function load(page, { append = false } = {}) {
    if (busy) return;
    busy = true;
    const buttons = [...host.querySelectorAll('button')].map(button => [button, button.disabled]); buttons.forEach(([button]) => { button.disabled = true; });
    try {
      const result = await fetchStockHolds(id, { page, page_size: ADMIN_BATCH_SIZE });
      if (current()) {
        if (append && data) {
          const { merged } = dedupeAppendById(
            data.holds || [],
            result.holds || [],
            (h) => h.id || `${h.order_id}-${h.stage}-${h.quantity}`,
          );
          data = { ...result, holds: merged };
        } else {
          data = result;
        }
        render();
      }
    }
    catch (error) { if (current()) host.querySelector('[role="status"]').textContent = error.message; }
    finally { busy = false; buttons.forEach(([button, disabled]) => { button.disabled = disabled; }); }
  }
  function render() {
    if (!current()) return;
    if (!data) { host.innerHTML = '<button type="button" class="btn btn-secondary" data-load-holds>Show stock holds</button><p role="status"></p>'; host.querySelector('button').addEventListener('click', () => load(1)); return; }
    const shownCount = (data.holds || []).length;
    const totalCount = data.total ?? shownCount;
    const loadMoreHtml = renderLoadMoreBar({
      shown: shownCount,
      total: totalCount,
      batchSize: ADMIN_BATCH_SIZE,
      loading: busy,
      noun: 'holds',
      buttonAttrs: 'data-holds-load-more',
      resetAttrs: 'data-holds-collapse',
      topAttrs: 'data-holds-top',
    });
    const cartHeld = data.cart_held_quantity ?? data.cart_held ?? 0;
    const orderHeld = data.order_held_quantity ?? data.order_held ?? Math.max(0, (data.held_reservations || 0) - cartHeld);
    host.innerHTML = `<p>Physical <strong>${data.physical_on_hand}</strong> / Order Holds <strong>${orderHeld}</strong> / In Carts (Temp) <strong>${cartHeld}</strong> / Available <strong>${data.available_to_sell}</strong></p>
      <p>${orderHeld} units reserved across ${totalCount} order holds${cartHeld > 0 ? ` · ${cartHeld} temporarily in customer carts` : ''}.</p>
      <ul>${(data.holds || []).map(h => `<li>${h.quantity} units · ${esc(h.stage)}${h.legacy_stock_hold ? ' · legacy reconciliation required' : ''} · ${h.order_link
        ? `<a class="admin-return-link" href="${adminPath(`orders/${encodeURIComponent(h.order_id)}`)}">Order #${esc(h.order_number)}</a>` : 'Order reference unavailable (retained legacy hold)'}</li>`).join('') || '<li>No active holds.</li>'}</ul>
      ${loadMoreHtml}
      <div class="catalog-toolbar" style="margin-top:8px;"><button type="button" class="btn btn-secondary" data-holds-refresh>Refresh holds</button></div><p role="status"></p>`;
    host.querySelector('[data-holds-load-more]')?.addEventListener('click', () => load((data.page || 1) + 1, { append: true }));
    host.querySelector('[data-holds-collapse]')?.addEventListener('click', () => load(1, { append: false }));
    host.querySelector('[data-holds-top]')?.addEventListener('click', () => host.scrollIntoView?.({ behavior: 'smooth', block: 'start' }));
    host.querySelector('[data-holds-refresh]')?.addEventListener('click', () => load(1, { append: false }));
  }
  render();
  return { destroy() { alive = false; } };
}
