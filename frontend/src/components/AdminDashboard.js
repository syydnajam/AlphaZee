import { createAdminConsoleModal } from './AdminConsole.js';
import { adminPath, adminSection as resolveAdminSection, normalizeAdminSubdomainPath } from '../utils/adminRouting.js';

export function adminSection(pathname, hostname) {
  return resolveAdminSection(pathname, hostname);
}

export function initAdminDashboard() {
  const root = document.getElementById('app');
  document.documentElement?.classList?.add('admin-body-lock');
  document.body?.classList?.add('admin-body-lock');
  root?.classList?.add('admin-app-lock');
  const normalizedSubdomainPath = normalizeAdminSubdomainPath(window.location.pathname, window.location.search || '');
  let currentPath = normalizedSubdomainPath || (window.location.pathname + (window.location.search || ''));
  let index = 0;
  let restoringHistory = false;
  window.history.replaceState({ ...window.history.state, adminIndex: index }, '', currentPath);
  const internalTab = section => section === 'reports' ? 'analytics' : section;
  const dashboard = createAdminConsoleModal({ page: true,
    initialTab: internalTab(adminSection(window.location.pathname)),
    onNavigate(tab) {
      const section = tab === 'analytics' ? 'reports' : tab;
      const path = adminPath(section);
      window.history.pushState({ adminIndex: ++index }, '', path);
      currentPath = path;
      dashboard.selectTab(tab, { checkDirty: false });
    },
    onNavigatePath(path) {
      window.history.pushState({ adminIndex: ++index }, '', path);
      currentPath = path;
    },
  });
  root.innerHTML = '';
  root.appendChild(dashboard.element);
  document.title = 'AlphaZee — Owner dashboard';
  const popstate = event => {
    if (restoringHistory) { restoringHistory = false; return; }
    if (!dashboard.canLeave()) {
      const targetIndex = event.state?.adminIndex;
      if (Number.isInteger(targetIndex) && targetIndex !== index) {
        restoringHistory = true;
        window.history.go(index - targetIndex);
      }
      else window.history.replaceState({ adminIndex: index }, '', currentPath);
      return;
    }
    currentPath = window.location.pathname + (window.location.search || '');
    index = event.state?.adminIndex ?? index;
    dashboard.selectTab(internalTab(adminSection(window.location.pathname)), { checkDirty: false });
  };
  window.addEventListener('popstate', popstate);
  dashboard.ready = dashboard.open();
  const destroy = dashboard.destroy;
  dashboard.destroy = () => {
    document.documentElement?.classList?.remove('admin-body-lock');
    document.body?.classList?.remove('admin-body-lock');
    root?.classList?.remove('admin-app-lock');
    window.removeEventListener('popstate', popstate);
    destroy();
  };
  return dashboard;
}
