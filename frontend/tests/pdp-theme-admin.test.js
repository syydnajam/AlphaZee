import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installDom } from '../react-tests/dom.js';
import { initStorefrontTheme } from '../src/utils/theme.js';

const root = process.cwd();

test('ProductPage has moderate bounded gallery sizing & Buy Now + Add to Bag CTAs', () => {
  const productPageSource = fs.readFileSync(path.join(root, 'src/components/ProductPage.js'), 'utf8');
  const productCss = fs.readFileSync(path.join(root, 'src/styles/product-page.css'), 'utf8');

  assert.match(productCss, /height:\s*clamp\(360px,\s*56svh,\s*500px\)/);
  assert.match(productCss, /max-width:\s*448px/);
  assert.match(productCss, /height:\s*clamp\(280px,\s*44svh,\s*390px\)/);
  assert.match(productPageSource, /Add to Bag/);
  assert.match(productPageSource, /Buy Now/);
  assert.match(productPageSource, /id="btn-add-to-cart"/);
  assert.match(productPageSource, /id="btn-buy-now"/);
});

test('Default storefront theme is light (#F3EFE6) and index.html links AZ logo favicon', () => {
  installDom();
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  document.head.appendChild(meta);

  assert.equal(initStorefrontTheme(), 'light');
  assert.equal(meta.getAttribute('content'), '#F3EFE6');

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const faviconSvg = fs.readFileSync(path.join(root, 'public/favicon.svg'), 'utf8');

  assert.match(html, /<meta\s+name="theme-color"\s+content="#F3EFE6"\s*\/>/);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/az-favicon\.svg\?v=2"\s*\/>/);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/png"\s+sizes="32x32"\s+href="\/az-favicon-32\.png\?v=2"\s*\/>/);
  assert.match(html, /<link\s+rel="shortcut icon"\s+href="\/favicon\.ico\?v=2"\s*\/>/);
  assert.match(faviconSvg, /<svg\b/);
});

test('admin.css has zero #38bdf8, #60a5fa, #3b82f6, #2563eb, or #818cf8 blue hex codes', () => {
  const adminCss = fs.readFileSync(path.join(root, 'src/styles/admin.css'), 'utf8');
  const forbiddenBlueHex = /#(?:38bdf8|60a5fa|3b82f6|2563eb|818cf8)\b/i;

  assert.equal(forbiddenBlueHex.test(adminCss), false);
});
