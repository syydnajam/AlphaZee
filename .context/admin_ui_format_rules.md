# Admin Portal UI & Data Formatting Rules

Canonical rules for all pages inside `frontend/src/components/admin/` and `AdminConsole.js`.

## 1. Data Formatting (`frontend/src/utils/adminFormat.js`)
Every value rendered in the Admin Portal must use the shared formatters:
- **Currency (PKR):** Use `fmtMoney(minor, { signed, tone })` or `fmtMoneyText(minor)`. Whole rupees omit `.00`; paisas display only when non-zero (`PKR 5,000` vs `PKR 5,000.50`). Always `tabular-nums`, right-aligned in table cells.
- **Numbers & Counts:** Use `fmtCount(n, 'unit(s)')` or `fmtPercent(n)`. Always `tabular-nums`.
- **Dates & Times:** Use `fmtDate(iso)` (`21 Dec 2026`), `fmtDateTime(iso)` (`21 Dec 2026 · 3:15 PM`), or `fmtRelative(iso)`. Never call `.toLocaleDateString()` or `.toLocaleString()` ad-hoc.
- **Pakistan Mobile Numbers:** Use `fmtPhone(raw)` / `fmtPhoneText(raw)` (`0300-7654321`).
- **Codes / Order # / SKUs:** Use `fmtCode(str, { copy: true })`.
- **Empty / Null Values:** Use `fmtEmpty(val)` (`—`). Never render `null`, `N/A`, or `-`.
- **Backend Enums:** Map every `snake_case` enum through `fmtLabel(domain, raw)` or `azStatusBadge(status, { domain })` (e.g. `cod` → `Cash on delivery`, `bank_transfer` → `Bank transfer`, `rto` → `Returned to origin`). Never expose raw `snake_case` strings to the user.

## 2. Component Primitives (`frontend/src/components/admin/AdminKit.js`)
- **Headers:** `azPageHeader`
- **KPI Strips:** `azKpiStrip`
- **Toolbars & Filters:** `azFilterBar`
- **Tables & Lists:** `azDataTable`, `azEntityCell`, `azStatusBadge`, `azPagination`
- **Detail & Config Cards:** `azSectionCard`, `azKeyValueList`

## 3. Visual & Interaction Invariants
- **Sentence case** on all headings, KPI labels, table headers, and buttons (avoid `text-transform: uppercase` + wide tracking on labels).
- **Zero emojis** in UI chrome; use 16px SVG line icons (`stroke-width="1.75"`).
- **Zero visible scrollbars** and `overflow-x: hidden` on root containers.
- **4px spacing grid** (`16px` compact cards, `20px` section cards, `24px` page gutters).
