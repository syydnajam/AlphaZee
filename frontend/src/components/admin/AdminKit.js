import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { fmtLabelText, statusTone } from '../../utils/adminFormat.js';
import { renderLoadMoreBar } from '../../utils/adminLoadMore.js';

export { renderLoadMoreBar as azLoadMoreBar };

/**
 * Reusable Admin Portal UI Primitives (AdminKit).
 * Enforces consistent headers, KPI strips, filter bars, data tables, entity cells,
 * status badges, section cards, key-value lists, form grids, and pagination.
 */

export function azStatusBadge(status, { domain = null, label = null, tone = null } = {}) {
  const resolvedLabel = label || fmtLabelText(domain, status);
  const resolvedTone = tone || statusTone(status);
  return `<span class="az-badge is-${escapeHtml(resolvedTone)}"><span class="az-badge-dot" aria-hidden="true"></span><span>${escapeHtml(resolvedLabel)}</span></span>`;
}

export function azActionButton({
  id = '',
  className = '',
  icon = '',
  label = '',
  tooltip = '',
  tone = '',
  attrs = '',
  type = 'button',
} = {}) {
  const tip = tooltip || label;
  const classes = ['az-icon-btn', tone ? `is-${tone}` : '', className].filter(Boolean).join(' ');
  return `<button type="${escapeHtml(type)}" ${id ? `id="${escapeHtml(id)}"` : ''} class="${escapeHtml(classes)}" ${tip ? `data-tooltip="${escapeHtml(tip)}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"` : ''} ${attrs}>${icon}${label ? `<span>${escapeHtml(label)}</span>` : ''}</button>`;
}

export function azPageHeader({ title, subtitle = '', back = null, badgesHtml = '', actionsHtml = '' } = {}) {
  const backHtml = back
    ? `<button type="button" class="az-back-btn" ${back.id ? `id="${escapeHtml(back.id)}"` : ''} ${back.tooltip ? `data-tooltip="${escapeHtml(back.tooltip)}" title="${escapeHtml(back.tooltip)}"` : ''}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
        <span>${escapeHtml(back.label || 'Back')}</span>
      </button>`
    : '';
  return `
    <header class="az-page-header">
      <div class="az-page-header-left">
        ${backHtml}
        <div class="az-page-title-group">
          <div class="az-page-title-row">
            <h2 class="az-page-title">${escapeHtml(title)}</h2>
            ${badgesHtml ? `<div class="az-page-badges">${badgesHtml}</div>` : ''}
          </div>
          ${subtitle ? `<div class="az-page-subtitle">${subtitle}</div>` : ''}
        </div>
      </div>
      ${actionsHtml ? `<div class="az-page-actions">${actionsHtml}</div>` : ''}
    </header>
  `;
}

export function azKpiStrip(items = [], { columns = 4 } = {}) {
  if (!items.length) return '';
  const cards = items.map((item) => {
    const toneClass = item.tone ? ` is-${escapeHtml(item.tone)}` : '';
    const extraAttrs = item.attrs ? ` ${item.attrs}` : '';
    return `
      <div class="az-kpi-card${toneClass}"${extraAttrs}>
        <div class="az-kpi-label">${escapeHtml(item.label)}</div>
        <div class="az-kpi-value">${item.valueHtml ?? escapeHtml(String(item.value ?? '—'))}</div>
        ${item.subHtml || item.sub ? `<div class="az-kpi-sub">${item.subHtml ?? escapeHtml(item.sub)}</div>` : ''}
      </div>
    `;
  }).join('');
  return `<section class="az-kpi-strip az-cols-${columns}" aria-label="Summary metrics">${cards}</section>`;
}

export function azFilterBar({
  search = null,
  filters = [],
  selectsHtml = '',
  actionsHtml = '',
} = {}) {
  const searchHtml = search
    ? `<div class="az-search-wrap">
        <svg class="az-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input type="text" id="${escapeHtml(search.id)}" class="az-search-input" placeholder="${escapeHtml(search.placeholder || 'Search')}" value="${escapeHtml(search.value || '')}" maxlength="${search.maxlength || 120}" aria-label="${escapeHtml(search.ariaLabel || search.placeholder || 'Search')}">
        ${search.value && search.clearId ? `<button type="button" class="az-search-clear" id="${escapeHtml(search.clearId)}" aria-label="Clear search" title="Clear search">×</button>` : ''}
      </div>`
    : '';

  const filtersHtml = filters.length
    ? `<div class="az-filter-pills">${filters.map((f) => `
        <button type="button" class="az-filter-pill${f.active ? ' is-active' : ''}" ${f.attrs || ''} ${f.tooltip ? `data-tooltip="${escapeHtml(f.tooltip)}" title="${escapeHtml(f.tooltip)}"` : ''}>
          ${f.dotClass ? `<span class="az-pill-dot ${escapeHtml(f.dotClass)}" aria-hidden="true"></span>` : ''}
          <span>${escapeHtml(f.label)}</span>
          ${f.count !== undefined && f.count !== null ? `<span class="az-pill-count">${escapeHtml(String(f.count))}</span>` : ''}
        </button>
      `).join('')}</div>`
    : '';

  return `
    <div class="az-filter-bar">
      <div class="az-filter-left">
        ${searchHtml}
        ${filtersHtml}
        ${selectsHtml}
      </div>
      ${actionsHtml ? `<div class="az-filter-right">${actionsHtml}</div>` : ''}
    </div>
  `;
}

export function azEntityCell({
  imageUrl = null,
  avatar = null,
  title = '',
  subtitleHtml = '',
  metaHtml = '',
  badgeHtml = '',
} = {}) {
  let mediaHtml = '';
  if (imageUrl !== null) {
    const safe = sanitizeMediaUrl(imageUrl, '/images/storefront-empty.svg');
    mediaHtml = `<img class="az-entity-thumb" src="${escapeHtml(safe)}" alt="${escapeHtml(title)}" width="40" height="48" loading="lazy" />`;
  } else if (avatar !== null) {
    const letter = String(avatar || title || '?').trim().charAt(0).toUpperCase();
    mediaHtml = `<div class="az-entity-avatar" aria-hidden="true">${escapeHtml(letter)}</div>`;
  }
  return `
    <div class="az-entity-cell">
      ${mediaHtml}
      <div class="az-entity-body">
        <div class="az-entity-title-row">
          <span class="az-entity-title">${escapeHtml(title)}</span>
          ${badgeHtml}
        </div>
        ${subtitleHtml ? `<div class="az-entity-sub">${subtitleHtml}</div>` : ''}
        ${metaHtml ? `<div class="az-entity-meta">${metaHtml}</div>` : ''}
      </div>
    </div>
  `;
}

export function azEmptyState({ title = 'Nothing here yet', description = '', actionHtml = '' } = {}) {
  return `
    <div class="az-empty-state">
      <div class="az-empty-title">${escapeHtml(title)}</div>
      ${description ? `<p class="az-empty-desc">${escapeHtml(description)}</p>` : ''}
      ${actionHtml ? `<div class="az-empty-action">${actionHtml}</div>` : ''}
    </div>
  `;
}

export function azDataTable({
  columns = [],
  rowsHtml = '',
  emptyHtml = '',
  tableClass = '',
} = {}) {
  const ths = columns.map((col) => {
    const align = col.align ? `text-align: ${col.align};` : '';
    const width = col.width ? `width: ${col.width};` : '';
    const style = (align || width) ? ` style="${width}${align}"` : '';
    return `<th${style}>${escapeHtml(col.label)}</th>`;
  }).join('');
  const emptyRow = emptyHtml || `<tr><td colspan="${Math.max(1, columns.length)}" class="az-table-empty">No records match the current filters.</td></tr>`;
  return `
    <div class="az-table-wrap">
      <table class="az-table${tableClass ? ` ${escapeHtml(tableClass)}` : ''}">
        <thead><tr>${ths}</tr></thead>
        <tbody>${rowsHtml || emptyRow}</tbody>
      </table>
    </div>
  `;
}

export function azSectionCard({
  id = '',
  title = '',
  subtitle = '',
  actionsHtml = '',
  bodyHtml = '',
  compact = false,
  className = '',
} = {}) {
  return `
    <section ${id ? `id="${escapeHtml(id)}"` : ''} class="az-card${compact ? ' is-compact' : ''}${className ? ` ${escapeHtml(className)}` : ''}">
      ${(title || actionsHtml) ? `
        <header class="az-card-header">
          <div>
            ${title ? `<h3 class="az-card-title">${escapeHtml(title)}</h3>` : ''}
            ${subtitle ? `<p class="az-card-subtitle">${escapeHtml(subtitle)}</p>` : ''}
          </div>
          ${actionsHtml ? `<div class="az-card-actions">${actionsHtml}</div>` : ''}
        </header>
      ` : ''}
      <div class="az-card-body">${bodyHtml}</div>
    </section>
  `;
}

export function azKeyValueList(entries = []) {
  const rows = entries
    .filter((e) => e && e.show !== false)
    .map((e) => `
      <div class="az-kv-row">
        <dt class="az-kv-label">${escapeHtml(e.label)}</dt>
        <dd class="az-kv-value">${e.valueHtml ?? escapeHtml(String(e.value ?? '—'))}</dd>
      </div>
    `).join('');
  return `<dl class="az-kv-list">${rows}</dl>`;
}

export function azPagination({
  page = 1,
  pageSize = 20,
  total = 0,
  prevAttrs = '',
  nextAttrs = '',
  noun = 'items',
} = {}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const hasPrev = page > 1;
  const hasNext = page * pageSize < total;
  return `
    <div class="az-pagination">
      <button type="button" class="btn btn-secondary btn-sm az-page-btn" ${prevAttrs} ${hasPrev ? '' : 'disabled'}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
        <span>Previous</span>
      </button>
      <span class="az-page-info">Page <strong class="az-num">${page}</strong> of <strong class="az-num">${totalPages}</strong> · <span class="az-num">${total.toLocaleString('en-PK')}</span> ${escapeHtml(noun)}</span>
      <button type="button" class="btn btn-secondary btn-sm az-page-btn" ${nextAttrs} ${hasNext ? '' : 'disabled'}>
        <span>Next</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
    </div>
  `;
}

export function wireAzCopyButtons(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  root.querySelectorAll('[data-az-copy]').forEach((btn) => {
    if (btn.dataset.azCopyBound) return;
    btn.dataset.azCopyBound = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const text = btn.getAttribute('data-az-copy') || '';
      if (!text) return;
      globalThis.navigator?.clipboard?.writeText?.(text).catch(() => {});
      btn.classList.add('is-copied');
      setTimeout(() => btn.classList.remove('is-copied'), 1200);
    });
  });
}
