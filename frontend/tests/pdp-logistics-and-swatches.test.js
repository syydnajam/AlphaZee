import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveColorSwatch, buildLiveLogistics } from '../src/utils/storeLogistics.js';
import { resolveDistinctHoverUrl } from '../src/utils/productMedia.js';
import { storeConfig } from '../src/data/store-config.js';

describe('PDP Logistics & Swatch Helpers', () => {
  it('resolves muted luxury swatch hex colors safely and returns null for unknown names', () => {
    assert.equal(resolveColorSwatch('green'), '#2E5E44');
    assert.equal(resolveColorSwatch('Forest Green'), '#1E4635');
    assert.equal(resolveColorSwatch('Yellow'), '#D9B243');
    assert.equal(resolveColorSwatch('charcoal'), '#3B3E3B');
    assert.equal(resolveColorSwatch('Custom Mystery Shade'), null);
    assert.equal(resolveColorSwatch(''), null);
  });

  it('keeps pre-launch fallback copy when checkout is disabled', () => {
    const logistics = buildLiveLogistics(
      { shipping_coverage_area: 'All Pakistan', standard_shipping_fee_minor: 20000 },
      { checkoutEnabled: false, paymentMethods: [] }
    );
    assert.equal(logistics.checkoutOpen, false);
    assert.equal(logistics.shippingHeadline, storeConfig.shippingInfo.standardRate);
    assert.equal(logistics.dispatchDetail, storeConfig.shippingInfo.dispatchTime);
  });

  it('derives accurate shipping rate and active payment methods when checkout is enabled', () => {
    const logistics = buildLiveLogistics(
      {
        shipping_coverage_area: 'All Pakistan',
        standard_shipping_fee_minor: 20000,
        free_shipping_threshold_minor: null,
        faq_items: [
          { id: 'faq_del_1', category: 'Delivery', is_enabled: true, answer: '2 to 4 working days nationwide.' },
          { id: 'faq_ret_3', category: 'Returns', is_enabled: true, answer: '7-day return & exchange window.' }
        ]
      },
      { checkoutEnabled: true, paymentMethods: ['cod', 'bank_transfer'] }
    );
    assert.equal(logistics.checkoutOpen, true);
    assert.match(logistics.shippingHeadline, /All Pakistan Delivery/);
    assert.match(logistics.shippingHeadline, /PKR 200 flat shipping/);
    assert.match(logistics.paymentHeadline, /Cash on Delivery \(COD\) & Bank Transfer available/);
    assert.equal(logistics.deliveryDetail, '2 to 4 working days nationwide.');
    assert.equal(logistics.returnDetail, '7-day return & exchange window.');
  });

  it('zooms single-image cards on hover while crossfading two-image cards without hover zoom', () => {
    const stylesDir = path.resolve(import.meta.dirname, '../src/styles');
    const gridCss = fs.readFileSync(path.join(stylesDir, 'grid.css'), 'utf8');
    const storefrontCss = fs.readFileSync(path.join(stylesDir, 'storefront.css'), 'utf8');
    const pdpCss = fs.readFileSync(path.join(stylesDir, 'product-page.css'), 'utf8');

    assert.match(gridCss, /\.product-card:hover \.product-card-img-secondary\s*\{[^}]*opacity:\s*1;\s*transform:\s*scale\(var\(--card-hover-zoom,\s*1\)\);/s);
    assert.doesNotMatch(gridCss, /\.product-card:hover \.product-card-img-secondary\s*\{[^}]*scale\(1\.03\)/s);
    assert.match(gridCss, /\.product-card:hover \.product-card-img-primary:not\(\.has-secondary\)\s*\{[^}]*scale\(calc\(var\(--card-zoom,\s*1\)\s*\*\s*1\.05\)\)/s);

    assert.match(storefrontCss, /\.storefront \.product-card:hover \.product-card-img-secondary\s*\{[^}]*opacity:\s*1\s*!important;\s*transform:\s*scale\(var\(--card-hover-zoom,\s*1\)\)\s*!important;/s);
    assert.match(storefrontCss, /\.storefront \.product-card:hover \.product-card-img-primary:not\(\.has-secondary\)\s*\{[^}]*scale\(calc\(var\(--card-zoom,\s*1\)\s*\*\s*1\.04\)\)/s);

    assert.match(pdpCss, /\.product-related-card:hover \.product-related-img-secondary\s*\{[^}]*opacity:\s*1;\s*transform:\s*scale\(var\(--card-hover-zoom,\s*1\)\);/s);
    assert.match(pdpCss, /\.product-related-card:hover \.product-related-img-primary:not\(\.has-hover\):not\(\.has-secondary\)\s*\{[^}]*scale\(calc\(var\(--card-zoom,\s*1\)\s*\*\s*1\.04\)\)/s);
    assert.match(pdpCss, /\.media-loaded\.product-card-img[\s\S]*animation:\s*none;/s);

    assert.match(storefrontCss, /\.storefront \.collection-card:hover \.collection-img-secondary\s*\{[^}]*opacity:\s*1\s*!important;\s*transform:\s*scale\(var\(--card-hover-zoom,\s*1\)\)\s*!important;/s);
    assert.match(storefrontCss, /\.storefront \.collection-card:hover \.collection-img-primary:not\(\.has-secondary\)\s*\{[^}]*scale\(calc\(var\(--card-zoom,\s*1\)\s*\*\s*1\.03\)\)/s);
  });

  it('distinguishes genuine second hover images/crops from duplicate single-image records', () => {
    assert.equal(resolveDistinctHoverUrl({ image_url: '/a.jpg', hover_image_url: null }), null);
    assert.equal(resolveDistinctHoverUrl({ image_url: '/a.jpg', hover_image_url: '/a.jpg', focal_x: 50, focal_y: 50, zoom_scale: 1, hover_focal_x: 50, hover_focal_y: 50, hover_zoom_scale: 1 }), null);
    assert.equal(resolveDistinctHoverUrl({ image_url: '/a.jpg', hover_image_url: '/a.jpg', focal_x: 50, zoom_scale: 1, hover_focal_x: 30, hover_zoom_scale: 1 }), '/a.jpg');
    assert.equal(resolveDistinctHoverUrl({ image_url: '/a.jpg', hover_image_url: '/b.jpg' }), '/b.jpg');
  });
});

