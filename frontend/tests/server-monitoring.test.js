import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { adminSection } from '../src/utils/adminRouting.js';
import { mountServerMonitoringPage } from '../src/components/admin/ServerMonitoringPage.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  doc.visibilityState = 'visible';
  globalThis.document = doc;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/admin/server', search: '' },
    history: { pushState() {}, replaceState() {} },
    confirm: () => true,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.confirm = () => true;
}

function sampleServerDash() {
  return {
    selected_node: 'alphazee-vm-1',
    nodes: [{ node_id: 'alphazee-vm-1', is_current: true, online: true }],
    verdict_level: 'healthy',
    verdict_text: 'All systems healthy — 12.4 req/s at 28ms p95',
    alerts: [],
    hardware: {
      cpu_pct: 22.5,
      iowait_pct: 1.1,
      cpu_cores: 2,
      load_1m: 0.35,
      load_5m: 0.28,
      load_15m: 0.22,
      uptime_seconds: 172800,
      ram_total_bytes: 4_000_000_000,
      ram_used_bytes: 1_800_000_000,
      ram_available_bytes: 2_200_000_000,
      ram_used_pct: 45.0,
      disk_total_bytes: 30_000_000_000,
      disk_used_bytes: 10_000_000_000,
      disk_free_bytes: 20_000_000_000,
      disk_used_pct: 33.3,
      net_rx_kbps: 120.5,
      net_tx_kbps: 640.2,
      disk_read_mb_s: 1.2,
      disk_write_mb_s: 0.4,
      media_image_bytes: 50_000_000,
      media_video_bytes: 80_000_000,
    },
    traffic: {
      rps_1m: 12.4,
      in_flight_requests: 3,
      peak_in_flight_requests: 9,
      requests_total: 15400,
      status_2xx: 15000,
      status_4xx: 390,
      status_5xx: 10,
      p50_ms: 14.0,
      p95_ms: 28.0,
      p99_ms: 62.0,
      top_routes: [{ method: 'GET', route: '/api/v1/products', count: 5000, avg_ms: 12, p95_ms: 24, errors_5xx: 0 }],
      recent_errors: [],
    },
    live_shoppers: { active_sessions_5m: 18, views_15m: 42, cart_adds_15m: 7, checkout_starts_15m: 4, orders_placed_15m: 2, active_reserved_units: 6 },
    database: {
      ping_ms: 1.4,
      pool_checked_out: 2,
      pool_max_capacity: 15,
      pool_utilization_pct: 13.3,
      pg_active_queries: 1,
      pg_idle_in_transaction: 0,
      pg_waiting_locks: 0,
      pg_cache_hit_ratio_pct: 99.8,
      slow_queries_count: 0,
      transient_db_errors: 0,
      recent_slow_queries: [],
    },
    redis: { enabled: true, ping_ms: 0.6, used_memory_bytes: 12_000_000, hit_rate_pct: 96.4, total_keys: 420 },
    media_pipeline: {
      raw_uploaded_bytes: 300_000_000,
      working_master_bytes: 120_000_000,
      compression_saved_bytes: 180_000_000,
      compression_saved_pct: 60.0,
      variants_bytes: 18_000_000,
      variants_count: 150,
      trash_count: 1,
      trash_bytes: 4_000_000,
      upload_queued: 0,
      upload_processing: 0,
      upload_failed: 0,
    },
    time_series: [
      { ts: '17:00:00', cpu_pct: 20, ram_pct: 44, rps: 10, p95_ms: 25, db_pool_pct: 10 },
      { ts: '17:00:05', cpu_pct: 22.5, ram_pct: 45, rps: 12.4, p95_ms: 28, db_pool_pct: 13.3 },
    ],
  };
}

test('server routing resolves /server and /admin/server', () => {
  assert.equal(adminSection('/admin/server', 'alphazee.tech'), 'server');
  assert.equal(adminSection('/server', 'admin.alphazee.tech'), 'server');
});

test('ServerMonitoringPage renders gauges, charts, 60-day Trash restore, and probe', async () => {
  installBrowserEnv();
  const host = createMockElement('div');
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async url => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/admin/server/dashboard')) {
      return new Response(JSON.stringify(sampleServerDash()), { status: 200 });
    }
    if (u.includes('/admin/server/trash/purge')) {
      return new Response(JSON.stringify({ purged_count: 1, freed_bytes: 4000000 }), { status: 200 });
    }
    if (u.includes('/admin/server/trash/asset-1/restore')) {
      return new Response(JSON.stringify({ id: 'asset-1', state: 'ready' }), { status: 200 });
    }
    if (u.includes('/admin/server/trash')) {
      return new Response(JSON.stringify({
        items: [{ id: 'asset-1', original_name: 'trashed-coat.jpg', kind: 'image', content_type: 'image/jpeg', byte_size: 4000000, width: 800, height: 1000, days_remaining: 59 }],
        total: 1,
        total_bytes: 4000000,
        page: 1,
        page_size: 15,
      }), { status: 200 });
    }
    if (u.includes('/admin/server/probe')) {
      return new Response(JSON.stringify({
        checked_at: '2026-12-21T17:00:00Z',
        overall: 'ok',
        checks: [{ name: 'PostgreSQL Query', status: 'ok', latency_ms: 1.2, detail: 'Connected' }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  let view;
  try {
    view = mountServerMonitoringPage(host);
    await view.ready;
    await flush();

    assert.ok(host.innerHTML.includes('Server &amp; System Health') || host.innerHTML.includes('Server & System Health'));
    assert.ok(host.innerHTML.includes('trashed-coat.jpg'));
    assert.ok(host.innerHTML.includes('59 days left'));

    host.querySelector('#srv-probe-btn')?.click();
    await flush();
    assert.ok(calls.some(u => u.includes('/admin/server/probe')));
    assert.ok(host.innerHTML.includes('PostgreSQL Query'));

    host.querySelector('[data-restore-trash="asset-1"]')?.click();
    await flush();
    assert.ok(calls.some(u => u.includes('/admin/server/trash/asset-1/restore')));
  } finally {
    view?.destroy?.();
    globalThis.fetch = originalFetch;
  }
});
