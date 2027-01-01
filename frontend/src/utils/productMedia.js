import { sanitizeMediaUrl, createSafeImageElement, toVariantUrl } from './dom.js';

function applyCardFraming(img, focalVar, zoomVar, fx, fy, zm) {
  const safeFx = fx != null ? fx : 50;
  const safeFy = fy != null ? fy : 50;
  const safeZm = zm != null ? zm : 1.0;
  if (img.style?.setProperty) {
    img.style.setProperty(focalVar, `${safeFx}% ${safeFy}%`);
    img.style.setProperty(zoomVar, String(safeZm));
  } else if (img.style) {
    img.style[focalVar] = `${safeFx}% ${safeFy}%`;
    img.style[zoomVar] = String(safeZm);
  }
}

/**
 * Determine whether a catalog card has a distinct second view (different image or crop)
 * so duplicate primary/hover URLs with identical framing fall back to single-image zoom.
 */
export function resolveDistinctHoverUrl(item) {
  if (!item) return null;
  const rawHover = item.hover_image_url || item.secondary_image_url || null;
  if (!rawHover) return null;
  const framingDiffers =
    (item.hover_focal_x != null && item.hover_focal_x !== (item.focal_x ?? 50)) ||
    (item.hover_focal_y != null && item.hover_focal_y !== (item.focal_y ?? 50)) ||
    (item.hover_zoom_scale != null && Number(item.hover_zoom_scale) !== Number(item.zoom_scale ?? 1));
  if (rawHover === item.image_url && !framingDiffers) return null;
  return rawHover;
}

function buildCardSrcset(url) {
  if (!url || typeof url !== 'string' || !url.includes('/api/v1/media/')) return undefined;
  return `${toVariantUrl(url, 'card')} 800w, ${toVariantUrl(url, 'stage')} 1600w`;
}

/**
 * Mount primary and optional secondary hover card media onto a card media wrapper.
 */
export function mountCardHoverMedia(wrapper, item, {
  baseClass = 'product-card-img',
  width = 600,
  height = 800,
  sizes = '(max-width: 639px) 50vw, (max-width: 1023px) 34vw, 25vw',
  fallbackAlt = 'Product',
} = {}) {
  if (!wrapper || wrapper.querySelector(`.${baseClass}`)) return;
  const hoverUrl = resolveDistinctHoverUrl(item);
  const title = item.name || item.title || fallbackAlt;
  const primarySrcset = buildCardSrcset(item.image_url);

  const primaryImg = createSafeImageElement({
    src: toVariantUrl(item.image_url, 'card'),
    srcset: primarySrcset,
    sizes: primarySrcset ? sizes : undefined,
    fallback: '/images/storefront-empty.svg',
    alt: item.image_alt || title,
    className: `${baseClass} ${baseClass}-primary${hoverUrl ? ' has-secondary' : ''}`,
    loading: 'lazy',
    shimmer: true,
    width,
    height,
  });
  applyCardFraming(primaryImg, '--card-focal', '--card-zoom', item.focal_x, item.focal_y, item.zoom_scale);
  wrapper.appendChild(primaryImg);

  if (hoverUrl) {
    const secondarySrcset = buildCardSrcset(hoverUrl);
    const secondaryImg = createSafeImageElement({
      src: toVariantUrl(hoverUrl, 'card'),
      srcset: secondarySrcset,
      sizes: secondarySrcset ? sizes : undefined,
      alt: `${title} alternate view`,
      className: `${baseClass} ${baseClass}-secondary`,
      loading: 'lazy',
      shimmer: false,
      width,
      height,
    });
    applyCardFraming(secondaryImg, '--card-hover-focal', '--card-hover-zoom', item.hover_focal_x, item.hover_focal_y, item.hover_zoom_scale);
    wrapper.appendChild(secondaryImg);
  }
}

export function mediaForVariant(product, variantId) {
  const seenAssets = new Set();
  const media = (product.media || []).filter(m => {
    if (!['primary', 'gallery', 'hover_image'].includes(m.role)) return false;
    if (m.variant_id !== null && m.variant_id !== undefined && m.variant_id !== variantId) return false;
    if (!sanitizeMediaUrl(m.url, '') || !['image', 'video'].includes(m.kind)) return false;
    const key = m.asset_id || m.id || m.url;
    if (seenAssets.has(key)) return false;
    seenAssets.add(key);
    return true;
  });
  return media.length ? media : [{kind:'image', url:product.image_url, alt_text:product.title, role:'primary'}];
}

export function variantImage(product, variantId) {
  const media = mediaForVariant(product, variantId);
  return media.find(m => m.kind === 'image' && m.variant_id === variantId)?.url
    || media.find(m => m.role === 'primary' && m.kind === 'image')?.url || product.image_url;
}
