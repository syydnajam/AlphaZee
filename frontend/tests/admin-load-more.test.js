import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockElement } from './helpers/dom.js';
import {
  ADMIN_BATCH_SIZE,
  TRANSPARENT_PIXEL,
  createClientLoadMore,
  createMediaMemoryGuard,
  dedupeAppendById,
  renderLoadMoreBar,
} from '../src/utils/adminLoadMore.js';

test('dedupeAppendById merges without duplicating boundary items', () => {
  const existing = [{ id: 'a' }, { id: 'b' }];
  const incoming = [{ id: 'b' }, { id: 'c' }, { id: 'd' }];
  const { merged, added } = dedupeAppendById(existing, incoming);
  assert.deepEqual(merged.map((x) => x.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(added.map((x) => x.id), ['c', 'd']);
});

test('createClientLoadMore slices 10 at a time and collapses cleanly', () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
  const pager = createClientLoadMore(items, ADMIN_BATCH_SIZE);

  assert.equal(pager.shown(), 10);
  assert.equal(pager.total(), 25);
  assert.equal(pager.hasMore(), true);
  assert.equal(pager.remaining(), 15);
  assert.equal(pager.visible().length, 10);

  const batch2 = pager.loadMore();
  assert.deepEqual(batch2.map((x) => x.id), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(pager.shown(), 20);
  assert.equal(pager.remaining(), 5);

  const batch3 = pager.loadMore();
  assert.deepEqual(batch3.map((x) => x.id), [21, 22, 23, 24, 25]);
  assert.equal(pager.shown(), 25);
  assert.equal(pager.hasMore(), false);

  pager.collapse();
  assert.equal(pager.shown(), 10);
  assert.equal(pager.visible().length, 10);
});

test('renderLoadMoreBar renders accurate progress, remaining count, and collapse controls', () => {
  assert.equal(renderLoadMoreBar({ shown: 0, total: 0 }), '');

  const first = renderLoadMoreBar({ shown: 10, total: 24, noun: 'files', buttonId: 'lm-btn', resetId: 'lm-reset' });
  assert.match(first, /Showing <strong class="az-num">10<\/strong> of <strong class="az-num">24<\/strong> files/);
  assert.match(first, /Load <span class="az-num">10<\/span> more/);
  assert.doesNotMatch(first, /id="lm-reset"/);

  const partial = renderLoadMoreBar({ shown: 20, total: 24, noun: 'files', buttonId: 'lm-btn' });
  assert.match(partial, /Load <span class="az-num">4<\/span> more/);

  const expanded = renderLoadMoreBar({ shown: 30, total: 50, noun: 'files', buttonId: 'lm-btn', resetId: 'lm-reset', topId: 'lm-top' });
  assert.match(expanded, /id="lm-reset"/);
  assert.match(expanded, /id="lm-top"/);

  const done = renderLoadMoreBar({ shown: 24, total: 24, noun: 'files', buttonId: 'lm-btn' });
  assert.match(done, /All <span class="az-num">24<\/span> files loaded/);
  assert.doesNotMatch(done, /id="lm-btn"/);

  const loadingHtml = renderLoadMoreBar({ shown: 10, total: 24, loading: true, buttonId: 'lm-btn' });
  assert.match(loadingHtml, /Loading…/);
  assert.match(loadingHtml, /disabled/);
});

test('createMediaMemoryGuard unloads off-screen images only above threshold and restores on entry', () => {
  let callback = null;
  let disconnected = false;
  class FakeObserver {
    constructor(cb) { callback = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }

  const root = createMockElement('div');
  const imgs = [];
  for (let i = 0; i < 22; i++) {
    const img = createMockElement('img');
    img.setAttribute('src', `/api/v1/media/${i}/content?variant=thumb`);
    img.dataset = {};
    root.appendChild(img);
    imgs.push(img);
  }

  const guard = createMediaMemoryGuard(root, { threshold: 20, ObserverClass: FakeObserver });
  guard.observeAll(root);
  assert.equal(guard.size(), 22);

  // Simulate scrolling away from img[0]
  callback([{ target: imgs[0], isIntersecting: false }]);
  assert.equal(imgs[0].getAttribute('src'), TRANSPARENT_PIXEL);
  assert.equal(imgs[0].dataset.lazySrc, '/api/v1/media/0/content?variant=thumb');

  // Simulate scrolling back near img[0]
  callback([{ target: imgs[0], isIntersecting: true }]);
  assert.equal(imgs[0].getAttribute('src'), '/api/v1/media/0/content?variant=thumb');
  assert.equal(imgs[0].dataset.lazySrc, undefined);

  guard.disconnect();
  assert.equal(disconnected, true);
  assert.equal(guard.size(), 0);
});
