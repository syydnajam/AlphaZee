import { escapeHtml } from '../../utils/dom.js';
import { fmtCount, fmtDateTimeText } from '../../utils/adminFormat.js';
import {
  fetchServerMonitoringDashboard,
  fetchServerMediaTrash,
  restoreServerTrashedMedia,
  purgeServerTrashedMedia,
  purgeServerTrashBulk,
  runServerProbe,
  flushServerCaches,
} from '../../utils/api.js';
import { azPageHeader, azSectionCard, azStatusBadge } from './AdminKit.js';
import {
  ADMIN_BATCH_SIZE,
  dedupeAppendById,
  renderLoadMoreBar,
  scrollToElementTop,
} from '../../utils/adminLoadMore.js';

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function gaugeColor(pct) {
  if (pct >= 85) return '#EF4444';
  if (pct >= 70) return '#F59E0B';
  return '#22C55E';
}

function buildRadialGaugeSvg(pct, label, subtext) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = 38;
  const c = 2 * Math.PI * r;
  const offset = c - (clamped / 100) * c;
  const color = gaugeColor(clamped);
  return `
    <div class="srv-gauge-card">
      <svg viewBox="0 0 100 100" class="srv-gauge-svg" aria-label="${escapeHtml(label)} ${clamped.toFixed(1)}%">
        <circle cx="50" cy="50" r="${r}" class="srv-gauge-track"></circle>
        <circle cx="50" cy="50" r="${r}" class="srv-gauge-arc" stroke="${color}"
          stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"
          transform="rotate(-90 50 50)"></circle>
        <text x="50" y="54" text-anchor="middle" class="srv-gauge-val">${clamped.toFixed(0)}%</text>
      </svg>
      <div class="srv-gauge-meta">
        <div class="srv-gauge-label">${escapeHtml(label)}</div>
        <div class="srv-gauge-sub">${escapeHtml(subtext)}</div>
      </div>
    </div>
  `;
}

function buildSparkAreaSvg(series, keys, colors, labels, { unit = '%' } = {}) {
  if (!series || series.length < 2) {
    return '<div class="az-empty-inline">Collecting live samples… chart populates within 10 seconds.</div>';
  }
  const W = 560;
  const H = 150;
  const padL = 10;
  const padR = 10;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = unit === '%' ? 100 : Math.max(1, ...series.flatMap(pt => keys.map(k => Number(pt[k]) || 0)));

  const lines = keys.map((k, idx) => {
    const pts = series.map((pt, i) => {
      const x = padL + (i / (series.length - 1)) * plotW;
      const y = padT + plotH - ((Number(pt[k]) || 0) / maxVal) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<polyline points="${pts}" fill="none" stroke="${colors[idx]}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`;
  }).join('');

  const firstTs = series[0]?.ts || '';
  const lastTs = series[series.length - 1]?.ts || '';
  return `
    <svg viewBox="0 0 ${W} ${H}" class="ovw-svg-chart">
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" class="ovw-svg-grid" />
      <line x1="${padL}" y1="${padT + plotH / 2}" x2="${W - padR}" y2="${padT + plotH / 2}" class="ovw-svg-grid" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" class="ovw-svg-grid" />
      ${lines}
      <text x="${padL}" y="${H - 5}" class="ovw-svg-label">${escapeHtml(firstTs)}</text>
      <text x="${W - padR}" y="${H - 5}" text-anchor="end" class="ovw-svg-label">${escapeHtml(lastTs)}</text>
    </svg>
    <div class="srv-chart-legend">
      ${labels.map((lbl, i) => `<span><i class="srv-dot" style="background:${colors[i]};"></i>${escapeHtml(lbl)}</span>`).join('')}
    </div>
  `;
}

export function mountServerMonitoringPage(
  container,
  {
    isCurrent = () => true,
    onTeleport,
    showAlert = () => {},
  } = {},
) {
  let alive = true;
  let selectedNode = null;
  let livePolling = true;
  let pollTimer = null;
  let data = null;
  let trash = { items: [], total: 0, total_bytes: 0, page: 1 };
  let probeResult = null;
  let loading = true;
  let error = null;
  let busy = false;

  const current = () => alive && isCurrent();

  let trashPage = 1;
  let trashLoadingMore = false;

  async function load({ silent = false } = {}) {
    if (!silent) {
      loading = !data;
      error = null;
      render();
    }
    try {
      const targetSize = silent ? Math.max(ADMIN_BATCH_SIZE, (trash.items || []).length) : ADMIN_BATCH_SIZE;
      if (!silent) trashPage = 1;
      const [dash, trashRes] = await Promise.all([
        fetchServerMonitoringDashboard(selectedNode),
        fetchServerMediaTrash({ page: 1, pageSize: targetSize }),
      ]);
      if (!current()) return;
      data = dash;
      trash = trashRes;
      loading = false;
      error = null;
      render();
    } catch (err) {
      if (!current()) return;
      loading = false;
      if (!data) error = err;
      render();
    }
  }

  function schedulePoll() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (!alive || !livePolling) return;
    pollTimer = setTimeout(async () => {
      if (!current() || !livePolling) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!hidden) await load({ silent: true });
      schedulePoll();
    }, 5000);
  }

  function render() {
    if (!current()) return;

    if (loading && !data) {
      container.innerHTML = `<div class="az-detail-loading">Connecting to server telemetry…</div>`;
      return;
    }

    if (error && !data) {
      container.innerHTML = `
        <div class="az-section-card">
          <h3>Unable to load Server Monitor</h3>
          <p class="az-muted">${escapeHtml(error.message || 'Unknown error')}</p>
          <button type="button" class="btn btn-primary" id="srv-retry-btn" style="margin-top: 10px;">Retry</button>
        </div>
      `;
      container.querySelector('#srv-retry-btn')?.addEventListener('click', () => load());
      return;
    }

    const d = data;
    const hw = d.hardware || {};
    const tr = d.traffic || {};
    const ls = d.live_shoppers || {};
    const db = d.database || {};
    const rd = d.redis || {};
    const mp = d.media_pipeline || {};

    const nodeOptions = (d.nodes || []).map(n => `
      <button type="button" class="az-filter-pill ${d.selected_node === n.node_id ? 'is-active' : ''}" data-srv-node="${escapeHtml(n.node_id)}">
        <span class="ovw-status-dot" style="background:#22C55E;"></span>
        ${escapeHtml(n.node_id)}
      </button>
    `).join('');

    const headerHtml = azPageHeader({
      title: 'Server & System Health',
      subtitle: `${d.nodes?.length || 1} online node${(d.nodes?.length || 1) === 1 ? '' : 's'} · Uptime ${fmtUptime(hw.uptime_seconds)} · Load ${hw.load_1m} / ${hw.load_5m} / ${hw.load_15m} (${hw.cpu_cores} cores)`,
      badgesHtml: azStatusBadge(d.verdict_level, {
        label: d.verdict_level === 'healthy' ? 'Healthy' : d.verdict_level === 'warn' ? 'Attention' : 'Critical',
        tone: d.verdict_level === 'healthy' ? 'good' : d.verdict_level === 'warn' ? 'warn' : 'bad',
      }),
      actionsHtml: `
        <button type="button" class="btn btn-secondary" id="srv-toggle-poll">${livePolling ? 'Live 5s: ON' : 'Live 5s: PAUSED'}</button>
        <button type="button" class="btn btn-secondary" id="srv-probe-btn">Run Probe</button>
        <button type="button" class="btn btn-secondary" id="srv-flush-btn">Flush Caches</button>
        <button type="button" class="btn btn-primary" id="srv-refresh-btn">Refresh</button>
      `,
    });

    const verdictBanner = `
      <div class="srv-verdict is-${escapeHtml(d.verdict_level)}">
        <strong>${escapeHtml(d.verdict_text)}</strong>
        <div class="srv-node-pills">${nodeOptions}</div>
      </div>
    `;

    // Zone 1: 4 Radial Gauges
    const gaugesHtml = `
      <div class="srv-gauges-grid">
        ${buildRadialGaugeSvg(hw.cpu_pct, 'CPU Usage', `${hw.cpu_cores} cores · iowait ${hw.iowait_pct}%`)}
        ${buildRadialGaugeSvg(hw.ram_used_pct, 'RAM Used', `${fmtBytes(hw.ram_used_bytes)} / ${fmtBytes(hw.ram_total_bytes)}`)}
        ${buildRadialGaugeSvg(hw.disk_used_pct, 'Disk Used', `${fmtBytes(hw.disk_free_bytes)} free of ${fmtBytes(hw.disk_total_bytes)}`)}
        ${buildRadialGaugeSvg(db.pool_utilization_pct, 'DB Pool', `${db.pool_checked_out} / ${db.pool_max_capacity} conns (${db.ping_ms}ms)`)}
      </div>
    `;

    // Zone 2: Live Charts
    const chartsHtml = `
      <div class="ovw-charts-grid">
        ${azSectionCard({
          title: 'CPU, RAM & DB Pool Saturation (Live)',
          bodyHtml: buildSparkAreaSvg(
            d.time_series,
            ['cpu_pct', 'ram_pct', 'db_pool_pct'],
            ['#38BDF8', '#22C55E', '#F59E0B'],
            ['CPU %', 'RAM %', 'DB Pool %'],
            { unit: '%' },
          ),
        })}
        ${azSectionCard({
          title: 'Meta Ads Traffic (RPS) & p95 Latency (ms)',
          bodyHtml: buildSparkAreaSvg(
            d.time_series,
            ['rps', 'p95_ms'],
            ['#10B981', '#A855F7'],
            ['Requests / sec', 'p95 Latency (ms)'],
            { unit: 'raw' },
          ),
        })}
      </div>
    `;

    // Zone 3: Meta Ads Live Traffic & DB/Redis Bottlenecks
    const trafficBody = `
      <div class="srv-stat-grid">
        <div><span>Requests / sec (1m)</span><strong>${tr.rps_1m}</strong></div>
        <div><span>In-Flight Queue</span><strong>${tr.in_flight_requests} (peak ${tr.peak_in_flight_requests})</strong></div>
        <div><span>p50 / p95 / p99</span><strong>${tr.p50_ms} / ${tr.p95_ms} / ${tr.p99_ms} ms</strong></div>
        <div><span>2xx / 4xx / 5xx</span><strong>${tr.status_2xx} / ${tr.status_4xx} / ${tr.status_5xx}</strong></div>
        <div><span>Net RX / TX</span><strong>${hw.net_rx_kbps} / ${hw.net_tx_kbps} kbps</strong></div>
        <div><span>Disk Read / Write</span><strong>${hw.disk_read_mb_s} / ${hw.disk_write_mb_s} MB/s</strong></div>
      </div>
      <div class="srv-live-shoppers">
        <strong>Live Storefront Presence (15m):</strong>
        <span>${ls.active_sessions_5m} online (5m)</span> ·
        <span>${ls.views_15m} views</span> ·
        <span>${ls.cart_adds_15m} carts</span> ·
        <span>${ls.checkout_starts_15m} checkouts</span> ·
        <span>${ls.orders_placed_15m} orders</span> ·
        <span>${ls.active_reserved_units} units held</span>
      </div>
      ${tr.top_routes?.length ? `
        <div class="invd-table-desktop" style="margin-top: 10px;">
          <table class="az-table">
            <thead><tr><th>Route</th><th class="az-num">Reqs</th><th class="az-num">Avg</th><th class="az-num">p95</th><th class="az-num">5xx</th></tr></thead>
            <tbody>
              ${tr.top_routes.slice(0, 6).map(r => `
                <tr>
                  <td class="az-mono">${escapeHtml(r.method)} ${escapeHtml(r.route)}</td>
                  <td class="az-num">${r.count}</td>
                  <td class="az-num">${r.avg_ms}ms</td>
                  <td class="az-num"><strong>${r.p95_ms}ms</strong></td>
                  <td class="az-num">${r.errors_5xx}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : ''}
    `;

    const dbRedisBody = `
      <div class="srv-stat-grid">
        <div><span>DB Ping</span><strong>${db.ping_ms} ms</strong></div>
        <div><span>PG Buffer Hit</span><strong>${db.pg_cache_hit_ratio_pct}%</strong></div>
        <div><span>Active / Idle-in-Tx / Locks</span><strong>${db.pg_active_queries} / ${db.pg_idle_in_transaction} / ${db.pg_waiting_locks}</strong></div>
        <div><span>Slow Queries (&ge;500ms)</span><strong>${db.slow_queries_count} (errs: ${db.transient_db_errors})</strong></div>
        <div><span>Redis Hit Rate</span><strong>${rd.enabled ? `${rd.hit_rate_pct}% (${rd.ping_ms}ms)` : 'Disabled'}</strong></div>
        <div><span>Redis Mem / Keys</span><strong>${rd.enabled ? `${fmtBytes(rd.used_memory_bytes)} · ${rd.total_keys} keys` : '—'}</strong></div>
      </div>
      ${db.recent_slow_queries?.length ? `
        <div class="srv-log-list">
          <div class="invd-field-label">Recent Slow SQL Queries</div>
          ${db.recent_slow_queries.slice(0, 5).map(sq => `
            <div class="srv-log-row">
              <span class="az-mono">${escapeHtml(sq.operation)} · ${escapeHtml(sq.route)}</span>
              <strong>${sq.elapsed_ms}ms</strong>
            </div>
          `).join('')}
        </div>
      ` : '<p class="az-empty-inline" style="margin-top:10px;">No slow SQL queries (&ge;500ms) detected.</p>'}
      ${tr.recent_errors?.length ? `
        <div class="srv-log-list">
          <div class="invd-field-label">Recent 5xx / Exceptions</div>
          ${tr.recent_errors.slice(0, 5).map(er => `
            <div class="srv-log-row is-err">
              <span class="az-mono">${er.status_code} ${escapeHtml(er.method)} ${escapeHtml(er.route)}</span>
              <span>${escapeHtml(er.error_class)}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;

    // Zone 4: Heavy Media Savings & 60-Day Trash
    const diskTot = Math.max(1, hw.disk_total_bytes || 1);
    const imgPct = ((hw.media_image_bytes || 0) / diskTot) * 100;
    const vidPct = ((hw.media_video_bytes || 0) / diskTot) * 100;
    const webpPct = ((mp.variants_bytes || 0) / diskTot) * 100;
    const trashPct = ((mp.trash_bytes || 0) / diskTot) * 100;
    const freePct = ((hw.disk_free_bytes || 0) / diskTot) * 100;

    const mediaBody = `
      <div class="srv-treemap-bar" title="Server Disk Distribution">
        <span style="width:${Math.max(1, imgPct).toFixed(1)}%; background:#38BDF8;" title="Images"></span>
        <span style="width:${Math.max(1, vidPct).toFixed(1)}%; background:#A855F7;" title="Videos"></span>
        <span style="width:${Math.max(1, webpPct).toFixed(1)}%; background:#22C55E;" title="Lightweight WebP"></span>
        <span style="width:${Math.max(1, trashPct).toFixed(1)}%; background:#F59E0B;" title="30-Day Trash"></span>
        <span style="width:${Math.max(2, freePct).toFixed(1)}%; background:rgba(255,255,255,0.08);" title="Free Space"></span>
      </div>
      <div class="srv-chart-legend" style="margin-bottom: 12px;">
        <span><i class="srv-dot" style="background:#38BDF8;"></i>Images (${fmtBytes(hw.media_image_bytes)})</span>
        <span><i class="srv-dot" style="background:#A855F7;"></i>Videos (${fmtBytes(hw.media_video_bytes)})</span>
        <span><i class="srv-dot" style="background:#22C55E;"></i>WebP Copies (${fmtBytes(mp.variants_bytes)})</span>
        <span><i class="srv-dot" style="background:#F59E0B;"></i>30d Trash (${fmtBytes(mp.trash_bytes)})</span>
      </div>
      <div class="srv-stat-grid">
        <div><span>Heavy Raw Uploaded</span><strong>${fmtBytes(mp.raw_uploaded_bytes)}</strong></div>
        <div><span>Lightweight Web Masters</span><strong>${fmtBytes(mp.working_master_bytes)}</strong></div>
        <div><span>Compression Space Saved</span><strong style="color:#4ADE80;">${fmtBytes(mp.compression_saved_bytes)} (${mp.compression_saved_pct}%)</strong></div>
        <div><span>Upload Queue (Q/Proc/Fail)</span><strong>${mp.upload_queued} / ${mp.upload_processing} / ${mp.upload_failed}</strong></div>
      </div>
    `;

    const trashBody = `
      <div class="srv-trash-head">
        <span><strong>${trash.total}</strong> files in 30-day Trash (${fmtBytes(trash.total_bytes)})</span>
        <div class="az-page-actions">
          <button type="button" class="btn btn-secondary" id="srv-purge-expired-btn">Sweep Expired (&gt;30d)</button>
          <button type="button" class="btn btn-secondary" id="srv-purge-backups-btn" ${trash.total === 0 ? 'disabled' : ''}>Purge Original Backups</button>
          <button type="button" class="btn btn-secondary medd-btn-danger" id="srv-empty-trash-btn" ${trash.total === 0 ? 'disabled' : ''}>Empty All Trash</button>
        </div>
      </div>
      ${trash.items.length ? `
        <div class="ovw-entity-list" id="srv-trash-list">
          ${trash.items.map(it => `
            <div class="ovw-entity-row is-static az-virtual-row">
              <div>
                <div class="ovw-row-title">${escapeHtml(it.original_name)} <span class="az-badge is-${it.trash_reason === 'original_backup' ? 'info' : 'neutral'}">${it.trash_reason === 'original_backup' ? 'Original Backup' : 'Deleted'}</span></div>
                <div class="invd-sub-meta">${fmtBytes(it.byte_size)} · ${it.width}×${it.height} · <strong>${it.days_remaining} days left</strong></div>
              </div>
              <div class="az-page-actions">
                <button type="button" class="btn btn-secondary" data-restore-trash="${escapeHtml(it.id)}">Restore</button>
                <button type="button" class="btn btn-secondary medd-btn-danger" data-purge-trash="${escapeHtml(it.id)}">Purge</button>
              </div>
            </div>
          `).join('')}
        </div>
        <div id="srv-trash-footer">
          ${renderLoadMoreBar({
            shown: trash.items.length,
            total: trash.total || trash.items.length,
            batchSize: ADMIN_BATCH_SIZE,
            loading: trashLoadingMore,
            noun: 'trashed files',
            buttonId: 'srv-trash-load-more',
            resetId: 'srv-trash-collapse',
            topId: 'srv-trash-top',
          })}
        </div>
      ` : '<p class="az-empty-inline">30-day Media Trash is empty.</p>'}
    `;

    const probeBanner = probeResult ? `
      <div class="az-section-card">
        <h3>Deep Health Probe Result (${escapeHtml(probeResult.overall.toUpperCase())})</h3>
        <div class="srv-probe-grid">
          ${probeResult.checks.map(c => `
            <div class="srv-probe-chip is-${escapeHtml(c.status)}">
              <strong>${escapeHtml(c.name)}</strong>
              <span>${c.latency_ms ? `${c.latency_ms}ms · ` : ''}${escapeHtml(c.detail)}</span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    container.innerHTML = `
      <div class="srv-page">
        ${headerHtml}
        ${verdictBanner}
        ${probeBanner}
        ${gaugesHtml}
        ${chartsHtml}
        <div class="ovw-charts-grid">
          ${azSectionCard({ title: 'Meta Ads Traffic, Queue & Shoppers', bodyHtml: trafficBody })}
          ${azSectionCard({ title: 'PostgreSQL & Redis Bottleneck Inspector', bodyHtml: dbRedisBody })}
        </div>
        <div class="ovw-charts-grid">
          ${azSectionCard({ title: 'Heavy Media Optimization & Disk Allocation', bodyHtml: mediaBody })}
          ${azSectionCard({ title: '60-Day Media Trash & Recovery', bodyHtml: trashBody })}
        </div>
      </div>
    `;

    // Wire actions
    container.querySelector('#srv-refresh-btn')?.addEventListener('click', () => load());
    container.querySelector('#srv-toggle-poll')?.addEventListener('click', () => {
      livePolling = !livePolling;
      render();
      if (livePolling) schedulePoll();
    });
    container.querySelectorAll('[data-srv-node]').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedNode = btn.getAttribute('data-srv-node');
        load();
      });
    });
    container.querySelector('#srv-probe-btn')?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      try {
        probeResult = await runServerProbe();
        showAlert(`Probe finished: ${probeResult.overall.toUpperCase()}`);
        render();
      } catch (err) {
        showAlert(err.message || 'Probe failed.');
      } finally {
        busy = false;
      }
    });
    container.querySelector('#srv-flush-btn')?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      try {
        await flushServerCaches();
        showAlert('Public & media Redis caches bumped.');
        await load({ silent: true });
      } catch (err) {
        showAlert(err.message || 'Cache flush failed.');
      } finally {
        busy = false;
      }
    });
    container.querySelectorAll('[data-restore-trash]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          await restoreServerTrashedMedia(btn.getAttribute('data-restore-trash'));
          showAlert('Media file restored from 30-day Trash.');
          await load();
        } catch (err) {
          showAlert(err.message || 'Restore failed.');
        } finally {
          busy = false;
        }
      });
    });
    container.querySelectorAll('[data-purge-trash]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (busy) return;
        if (typeof window !== 'undefined' && window.confirm && !window.confirm('Permanently delete this file from Trash?')) return;
        busy = true;
        try {
          const res = await purgeServerTrashedMedia(btn.getAttribute('data-purge-trash'));
          showAlert(`Permanently purged (${fmtBytes(res.freed_bytes || 0)} freed).`);
          await load();
        } catch (err) {
          showAlert(err.message || 'Purge failed.');
        } finally {
          busy = false;
        }
      });
    });
    container.querySelector('#srv-purge-expired-btn')?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await purgeServerTrashBulk(false);
        showAlert(`Swept ${res.purged_count || 0} expired files (${fmtBytes(res.freed_bytes || 0)} freed).`);
        await load();
      } catch (err) {
        showAlert(err.message || 'Sweep failed.');
      } finally {
        busy = false;
      }
    });
    container.querySelector('#srv-purge-backups-btn')?.addEventListener('click', async () => {
      if (busy) return;
      if (typeof window !== 'undefined' && window.confirm && !window.confirm('Permanently delete all 30-day Original Backups from Trash? Active optimized media will be kept.')) return;
      busy = true;
      try {
        const res = await purgeServerTrashBulk(false, true);
        showAlert(`Purged ${res.purged_count || 0} original backups (${fmtBytes(res.freed_bytes || 0)} freed).`);
        await load();
      } catch (err) {
        showAlert(err.message || 'Purge backups failed.');
      } finally {
        busy = false;
      }
    });
    container.querySelector('#srv-trash-load-more')?.addEventListener('click', async () => {
      if (trashLoadingMore || trash.items.length >= (trash.total || 0)) return;
      trashLoadingMore = true;
      render();
      try {
        const nextPage = trashPage + 1;
        const more = await fetchServerMediaTrash({ page: nextPage, pageSize: ADMIN_BATCH_SIZE });
        if (!current()) return;
        trashPage = nextPage;
        const { merged } = dedupeAppendById(trash.items || [], more.items || []);
        trash.items = merged;
        trash.total = more.total ?? trash.total;
      } catch (err) {
        showAlert(err.message || 'Unable to load more trashed files.');
      } finally {
        trashLoadingMore = false;
        if (current()) render();
      }
    });
    container.querySelector('#srv-trash-collapse')?.addEventListener('click', () => {
      trashPage = 1;
      load();
      scrollToElementTop(container.querySelector('#srv-trash-list') || container);
    });
    container.querySelector('#srv-trash-top')?.addEventListener('click', () => scrollToElementTop(container));

    container.querySelector('#srv-empty-trash-btn')?.addEventListener('click', async () => {
      if (busy) return;
      if (typeof window !== 'undefined' && window.confirm && !window.confirm(`Permanently delete all ${trash.total} files in 30-day Trash?`)) return;
      busy = true;
      try {
        const res = await purgeServerTrashBulk(true);
        showAlert(`Emptied Trash: ${res.purged_count || 0} files (${fmtBytes(res.freed_bytes || 0)} freed).`);
        await load();
      } catch (err) {
        showAlert(err.message || 'Empty trash failed.');
      } finally {
        busy = false;
      }
    });
  }

  const ready = load().then(() => {
    schedulePoll();
  });

  return {
    ready,
    destroy() {
      alive = false;
      if (pollTimer) clearTimeout(pollTimer);
    },
  };
}
