import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import { createCollectionsSection } from '../src/components/Collections.js';
import { createFeaturedProducts } from '../src/components/FeaturedProducts.js';
import { createHorizontalRail } from '../src/utils/horizontalRail.js';

function installBrowserEnv() {
  const doc = createMockElement('document');
  doc.body = createMockElement('body');
  doc.documentElement = createMockElement('html');
  doc.createElement = createMockElement;
  globalThis.document = doc;
  globalThis.window = {
    location: { protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
  };
}

const flush = () => new Promise((r) => setTimeout(r, 30));

test('Collections section renders all featured collections in horizontal rail without 3-card cap', async () => {
  installBrowserEnv();
  const featuredCols = Array.from({ length: 5 }, (_, i) => ({
    id: `col-${i + 1}`,
    slug: `col-${i + 1}`,
    name: `Featured Collection ${i + 1}`,
    description: 'Curated',
    is_featured: true,
  }));

  globalThis.fetch = async (url) => {
    if (String(url).includes('/storefront/settings')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
    }
    if (String(url).includes('featured_only=true')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ collections: featuredCols, total: 5 }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ collections: [], total: 0 }),
    };
  };

  const section = createCollectionsSection(() => {}, { onNavigate: () => {} });
  await flush();

  const cards = section.querySelectorAll('.collection-card');
  assert.equal(cards.length, 5);
  assert.ok(section.querySelector('.collections-rail-track'));
  assert.ok(section.querySelector('#btn-more-collections'));
  section.destroy?.();
});

test('FeaturedProducts preview renders all featured products in horizontal rail and falls back when none featured', async () => {
  installBrowserEnv();
  const fallbackProducts = Array.from({ length: 7 }, (_, i) => ({
    id: `prod-${i + 1}`,
    slug: `prod-${i + 1}`,
    title: `Piece ${i + 1}`,
    min_price: { minor: 250000, formatted: 'PKR 2,500' },
    availability: 'available',
  }));

  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/storefront/settings')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
    }
    if (s.includes('/collections')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ collections: [], total: 0 }) };
    }
    if (s.includes('featured_only=true')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ products: [], total: 0, page: 1, page_size: 24 }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ products: fallbackProducts, total: 7, page: 1, page_size: 8 }),
    };
  };

  const fp = createFeaturedProducts(() => {}, { preview: true, pageSize: 24, onNavigate: () => {} });
  await flush();

  const cards = fp.element.querySelectorAll('.product-card');
  assert.equal(cards.length, 7);
  assert.ok(fp.element.querySelector('.products-rail-track'));
  assert.ok(fp.element.querySelector('#btn-more-products'));
  fp.destroy?.();
});

test('createHorizontalRail toggles overflow state and button disabled flags', () => {
  installBrowserEnv();
  const track = createMockElement('div');
  track.scrollLeft = 0;
  track.clientWidth = 600;
  track.scrollWidth = 1200;
  const prevBtn = createMockElement('button');
  const nextBtn = createMockElement('button');
  const controlsEl = createMockElement('div');
  const wrapperEl = createMockElement('div');

  const rail = createHorizontalRail(track, { prevBtn, nextBtn, controlsEl, wrapperEl });
  assert.equal(controlsEl.hidden, false);
  assert.equal(prevBtn.disabled, true);
  assert.equal(nextBtn.disabled, false);
  assert.ok(wrapperEl.classList.contains('has-overflow-right'));

  track.scrollLeft = 600;
  rail.refresh();
  assert.equal(prevBtn.disabled, false);
  assert.equal(nextBtn.disabled, true);
  assert.ok(wrapperEl.classList.contains('has-overflow-left'));

  track.scrollWidth = 500;
  track.scrollLeft = 0;
  rail.refresh();
  assert.equal(controlsEl.hidden, true);
  rail.destroy();
});
