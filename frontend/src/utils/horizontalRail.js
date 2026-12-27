/**
 * Reusable horizontal scroll-snap rail controller for homepage featured carousels.
 * Supports smooth chevron navigation on desktop, mouse drag-to-scroll (preserving
 * normal card clicks), overflow edge fade classes, and auto-hiding controls.
 */
export function createHorizontalRail(trackEl, { prevBtn = null, nextBtn = null, controlsEl = null, wrapperEl = null } = {}) {
  if (!trackEl) {
    return { refresh() {}, destroy() {} };
  }

  let resizeObserver = null;
  let dragging = false;
  let dragMoved = false;
  let startX = 0;
  let startScrollLeft = 0;
  let suppressClickUntil = 0;

  const prefersReducedMotion = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function sync() {
    const scrollLeft = Math.round(trackEl.scrollLeft || 0);
    const clientWidth = Math.round(trackEl.clientWidth || 0);
    const scrollWidth = Math.round(trackEl.scrollWidth || 0);
    const hasOverflow = scrollWidth > clientWidth + 4;
    const canPrev = hasOverflow && scrollLeft > 2;
    const canNext = hasOverflow && scrollLeft + clientWidth < scrollWidth - 2;

    if (controlsEl) {
      controlsEl.hidden = !hasOverflow;
    }
    if (prevBtn) {
      prevBtn.disabled = !canPrev;
    }
    if (nextBtn) {
      nextBtn.disabled = !canNext;
    }
    if (wrapperEl?.classList) {
      const setClass = (name, on) => {
        if (typeof wrapperEl.classList.toggle === 'function') {
          wrapperEl.classList.toggle(name, on);
        } else if (on) {
          wrapperEl.classList.add?.(name);
        } else {
          wrapperEl.classList.remove?.(name);
        }
      };
      setClass('has-overflow', hasOverflow);
      setClass('has-overflow-left', canPrev);
      setClass('has-overflow-right', canNext);
    }
  }

  function scrollByDirection(dir) {
    const step = Math.max(240, Math.round((trackEl.clientWidth || 320) * 0.8));
    const targetLeft = Math.max(0, (trackEl.scrollLeft || 0) + dir * step);
    if (typeof trackEl.scrollTo === 'function') {
      trackEl.scrollTo({
        left: targetLeft,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    } else {
      trackEl.scrollLeft = targetLeft;
    }
  }

  const onPrevClick = () => scrollByDirection(-1);
  const onNextClick = () => scrollByDirection(1);
  const onScroll = () => sync();

  const onPointerDown = (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    dragging = true;
    dragMoved = false;
    startX = e.clientX;
    startScrollLeft = trackEl.scrollLeft || 0;
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (!dragMoved && Math.abs(dx) > 6) {
      dragMoved = true;
      trackEl.classList.add('is-dragging');
    }
    if (dragMoved) {
      trackEl.scrollLeft = startScrollLeft - dx;
    }
  };

  const onPointerEnd = () => {
    if (!dragging) return;
    if (dragMoved) {
      suppressClickUntil = Date.now() + 120;
    }
    dragging = false;
    dragMoved = false;
    trackEl.classList.remove('is-dragging');
  };

  const onClickCapture = (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  prevBtn?.addEventListener('click', onPrevClick);
  nextBtn?.addEventListener('click', onNextClick);
  trackEl.addEventListener('scroll', onScroll, { passive: true });
  trackEl.addEventListener('pointerdown', onPointerDown);
  trackEl.addEventListener('click', onClickCapture, true);
  if (typeof window !== 'undefined') {
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
  }
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(sync);
    resizeObserver.observe(trackEl);
  }

  sync();

  return {
    refresh: sync,
    destroy() {
      prevBtn?.removeEventListener('click', onPrevClick);
      nextBtn?.removeEventListener('click', onNextClick);
      trackEl.removeEventListener('scroll', onScroll);
      trackEl.removeEventListener('pointerdown', onPointerDown);
      trackEl.removeEventListener('click', onClickCapture, true);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
    },
  };
}
