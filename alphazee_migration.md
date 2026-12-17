# AlphaZee — New PC Migration & Full Context Handoff

> **Created:** 2026-12-07 (from old PC `f:\AlphaZee`, `main` @ `4e45d8ab034947f61ea6a90f058f58b9444f3552`)
> **Security Note:** This file lives in `.local/` (gitignored). **Never commit this file, `.env*`, SSH keys, or database dumps to GitHub.** Transfer them to the new PC privately (encrypted USB drive or direct local transfer).

---

## 1. Quick Start for the New PC's AI Agent

If you are the Antigravity / AI coding agent on the **new PC**, read these files first before making any changes:
1. [`.agent/AGENTS.md`](../.agent/AGENTS.md) — Canonical operating rules, environments, data/commerce invariants, and UI rules.
2. This file (`NEW_PC_HANDOFF.md`) — Full project state, untracked local assets, and recent history up to `2026-12-07`.

### Current Live State (as of 2026-12-07)
- **GitHub Repo:** `https://github.com/syednajam01/AlphaZee.git` (branch `main`)
- **Latest Verified Live Commit:** `4e45d8ab034947f61ea6a90f058f58b9444f3552`
- **Live Production URL:** `https://alphazee.tech` (`/release.json` and `/api/v1/ready` verified healthy)
- **Production Azure Host:** Resource group `alphazee-staging`, VM `alphazee-vm`, Docker Compose project `alphazee-prod` (`compose.prod.yml`).
- **Checkout Status:** Production checkout is **enabled** (`PRODUCTION_CHECKOUT_ENABLED=true`, COD active; bank transfer disabled until real bank details are configured; All-Pakistan shipping PKR 200). Lab stays isolated on `127.0.0.1:13001`.

---

## 2. What Is NOT on GitHub (Must Transfer or Re-Install)

When you run `git clone https://github.com/syednajam01/AlphaZee.git` on the new PC, you **will NOT get** the following local-only items:

### A. Local Environment / Secret Files (Gitignored)
Copy these directly from the old PC (do **not** recreate with weak values):
1. `f:\AlphaZee\.env.docker.local` — Local Docker Compose overrides (e.g., `WEB_PORT` / local compose env).
2. `f:\AlphaZee\backend\.env` — Local backend environment variables.
3. *(If you have a local copy of production secrets or `.env.production` outside the repo, transfer it via password manager / encrypted USB — never via chat or Git.)*
4. **Machine-level credentials (outside the repo):**
   - `%USERPROFILE%\.ssh\` (SSH keys for GitHub and Azure VM `alphazee-vm`)
   - GitHub HTTPS credentials (`git credential` / GitHub CLI / PAT)
   - Azure CLI session (`az login`)
   - `%USERPROFILE%\.gemini\` and `%USERPROFILE%\.agents\` (global Antigravity plugins, MCP configs, and global skills)

### B. Untracked Workspace Skills (`.agent/skills/` & `.agents/skills/`)
These skill folders are currently **untracked** in git on the old PC:
- **`.agent/skills/`** (22 skills):
  - `alphazee-commerce-architect` *(custom AlphaZee ERPNext/Medusa/TigerBeetle business & concurrency skill — copy this folder directly!)*
  - `unslop`
  - `emilkowalski/skills` (`animate`, `animate-expo`, `animation-performance`, `animation-vocabulary`, `apple-design`, `ask-emil`, `ask-sonner`, `break-ui`, `choreograph`, `emil-design-eng`, `find-animation-opportunities`, `fix-layout-shift`, `gestures`, `improve-animations`, `learn-taste`, `mobile-native`, `pick-ui-library`, `prototype`, `remove-animations`, `review-animations`, `write-swift`)
- **`.agents/skills/`** (4 commerce/concurrency skills):
  - `ecommerce-returns-management`
  - `inventory-demand-planning`
  - `saga-orchestration`
  - `warehouse-optimization`

*(If you don't copy `.agent/skills` and `.agents/skills` over, you can reinstall the external ones on the new PC with:)*
```powershell
npx.cmd -y skills add emilkowalski/skills -y
npx.cmd -y skills add affaan-m/ecc@inventory-demand-planning -y
npx.cmd -y skills add wshobson/agents@saga-orchestration -y
npx.cmd -y skills add nexscope-ai/ecommerce-skills@ecommerce-returns-management -y
npx.cmd -y skills add nexscope-ai/ecommerce-skills@warehouse-optimization -y
```
*(Still copy `.agent/skills/alphazee-commerce-architect/` manually because it is custom to this repo!)*

### C. Untracked Context & Local Docs
- `.context/nextprompt.txt`
- `.context/packaging/`
- `.context/react_navbar_release_confirmation.md`
- `docs/media-audit.md`

### D. Local Docker Database & Media Volumes
Local development PostgreSQL (`alphazee_dev`, owner `syed123`) and uploaded local media live inside Docker volumes (`pgdata` and `catalog_media`), **not** in git files.

---

## 3. Step-by-Step: Export from Old PC

Run these PowerShell commands on your **OLD PC** (start **Docker Desktop** first if you want to export your local dev DB & media):

```powershell
# 1. Create a private transfer folder (outside the repo)
$xfer = "C:\AlphaZee-Transfer"
New-Item -ItemType Directory -Force -Path "$xfer\env", "$xfer\skills", "$xfer\context", "$xfer\ssh", "$xfer\docker" | Out-Null

# 2. Copy local .env files
Copy-Item "f:\AlphaZee\.env.docker.local" "$xfer\env\.env.docker.local" -ErrorAction SilentlyContinue
Copy-Item "f:\AlphaZee\backend\.env" "$xfer\env\backend.env" -ErrorAction SilentlyContinue

# 3. Copy untracked skills & local context
Copy-Item -Recurse -Force "f:\AlphaZee\.agent\skills" "$xfer\skills\agent_skills"
Copy-Item -Recurse -Force "f:\AlphaZee\.agents\skills" "$xfer\skills\agents_skills" -ErrorAction SilentlyContinue
Copy-Item "f:\AlphaZee\.context\nextprompt.txt" "$xfer\context\" -ErrorAction SilentlyContinue
Copy-Item "f:\AlphaZee\.context\react_navbar_release_confirmation.md" "$xfer\context\" -ErrorAction SilentlyContinue
Copy-Item -Recurse -Force "f:\AlphaZee\.context\packaging" "$xfer\context\packaging" -ErrorAction SilentlyContinue
Copy-Item "f:\AlphaZee\docs\media-audit.md" "$xfer\context\" -ErrorAction SilentlyContinue
Copy-Item "f:\AlphaZee\.local\NEW_PC_HANDOFF.md" "$xfer\NEW_PC_HANDOFF.md"

# 4. Copy SSH keys (if you use SSH for GitHub or Azure VM)
Copy-Item -Recurse -Force "$env:USERPROFILE\.ssh\*" "$xfer\ssh\" -ErrorAction SilentlyContinue

# 5. (Requires Docker Desktop running) Export local dev database & media volume
cd f:\AlphaZee
docker compose --env-file .env.docker.local up -d db
docker compose exec -T db pg_dump -U alphazee -Fc alphazee_dev > "$xfer\docker\alphazee_dev.dump"
docker run --rm -v alphazee_catalog_media:/data -v "${xfer}\docker:/backup" alpine tar czf /backup/catalog_media.tar.gz -C /data .
```

Move `C:\AlphaZee-Transfer` to your **new PC** via USB drive or encrypted transfer, then delete it after setup.

---

## 4. Step-by-Step: Setup on New PC

### Step 1 — Install Prerequisites
1. **Git for Windows**
2. **Docker Desktop** (WSL2 backend enabled)
3. **Node.js 22 LTS** (`npm.cmd` works in PowerShell)
4. **Python 3.13**
5. **Azure CLI** (`winget install Microsoft.AzureCLI`) — only needed if managing `alphazee-staging` / `alphazee-vm` directly.

### Step 2 — Clone Repo & Restore Local Files
```powershell
git clone https://github.com/syednajam01/AlphaZee.git D:\AlphaZee   # or F:\AlphaZee
cd D:\AlphaZee

$xfer = "C:\AlphaZee-Transfer"
Copy-Item "$xfer\env\.env.docker.local" ".\.env.docker.local" -ErrorAction SilentlyContinue
Copy-Item "$xfer\env\backend.env" ".\backend\.env" -ErrorAction SilentlyContinue
Copy-Item -Recurse -Force "$xfer\skills\agent_skills\*" ".\.agent\skills\"
Copy-Item -Recurse -Force "$xfer\skills\agents_skills\*" ".\.agents\skills\" -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force ".\.local" | Out-Null
Copy-Item "$xfer\NEW_PC_HANDOFF.md" ".\.local\NEW_PC_HANDOFF.md"

# Restore SSH keys (if copied)
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
Copy-Item -Recurse -Force "$xfer\ssh\*" "$env:USERPROFILE\.ssh\" -ErrorAction SilentlyContinue
```

### Step 3 — Start Local Stack & Restore Dev DB / Media
```powershell
# Start Docker stack
docker compose --env-file .env.docker.local up --build --wait -d

# Optional: restore your old PC's dev DB & media (instead of starting empty)
docker compose exec -T db pg_restore -U alphazee -d alphazee_dev --clean --if-exists < "$xfer\docker\alphazee_dev.dump"
docker run --rm -v alphazee_catalog_media:/data -v "${xfer}\docker:/backup" alpine sh -c "tar xzf /backup/catalog_media.tar.gz -C /data"

# If starting fresh without DB restore, provision a local owner:
# docker compose exec api python scripts/provision_owner.py syed123
```

### Step 4 — Verify Everything Works on New PC
- **Local Storefront:** `http://localhost:13000` (or `http://localhost:3000` depending on `WEB_PORT` in `.env.docker.local`)
- **Local Admin:** `/admin`
- **Local API:** `http://localhost:18000` (or `8000`)
- **Frontend Tests & Build:**
  ```powershell
  cd frontend
  npm ci
  npm.cmd test
  npm.cmd run build
  ```
- **Backend Isolated Tests** (inside `api` container or local Python venv with `requirements.txt` + `requirements-dev.txt`):
  ```powershell
  python backend/scripts/run_isolated_verification.py
  ```

---

## 5. Recent Project History & Architecture Summary (Up to 2026-12-07)

- **Backend:** Python 3.13, FastAPI, synchronous SQLAlchemy, Alembic (`MIGRATION_DATABASE_URL` vs `RUNTIME_DATABASE_URL` in prod), PostgreSQL 16, Redis 7, isolated `media-decoder` & `receipt-decoder` containers, Azure Blob Storage for catalog originals.
- **Frontend:** Vite + React 19 + `motion` + `lucide` + custom modular DOM/CSS (`storefront.css`, `header.css`, `product-page.css`, `grid.css`).
  - **Dual-Theme Storefront:** Warm-Dark (`#151412`) default + Warm-Editorial Light (`#FAF9F5`) via [theme.js](file:///f:/AlphaZee/frontend/src/utils/theme.js), with low-prominence header toggle (`#btn-theme-toggle`) and footer toggle (`#footer-theme-toggle`).
  - **Recent UI/UX Upgrades:** Mobile responsiveness fixes (zero horizontal overflow, zero visible scrollbars), PDP 1:1 swipe & spring lightbox (`ProductGallery.js`), bounded stagger & incremental `Load More` (`catalogMotion.js`), Hero 1:1 touch swipe + scroll-triggered Home choreography.
- **Security Audit Completed & Deployed (`4e45d8ab034947f61ea6a90f058f58b9444f3552`):**
  - `database_url` redacted in `Settings`; global 422 sanitization for passwords, secrets, card fields, IBAN, CNIC.
  - Vendor login hardened (`require_vendor_trusted_origin`, `SameSite=strict`, prior session revocation, matching `delete_cookie` on logout).
  - Atomic coupon `usage_limit` SQL `UPDATE` (`promotions.py`) + `extra="forbid"` on public/vendor schemas.
  - Rate-limited & origin-guarded `POST /api/v1/coupons/validate`.
  - Sandbox CSP on private payment evidence downloads; generic 500 error on `quick_provision_supplier_endpoint`; escaped `mailto:` in footer.
- **CI/CD:** `.github/workflows/ci.yml` runs `frontend` (177 tests + Vite build), `backend` (`pip-audit` + full pytest against disposable `_test` DB), `operations`, `packaging` (Docker + Trivy), and deploys to `alphazee.tech`.

