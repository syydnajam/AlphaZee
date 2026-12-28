const THEME_STORAGE_KEY = 'alphazee_theme_v2';
const VALID_THEMES = new Set(['dark', 'light']);
const DEFAULT_THEME = 'light';
const THEME_META_COLORS = {
  dark: '#10100E',
  light: '#F3EFE6',
};

const listeners = new Set();

function safeGetStoredTheme() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (VALID_THEMES.has(saved)) return saved;
    }
  } catch {}
  return DEFAULT_THEME;
}

export function getStorefrontTheme() {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement?.dataset?.storefrontTheme;
    if (VALID_THEMES.has(attr)) return attr;
  }
  return safeGetStoredTheme();
}

export function applyStorefrontTheme(theme) {
  const next = VALID_THEMES.has(theme) ? theme : DEFAULT_THEME;
  if (typeof document !== 'undefined') {
    if (document.documentElement?.dataset) {
      document.documentElement.dataset.storefrontTheme = next;
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', THEME_META_COLORS[next]);
    }
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    }
  } catch {}
  listeners.forEach((fn) => {
    try {
      fn(next);
    } catch {}
  });
  return next;
}

export function toggleStorefrontTheme() {
  const current = getStorefrontTheme();
  return applyStorefrontTheme(current === 'dark' ? 'light' : 'dark');
}

export function initStorefrontTheme() {
  const theme = safeGetStoredTheme();
  return applyStorefrontTheme(theme);
}

export function subscribeStorefrontTheme(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

