import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from '../react-tests/dom.js';
import { mountCardHoverMedia } from '../src/utils/productMedia.js';
import { openFramingStudio } from '../src/components/admin/MediaFramingStudio.js';

test('mountCardHoverMedia enforces 3:4 600x800 dimensions, responsive srcset, and focal/zoom CSS vars', () => {
  installDom();
  const wrapper = document.createElement('div');
  mountCardHoverMedia(wrapper, {
    title: 'Linen Kurta',
    image_url: '/api/v1/media/asset-1/content',
    hover_image_url: '/api/v1/media/asset-2/content',
    focal_x: 40,
    focal_y: 25,
    zoom_scale: 1.2,
    hover_focal_x: 55,
    hover_focal_y: 35,
    hover_zoom_scale: 1.1,
  }, {
    baseClass: 'product-card-img',
    fallbackAlt: 'Product',
  });

  const imgs = wrapper.querySelectorAll('img');
  assert.equal(imgs.length, 2);

  const [primary, secondary] = imgs;
  assert.equal(primary.width, 600);
  assert.equal(primary.height, 800);
  assert.ok(primary.src.includes('variant=card'));
  assert.ok(primary.srcset.includes('variant=card 800w'));
  assert.ok(primary.srcset.includes('variant=stage 1600w'));
  assert.equal(primary.style.getPropertyValue('--card-focal'), '40% 25%');
  assert.equal(primary.style.getPropertyValue('--card-zoom'), '1.2');

  assert.equal(secondary.width, 600);
  assert.equal(secondary.height, 800);
  assert.ok(secondary.srcset.includes('variant=stage 1600w'));
  assert.equal(secondary.style.getPropertyValue('--card-hover-focal'), '55% 35%');
  assert.equal(secondary.style.getPropertyValue('--card-hover-zoom'), '1.1');
});

test('MediaFramingStudio renders Desktop + Mobile 3:4 card previews with synced transformOrigin', () => {
  installDom();
  openFramingStudio({
    mediaUrl: '/api/v1/media/asset-1/content',
    title: 'Collection Card Framing',
    aspectRatio: '3:4',
    initialFocalX: 48,
    initialFocalY: 22,
    initialZoom: 1.25,
    cardData: { title: 'Summer Edit', badge: 'COLLECTION', priceFormatted: '' },
  });

  const modal = document.getElementById('media-framing-studio-modal');
  assert.ok(modal, 'Framing studio modal should mount');
  assert.ok(modal.textContent.includes('Desktop Grid'));
  assert.ok(modal.textContent.includes('Mobile (2-Col)'));
  assert.ok(modal.textContent.includes('3:4 CARD'));

  const sims = modal.querySelectorAll('.sim-media-target');
  assert.equal(sims.length, 2);
  for (const sim of sims) {
    assert.equal(sim.style.objectPosition, '48% 22%');
    assert.equal(sim.style.transformOrigin, '48% 22%');
    assert.equal(sim.style.transform, 'scale(1.25)');
  }

  modal.querySelector('#framing-modal-close')?.click();
});
