import { animate } from 'motion';
import { fetchHeroProducts, fetchHeroSlides, fetchProducts } from '../utils/api.js';
import { formatDisplayPrice } from '../utils/money.js';
import { escapeHtml, sanitizeMediaUrl, toVariantUrl } from '../utils/dom.js';

function playbackIcon(paused) {
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">${paused ? '<path d="m9 5 10 7-10 7z"/>' : '<path d="M8 5v14M16 5v14"/>'}</svg>`;
}
function directionIcon(next) {
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="${next ? 'm9 5 7 7-7 7' : 'm15 5-7 7 7 7'}"/></svg>`;
}

export function createHero(onProductClick) {
  const section = document.createElement('section');
  section.className = 'hero-section';
  section.setAttribute('aria-label', 'Featured Products Showcase');

  let currentSlide = 0;
  let heroItems = [];
  let catalogProducts = [];
  let isUserPaused = false;
  let isHovered = false;
  let isTabHidden = false;
  let isIntersecting = true;
  let imageTimer = null;
  let videoWatchdogTimer = null;
  let generation = 0;
  let alive = true;
  let intersectionObserver = null;
  let autoDismissTimer = null;

  function clearVideoWatchdog() {
    if (videoWatchdogTimer) {
      clearTimeout(videoWatchdogTimer);
      videoWatchdogTimer = null;
    }
  }

  function toggleOverlay(forceState) {
    const active = typeof forceState === 'boolean'
      ? forceState
      : !section.classList.contains('is-overlay-active');
    section.classList.toggle('is-overlay-active', active);
    if (autoDismissTimer) {
      clearTimeout(autoDismissTimer);
      autoDismissTimer = null;
    }
    if (active) {
      autoDismissTimer = setTimeout(() => {
        if (alive) {
          section.classList.remove('is-overlay-active');
        }
      }, 6000);
    }
  }

  // Hover pauses image slide transition so user can read overlay text
  section.addEventListener('mouseenter', () => {
    isHovered = true;
    clearImageTimer();
  });

  section.addEventListener('mouseleave', () => {
    isHovered = false;
    const activeMedia = section.querySelectorAll('.hero-bg-media')[currentSlide];
    if (activeMedia && activeMedia.tagName !== 'VIDEO') {
      scheduleImageSlide();
    }
  });

  // Tap-to-toggle overlay on touch or click on banner background
  section.addEventListener('click', (e) => {
    if (e.target.closest('a, button, input, [role="button"]')) {
      return;
    }
    toggleOverlay();
  });

  // 1:1 horizontal touch swipe with boundary rubber-banding and spring snap-back
  let touchStartX = 0;
  let touchStartY = 0;
  let touchDeltaX = 0;
  let isHeroSwiping = false;
  let heroSwipeLock = null;

  section.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches.length === 1 && heroItems.length > 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchDeltaX = 0;
      heroSwipeLock = null;
      isHeroSwiping = true;
    }
  }, { passive: true });

  section.addEventListener('touchmove', (e) => {
    if (!isHeroSwiping || !e.touches || e.touches.length !== 1 || heroItems.length <= 1) return;
    const dx = e.touches[0].clientX - touchStartX;
    const dy = e.touches[0].clientY - touchStartY;
    if (!heroSwipeLock) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      heroSwipeLock = Math.abs(dx) > Math.abs(dy) * 1.1 ? 'x' : 'y';
    }
    if (heroSwipeLock !== 'x') return;

    const atStart = currentSlide === 0 && dx > 0;
    const atEnd = currentSlide === heroItems.length - 1 && dx < 0;
    touchDeltaX = (atStart || atEnd) ? dx * 0.35 : dx;

    const mediaTrack = section.querySelector('.hero-media-track');
    if (mediaTrack && mediaTrack.style) {
      mediaTrack.style.transition = 'none';
      mediaTrack.style.transform = `translateX(calc(-${currentSlide * 100}% + ${touchDeltaX}px))`;
    }
  }, { passive: true });

  const finishHeroSwipe = () => {
    if (!isHeroSwiping) return;
    isHeroSwiping = false;
    const mediaTrack = section.querySelector('.hero-media-track');
    if (mediaTrack && mediaTrack.style) {
      mediaTrack.style.transition = '';
    }
    if (heroSwipeLock === 'x' && heroItems.length > 1) {
      if (Math.abs(touchDeltaX) > 45) {
        goToSlide(touchDeltaX < 0 ? currentSlide + 1 : currentSlide - 1);
      } else if (mediaTrack && mediaTrack.style) {
        const targetTransform = `translateX(-${currentSlide * 100}%)`;
        if (!prefersReducedMotion) {
          try {
            animate(mediaTrack, { transform: [mediaTrack.style.transform || targetTransform, targetTransform] }, { type: 'spring', duration: 0.32, bounce: 0.06 });
          } catch {}
        }
        mediaTrack.style.transform = targetTransform;
      }
    }
    heroSwipeLock = null;
    touchDeltaX = 0;
  };

  section.addEventListener('touchend', finishHeroSwipe, { passive: true });
  section.addEventListener('touchcancel', finishHeroSwipe, { passive: true });

  const prefersReducedMotion = typeof window !== 'undefined' &&
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const saveData = typeof navigator !== 'undefined' &&
    navigator.connection && navigator.connection.saveData;

  function renderFallback(message = null) {
    const statusHtml = message ? `
      <div class="hero-catalog-status" role="status" style="position: relative; z-index: 10; padding: 8px 16px; background: rgba(0, 0, 0, 0.45); font-size: 0.8125rem; display: flex; align-items: center; justify-content: space-between;">
        <span>${escapeHtml(message)}</span>
        <button type="button" class="btn btn-secondary" style="padding: 2px 8px; font-size: 0.75rem;" data-hero-retry>Retry</button>
      </div>
    ` : '';

    section.innerHTML = `
      <div class="hero-bg-container">
        <div class="hero-bg-media is-active" style="background: var(--color-bg-deep, #10100E); width: 100%; height: 100%;"></div>
      </div>
      <div class="hero-overlay"></div>
      <div class="hero-motif" aria-hidden="true">AZ</div>
      ${statusHtml}
      <div class="container hero-content-wrapper" style="position: relative; z-index: 2; padding-top: var(--space-6); padding-bottom: var(--space-6);">
        <div style="max-width: 640px;">
          <span class="badge badge-accent hero-badge" style="margin-bottom: var(--space-2);">Selected by AlphaZee</span>
          <h1 class="hero-title">
            Find your next<br>everyday piece
          </h1>
          <p class="hero-desc">
            Clothing and accessories selected for the way you dress. Explore the current collection.
          </p>
          <div class="hero-cta-group">
            <a href="#featured" class="btn btn-hero">Shop the collection</a>
            <a href="#collections" class="btn btn-secondary hero-secondary-btn">Browse collections</a>
          </div>
        </div>
      </div>
    `;
    section.querySelector('[data-hero-retry]')?.addEventListener('click', loadHero);
  }

  function renderCarousel() {
    if (!heroItems || heroItems.length === 0) {
      renderFallback();
      return;
    }

    const isSingle = heroItems.length === 1;

    // 1. Ambient Background Media Container (Horizontal sliding media track)
    const bgContainer = document.createElement('div');
    bgContainer.className = 'hero-bg-container';

    const mediaTrack = document.createElement('div');
    mediaTrack.className = 'hero-media-track';
    bgContainer.appendChild(mediaTrack);

    heroItems.forEach((item, index) => {
      const posterUrl = sanitizeMediaUrl(item.poster_url || item.hero_poster_url || item.image_url || item.hero_image_url, '');
      const videoUrl = sanitizeMediaUrl(item.video_url || item.hero_video_url, '');
      const imageUrl = sanitizeMediaUrl(item.image_url || item.hero_image_url || posterUrl, '');
      const fx = item.focal_x != null ? item.focal_x : 50;
      const fy = item.focal_y != null ? item.focal_y : 50;
      const zm = item.zoom_scale != null ? item.zoom_scale : 1.0;
      const focalCss = `--hero-focal: ${fx}% ${fy}%; --hero-zoom: ${zm};`;

      if (videoUrl && !prefersReducedMotion && !saveData) {
        const video = document.createElement('video');
        video.className = `hero-bg-media hero-video-media hero-bg-video ${index === 0 ? 'is-active' : ''}`;
        video.style.cssText = focalCss;
        if (posterUrl) video.poster = toVariantUrl(posterUrl, 'stage');
        video.muted = true;
        video.defaultMuted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('muted', '');
        video.preload = 'none';
        video.setAttribute('aria-hidden', 'true');
        video.dataset.videoSrc = videoUrl;
        video.dataset.slideIndex = String(index);

        // Single video loops; multiple videos advance via ended event
        video.loop = isSingle;

        video.addEventListener('ended', () => {
          clearVideoWatchdog();
          if (!alive || isUserPaused) return;
          if (isSingle) {
            try {
              video.currentTime = 0;
              video.play().catch(handleAutoplayReject);
            } catch {}
          } else {
            goToSlide(currentSlide + 1);
          }
        });

        video.addEventListener('error', () => {
          clearVideoWatchdog();
          console.warn(`[Hero] Video playback failed for slide #${index + 1}`);
          if (!isSingle && !isUserPaused) {
            setTimeout(() => { if (alive && !isUserPaused) goToSlide(currentSlide + 1); }, 3000);
          }
        });

        if (index === 0) {
          const hydrateHeroVideo = () => {
            if (!alive || currentSlide !== 0 || video.src) return;
            video.src = videoUrl;
            video.currentTime = 0;
            if (!isUserPaused && isIntersecting && !isTabHidden) {
              video.play().catch(handleAutoplayReject);
            }
          };
          if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(hydrateHeroVideo, { timeout: 100 });
          } else {
            setTimeout(hydrateHeroVideo, 0);
          }
        }
        mediaTrack.appendChild(video);
      } else if (imageUrl) {
        const img = document.createElement('img');
        img.className = `hero-bg-media ${index === 0 ? 'is-active' : ''}`;
        img.style.cssText = focalCss;
        img.src = toVariantUrl(imageUrl, 'stage');
        img.alt = item.title || 'AlphaZee featured piece';
        img.loading = 'eager';
        img.decoding = 'async';
        if (index === 0) {
          img.setAttribute('fetchpriority', 'high');
        }
        img.dataset.slideIndex = String(index);
        mediaTrack.appendChild(img);
      } else {
        const fallbackBg = document.createElement('div');
        fallbackBg.className = `hero-bg-media ${index === 0 ? 'is-active' : ''}`;
        fallbackBg.style.background = '#eeece6';
        fallbackBg.dataset.slideIndex = String(index);
        mediaTrack.appendChild(fallbackBg);
      }
    });

    const overlay = document.createElement('div');
    overlay.className = 'hero-overlay';

    const motif = document.createElement('div');
    motif.className = 'hero-motif';
    motif.setAttribute('aria-hidden', 'true');
    motif.textContent = 'AZ';

    // 2. Continuous Horizontal Marquee of Pure Featured Picture Cards (Zero text, click to view product)
    const pictureCards = [];
    heroItems.forEach(item => {
      const img = sanitizeMediaUrl(item.image_url || item.hero_image_url || item.poster_url || item.hero_poster_url, '');
      if (img) {
        pictureCards.push({
          id: item.collection_id ? null : item.id,
          slug: item.slug || item.target_product_slug || item.target_collection_slug,
          title: item.title,
          image_url: img,
        });
      }
    });

    catalogProducts.forEach(prod => {
      const img = sanitizeMediaUrl(prod.primary_image_url || prod.image_url, '');
      if (img && !pictureCards.some(c => c.slug === prod.slug || (c.id && c.id === prod.id))) {
        pictureCards.push({
          id: prod.id,
          slug: prod.slug,
          title: prod.title,
          image_url: img,
        });
      }
    });

    if (pictureCards.length === 0) {
      heroItems.forEach(item => {
        pictureCards.push({
          id: item.collection_id ? null : item.id,
          slug: item.slug,
          title: item.title,
          image_url: sanitizeMediaUrl(item.poster_url || item.image_url || '', ''),
        });
      });
    }

    const marqueeContainer = document.createElement('div');
    marqueeContainer.className = 'hero-marquee-container';
    marqueeContainer.setAttribute('aria-label', 'Featured Products Horizontal Showcase');

    const marqueeTrack = document.createElement('div');
    marqueeTrack.className = `hero-marquee-track ${isUserPaused ? 'is-paused' : ''}`;

    const repeatedList = pictureCards.filter((card, index, all) =>
      index === all.findIndex(other => other.image_url === card.image_url)).slice(0, 6);

    repeatedList.forEach((card, cIndex) => {
      if (!card.image_url) return;
      const cardEl = document.createElement('div');
      cardEl.className = 'hero-picture-card';
      cardEl.setAttribute('role', 'button');
      cardEl.setAttribute('tabindex', '0');
      cardEl.setAttribute('aria-label', card.title ? `View ${card.title}` : 'Featured piece');
      cardEl.dataset.slug = card.slug || '';
      cardEl.dataset.id = card.id || '';

      const img = document.createElement('img');
      img.className = 'hero-picture-img';
      img.src = toVariantUrl(card.image_url, 'card');
      img.alt = card.title || 'AlphaZee Featured Piece';
      img.decoding = 'async';
      img.loading = cIndex < 2 ? 'eager' : 'lazy';

      cardEl.appendChild(img);

      const handleCardClick = () => {
        if (onProductClick && (card.slug || card.id)) {
          onProductClick(card.slug || card.id);
        } else {
          const featured = document.querySelector('#featured');
          if (featured) featured.scrollIntoView({ behavior: 'smooth' });
        }
      };

      cardEl.addEventListener('click', handleCardClick);
      cardEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleCardClick();
        }
      });

      marqueeTrack.appendChild(cardEl);
    });

    marqueeContainer.appendChild(marqueeTrack);

    // 3. Accessible Slide Content Container (Maintains full screen-reader and test accessibility)
    const container = document.createElement('div');
    container.className = 'container hero-content-wrapper';

    const track = document.createElement('div');
    track.className = 'hero-slides-track';

    heroItems.forEach((item, index) => {
      const slide = document.createElement('div');
      slide.className = `hero-slide ${index === 0 ? 'is-active' : ''}`;
      slide.dataset.index = String(index);
      slide.setAttribute('role', 'group');
      slide.setAttribute('aria-hidden', String(index !== 0));
      slide.inert = index !== 0;
      slide.setAttribute('aria-roledescription', 'slide');
      slide.setAttribute('aria-label', `${index + 1} of ${heroItems.length}: ${item.title || 'Featured'}`);

      const safeTitle = escapeHtml(item.title || 'Selected by AlphaZee');
      const safeBenefit = escapeHtml(item.benefit || item.hero_benefit || 'Clothing and accessories for your next look.');
      const priceDisplay = (item.min_price !== undefined || item.min_price_minor !== undefined)
        ? formatDisplayPrice(item.min_price ?? item.min_price_minor)
        : null;
      const priceText = priceDisplay && priceDisplay !== 'Price unavailable' ? `From ${priceDisplay}` : '';

      const ctaLabel = item.slug || item.id
        ? 'View the piece'
        : (item.collection_slug || item.collection_id ? 'View collection' : 'Explore Pieces');

      slide.innerHTML = `
        <div class="hero-text-content">
          <span class="hero-eyebrow">Selected by AlphaZee</span>
          <${index === 0 ? 'h1' : 'h2'} class="hero-title">${safeTitle}</${index === 0 ? 'h1' : 'h2'}>
          <p class="hero-desc">${safeBenefit}</p>
          ${priceText ? `<div class="hero-price-tag">${priceText}</div>` : ''}
          <div class="hero-cta-group">
            <button class="btn btn-hero hero-cta-btn" data-slug="${escapeHtml(item.slug || '')}" data-id="${escapeHtml(item.id || '')}">
              ${ctaLabel}
            </button>
            <a href="#collections" class="btn btn-secondary hero-secondary-btn">
              Browse collections
            </a>
          </div>
        </div>
      `;

      slide.querySelector('.hero-cta-btn')?.addEventListener('click', () => {
        if (onProductClick && (item.slug || item.id)) {
          onProductClick(item.slug || item.id);
        } else if (item.collection_slug || item.collection_id) {
          const colSlug = item.collection_slug || item.collection_id;
          const colSection = document.querySelector('#collections');
          if (colSection) {
            colSection.scrollIntoView({ behavior: 'smooth' });
          } else if (typeof window !== 'undefined') {
            window.location.href = `/collections/${encodeURIComponent(colSlug)}`;
          }
        } else {
          const featured = document.querySelector('#featured');
          if (featured) featured.scrollIntoView({ behavior: 'smooth' });
        }
      });

      track.appendChild(slide);
    });

    container.appendChild(track);

    // 4. Navigation & Discreet Accessible Playback Controls Bar
    const controls = document.createElement('div');
    controls.className = 'hero-controls';
    controls.innerHTML = `
      ${!isSingle ? `<button class="hero-ctrl-btn" id="hero-prev" aria-label="Previous Slide">${directionIcon(false)}</button>` : ''}
      <button class="hero-ctrl-btn" id="hero-play-pause" aria-label="${isUserPaused ? 'Resume hero playback' : 'Pause hero playback'}" title="${isUserPaused ? 'Resume' : 'Pause'}">
        ${playbackIcon(isUserPaused)}
      </button>
      <span class="hero-slide-indicator" id="hero-indicator">1 / ${heroItems.length}</span>
      ${!isSingle ? `<button class="hero-ctrl-btn" id="hero-next" aria-label="Next Slide">${directionIcon(true)}</button>` : ''}
    `;

    controls.querySelector('#hero-prev')?.addEventListener('click', () => goToSlide(currentSlide - 1));
    controls.querySelector('#hero-next')?.addEventListener('click', () => goToSlide(currentSlide + 1));
    controls.querySelector('#hero-play-pause')?.addEventListener('click', togglePlayPause);

    if (typeof section.replaceChildren === 'function') {
      section.replaceChildren(bgContainer, overlay, motif, marqueeContainer, container, controls);
    } else {
      section.innerHTML = '';
      section.appendChild(bgContainer);
      section.appendChild(overlay);
      section.appendChild(motif);
      section.appendChild(marqueeContainer);
      section.appendChild(container);
      section.appendChild(controls);
    }

    setupObserver();
    goToSlide(0);
  }

  function handleAutoplayReject(err) {
    console.warn('[Hero] Video autoplay was prevented or interrupted:', err?.message || err);
    // If autoplay was blocked, don't freeze the carousel: advance after 5s
    if (heroItems.length > 1 && !isUserPaused) {
      clearImageTimer();
      clearVideoWatchdog();
      imageTimer = setTimeout(() => {
        if (alive && !isUserPaused && !isHovered) goToSlide(currentSlide + 1);
      }, 5000);
      if (imageTimer && typeof imageTimer.unref === 'function') {
        imageTimer.unref();
      }
    }
  }

  function updatePlayPauseButton() {
    const btn = section.querySelector('#hero-play-pause');
    if (!btn) return;
    btn.innerHTML = playbackIcon(isUserPaused);
    btn.setAttribute('aria-label', isUserPaused ? 'Resume hero playback' : 'Pause hero playback');
    btn.title = isUserPaused ? 'Resume' : 'Pause';

    const track = section.querySelector('.hero-marquee-track');
    if (track) {
      track.classList.toggle('is-paused', isUserPaused);
    }
  }

  function togglePlayPause() {
    isUserPaused = !isUserPaused;
    updatePlayPauseButton();

    const activeMedia = section.querySelectorAll('.hero-bg-media')[currentSlide];
    if (activeMedia && activeMedia.tagName === 'VIDEO') {
      if (isUserPaused) {
        clearVideoWatchdog();
        activeMedia.pause();
      } else {
        activeMedia.play().catch(handleAutoplayReject);
      }
    } else {
      if (isUserPaused) {
        clearImageTimer();
      } else {
        scheduleImageSlide();
      }
    }
  }

  function clearImageTimer() {
    if (imageTimer) {
      clearTimeout(imageTimer);
      imageTimer = null;
    }
  }

  function scheduleImageSlide(delay = 5000) {
    clearImageTimer();
    if (!alive || isUserPaused || isHovered || heroItems.length <= 1) return;
    const activeMedia = section.querySelectorAll('.hero-bg-media')[currentSlide];
    if (activeMedia && activeMedia.tagName !== 'VIDEO') {
      imageTimer = setTimeout(() => {
        if (alive && !isUserPaused && !isHovered) goToSlide(currentSlide + 1);
      }, delay);
      if (imageTimer && typeof imageTimer.unref === 'function') {
        imageTimer.unref();
      }
    }
  }

  function goToSlide(index) {
    if (!heroItems || heroItems.length <= 1) return;
    clearImageTimer();
    clearVideoWatchdog();
    const count = heroItems.length;
    currentSlide = (index + count) % count;

    // 1. Horizontal slide animation for media track
    const mediaTrack = section.querySelector('.hero-media-track');
    if (mediaTrack && mediaTrack.style) {
      mediaTrack.style.transform = `translateX(-${currentSlide * 100}%)`;
    }

    // 2. Horizontal slide animation for editorial text track
    const slidesTrack = section.querySelector('.hero-slides-track');
    if (slidesTrack && slidesTrack.style) {
      slidesTrack.style.transform = `translateX(-${currentSlide * 100}%)`;
    }

    section.querySelectorAll('.hero-bg-media').forEach((media, i) => {
      const isActive = i === currentSlide;
      media.classList.toggle('is-active', isActive);
      if (media.tagName === 'VIDEO') {
        if (isActive) {
          if (!media.src && media.dataset.videoSrc) {
            media.src = media.dataset.videoSrc;
            try { media.load(); } catch {}
          }
          try {
            media.currentTime = 0;
          } catch {}
          if (!isUserPaused && isIntersecting && !isTabHidden) {
            const playPromise = media.play();
            if (playPromise !== undefined) {
              playPromise.catch(handleAutoplayReject);
            }
          }

          // Safety watchdog in case ended event is missed
          const setWatchdog = () => {
            clearVideoWatchdog();
            const durationSec = Number(media.duration);
            const watchdogMs = (!isNaN(durationSec) && durationSec > 0)
              ? (durationSec + 2) * 1000
              : 15000;
            videoWatchdogTimer = setTimeout(() => {
              if (alive && !isUserPaused && heroItems.length > 1 && currentSlide === i) {
                goToSlide(currentSlide + 1);
              }
            }, watchdogMs);
            if (videoWatchdogTimer && typeof videoWatchdogTimer.unref === 'function') {
              videoWatchdogTimer.unref();
            }
          };
          setWatchdog();
          media.onloadedmetadata = setWatchdog;
        } else {
          if (!media.paused) {
            try { media.pause(); } catch {}
          }
        }
      }
    });

    section.querySelectorAll('.hero-slide').forEach((slide, i) => {
      slide.classList.toggle('is-active', i === currentSlide);
      slide.setAttribute('aria-hidden', String(i !== currentSlide));
      slide.inert = i !== currentSlide;
    });

    const indicator = section.querySelector('#hero-indicator');
    if (indicator) {
      indicator.textContent = `${currentSlide + 1} / ${count}`;
    }

    scheduleImageSlide();
  }

  function setupObserver() {
    if (typeof IntersectionObserver !== 'undefined' && !intersectionObserver) {
      intersectionObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          isIntersecting = entry.isIntersecting;
          const activeMedia = section.querySelectorAll('.hero-bg-media')[currentSlide];
          if (activeMedia && activeMedia.tagName === 'VIDEO') {
            if (!isIntersecting) {
              if (!activeMedia.paused) activeMedia.pause();
            } else if (!isUserPaused && !isTabHidden) {
              activeMedia.play().catch(handleAutoplayReject);
            }
          }
        }
      }, { threshold: 0.2 });
      intersectionObserver.observe(section);
    }
  }

  function onVisibilityChange() {
    isTabHidden = typeof document !== 'undefined' && document.hidden;
    const activeMedia = section.querySelectorAll('.hero-bg-media')[currentSlide];
    if (activeMedia && activeMedia.tagName === 'VIDEO') {
      if (isTabHidden) {
        if (!activeMedia.paused) activeMedia.pause();
      } else if (!isUserPaused && isIntersecting) {
        activeMedia.play().catch(handleAutoplayReject);
      }
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  // Load hero slides from API (dedicated playlist with legacy fallback)
  async function loadHero() {
    alive = true;
    const request = ++generation;
    try {
      let items = [];
      let extraProds = [];
      try {
        const slidesRes = await fetchHeroSlides();
        const slides = Array.isArray(slidesRes) ? slidesRes : (slidesRes?.slides || []);
        if (slides.length > 0) {
          items = slides.map(s => {
            const hasTitle = s.title && s.title.trim().length > 0;
            const hasBenefit = s.benefit && s.benefit.trim().length > 0;
            return {
              id: s.target_product_id || null,
              collection_id: s.target_collection_id || null,
              slug: s.target_product_slug || s.product?.slug || null,
              collection_slug: s.target_collection_slug || s.collection?.slug || null,
              title: hasTitle ? s.title.trim() : (s.product?.title || s.collection?.name || 'Selected by AlphaZee'),
              benefit: hasBenefit ? s.benefit.trim() : (s.product?.hero_benefit || s.collection?.description || 'Clothing and accessories for your next look.'),
              video_url: s.video_url,
              poster_url: s.poster_url,
              image_url: s.image_url,
              min_price: s.product?.min_price ?? s.product?.min_price_minor,
              focal_x: s.focal_x != null ? s.focal_x : 50,
              focal_y: s.focal_y != null ? s.focal_y : 50,
              zoom_scale: s.zoom_scale != null ? s.zoom_scale : 1.0,
            };
          });
        }
      } catch {
        // Fallback to legacy hero products route
      }

      if (!items.length) {
        const legacyItems = await fetchHeroProducts();
        items = Array.isArray(legacyItems) ? legacyItems : [];
      }

      try {
        const prodsRes = await fetchProducts({ pageSize: 12 });
        extraProds = prodsRes?.products || [];
      } catch {
        // Ignore in unit test or offline mode
      }

      if (!alive || request !== generation) return;
      clearImageTimer();
      section.querySelectorAll('video').forEach(video => video.pause?.());
      currentSlide = 0;
      heroItems = items;
      catalogProducts = extraProds;
      renderCarousel();
    } catch {
      if (!alive || request !== generation) return;
      clearImageTimer();
      section.querySelectorAll('video').forEach(video => video.pause?.());
      renderFallback('Featured products could not load. Try again.');
    }
  }

  loadHero();

  section.destroy = () => {
    alive = false;
    generation++;
    clearImageTimer();
    clearVideoWatchdog();
    if (autoDismissTimer) {
      clearTimeout(autoDismissTimer);
      autoDismissTimer = null;
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    section.querySelectorAll('video').forEach(video => {
      try { video.pause(); } catch {}
    });
  };

  section.reload = loadHero;
  return section;
}

