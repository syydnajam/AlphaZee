import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { adminSection, mediaDetailId } from '../src/utils/adminRouting.js';
import { mountMediaDetailPage } from '../src/components/admin/MediaDetailPage.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 25));

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/admin/media/abc123', search: '' },
    history: { pushState() {}, replaceState() {} },
    confirm: () => true,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.confirm = () => true;
}

function sampleMediaDetail(overrides = {}) {
  return {
    id: 'a'.repeat(32),
    original_name: 'wool-coat-front.jpg',
    kind: 'image',
    content_type: 'image/jpeg',
    byte_size: 1200000,
    checksum: 'f'.repeat(64),
    width: 1200,
    height: 1600,
    aspect_ratio: '3:4',
    megapixels: 1.92,
    state: 'ready',
    edit_version: 2,
    focal_x: 50,
    focal_y: 45,
    zoom_scale: 1.0,
    url: `/api/v1/media/${'a'.repeat(32)}/content`,
    thumb_url: `/api/v1/media/${'a'.repeat(32)}/content?variant=thumb`,
    card_url: `/api/v1/media/${'a'.repeat(32)}/content?variant=card`,
    stage_url: `/api/v1/media/${'a'.repeat(32)}/content?variant=stage`,
    full_url: `/api/v1/media/${'a'.repeat(32)}/content?variant=full`,
    zoom_url: `/api/v1/media/${'a'.repeat(32)}/content?variant=zoom`,
    storage_key: `originals/${'a'.repeat(32)}.jpg`,
    master_file_exists: true,
    master_disk_bytes: 1200000,
    derivatives_total_bytes: 280000,
    total_footprint_bytes: 1480000,
    share_of_media_pct: 4.2,
    share_of_disk_pct: 0.01,
    derivatives: [
      { variant: 'thumb', max_dim: 300, quality: 80, exists: true, byte_size: 24000, savings_pct: 98.0, url: '/api/v1/media/x/content?variant=thumb' },
    ],
    created_at: '2026-12-20T10:00:00Z',
    uploaded_by_name: 'syed123',
    total_references: 1,
    used_as_store_logo: false,
    product_usages: [
      { link_id: 11, product_id: 'prod-1', product_title: 'Wool Coat', product_slug: 'wool-coat', product_status: 'published', role: 'primary', alt_text: '', display_order: 0 },
    ],
    collection_usages: [],
    hero_usages: [],
    poster_video_usages: [],
    duplicates: [
      { asset_id: 'b'.repeat(32), original_name: 'wool-coat-copy.jpg', byte_size: 1200000, created_at: '2026-12-21T08:00:00Z', thumb_url: '/api/v1/media/b/content?variant=thumb' },
    ],
    server_telemetry: {
      disk_total_bytes: 30_000_000_000,
      disk_used_bytes: 12_000_000_000,
      disk_free_bytes: 18_000_000_000,
      disk_used_pct: 40.0,
      ram_total_bytes: 4_000_000_000,
      ram_used_bytes: 1_500_000_000,
      ram_available_bytes: 2_500_000_000,
      ram_used_pct: 37.5,
      process_rss_bytes: 180_000_000,
      cpu_cores: 2,
      load_1m: 0.25,
      load_5m: 0.2,
      load_15m: 0.15,
      uptime_seconds: 86400,
      media_volume_writable: true,
      redis_enabled: true,
      decoder_status: 'ready',
      media_total_assets: 20,
      media_image_count: 18,
      media_video_count: 2,
      media_image_bytes: 25_000_000,
      media_video_bytes: 10_000_000,
      media_variants_bytes: 5_000_000,
      media_total_bytes: 40_000_000,
    },
    ...overrides,
  };
}

test('media routing helpers parse /media/:id across main and admin subdomain', () => {
  assert.equal(adminSection('/admin/media/abc123', 'alphazee.tech'), 'media');
  assert.equal(mediaDetailId('/admin/media/abc123', 'alphazee.tech'), 'abc123');
  assert.equal(adminSection('/media/abc123', 'admin.alphazee.tech'), 'media');
  assert.equal(mediaDetailId('/media/abc123', 'admin.alphazee.tech'), 'abc123');
});

test('MediaDetailPage renders preview, server disk/RAM bars, usages, duplicates, and actions', async () => {
  installBrowserEnv();
  const host = createMockElement('div');
  const originalFetch = globalThis.fetch;
  const requests = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    requests.push({ url: u, method: init.method || 'GET' });
    if (u.includes('/rebuild-variants')) {
      return new Response(JSON.stringify(sampleMediaDetail()), { status: 200 });
    }
    if (u.includes('/detail')) {
      return new Response(JSON.stringify(sampleMediaDetail()), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  let openedProduct = null;
  let openedMedia = null;

  try {
    const view = mountMediaDetailPage(host, 'a'.repeat(32), {
      onOpenProduct: id => { openedProduct = id; },
      onSelectMedia: id => { openedMedia = id; },
    });
    await view.ready;
    await flush();

    assert.ok(host.innerHTML.includes('wool-coat-front.jpg'));
    assert.ok(host.innerHTML.includes('1200 × 1600'));
    assert.ok(!host.innerHTML.includes('&lt;span'), 'KPI card must not escape <span class="az-num"> as literal text');
    assert.ok(host.innerHTML.includes('<span class="az-num">1</span>'));
    assert.ok(host.innerHTML.includes('Live Server Storage &amp; RAM') || host.innerHTML.includes('Live Server Storage & RAM'));
    assert.ok(host.innerHTML.includes('Wool Coat'));
    assert.ok(host.innerHTML.includes('wool-coat-copy.jpg'));

    host.querySelector('[data-open-product="prod-1"]')?.click();
    assert.equal(openedProduct, 'prod-1');

    host.querySelector(`[data-open-media="${'b'.repeat(32)}"]`)?.click();
    assert.equal(openedMedia, 'b'.repeat(32));

    host.querySelector('#medd-rebuild-btn')?.click();
    await flush();
    assert.ok(requests.some(r => r.url.includes('/rebuild-variants')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
