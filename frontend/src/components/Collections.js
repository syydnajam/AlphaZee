import { fetchCollections, fetchPublicStoreSettings } from '../utils/api.js';
import { escapeHtml } from '../utils/dom.js';
import { mountCardHoverMedia } from '../utils/productMedia.js';
import { observeAndAnimateCards } from '../utils/catalogMotion.js';
import { createHorizontalRail } from '../utils/horizontalRail.js';

export function createCollectionsSection(onSelectCollection, { limit = null, onNavigate } = {}) {
  const section = document.createElement('section');
  section.className = 'section';
  section.id = 'collections';

  const container = document.createElement('div');
  container.className = 'container';

  container.innerHTML = `
    <div class="section-header section-header-with-controls">
      <div>
        <h2 class="section-title">Shop by collection</h2>
        <p class="section-subtitle">A place for every part of your wardrobe.</p>
      </div>
      <div class="horizontal-rail-controls" id="collections-rail-controls" hidden>
        <button type="button" class="rail-nav-btn" id="collections-rail-prev" aria-label="Scroll collections left" title="Previous">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <button type="button" class="rail-nav-btn" id="collections-rail-next" aria-label="Scroll collections right" title="Next">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
      </div>
    </div>

    <div class="horizontal-rail-wrap" id="collections-rail-wrap">
      <div class="collections-grid horizontal-rail-track collections-rail-track" id="collections-grid-container">
        <!-- Rendered dynamically -->
      </div>
    </div>

    <div id="collections-more-container" style="display: flex; justify-content: center; margin-top: 32px;">
      <!-- Explore all collections button -->
    </div>
  `;

  section.appendChild(container);

  // Load dynamic headings from store settings
  fetchPublicStoreSettings().then(settings => {
    if (!settings) return;
    const titleEl = container.querySelector('.section-title');
    const subEl = container.querySelector('.section-subtitle');
    if (titleEl && settings.homepage_collections_title) {
      titleEl.textContent = settings.homepage_collections_title;
    }
    if (subEl && settings.homepage_collections_subtitle) {
      subEl.textContent = settings.homepage_collections_subtitle;
    }
  }).catch(() => {});

  const grid = container.querySelector('#collections-grid-container');
  const moreContainer = container.querySelector('#collections-more-container');
  const rail = createHorizontalRail(grid, {
    prevBtn: container.querySelector('#collections-rail-prev'),
    nextBtn: container.querySelector('#collections-rail-next'),
    controlsEl: container.querySelector('#collections-rail-controls'),
    wrapperEl: container.querySelector('#collections-rail-wrap'),
  });

  async function loadCollections() {
    try {
      const featRes = await fetchCollections({ featuredOnly: true });
      const featList = Array.isArray(featRes) ? featRes : (Array.isArray(featRes?.collections) ? featRes.collections : []);
      let list = featList;
      if (!list || list.length === 0) {
        const allRes = await fetchCollections();
        list = Array.isArray(allRes) ? allRes : (Array.isArray(allRes?.collections) ? allRes.collections : []);
      }
      if (!list || list.length === 0) {
        grid.innerHTML = `
          <div class="catalog-status-box" style="grid-column: 1 / -1;">
            <div class="catalog-status-title">No Collections Configured</div>
            <div class="catalog-status-desc">Active catalog collections will appear here.</div>
          </div>
        `;
        if (moreContainer) moreContainer.innerHTML = '';
        rail.refresh();
        return;
      }

      const displayList = limit ? list.slice(0, limit) : list;

      grid.innerHTML = displayList.map(col => {
        const safeName = escapeHtml(col.name);
        const safeDesc = col.description ? escapeHtml(col.description) : 'Explore pieces';
        const safeId = escapeHtml(col.id);
        const targetSlug = col.slug || col.id;
        const targetHref = `/collections/${encodeURIComponent(targetSlug)}`;

        return `
          <a href="${targetHref}" class="collection-card" data-collection="${safeId}" data-slug="${escapeHtml(targetSlug)}">
            <div class="collection-card-media"></div>
            <div class="collection-card-overlay"></div>
            <div class="collection-card-content">
              <span class="collection-caption">The collection</span>
              <h3 class="collection-card-title">${safeName}</h3>
              <p class="collection-description">${safeDesc}</p>
              <span class="collection-card-cta">
                Explore collection
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                  <polyline points="12 5 19 12 12 19"></polyline>
                </svg>
              </span>
            </div>
          </a>
        `;
      }).join('');

      displayList.forEach(col => {
        const mediaHost = grid.querySelector(`[data-collection="${col.id}"] .collection-card-media`);
        mountCardHoverMedia(mediaHost, col, {
          baseClass: 'collection-img',
          width: 600,
          height: 800,
          sizes: '(max-width: 639px) 75vw, (max-width: 1023px) 45vw, 33vw',
          fallbackAlt: 'Collection',
        });
      });

      observeAndAnimateCards(section, '.collection-card');
      rail.refresh();

      if (moreContainer) {
        moreContainer.innerHTML = `
          <a href="/collections" class="btn btn-secondary btn-more-collections" id="btn-more-collections" style="min-width: 220px;">
            Explore all collections →
          </a>
        `;
        moreContainer.querySelector('#btn-more-collections')?.addEventListener('click', (e) => {
          if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
          e.preventDefault();
          if (onNavigate) {
            onNavigate('/collections');
          }
        });
      }

      grid.querySelectorAll('.collection-card').forEach(card => {
        card.addEventListener('click', (e) => {
          if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
          e.preventDefault();
          const targetSlug = card.dataset.slug || card.dataset.collection;
          if (onSelectCollection) {
            onSelectCollection(targetSlug);
          } else if (onNavigate) {
            onNavigate(`/collections/${encodeURIComponent(targetSlug)}`);
          }
        });
      });
    } catch {
      grid.innerHTML = `
        <div class="catalog-status-box is-error" style="grid-column: 1 / -1;">
          <div class="catalog-status-title">Collections Unavailable</div>
          <div class="catalog-status-desc">We could not load the collections. Please try again.</div>
          <button class="btn btn-secondary btn-retry" style="margin-top: 8px;">Try again</button>
        </div>
      `;
      if (moreContainer) moreContainer.innerHTML = '';
      grid.querySelector('.btn-retry')?.addEventListener('click', () => {
        loadCollections();
      });
    }
  }

  loadCollections();

  section.reload = loadCollections;
  section.destroy = () => rail.destroy();
  return section;
}
