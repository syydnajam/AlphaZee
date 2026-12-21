import { escapeHtml, sanitizeMediaUrl } from '../../utils/dom.js';
import { fmtDateTimeText, fmtCount } from '../../utils/adminFormat.js';
import {
  fetchOwnerMediaDetail,
  renameOwnerMedia,
  rebuildMediaVariants,
  deleteOwnerMedia,
  detachProductMedia,
  fetchOwnerProduct,
} from '../../utils/api.js';
import { openFramingStudio } from './MediaFramingStudio.js';
import {
  azPageHeader,
  azKpiStrip,
  azSectionCard,
  azStatusBadge,
  azKeyValueList,
} from './AdminKit.js';

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUptime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function barTone(pct) {
  if (pct >= 85) return 'is-bad';
  if (pct >= 70) return 'is-warn';
  return 'is-ok';
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

export function mountMediaDetailPage(
  container,
  assetId,
  {
    isCurrent = () => true,
    onBack,
    onSelectMedia,
    onOpenProduct,
    onOpenCollections,
    onOpenHero,
    onOpenSettings,
    showAlert = () => {},
  } = {},
) {
  let alive = true;
  let data = null;
  let loading = true;
  let loadError = null;
  let activeRendition = 'original'; // 'original' | 'thumb' | 'card' | 'stage' | 'full' | 'zoom'
  let showFocal = true;
  let renaming = false;
  let lightboxUrl = null;
  let busy = false;

  const current = () => alive && isCurrent();

  async function load() {
    loading = !data;
    loadError = null;
    render();
    try {
      const res = await fetchOwnerMediaDetail(assetId);
      if (!current()) return;
      data = res;
      loading = false;
      render();
    } catch (err) {
      if (!current()) return;
      loading = false;
      loadError = err;
      render();
    }
  }

  function render() {
    if (!current()) return;

    if (loading) {
      container.innerHTML = `<div class="az-detail-loading">Loading media asset & server telemetry…</div>`;
      return;
    }

    if (loadError) {
      container.innerHTML = `
        <div class="az-section-card">
          <h3>Unable to load media file</h3>
          <p class="az-muted">${escapeHtml(loadError.message || 'Media asset could not be loaded.')}</p>
          <div class="az-page-actions" style="margin-top: 12px;">
            <button type="button" class="btn btn-secondary" id="medd-back-err">Back to Media Library</button>
            <button type="button" class="btn btn-primary" id="medd-retry-err">Retry</button>
          </div>
        </div>
      `;
      container.querySelector('#medd-back-err')?.addEventListener('click', () => onBack?.());
      container.querySelector('#medd-retry-err')?.addEventListener('click', () => load());
      return;
    }

    if (!data) return;

    const d = data;
    const t = d.server_telemetry || {};
    const isVideo = d.kind === 'video';
    const previewUrl = activeRendition === 'original'
      ? d.url
      : (d[`${activeRendition}_url`] || d.url);
    const safePreviewUrl = sanitizeMediaUrl(previewUrl, '/images/storefront-empty.svg');
    const safeMasterUrl = sanitizeMediaUrl(d.url, '/images/storefront-empty.svg');

    const headerHtml = azPageHeader({
      title: d.original_name,
      subtitle: `<span class="az-code-pill">${escapeHtml(d.id)}</span> · <span>${escapeHtml(d.content_type)}</span> · <span>Uploaded ${escapeHtml(fmtDateTimeText(d.created_at))}</span>`,
      back: { id: 'medd-back-btn', label: 'Media Library', tooltip: 'Back to Media Library' },
      badgesHtml: `
        ${azStatusBadge(d.kind, { label: isVideo ? 'Video' : 'Image', tone: isVideo ? 'info' : 'good' })}
        ${azStatusBadge(d.master_file_exists ? 'healthy' : 'missing', { label: d.master_file_exists ? 'On Disk' : 'Missing File', tone: d.master_file_exists ? 'good' : 'bad' })}
      `,
      actionsHtml: `
        <button type="button" class="btn btn-secondary" id="medd-refresh-btn">Refresh</button>
        <button type="button" class="btn btn-secondary" id="medd-rename-toggle">Rename</button>
        <button type="button" class="btn btn-secondary" id="medd-frame-btn">Framing</button>
        <a class="btn btn-secondary" href="${escapeHtml(safeMasterUrl)}" download="${escapeHtml(d.original_name)}">Download</a>
        <button type="button" class="btn btn-secondary medd-btn-danger" id="medd-delete-btn" ${d.total_references > 0 ? 'disabled title="Detach all references before deleting"' : ''}>Delete</button>
      `,
    });

    const renameBarHtml = renaming ? `
      <form id="medd-rename-form" class="medd-rename-bar">
        <input type="text" id="medd-rename-input" value="${escapeHtml(d.original_name)}" maxlength="200" required />
        <button type="submit" class="btn btn-primary">Save Name</button>
        <button type="button" class="btn btn-secondary" id="medd-rename-cancel">Cancel</button>
      </form>
    ` : '';

    const dimSub = isVideo
      ? `${d.duration_ms ? `${(d.duration_ms / 1000).toFixed(1)}s` : 'Video'}${d.estimated_bitrate_kbps ? ` · ~${d.estimated_bitrate_kbps} kbps` : ''}`
      : `${d.aspect_ratio}${d.megapixels ? ` · ${d.megapixels} MP` : ''}`;

    const kpiHtml = azKpiStrip([
      {
        label: 'Total File Footprint',
        value: formatBytes(d.total_footprint_bytes),
        sub: `Master ${formatBytes(d.master_disk_bytes)} + WebP ${formatBytes(d.derivatives_total_bytes)} (${d.share_of_media_pct}% of media)`,
      },
      {
        label: 'Dimensions & Quality',
        value: `${d.width} × ${d.height}`,
        sub: dimSub,
      },
      {
        label: 'Store References',
        valueHtml: fmtCount(d.total_references),
        tone: d.total_references > 0 ? 'good' : 'warn',
        sub: d.total_references > 0 ? 'Protected from accidental delete' : 'Unused — safe to delete',
      },
      {
        label: 'Server Disk Free',
        value: formatBytes(t.disk_free_bytes || 0),
        tone: (t.disk_used_pct || 0) >= 85 ? 'bad' : (t.disk_used_pct || 0) >= 70 ? 'warn' : 'good',
        sub: `${Number(100 - (t.disk_used_pct || 0)).toFixed(1)}% free of ${formatBytes(t.disk_total_bytes || 0)}`,
      },
    ], { columns: 4 });

    // Preview Stage Card
    const renditionTabs = !isVideo || d.poster_id ? `
      <div class="medd-rendition-bar">
        ${['original', 'thumb', 'card', 'stage', 'full', 'zoom'].map(v => `
          <button type="button" class="az-filter-pill ${activeRendition === v ? 'is-active' : ''}" data-rendition="${v}">
            ${v === 'original' ? 'Original' : v}
          </button>
        `).join('')}
        ${!isVideo ? `
          <button type="button" class="az-filter-pill ${showFocal ? 'is-active' : ''}" id="medd-toggle-focal">
            Focal Point (${d.focal_x}%, ${d.focal_y}%)
          </button>
        ` : ''}
      </div>
    ` : '';

    const previewBody = `
      ${renditionTabs}
      <div class="medd-stage-box">
        ${isVideo ? `
          <video class="medd-video-player" controls preload="metadata" ${d.poster_id && d.stage_url ? `poster="${escapeHtml(sanitizeMediaUrl(d.stage_url, ''))}"` : ''}>
            <source src="${escapeHtml(safeMasterUrl)}" type="${escapeHtml(d.content_type)}" />
          </video>
        ` : `
          <div class="medd-img-wrap" id="medd-zoom-trigger" title="Click to open fullscreen lightbox">
            <img src="${escapeHtml(safePreviewUrl)}" alt="${escapeHtml(d.original_name)}" class="medd-stage-img" />
            ${showFocal ? `<span class="medd-focal-dot" style="left: ${d.focal_x}%; top: ${d.focal_y}%;" title="Focal Point: ${d.focal_x}%, ${d.focal_y}%"></span>` : ''}
          </div>
        `}
      </div>
      <div class="medd-url-bar">
        <span class="az-mono medd-url-text">${escapeHtml(previewUrl)}</span>
        <button type="button" class="btn btn-secondary" id="medd-copy-url">Copy URL</button>
      </div>
    `;

    // Where Used Card
    const usageSections = [];
    if (d.product_usages.length) {
      usageSections.push(`
        <div class="medd-usage-group">
          <div class="invd-field-label">Products (${d.product_usages.length})</div>
          ${d.product_usages.map(pu => `
            <div class="medd-usage-row">
              <div>
                <button type="button" class="invd-entity-link" data-open-product="${escapeHtml(pu.product_id)}">${escapeHtml(pu.product_title)}</button>
                <div class="invd-sub-meta">
                  Role: <strong>${escapeHtml(pu.role)}</strong>
                  ${pu.variant_sku ? ` · Variant: <span class="az-mono">${escapeHtml(pu.variant_sku)}</span> (${escapeHtml(pu.variant_label || '')})` : ''}
                </div>
              </div>
              <div class="medd-usage-actions">
                ${azStatusBadge(pu.product_status, { domain: 'product' })}
                <button type="button" class="btn btn-secondary" data-detach-link="${pu.link_id}" data-detach-product="${escapeHtml(pu.product_id)}">Detach</button>
              </div>
            </div>
          `).join('')}
        </div>
      `);
    }
    if (d.collection_usages.length) {
      usageSections.push(`
        <div class="medd-usage-group">
          <div class="invd-field-label">Collections (${d.collection_usages.length})</div>
          ${d.collection_usages.map(cu => `
            <div class="medd-usage-row">
              <div>
                <button type="button" class="invd-entity-link" data-open-collections="1">${escapeHtml(cu.collection_name)}</button>
                <div class="invd-sub-meta">Role: <strong>${escapeHtml(cu.role)}</strong> · /${escapeHtml(cu.collection_slug)}</div>
              </div>
              ${azStatusBadge(cu.is_active ? 'active' : 'inactive')}
            </div>
          `).join('')}
        </div>
      `);
    }
    if (d.hero_usages.length) {
      usageSections.push(`
        <div class="medd-usage-group">
          <div class="invd-field-label">Homepage Hero Slides (${d.hero_usages.length})</div>
          ${d.hero_usages.map(hu => `
            <div class="medd-usage-row">
              <div>
                <button type="button" class="invd-entity-link" data-open-hero="1">${escapeHtml(hu.title || `Slide #${hu.display_order + 1}`)}</button>
                <div class="invd-sub-meta">Role: <strong>${escapeHtml(hu.role)}</strong></div>
              </div>
              ${azStatusBadge(hu.is_enabled ? 'active' : 'inactive')}
            </div>
          `).join('')}
        </div>
      `);
    }
    if (d.poster_video_usages.length) {
      usageSections.push(`
        <div class="medd-usage-group">
          <div class="invd-field-label">Video Posters (${d.poster_video_usages.length})</div>
          ${d.poster_video_usages.map(pv => `
            <div class="medd-usage-row">
              <button type="button" class="invd-entity-link" data-open-media="${escapeHtml(pv.asset_id)}">${escapeHtml(pv.original_name)}</button>
              <span class="invd-sub-meta">Video Poster</span>
            </div>
          `).join('')}
        </div>
      `);
    }
    if (d.used_as_store_logo) {
      usageSections.push(`
        <div class="medd-usage-group">
          <div class="medd-usage-row">
            <button type="button" class="invd-entity-link" data-open-settings="1">Storefront Brand Logo (Store Settings)</button>
            ${azStatusBadge('active')}
          </div>
        </div>
      `);
    }

    const whereUsedBody = usageSections.length
      ? usageSections.join('')
      : '<p class="az-empty-inline">This file is not attached to any product, collection, hero slide, or store logo. You can safely delete it to reclaim disk space.</p>';

    // Derivatives Table
    const derivBody = `
      <div class="invd-table-desktop">
        <table class="az-table">
          <thead>
            <tr>
              <th>Variant</th>
              <th>Max Dim</th>
              <th>Quality</th>
              <th>Status</th>
              <th class="az-num">Disk Size</th>
              <th class="az-num">Savings</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Original Master</strong></td>
              <td>${d.width}×${d.height}</td>
              <td>100%</td>
              <td>${azStatusBadge(d.master_file_exists ? 'ready' : 'missing', { tone: d.master_file_exists ? 'good' : 'bad' })}</td>
              <td class="az-num">${formatBytes(d.master_disk_bytes)}</td>
              <td class="az-num">—</td>
            </tr>
            ${d.derivatives.map(dv => `
              <tr>
                <td><strong class="az-mono">${escapeHtml(dv.variant)}</strong></td>
                <td>${dv.max_dim}px</td>
                <td>q${dv.quality}</td>
                <td>${azStatusBadge(dv.exists ? 'ready' : 'pending', { label: dv.exists ? 'Cached WebP' : 'On Demand', tone: dv.exists ? 'good' : 'warn' })}</td>
                <td class="az-num">${dv.byte_size !== null ? formatBytes(dv.byte_size) : '—'}</td>
                <td class="az-num">${dv.savings_pct !== null ? `${dv.savings_pct}% smaller` : '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      <div class="invd-cards-mobile">
        <div class="invd-mobile-card">
          <div class="invd-mobile-card-top"><strong>Original Master</strong><span>${formatBytes(d.master_disk_bytes)}</span></div>
          <div class="invd-sub-meta">${d.width}×${d.height} · ${d.master_file_exists ? 'On Disk' : 'Missing'}</div>
        </div>
        ${d.derivatives.map(dv => `
          <div class="invd-mobile-card">
            <div class="invd-mobile-card-top"><strong class="az-mono">${escapeHtml(dv.variant)} (${dv.max_dim}px)</strong><span>${dv.byte_size !== null ? formatBytes(dv.byte_size) : 'On demand'}</span></div>
            <div class="invd-sub-meta">WebP q${dv.quality}${dv.savings_pct !== null ? ` · ${dv.savings_pct}% smaller` : ''}</div>
          </div>
        `).join('')}
      </div>
    `;

    // Server Storage, RAM & Health Card (Right Column)
    const diskPct = Number(t.disk_used_pct || 0);
    const ramPct = Number(t.ram_used_pct || 0);
    const serverBody = `
      <div class="medd-meter-block">
        <div class="medd-meter-head">
          <span>Server Disk (${formatBytes(t.disk_used_bytes || 0)} / ${formatBytes(t.disk_total_bytes || 0)})</span>
          <strong class="az-num">${diskPct.toFixed(1)}%</strong>
        </div>
        <div class="medd-meter-track"><div class="medd-meter-fill ${barTone(diskPct)}" style="width: ${Math.min(100, diskPct)}%;"></div></div>
        <div class="invd-sub-meta">Remaining free: <strong>${formatBytes(t.disk_free_bytes || 0)}</strong> · This file uses ${d.share_of_disk_pct}% of disk</div>
      </div>

      <div class="medd-meter-block">
        <div class="medd-meter-head">
          <span>Server RAM (${formatBytes(t.ram_used_bytes || 0)} / ${formatBytes(t.ram_total_bytes || 0)})</span>
          <strong class="az-num">${ramPct.toFixed(1)}%</strong>
        </div>
        <div class="medd-meter-track"><div class="medd-meter-fill ${barTone(ramPct)}" style="width: ${Math.min(100, ramPct)}%;"></div></div>
        <div class="invd-sub-meta">Remaining RAM: <strong>${formatBytes(t.ram_available_bytes || 0)}</strong> · API Process RSS: ${formatBytes(t.process_rss_bytes || 0)}</div>
      </div>

      ${azKeyValueList([
        { label: 'CPU & Load', value: `${t.cpu_cores || 1} cores · Load ${t.load_1m} / ${t.load_5m} / ${t.load_15m}` },
        { label: 'Server Uptime', value: formatUptime(t.uptime_seconds) },
        { label: 'Media Library Total', value: `${formatBytes(t.media_total_bytes || 0)} (${t.media_total_assets || 0} files)` },
        { label: 'Images / Videos / WebP', value: `${formatBytes(t.media_image_bytes || 0)} · ${formatBytes(t.media_video_bytes || 0)} · ${formatBytes(t.media_variants_bytes || 0)}` },
        { label: 'Volume / Redis / Decoder', value: `${t.media_volume_writable ? 'Writable' : 'Read-Only'} · ${t.redis_enabled ? 'Redis On' : 'Redis Off'} · ${t.decoder_status}` },
      ])}
    `;

    // Technical Metadata Card (Right Column)
    const metaBody = azKeyValueList([
      { label: 'Uploaded By', value: d.uploaded_by_name || 'Owner' },
      { label: 'Created At', value: fmtDateTimeText(d.created_at) },
      { label: 'Optimization Saved', valueHtml: d.compression_saved_bytes > 0 ? `<strong style="color:#4ADE80;">${escapeHtml(formatBytes(d.compression_saved_bytes))} (${d.compression_saved_pct}%)</strong> <span class="invd-sub-meta">from ${escapeHtml(formatBytes(d.original_upload_bytes || d.byte_size))}</span>` : 'Already compact' },
      ...(d.original_backup_id ? [{ label: 'Original Backup (30d Trash)', valueHtml: `<a class="invd-copy-btn" href="/api/v1/admin/media/${escapeHtml(d.id)}/original-download" download>Download Original</a>${d.original_backup_purge_after_at ? ` <span class="invd-sub-meta">Purges ${escapeHtml(fmtDateTimeText(d.original_backup_purge_after_at))}</span>` : ''}` }] : []),
      { label: 'Edit Version', value: `v${d.edit_version}` },
      { label: 'Framing & Zoom', value: `${d.focal_x}%, ${d.focal_y}% · ${d.zoom_scale}×` },
      { label: 'Storage Key', valueHtml: `<span class="az-mono">${escapeHtml(d.storage_key)}</span>` },
      { label: 'SHA-256 Checksum', valueHtml: `<span class="az-mono medd-hash">${escapeHtml(d.checksum.slice(0, 20))}…</span> <button type="button" class="invd-copy-btn" id="medd-copy-hash">Copy</button>` },
    ]);

    const duplicatesCard = d.duplicates.length ? azSectionCard({
      title: `Duplicate Files Detected (${d.duplicates.length})`,
      bodyHtml: `
        <p class="invd-sub-meta" style="margin-bottom: 8px;">Other ready files in your library have the exact same SHA-256 checksum:</p>
        <div class="ovw-entity-list">
          ${d.duplicates.map(dup => `
            <button type="button" class="ovw-entity-row" data-open-media="${escapeHtml(dup.asset_id)}">
              <div class="inv-prod-cell">
                <img class="inv-thumb" src="${escapeHtml(sanitizeMediaUrl(dup.thumb_url, '/images/storefront-empty.svg'))}" alt="" width="34" height="42" />
                <div>
                  <div class="ovw-row-title">${escapeHtml(dup.original_name)}</div>
                  <div class="invd-sub-meta">${formatBytes(dup.byte_size)} · ${escapeHtml(fmtDateTimeText(dup.created_at))}</div>
                </div>
              </div>
              <span class="invd-sub-meta">Inspect →</span>
            </button>
          `).join('')}
        </div>
      `,
    }) : '';

    const lightboxHtml = lightboxUrl ? `
      <div class="invd-lightbox" id="medd-lightbox" role="dialog" aria-modal="true">
        <button type="button" class="invd-lightbox-close" id="medd-lightbox-close" aria-label="Close preview">✕</button>
        <img src="${escapeHtml(lightboxUrl)}" alt="${escapeHtml(d.original_name)}" />
      </div>
    ` : '';

    container.innerHTML = `
      <div class="medd-page">
        ${headerHtml}
        ${renameBarHtml}
        ${kpiHtml}
        <div class="invd-grid">
          <div class="invd-col-main">
            ${azSectionCard({ title: 'Interactive Preview & Renditions', bodyHtml: previewBody })}
            ${azSectionCard({ title: 'Where Is This Media Used?', bodyHtml: whereUsedBody })}
            ${azSectionCard({
              title: 'WebP Derivatives & Disk Breakdown',
              actionsHtml: !isVideo || d.poster_id ? `<button type="button" class="btn btn-secondary" id="medd-rebuild-btn">Rebuild WebP Variants</button>` : '',
              bodyHtml: derivBody,
            })}
          </div>
          <div class="invd-col-side">
            ${azSectionCard({ title: 'Live Server Storage & RAM', bodyHtml: serverBody })}
            ${azSectionCard({ title: 'File Metadata & Integrity', bodyHtml: metaBody })}
            ${duplicatesCard}
          </div>
        </div>
      </div>
      ${lightboxHtml}
    `;

    // Wire Header & Rename
    container.querySelector('#medd-back-btn')?.addEventListener('click', () => onBack?.());
    container.querySelector('#medd-refresh-btn')?.addEventListener('click', () => load());
    container.querySelector('#medd-rename-toggle')?.addEventListener('click', () => { renaming = !renaming; render(); });
    container.querySelector('#medd-rename-cancel')?.addEventListener('click', () => { renaming = false; render(); });
    container.querySelector('#medd-rename-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy) return;
      const newName = container.querySelector('#medd-rename-input')?.value?.trim() || '';
      if (!newName) return;
      busy = true;
      try {
        await renameOwnerMedia(d.id, { expected_version: d.edit_version, name: newName });
        renaming = false;
        showAlert(`Renamed to "${newName}".`);
        await load();
      } catch (err) {
        showAlert(err.message || 'Unable to rename file.');
      } finally {
        busy = false;
      }
    });

    // Framing Studio
    container.querySelector('#medd-frame-btn')?.addEventListener('click', () => {
      openFramingStudio(d, () => load(), () => current());
    });

    // Delete
    container.querySelector('#medd-delete-btn')?.addEventListener('click', async () => {
      if (busy || d.total_references > 0) return;
      if (typeof window !== 'undefined' && window.confirm && !window.confirm(`Permanently delete "${d.original_name}" and free ${formatBytes(d.total_footprint_bytes)}?`)) return;
      busy = true;
      try {
        await deleteOwnerMedia(d.id, d.edit_version);
        showAlert(`Deleted "${d.original_name}".`);
        onBack?.();
      } catch (err) {
        showAlert(err.message || 'Unable to delete file.');
      } finally {
        busy = false;
      }
    });

    // Preview controls & copy
    container.querySelectorAll('[data-rendition]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeRendition = btn.getAttribute('data-rendition') || 'original';
        render();
      });
    });
    container.querySelector('#medd-toggle-focal')?.addEventListener('click', () => {
      showFocal = !showFocal;
      render();
    });
    container.querySelector('#medd-zoom-trigger')?.addEventListener('click', () => {
      lightboxUrl = safePreviewUrl;
      render();
    });
    container.querySelector('#medd-lightbox')?.addEventListener('click', e => {
      if (e.target.id === 'medd-lightbox' || e.target.id === 'medd-lightbox-close') {
        lightboxUrl = null;
        render();
      }
    });
    container.querySelector('#medd-copy-url')?.addEventListener('click', async () => {
      await copyText(previewUrl);
      showAlert('Copied media URL.');
    });
    container.querySelector('#medd-copy-hash')?.addEventListener('click', async () => {
      await copyText(d.checksum);
      showAlert('Copied SHA-256 checksum.');
    });

    // Rebuild WebP Variants
    container.querySelector('#medd-rebuild-btn')?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      const btn = container.querySelector('#medd-rebuild-btn');
      if (btn) btn.disabled = true;
      try {
        data = await rebuildMediaVariants(d.id);
        showAlert('Rebuilt all WebP derivatives.');
        render();
      } catch (err) {
        showAlert(err.message || 'Unable to rebuild variants.');
        if (btn) btn.disabled = false;
      } finally {
        busy = false;
      }
    });

    // Cross-links & Detach
    container.querySelectorAll('[data-open-product]').forEach(btn => {
      btn.addEventListener('click', () => onOpenProduct?.(btn.getAttribute('data-open-product')));
    });
    container.querySelectorAll('[data-open-collections]').forEach(btn => {
      btn.addEventListener('click', () => onOpenCollections?.());
    });
    container.querySelectorAll('[data-open-hero]').forEach(btn => {
      btn.addEventListener('click', () => onOpenHero?.());
    });
    container.querySelectorAll('[data-open-settings]').forEach(btn => {
      btn.addEventListener('click', () => onOpenSettings?.());
    });
    container.querySelectorAll('[data-open-media]').forEach(btn => {
      btn.addEventListener('click', () => onSelectMedia?.(btn.getAttribute('data-open-media')));
    });
    container.querySelectorAll('[data-detach-link]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (busy) return;
        const linkId = Number(btn.getAttribute('data-detach-link'));
        const productId = btn.getAttribute('data-detach-product');
        if (!linkId || !productId) return;
        busy = true;
        btn.disabled = true;
        try {
          const prod = await fetchOwnerProduct(productId);
          await detachProductMedia(productId, { expected_version: prod.edit_version, link_id: linkId });
          showAlert('Detached media from product.');
          await load();
        } catch (err) {
          showAlert(err.message || 'Unable to detach media.');
          btn.disabled = false;
        } finally {
          busy = false;
        }
      });
    });
  }

  const ready = load();

  return {
    ready,
    destroy() {
      alive = false;
    },
  };
}
