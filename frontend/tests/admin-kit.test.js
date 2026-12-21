import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  azPageHeader,
  azKpiStrip,
  azFilterBar,
  azDataTable,
  azEntityCell,
  azStatusBadge,
  azSectionCard,
  azKeyValueList,
  azPagination,
} from '../src/components/admin/AdminKit.js';

test('AdminKit renders unified headers, KPI strips, filters, tables, and cards', () => {
  const header = azPageHeader({
    title: 'Orders',
    subtitle: '12 active orders',
    back: { id: 'back-btn', label: 'Overview' },
    badgesHtml: azStatusBadge('confirmed', { domain: 'order_status' }),
  });
  assert.ok(header.includes('az-page-header'));
  assert.ok(header.includes('Confirmed'));

  const kpis = azKpiStrip([
    { label: 'Delivered sales', value: 'PKR 45,000', sub: '12 orders' },
    { label: 'Low stock alerts', value: '3', tone: 'warning' },
  ]);
  assert.ok(kpis.includes('az-kpi-strip'));
  assert.ok(kpis.includes('Delivered sales'));

  const bar = azFilterBar({
    search: { id: 's-input', value: 'AZ', clearId: 's-clear', placeholder: 'Search' },
    filters: [{ label: 'All', count: 12, active: true }],
  });
  assert.ok(bar.includes('az-filter-bar'));
  assert.ok(bar.includes('s-clear'));

  const table = azDataTable({
    columns: [
      { label: 'Customer', width: '40%' },
      { label: 'Total', align: 'right' },
    ],
    rowsHtml: `<tr><td>${azEntityCell({ avatar: 'A', title: 'Ayesha', subtitleHtml: '0300-1234567' })}</td><td style="text-align:right">PKR 5,000</td></tr>`,
  });
  assert.ok(table.includes('az-table'));
  assert.ok(table.includes('az-entity-avatar'));

  const card = azSectionCard({
    title: 'Shipping address',
    bodyHtml: azKeyValueList([{ label: 'City', value: 'Karachi' }]),
  });
  assert.ok(card.includes('az-card'));
  assert.ok(card.includes('az-kv-list'));

  const pager = azPagination({ page: 2, pageSize: 20, total: 45, noun: 'orders' });
  assert.ok(pager.includes('Page <strong class="az-num">2</strong> of <strong class="az-num">3</strong>'));
});
