const ADMIN_SECTIONS = new Set([
  'overview', 'products', 'collections', 'hero', 'media', 'inventory',
  'suppliers', 'orders', 'customers', 'returns', 'coupons', 'expenses', 'reports', 'server', 'settings',
]);

function currentHostname(hostname) {
  if (typeof hostname === 'string') return hostname.trim().toLowerCase();
  if (typeof window !== 'undefined' && window.location?.hostname) {
    return window.location.hostname.trim().toLowerCase();
  }
  return '';
}

export function isAdminSubdomain(hostname) {
  const host = currentHostname(hostname);
  return host.startsWith('admin.') && host.length > 'admin.'.length;
}

export function adminBasePath(hostname) {
  return isAdminSubdomain(hostname) ? '' : '/admin';
}

export function adminPath(subpath = '', hostname) {
  const clean = String(subpath || '').replace(/^\/+/, '');
  if (isAdminSubdomain(hostname)) {
    return clean && clean !== 'overview' ? `/${clean}` : '/';
  }
  return clean && clean !== 'overview' ? `/admin/${clean}` : '/admin';
}

export function adminSection(pathname, hostname) {
  const raw = String(pathname || '');
  const path = raw.replace(/\/+$/, '');
  if (isAdminSubdomain(hostname)) {
    const normalized = (path === '/admin' || path.startsWith('/admin/'))
      ? path.slice('/admin'.length)
      : path;
    if (normalized === '' || normalized === '/') return 'overview';
    if (/^\/suppliers\/[^/]+(?:\/ledger)?$/.test(normalized)) return 'suppliers';
    if (/^\/customers\/[^/]+$/.test(normalized)) return 'customers';
    if (/^\/orders\/[^/]+$/.test(normalized)) return 'orders';
    if (/^\/inventory\/[^/]+$/.test(normalized)) return 'inventory';
    if (/^\/media\/[^/]+$/.test(normalized)) return 'media';
    const section = normalized.slice(1);
    return ADMIN_SECTIONS.has(section) ? section : 'not-found';
  }
  if (path === '/admin') return 'overview';
  if (/^\/admin\/suppliers\/[^/]+(?:\/ledger)?$/.test(path)) return 'suppliers';
  if (/^\/admin\/customers\/[^/]+$/.test(path)) return 'customers';
  if (/^\/admin\/orders\/[^/]+$/.test(path)) return 'orders';
  if (/^\/admin\/inventory\/[^/]+$/.test(path)) return 'inventory';
  if (/^\/admin\/media\/[^/]+$/.test(path)) return 'media';
  const section = path.slice('/admin/'.length);
  return path.startsWith('/admin/') && ADMIN_SECTIONS.has(section) ? section : 'not-found';
}

export function normalizeAdminSubdomainPath(pathname, search = '', hostname) {
  if (!isAdminSubdomain(hostname)) return null;
  const raw = String(pathname || '');
  if (raw === '/admin' || raw === '/admin/') return `/${search || ''}`;
  if (raw.startsWith('/admin/')) return `${raw.slice('/admin'.length)}${search || ''}`;
  return null;
}

export function supplierDetailHandle(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/suppliers\/([^/]+)$/)
    : raw.match(/^\/admin\/suppliers\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function supplierLedgerHandle(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/suppliers\/([^/]+)\/ledger$/)
    : raw.match(/^\/admin\/suppliers\/([^/]+)\/ledger$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function customerDetailId(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/customers\/([^/]+)$/)
    : raw.match(/^\/admin\/customers\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function orderDetailId(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/orders\/([^/]+)$/)
    : raw.match(/^\/admin\/orders\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function inventoryDetailId(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/inventory\/([^/]+)$/)
    : raw.match(/^\/admin\/inventory\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function mediaDetailId(pathname, hostname) {
  const raw = String(pathname || '').replace(/\/+$/, '');
  const match = isAdminSubdomain(hostname)
    ? raw.match(/^(?:\/admin)?\/media\/([^/]+)$/)
    : raw.match(/^\/admin\/media\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function storefrontHomeUrl(locationObj) {
  const loc = locationObj || (typeof window !== 'undefined' ? window.location : null);
  const host = currentHostname(loc?.hostname);
  if (!isAdminSubdomain(host)) return '/';
  const protocol = loc?.protocol || 'https:';
  const rootHost = host.slice('admin.'.length);
  const port = loc?.port ? `:${loc.port}` : '';
  return `${protocol}//${rootHost}${port}/`;
}

export function vendorPortalUrl(locationObj) {
  const loc = locationObj || (typeof window !== 'undefined' ? window.location : null);
  const host = currentHostname(loc?.hostname);
  if (!isAdminSubdomain(host)) return '/vendor';
  const protocol = loc?.protocol || 'https:';
  const rootHost = host.slice('admin.'.length);
  const port = loc?.port ? `:${loc.port}` : '';
  return `${protocol}//vendor.${rootHost}${port}`;
}
