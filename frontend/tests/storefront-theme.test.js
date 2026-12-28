import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installDom } from '../react-tests/dom.js';
import { applyStorefrontTheme, getStorefrontTheme, initStorefrontTheme, toggleStorefrontTheme } from '../src/utils/theme.js';

test('storefront theme defaults to light (#F3EFE6), toggles to dark, and persists under alphazee_theme_v2', () => {
  installDom();
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#F3EFE6';
  document.head.appendChild(meta);

  assert.equal(initStorefrontTheme(), 'light');
  assert.equal(getStorefrontTheme(), 'light');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'light');
  assert.equal(meta.getAttribute('content'), '#F3EFE6');
  assert.equal(window.localStorage.getItem('alphazee_theme_v2'), 'light');

  assert.equal(toggleStorefrontTheme(), 'dark');
  assert.equal(getStorefrontTheme(), 'dark');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'dark');
  assert.equal(meta.getAttribute('content'), '#10100E');
  assert.equal(window.localStorage.getItem('alphazee_theme_v2'), 'dark');

  assert.equal(applyStorefrontTheme('invalid'), 'light');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'light');
  assert.equal(meta.getAttribute('content'), '#F3EFE6');
});

test('index.html pre-paint script defaults to light with #F3EFE6 and includes AZ favicon links', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.match(html, /<meta\s+name="theme-color"\s+content="#F3EFE6"\s*\/>/);
  assert.match(html, /alphazee_theme_v2/);
  assert.match(html, /dataset\.storefrontTheme\s*=.*'light'/);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/az-favicon\.svg\?v=2"\s*\/>/);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/png"\s+sizes="32x32"\s+href="\/az-favicon-32\.png\?v=2"\s*\/>/);
  assert.match(html, /<link\s+rel="shortcut icon"\s+href="\/favicon\.ico\?v=2"\s*\/>/);
});
