import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { applyStorefrontTheme, getStorefrontTheme, initStorefrontTheme, toggleStorefrontTheme } from '../src/utils/theme.js';

test('storefront theme defaults to light, toggles cleanly, and syncs theme-color meta', () => {
  installDom();
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#F3EFE6';
  document.head.appendChild(meta);

  assert.equal(initStorefrontTheme(), 'light');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'light');
  assert.equal(meta.getAttribute('content'), '#F3EFE6');

  assert.equal(toggleStorefrontTheme(), 'dark');
  assert.equal(getStorefrontTheme(), 'dark');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'dark');
  assert.equal(meta.getAttribute('content'), '#10100E');

  assert.equal(applyStorefrontTheme('invalid'), 'light');
  assert.equal(document.documentElement.dataset.storefrontTheme, 'light');
});

