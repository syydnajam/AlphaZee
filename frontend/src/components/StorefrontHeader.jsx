import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cart } from '../utils/cart.js';
import { capabilities } from '../utils/capabilities.js';
import { fetchPublicStoreSettings } from '../utils/api.js';
import { LOGO_ASSETS } from './BrandLogo.js';
import { createHeaderScroll } from '../utils/headerScroll.js';
import { FLY_LAND_EVENT, FLY_START_EVENT } from '../utils/flyToCart.js';
import { getStorefrontTheme, subscribeStorefrontTheme, toggleStorefrontTheme } from '../utils/theme.js';
import { getCustomerAuthState, subscribeCustomerAuth } from '../utils/customerAuth.js';

const links = [['#featured', 'Shop'], ['#collections', 'Collections'], ['/account', 'My Orders'], ['#reassurance', 'About & Delivery'], ['#faq', 'FAQ']];
function Icon({ type }) {
  if (type === 'sun') {
    return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>
    </svg>;
  }
  if (type === 'moon') {
    return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
    </svg>;
  }
  if (type === 'account') {
    return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
    </svg>;
  }
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {type === 'catalog' ? <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></> : type === 'cart' ? <><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18M8 10a4 4 0 0 0 8 0"/></> : <path d="M3 6h18M3 12h18M3 18h18"/>}
  </svg>;
}

const IDLE_TIMEOUT_MS = 2000;

export function StorefrontHeader({ host, onCart, onMenu, onCatalog, onTrack, onAccount }) {
  const [mode, setMode] = useState('top');
  const [count, setCount] = useState(() => cart.getState().count);
  const [caps, setCaps] = useState(() => capabilities.getState());
  const [settings, setSettings] = useState(null);
  const [active, setActive] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [catching, setCatching] = useState(false);
  const [theme, setTheme] = useState(() => getStorefrontTheme());
  const [auth, setAuth] = useState(() => getCustomerAuthState());
  const panel = useRef(null), announcement = useRef(null);
  const controller = useRef(createHeaderScroll());
  const idleTimer = useRef(null);
  const flyCollapseTimer = useRef(null);
  const flyCatchTimer = useRef(null);
  const flyActiveCount = useRef(0);
  const flyWokenFromCompact = useRef(false);
  const modeRef = useRef(mode);
  const compact = mode === 'compact';
  const banner = settings?.announcement_banner_enabled !== false && settings?.announcement_banner_text;
  const bannerText = caps.testMode ? `AlphaZee SAMPLE / TEST: ${banner || 'no real orders'}` : banner;

  useEffect(() => cart.subscribe(state => setCount(state.count)), []);
  useEffect(() => capabilities.subscribe(setCaps), []);
  useEffect(() => subscribeStorefrontTheme(setTheme), []);
  useEffect(() => subscribeCustomerAuth(setAuth), []);
  useEffect(() => {
    let alive = true;
    fetchPublicStoreSettings().then(value => { if (alive) setSettings(value); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!settings) return;
    const root = document.documentElement;
    if (settings.font_family) root.style.setProperty('--font-family', settings.font_family);
    const radius = { none: '0px', sm: '4px', md: '8px', lg: '16px', full: '999px' }[settings.border_radius];
    if (radius) { root.style.setProperty('--radius-btn', radius); root.style.setProperty('--radius-control', radius); }
    root.dataset.storeSpacing = settings.spacing_density || 'comfortable';
  }, [settings]);

  useLayoutEffect(() => {
    const measure = () => {
      const height = panel.current?.offsetHeight || 56;
      host.style.height = `${height}px`;
      host.style.marginBottom = `-${height}px`;
      host.style.setProperty('--panel-height', `${height}px`);
      const annHeight = (announcement.current && bannerText) ? (announcement.current.offsetHeight || 32) : 0;
      host.style.setProperty('--nav-announcement-height', `${annHeight}px`);
      document.documentElement.style.setProperty('--nav-announcement-height', `${annHeight}px`);
      document.documentElement.style.setProperty('--storefront-header-height', `${height}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (panel.current) observer?.observe(panel.current);
    if (announcement.current) observer?.observe(announcement.current);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      document.documentElement.style.removeProperty('--storefront-header-height');
      document.documentElement.style.removeProperty('--nav-announcement-height');
    };
  }, [host, settings, caps.testMode, bannerText]);

  useLayoutEffect(() => {
    modeRef.current = mode;
    host.dataset.navState = mode;
    if (typeof document !== 'undefined' && document.body) {
      document.body.dataset.navCompact = (mode === 'compact') ? 'true' : 'false';
    }
  }, [host, mode]);

  useEffect(() => {
    let frame = 0;
    let touchStartScrollY = 0;
    let touchMoved = false;

    const locked = () =>
      document.body.classList.contains('has-overlay') ||
      document.getElementById('mobile-nav-drawer')?.classList.contains('is-open') === true ||
      (host.contains(document.activeElement) && document.activeElement.matches(':focus-visible'));

    const syncPageScrolled = () => {
      host.dataset.pageScrolled = window.scrollY > 24 ? 'true' : 'false';
    };

    const clearIdleTimer = () => {
      if (idleTimer.current) {
        clearTimeout(idleTimer.current);
        idleTimer.current = null;
      }
    };

    const clearFlyCollapseTimer = () => {
      if (flyCollapseTimer.current) {
        clearTimeout(flyCollapseTimer.current);
        flyCollapseTimer.current = null;
      }
    };

    const scheduleIdleTimer = () => {
      clearIdleTimer();
      idleTimer.current = setTimeout(() => {
        idleTimer.current = null;
        if (!locked() && flyActiveCount.current === 0) {
          setMode('compact');
        }
      }, IDLE_TIMEOUT_MS);
    };

    const wakeAndSchedule = () => {
      syncPageScrolled();
      flyWokenFromCompact.current = false;
      clearFlyCollapseTimer();
      const nextMode = controller.current.reset(window.scrollY);
      setMode(nextMode);
      scheduleIdleTimer();
    };

    const reset = () => {
      wakeAndSchedule();
    };

    const onFlyStart = () => {
      flyActiveCount.current += 1;
      clearIdleTimer();
      clearFlyCollapseTimer();
      if (modeRef.current === 'compact') {
        flyWokenFromCompact.current = true;
        syncPageScrolled();
        const nextMode = controller.current.reset(window.scrollY);
        setMode(nextMode);
      }
    };

    const onFlyLand = () => {
      flyActiveCount.current = Math.max(0, flyActiveCount.current - 1);
      if (flyCatchTimer.current) clearTimeout(flyCatchTimer.current);
      setCatching(false);
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => setCatching(true));
      } else {
        setCatching(true);
      }
      flyCatchTimer.current = setTimeout(() => {
        flyCatchTimer.current = null;
        setCatching(false);
      }, 500);

      if (flyActiveCount.current === 0) {
        if (flyWokenFromCompact.current) {
          clearFlyCollapseTimer();
          flyCollapseTimer.current = setTimeout(() => {
            flyCollapseTimer.current = null;
            const shouldCollapse = flyWokenFromCompact.current;
            flyWokenFromCompact.current = false;
            if (shouldCollapse && !locked() && flyActiveCount.current === 0) {
              setMode('compact');
            }
          }, 850);
        } else {
          scheduleIdleTimer();
        }
      }
    };

    const scroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncPageScrolled();
        if (flyActiveCount.current > 0 || flyWokenFromCompact.current) {
          if (window.scrollY <= 12) setMode('top');
          return;
        }
        const nextMode = controller.current.update(window.scrollY, document.documentElement.scrollHeight - window.innerHeight, locked());
        setMode(nextMode);
        if (nextMode === 'compact') {
          clearIdleTimer();
        } else {
          scheduleIdleTimer();
        }
      });
    };

    const onTouchStart = () => {
      touchStartScrollY = window.scrollY;
      touchMoved = false;
      if (modeRef.current !== 'compact') {
        scheduleIdleTimer();
      }
    };

    const onTouchMove = () => {
      touchMoved = true;
      if (modeRef.current !== 'compact') {
        scheduleIdleTimer();
      }
    };

    const onTouchEnd = () => {
      if (!touchMoved && Math.abs(window.scrollY - touchStartScrollY) < 6 && flyActiveCount.current === 0 && !flyWokenFromCompact.current) {
        wakeAndSchedule();
      }
    };

    const onPointerInteraction = event => {
      if (event.type === 'pointermove' || event.type === 'pointerdown') {
        if (event.pointerType && event.pointerType !== 'mouse') return;
      }
      if (event.type === 'pointermove' && (flyActiveCount.current > 0 || flyWokenFromCompact.current)) return;
      wakeAndSchedule();
    };

    const onWheel = event => {
      if (event.deltaY < 0) {
        wakeAndSchedule();
      } else if (modeRef.current !== 'compact') {
        scheduleIdleTimer();
      }
    };

    const onKeyDown = () => {
      wakeAndSchedule();
    };

    const route = event => { setActive(event.detail); reset(); };
    const overlays = new MutationObserver(() => {
      setMenuOpen(document.getElementById('mobile-nav-drawer')?.classList.contains('is-open') === true);
      reset();
    });

    overlays.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    host.addEventListener('focusin', reset);
    host.addEventListener('pointerenter', reset);
    host.addEventListener('alphazee:header-route', route);
    window.addEventListener(FLY_START_EVENT, onFlyStart);
    window.addEventListener(FLY_LAND_EVENT, onFlyLand);
    window.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('pointerdown', onPointerInteraction, { passive: true });
    window.addEventListener('pointermove', onPointerInteraction, { passive: true });
    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('keydown', onKeyDown, { passive: true });
    for (const event of ['resize', 'pageshow', 'hashchange']) window.addEventListener(event, reset);

    reset();

    return () => {
      cancelAnimationFrame(frame);
      clearIdleTimer();
      clearFlyCollapseTimer();
      if (flyCatchTimer.current) clearTimeout(flyCatchTimer.current);
      overlays.disconnect();
      host.removeEventListener('focusin', reset);
      host.removeEventListener('pointerenter', reset);
      host.removeEventListener('alphazee:header-route', route);
      window.removeEventListener(FLY_START_EVENT, onFlyStart);
      window.removeEventListener(FLY_LAND_EVENT, onFlyLand);
      window.removeEventListener('scroll', scroll);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('pointerdown', onPointerInteraction);
      window.removeEventListener('pointermove', onPointerInteraction);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      for (const event of ['resize', 'pageshow', 'hashchange']) window.removeEventListener(event, reset);
    };
  }, [host]);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (window.location.pathname !== '/') return;
      const visible = entries.filter(entry => entry.isIntersecting).at(-1);
      if (visible) setActive(`#${visible.target.id}`);
    }, { rootMargin: '-20% 0px -65% 0px', threshold: 0 });
    const observe = () => {
      observer.disconnect();
      for (const id of ['featured', 'collections', 'reassurance', 'faq']) {
        const section = document.getElementById(id);
        if (section) observer.observe(section);
      }
    };
    const changes = new MutationObserver(observe);
    const main = document.getElementById('main-content');
    if (main) changes.observe(main, { childList: true });
    observe();
    return () => { changes.disconnect(); observer.disconnect(); };
  }, []);

  return <>
    <div id="header-logo-slot" className="brand-logo-container">
      <a
        href="/"
        data-nav="/"
        className="brand-logo-link storefront-header-logo"
        aria-label="AlphaZee home"
        title="AlphaZee home"
        onClick={event => {
          if (mode === 'compact') {
            event.preventDefault();
            setMode(controller.current.reset(typeof window !== 'undefined' ? window.scrollY : 0));
            return;
          }
          if (typeof window !== 'undefined' && window.scrollY > 0) {
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        }}
      >
        <img className="brand-logo-img logo-variant-wordmark" src={LOGO_ASSETS.wordmark} width="125" height="42" alt=""/>
        <img className="brand-logo-img logo-variant-combined" src={LOGO_ASSETS.combined} width="165" height="55" alt=""/>
        <img className="brand-logo-img logo-variant-compact" src={LOGO_ASSETS.symbol} width="36" height="36" alt=""/>
      </a>
    </div>
    <div
      ref={announcement}
      className="announcement-bar"
      role="region"
      aria-label="Store announcement"
      style={{ display: bannerText ? 'block' : 'none', backgroundColor: settings?.accent_color || undefined }}
    >
      {settings?.announcement_banner_link?.startsWith('#') ? (
        <a href={settings.announcement_banner_link}>{bannerText}</a>
      ) : (
        <span>{bannerText}</span>
      )}
    </div>
    <div ref={panel} className="header-panel" inert={compact} aria-hidden={compact}>
      <div className="container"><div className="header-inner">
        <div className="header-brand-space" aria-hidden="true"/>
        <nav className="nav-desktop" aria-label="Primary navigation">
          {links.map(([href, label]) => <a key={href} href={href} id={href === '/account' ? 'nav-track-order' : undefined} className={`nav-link${active === href ? ' is-active' : ''}`} aria-current={active === href ? 'page' : undefined} onClick={href === '/account' ? event => { event.preventDefault(); (onAccount || onTrack)?.(); } : undefined}>{label}</a>)}
        </nav>
        <div className="header-actions">
          <button type="button" className="header-action-btn header-theme-btn" id="btn-theme-toggle" aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} title={theme === 'dark' ? 'Light mode' : 'Dark mode'} onClick={() => toggleStorefrontTheme()}><Icon type={theme === 'dark' ? 'sun' : 'moon'}/></button>
          <button type="button" className="header-action-btn header-account-btn" id="btn-account" aria-label={auth.authenticated ? 'My account' : 'Sign in to my account'} title={auth.authenticated ? `Account: ${auth.customer?.full_name || auth.customer?.email || ''}` : 'Sign in / My Orders'} onClick={() => (onAccount || onTrack)?.()}>
            {auth.authenticated && (auth.customer?.full_name || auth.customer?.email) ? (
              <span className="header-account-initials">
                {String(auth.customer.full_name || auth.customer.email).trim().slice(0, 2).toUpperCase()}
              </span>
            ) : (
              <Icon type="account"/>
            )}
          </button>
          <button type="button" className="header-action-btn" id="btn-browse-catalog" aria-label="Browse catalog" title="Browse catalog" onClick={onCatalog}><Icon type="catalog"/></button>
          <button type="button" className={`header-action-btn${catching ? ' is-catching' : ''}`} id="btn-cart" aria-label="Open shopping cart" onClick={onCart}><Icon type="cart"/><span className={`cart-count-badge${catching ? ' is-popping' : ''}`} id="header-cart-count" style={{ display: count ? 'flex' : 'none' }}>{count > 99 ? '99+' : count}</span></button>
          <button type="button" className="header-action-btn menu-toggle-btn" id="btn-mobile-menu" aria-label="Toggle mobile menu" aria-expanded={menuOpen} aria-controls="mobile-nav-drawer" onClick={onMenu}><Icon type="menu"/></button>
        </div>
      </div></div>
    </div>
  </>;
}
