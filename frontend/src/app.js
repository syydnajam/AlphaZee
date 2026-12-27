import { capabilities } from './utils/capabilities.js';
import { cart } from './utils/cart.js';
import { captureLandingUtmParams } from './utils/utm.js';
import { trackFunnelEvent } from './utils/funnelTracker.js';
import { createHeader } from './components/Header.js';
import { createHero } from './components/Hero.js';
import { createCollectionsSection } from './components/Collections.js';
import { createCollectionsPage } from './components/CollectionsPage.js';
import { createCollectionProductsPage } from './components/CollectionProductsPage.js';
import { createCatalogPage } from './components/CatalogPage.js';
import { createFeaturedProducts } from './components/FeaturedProducts.js';
import { createProductPage } from './components/ProductPage.js';
import { createReassuranceAndFooter } from './components/ReassuranceFooter.js';
import { createCartDrawer } from './components/CartDrawer.js';
import { createProductModal } from './components/ProductModal.js';
import { createMobileNavDrawer } from './components/MobileNavDrawer.js';
import { createCheckoutView } from './components/CheckoutView.js';
import { createCustomerAuthPage } from './components/CustomerAuthPage.js';
import { createCustomerAccountPage } from './components/CustomerAccountPage.js';
import { getCustomerAuthState, refreshCustomerSession } from './utils/customerAuth.js';

export function initApp() {
  capabilities.refresh();
  refreshCustomerSession({ silent: true });
  captureLandingUtmParams();
  trackFunnelEvent('store_visit');
  const app = document.getElementById('app');
  if (!app) return;
  app.classList?.add('storefront');

  app.innerHTML = '';

  // 1. Create Overlays & Modals
  const checkoutView = createCheckoutView(() => {}, { onNavigate: (url) => navigate(url) });
  const cartDrawer = createCartDrawer(
    () => {
      checkoutView.open();
    },
    () => {
      if (typeof window !== 'undefined' && window.location?.pathname !== '/') {
        navigate('/');
        setTimeout(() => {
          document.getElementById('featured')?.scrollIntoView({ behavior: 'smooth' });
        }, 50);
      } else {
        document.getElementById('featured')?.scrollIntoView({ behavior: 'smooth' });
      }
    }
  );
  const mobileNav = createMobileNavDrawer();
  const productModal = createProductModal(() => {});

  // 2. Client-side Router State & Functions
  function parseRoute() {
    if (typeof window === 'undefined' || !window.location || typeof window.location.pathname !== 'string') {
      return { type: 'home' };
    }
    const path = window.location.pathname.replace(/\/+$/, '') || '/';
    const search = window.location.search || '';
    const params = new URLSearchParams(search);

    // Single product: /products/:slug
    if (path.startsWith('/products/')) {
      const rawSlug = path.slice('/products/'.length);
      const slug = decodeURIComponent(rawSlug);
      if (slug) {
        const variantId = params.get('variant');
        return { type: 'product', slug, variantId };
      }
      return { type: 'all_products' };
    }

    // All products catalog: /products
    if (path === '/products') {
      const collectionId = params.get('collection') || null;
      return { type: 'all_products', collectionId };
    }

    // Collection products: /collections/:slugOrId
    if (path.startsWith('/collections/')) {
      const rawSlug = path.slice('/collections/'.length);
      const slugOrId = decodeURIComponent(rawSlug);
      if (slugOrId) {
        return { type: 'collection_products', slugOrId };
      }
      return { type: 'collections' };
    }

    // All collections: /collections
    if (path === '/collections') {
      return { type: 'collections' };
    }

    // Customer Auth & Account Portal
    if (path === '/login') return { type: 'login' };
    if (path === '/signup') return { type: 'signup' };
    if (path === '/account') return { type: 'account', orderNumber: null };
    if (path.startsWith('/account/orders/')) {
      const ord = decodeURIComponent(path.slice('/account/orders/'.length));
      return { type: 'account', orderNumber: ord || null };
    }

    // Legacy tracking deep link redirects to Account / Login
    if (path === '/track') {
      return { type: 'track', orderNumber: params.get('order') || '' };
    }

    return { type: 'home' };
  }

  function navigate(url, { replace = false } = {}) {
    if (typeof window === 'undefined') return;
    if (replace) {
      if (typeof window.history?.replaceState === 'function') {
        window.history.replaceState(null, '', url);
      }
    } else {
      if (typeof window.history?.pushState === 'function') {
        window.history.pushState(null, '', url);
      }
    }
    // Only in mock Node test environments lacking native pushState synchronization, update mock location
    if (!window.history?.pushState && typeof window.location === 'object' && window.location !== null) {
      try {
        const u = new URL(url, 'http://localhost');
        window.location.pathname = u.pathname;
        window.location.search = u.search;
      } catch (_) {}
    }
    renderRoute();
  }

  function goAccount(orderNumber = null) {
    mobileNav.close();
    const target = orderNumber ? `/account/orders/${encodeURIComponent(orderNumber)}` : '/account';
    if (getCustomerAuthState().authenticated) {
      navigate(target);
    } else {
      navigate(`/login?next=${encodeURIComponent(target)}`);
    }
  }

  // 3. Create Section Components
  const header = createHeader({
    onCart: () => cartDrawer.open(),
    onMenu: () => mobileNav.open(),
    onTrack: () => goAccount(),
    onAccount: () => goAccount(),
    onCatalog: () => {
      if (window.location?.pathname !== '/') navigate('/');
      requestAnimationFrame(() => document.getElementById('featured')?.scrollIntoView({ behavior: 'smooth' }));
    },
  });

  const customerAuthPage = createCustomerAuthPage({
    onNavigate: (url) => navigate(url),
  });

  const customerAccountPage = createCustomerAccountPage({
    onNavigate: (url) => navigate(url),
  });

  const productPage = createProductPage({
    onAddedToCart: () => {},
    onNavigate: (url) => navigate(url),
  });

  const collectionsPage = createCollectionsPage({
    onSelectCollection: (slugOrId) => navigate(`/collections/${encodeURIComponent(slugOrId)}`),
    onNavigate: (url) => navigate(url),
  });

  const collectionProductsPage = createCollectionProductsPage({
    onOpenProductModal: (prodOrSlug) => productModal.open(prodOrSlug),
    onNavigate: (url) => navigate(url),
  });

  const catalogPage = createCatalogPage({
    onOpenProductModal: (prodOrSlug) => productModal.open(prodOrSlug),
    onNavigate: (url) => navigate(url),
  });

  // Homepage featured products: horizontal rail of featured pieces, with "Explore all pieces" button
  const featuredProducts = createFeaturedProducts((productOrSlug) => {
    productModal.open(productOrSlug);
  }, {
    preview: true,
    pageSize: 24,
    onNavigate: (url) => navigate(url),
  });

  const hero = createHero((slugOrId) => {
    productModal.open(slugOrId);
  });

  // Homepage featured collections: horizontal rail of featured collections, with "Explore all collections" button
  const collections = createCollectionsSection((slugOrId) => {
    navigate(`/collections/${encodeURIComponent(slugOrId)}`);
  }, {
    limit: null,
    onNavigate: (url) => navigate(url),
  });

  const footer = createReassuranceAndFooter();

  // 5. Assemble Application DOM
  app.appendChild(header);

  const main = document.createElement('main');
  main.id = 'main-content';
  app.appendChild(main);
  app.appendChild(footer);

  // Append overlay dialogs
  app.appendChild(cartDrawer.backdrop);
  app.appendChild(cartDrawer.drawer);
  app.appendChild(mobileNav.backdrop);
  app.appendChild(mobileNav.drawer);
  app.appendChild(productModal.element);
  app.appendChild(checkoutView.element);

  // Route Rendering
  function renderRoute() {
    const route = parseRoute();
    main.innerHTML = '';
    header.setActiveNav?.(null);

    const scrollToTop = () => {
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(0, 0);
      }
    };

    if (route.type === 'product') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(productPage.element);
      productPage.load(route.slug, route.variantId);
      scrollToTop();
    } else if (route.type === 'collections') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(collectionsPage.element);
      collectionsPage.load();
      scrollToTop();
    } else if (route.type === 'collection_products') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(collectionProductsPage.element);
      collectionProductsPage.load(route.slugOrId);
      scrollToTop();
    } else if (route.type === 'all_products') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(catalogPage.element);
      catalogPage.load({ collectionId: route.collectionId });
      scrollToTop();
    } else if (route.type === 'login' || route.type === 'signup') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(customerAuthPage.element);
      customerAuthPage.load(route.type);
      document.title = route.type === 'signup' ? 'Create Account — AlphaZee' : 'Sign In — AlphaZee';
      scrollToTop();
    } else if (route.type === 'account') {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(customerAccountPage.element);
      customerAccountPage.load(route.orderNumber);
      document.title = 'My Account — AlphaZee';
      header.setActiveNav?.('/account');
      scrollToTop();
    } else if (route.type === 'track') {
      const target = route.orderNumber ? `/account/orders/${encodeURIComponent(route.orderNumber)}` : '/account';
      if (getCustomerAuthState().authenticated) {
        navigate(target, { replace: true });
      } else {
        navigate(`/login?next=${encodeURIComponent(target)}`, { replace: true });
      }
      return;
    } else {
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      main.appendChild(hero);
      main.appendChild(collections);
      main.appendChild(featuredProducts.element);
      document.title = 'AlphaZee — Modern Apparel & Curated Essentials';

      // Cleanly reset route metadata
      const descMeta = document.querySelector('meta[name="description"]');
      if (descMeta) {
        descMeta.setAttribute('content', 'Minimalist streetwear crafted in Pakistan. Premium cotton, structured fits, and zero compromises.');
      }
      let canonical = document.querySelector('link[rel="canonical"]');
      if (!canonical && typeof document !== 'undefined' && document.head) {
        canonical = document.createElement('link');
        canonical.setAttribute('rel', 'canonical');
        document.head.appendChild(canonical);
      }
      if (canonical && typeof window !== 'undefined') {
        canonical.setAttribute('href', `${window.location.origin}/`);
      }
      scrollToTop();
    }
  }

  // Initial Route Render
  renderRoute();

  // Popstate Listener (Back / Forward navigation)
  const handlePopState = () => {
    renderRoute();
  };
  window.addEventListener?.('popstate', handlePopState);

  // Delegated internal link navigation (handles brand logo, Shop link, /products links, /collections links)
  const handleDelegatedLinks = (event) => {
    if (event.defaultPrevented || (event.button !== undefined && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const anchor = event.target.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (!href) return;

    if (
      href === '/products' ||
      href === '/collections' ||
      href === '/login' ||
      href === '/signup' ||
      href.startsWith('/collections/') ||
      href.startsWith('/products/')
    ) {
      if (anchor.classList.contains('product-card-btn')) {
        return;
      }
      event.preventDefault();
      mobileNav.close();
      navigate(href);
    } else if (href === '/account' || href.startsWith('/account/')) {
      event.preventDefault();
      mobileNav.close();
      if (getCustomerAuthState().authenticated) {
        navigate(href);
      } else {
        navigate(`/login?next=${encodeURIComponent(href)}`);
      }
    } else if (href === '#track') {
      event.preventDefault();
      goAccount();
    } else if (href === '/' || anchor.getAttribute('data-nav') === '/') {
      event.preventDefault();
      mobileNav.close();
      navigate('/');
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
      }
    } else if (href === '#featured' || href === '#collections' || href === '#reassurance' || href === '#faq') {
      const isSubpage = typeof window !== 'undefined' && window.location?.pathname !== '/';
      if (isSubpage) {
        event.preventDefault();
        mobileNav.close();
        navigate('/');
        const targetId = href;
        setTimeout(() => {
          document.querySelector(targetId)?.scrollIntoView({ behavior: 'smooth' });
        }, 50);
      }
    }
  };
  app.addEventListener('click', handleDelegatedLinks);

  // Header, footer and mobile links for tracking (legacy fallback)
  app.querySelectorAll('a[href="#track"]').forEach(link => {
    link.addEventListener('click', event => {
      event.preventDefault();
      goAccount();
    });
  });

  // Other owner tabs announce accepted catalog changes. Focus/page restoration
  // also refetches so browser history and changes from another device recover.
  let refreshTimer;
  const refresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (document.visibilityState === 'hidden') return;
      hero.reload(); collections.reload(); featuredProducts.reload();
      const route = parseRoute();
      if (route.type === 'product') {
        productPage.load(route.slug, route.variantId);
      } else if (route.type === 'collections') {
        collectionsPage.load();
      } else if (route.type === 'collection_products') {
        collectionProductsPage.load(route.slugOrId);
      } else if (route.type === 'all_products') {
        catalogPage.load({ collectionId: route.collectionId });
      }
      productModal.refresh(); cart.reconcileWithApi();
    }, 100);
  };
  const storage = event => { if (event.key === 'alphazee_catalog_changed') refresh(); };
  const visible = () => { if (document.visibilityState !== 'hidden') refresh(); };
  window.addEventListener?.('storage', storage);
  window.addEventListener?.('focus', refresh);
  window.addEventListener?.('pageshow', refresh);
  window.addEventListener?.('alphazee:catalog-change', refresh);
  document.addEventListener?.('visibilitychange', visible);

  return {
    destroy() {
      clearTimeout(refreshTimer);
      header.destroy();
      hero.destroy();
      productModal.close();
      productPage.destroy();
      collectionsPage.destroy();
      collectionProductsPage.destroy();
      catalogPage.destroy();
      window.removeEventListener?.('popstate', handlePopState);
      app.removeEventListener?.('click', handleDelegatedLinks);
      window.removeEventListener?.('storage', storage);
      window.removeEventListener?.('focus', refresh);
      window.removeEventListener?.('pageshow', refresh);
      window.removeEventListener?.('alphazee:catalog-change', refresh);
      document.removeEventListener?.('visibilitychange', visible);
    }
  };
}
